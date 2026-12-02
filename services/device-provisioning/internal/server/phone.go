package server

import (
	"context"
	"crypto/x509"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"time"

	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/models"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/render"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/secrets"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/store"
)

// PhoneHandler serves phones. secure is true on the HTTPS listener (8096),
// which serves full configs; the plain-HTTP listener (8097) serves only
// secret-free bootstrap files, the CA bundle and firmware.
func (s *Server) PhoneHandler(secure bool) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /p/{token}/{path...}", func(w http.ResponseWriter, r *http.Request) { s.phone(w, r, secure) })
	// Poly phones upload logs and local overrides; accept and drop them.
	mux.HandleFunc("PUT /p/{token}/{path...}", func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, io.LimitReader(r.Body, 1<<20))
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })
	return Track(mux)
}

// phoneReq carries one request through the checks.
type phoneReq struct {
	w      http.ResponseWriter
	r      *http.Request
	ip     netip.Addr
	ua     models.UA
	uaRaw  string
	req    models.Request
	tok    store.TokenInfo
	tokRaw string
	secure bool
	chain  []*x509.Certificate
}

func (s *Server) phone(w http.ResponseWriter, r *http.Request, secure bool) {
	now := s.now()
	ip := clientIP(r)
	w.Header().Set("Cache-Control", "no-store")
	if s.limiter.blocked(ip, now) {
		http.Error(w, "too many failures", http.StatusTooManyRequests)
		return
	}
	tokRaw := r.PathValue("token")
	tok, err := s.Store.ResolveToken(r.Context(), secrets.HashToken(tokRaw))
	if err != nil || !tok.Usable(now) {
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			s.Log.Error("resolve token", "err", err)
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}
		s.limiter.fail(ip, now)
		http.NotFound(w, r)
		return
	}
	ua, known := models.ParseUA(r.UserAgent())
	p := &phoneReq{w: w, r: r, ip: ip, ua: ua, uaRaw: r.UserAgent(), tok: tok, tokRaw: tokRaw, secure: secure,
		req: models.Classify(r.PathValue("path"), ua)}
	if r.TLS != nil {
		p.chain = r.TLS.PeerCertificates
	}

	// Files that are the same for every phone and hold no secrets.
	switch p.req.Kind {
	case models.FileCA:
		serve(w, render.File{ContentType: "application/x-pem-file", Body: []byte(s.caBundle())})
		return
	case models.FileFirmware:
		s.firmware(w, r, p.req.Name)
		return
	case models.FileYealinkCommon:
		serve(w, render.YealinkCommon())
		return
	case models.FilePolyMasterDef:
		serve(w, render.PolyMasterDefault())
		return
	case models.FileUnknown:
		http.NotFound(w, r) // optional files phones probe for; not a failure
		return
	}
	if !known {
		http.NotFound(w, r)
		return
	}
	if p.req.MAC == "" {
		s.suspect(p, "", "path names another phone than the User-Agent")
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	if ua.MAC != "" && ua.MAC != p.req.MAC {
		s.suspect(p, "", "User-Agent MAC differs from the requested file")
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	if !secure {
		s.bootstrap(p)
		return
	}
	if err := s.Store.InTenant(r.Context(), tok.TenantID, func(tx *store.Tx) error { return s.phoneInTenant(tx, p) }); err != nil {
		s.Log.Error("phone request", "err", err, "mac", p.req.MAC)
		if !headerWritten(w) {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
		}
	}
}

// bootstrap answers plain-HTTP requests: never a secret, only "trust this CA
// and come back over HTTPS with the same URL".
func (s *Server) bootstrap(p *phoneReq) {
	switch p.req.Kind {
	case models.FileDevice:
	case models.FilePolyMasterMAC:
		serve(p.w, render.PolyMasterDefault())
		return
	default:
		http.NotFound(p.w, p.r)
		return
	}
	f, err := render.RenderBootstrap(render.Bootstrap{
		Vendor: p.ua.Vendor, Model: p.ua.Model, MAC: p.req.MAC,
		HTTPSURL: s.httpsBase(p.tokRaw), HTTPURL: s.httpBase(p.tokRaw), CABundlePEM: s.caBundle(),
	})
	if err != nil {
		http.NotFound(p.w, p.r)
		return
	}
	serve(p.w, f)
}

// phoneInTenant runs the identity checks and serves a per-phone file.
func (s *Server) phoneInTenant(tx *store.Tx, p *phoneReq) error {
	ctx := p.r.Context()
	now := s.now()
	dev, err := tx.DeviceByMAC(ctx, p.req.MAC)
	if errors.Is(err, store.ErrNotFound) {
		if p.tok.Kind == "site" {
			modelID := ""
			if p.ua.Model != nil {
				modelID = p.ua.Model.ID
			}
			if err := tx.Discover(ctx, store.Discovered{MAC: p.req.MAC, Vendor: p.ua.Vendor, ModelID: modelID, UserAgent: p.uaRaw, IP: ipString(p.ip)}); err != nil {
				return err
			}
			s.Pub.Publish(ctx, tx.TenantID, "device.discovered", "", "mac/"+p.req.MAC,
				map[string]string{"mac": p.req.MAC, "vendor": p.ua.Vendor, "model": modelID, "ip": ipString(p.ip)})
		} else {
			s.limiter.fail(p.ip, now)
		}
		http.NotFound(p.w, p.r)
		return nil
	}
	if err != nil {
		return err
	}
	// A device or activation URL belongs to one phone.
	if p.tok.Kind != "site" && p.tok.DeviceID != dev.ID {
		s.suspect(p, dev.ID, "URL of another phone")
		http.Error(p.w, "forbidden", http.StatusForbidden)
		return nil
	}
	if p.ua.Model != nil && p.ua.Model.ID != dev.ModelID {
		s.suspect(p, dev.ID, "phone reports model "+p.ua.Model.ID+", assigned as "+dev.ModelID)
		http.Error(p.w, "forbidden", http.StatusForbidden)
		return nil
	}
	if dev.State == "disabled" {
		http.Error(p.w, "forbidden", http.StatusForbidden)
		return nil
	}
	// Poly's master file names the other files and firmware; no secrets.
	if p.req.Kind == models.FilePolyMasterMAC {
		set, err := settingsFor(ctx, tx, dev)
		if err != nil {
			return err
		}
		m, _ := models.ByID(dev.ModelID)
		serve(p.w, render.PolyMasterMAC(render.Input{Model: m, MAC: dev.MAC, DeviceID: dev.ID, Settings: set}))
		return nil
	}

	justBound := false
	if dev.State == "pending" {
		method := s.bindMethod(p, dev, now)
		if method == "" {
			s.Pub.Publish(ctx, tx.TenantID, "device.bind_refused", "", "device/"+dev.ID,
				map[string]string{"device_id": dev.ID, "mac": dev.MAC, "ip": ipString(p.ip), "reason": "no activation code, open zero-touch window or trusted factory certificate"})
			s.limiter.fail(p.ip, now)
			http.Error(p.w, "this phone is waiting for activation", http.StatusForbidden)
			return nil
		}
		if method == "activation" {
			ok, err := tx.UseActivation(ctx, secrets.HashToken(p.tokRaw))
			if err != nil {
				return err
			}
			if !ok {
				http.Error(p.w, "activation code already used", http.StatusForbidden)
				return nil
			}
		}
		ok, err := s.bind(ctx, tx, dev, method)
		if err != nil {
			return err
		}
		if dev, err = tx.Device(ctx, dev.ID); err != nil {
			return err
		}
		if ok {
			justBound = true
			if err := tx.Seen(ctx, dev.ID, p.ip, p.uaRaw, p.ua.Firmware, ""); err != nil {
				return err
			}
			dev.LastSeenIP = ipString(p.ip)
			s.Pub.Publish(ctx, tx.TenantID, "device.bound", "", "device/"+dev.ID,
				map[string]string{"device_id": dev.ID, "mac": dev.MAC, "model": dev.ModelID, "method": method, "ip": ipString(p.ip)})
		}
	}

	bundle, err := s.openBundle(tx.TenantID, dev)
	if err != nil {
		return err
	}
	if bundle == nil {
		http.Error(p.w, "forbidden", http.StatusForbidden)
		return nil
	}
	// The request that bound the phone was authorised by bindMethod.
	if !justBound && !s.authenticate(tx, p, dev, bundle, now) {
		return nil
	}
	return s.serveDeviceFile(tx, p, dev, bundle)
}

// bindMethod decides whether a pending phone may be bound by this request.
func (s *Server) bindMethod(p *phoneReq, dev store.Device, now time.Time) string {
	if p.tok.Kind == "activation" && p.tok.UsedAt == nil {
		return "activation"
	}
	if len(p.chain) > 0 && s.Vendors != nil {
		if mac, err := s.Vendors.VerifyFactory(p.chain, now); err == nil && mac == dev.MAC {
			return "factory_cert"
		}
	}
	if p.tok.Kind == "site" && dev.AutoBindUntil != nil && now.Before(*dev.AutoBindUntil) {
		return "zero_touch_window"
	}
	return ""
}

// authenticate checks a bound phone: HTTP Basic with its own password, its
// ZenConnect client certificate, or the grace period right after binding.
func (s *Server) authenticate(tx *store.Tx, p *phoneReq, dev store.Device, b *Bundle, now time.Time) bool {
	if len(p.chain) > 0 {
		if id, err := s.CA.VerifyDevice(p.chain, now); err == nil {
			if id.TenantID == tx.TenantID && id.MAC == dev.MAC && id.Serial == dev.CertSerial {
				return true
			}
			s.suspect(p, dev.ID, "client certificate of another or replaced phone")
			http.Error(p.w, "forbidden", http.StatusForbidden)
			return false
		}
	}
	if user, pass, ok := p.r.BasicAuth(); ok {
		if secrets.Equal(user, dev.MAC) && secrets.Equal(pass, b.ProvPassword) {
			return true
		}
		s.suspect(p, dev.ID, "wrong provisioning credentials")
		p.w.Header().Set("WWW-Authenticate", `Basic realm="zenconnect-provisioning"`)
		http.Error(p.w, "unauthorized", http.StatusUnauthorized)
		return false
	}
	if dev.BoundAt != nil && now.Sub(*dev.BoundAt) < s.grace() && dev.LastSeenIP == ipString(p.ip) {
		return true
	}
	p.w.Header().Set("WWW-Authenticate", `Basic realm="zenconnect-provisioning"`)
	http.Error(p.w, "unauthorized", http.StatusUnauthorized)
	return false
}

func (s *Server) grace() time.Duration {
	if s.Cfg.BindGrace > 0 {
		return s.Cfg.BindGrace
	}
	return 10 * time.Minute
}

func (s *Server) serveDeviceFile(tx *store.Tx, p *phoneReq, dev store.Device, b *Bundle) error {
	ctx := p.r.Context()
	if p.req.Kind == models.FileDeviceCert {
		if dev.CertPEM == "" || b.CertKeyPEM == "" {
			http.NotFound(p.w, p.r)
			return nil
		}
		serve(p.w, render.File{ContentType: "application/x-pem-file", Body: []byte(dev.CertPEM + b.CertKeyPEM)})
		return nil
	}
	in, _, err := s.buildInput(ctx, tx, dev, b)
	if errors.Is(err, errNoSecret) {
		s.Pub.Publish(ctx, tx.TenantID, "device.config_failed", "", "device/"+dev.ID,
			map[string]string{"device_id": dev.ID, "mac": dev.MAC, "reason": err.Error()})
		http.Error(p.w, "configuration incomplete", http.StatusServiceUnavailable)
		return nil
	}
	if err != nil {
		return err
	}
	files, err := render.Render(in)
	if err != nil {
		return err
	}
	want := files[0]
	if p.req.Kind == models.FilePolyDirectory {
		want = files[1]
	}
	hash := ""
	if p.req.Kind == models.FileDevice {
		hash = hash16(want.Body)
	}
	if err := tx.Seen(ctx, dev.ID, p.ip, p.uaRaw, p.ua.Firmware, hash); err != nil {
		return err
	}
	if p.req.Kind == models.FileDevice {
		s.Pub.Publish(ctx, tx.TenantID, "device.provisioned", "", "device/"+dev.ID,
			map[string]string{"device_id": dev.ID, "mac": dev.MAC, "model": dev.ModelID, "firmware": p.ua.Firmware, "config_hash": hash})
	}
	serve(p.w, want)
	return nil
}

// suspect records a possible cloned or spoofed phone.
func (s *Server) suspect(p *phoneReq, deviceID, reason string) {
	s.limiter.fail(p.ip, s.now())
	s.Log.Warn("phone request refused", "mac", p.req.MAC, "ip", ipString(p.ip), "reason", reason)
	if p.tok.TenantID == "" {
		return
	}
	s.Pub.Publish(context.WithoutCancel(p.r.Context()), p.tok.TenantID, "device.clone_suspected", "", "mac/"+p.req.MAC,
		map[string]string{"device_id": deviceID, "mac": p.req.MAC, "ip": ipString(p.ip), "user_agent": p.uaRaw, "reason": reason})
}

func (s *Server) firmware(w http.ResponseWriter, r *http.Request, name string) {
	if s.Cfg.FirmwareDir == "" || name != filepath.Base(name) {
		http.NotFound(w, r)
		return
	}
	path := filepath.Join(s.Cfg.FirmwareDir, name)
	if st, err := os.Stat(path); err != nil || !st.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "public, max-age=86400")
	http.ServeFile(w, r, path)
}

func headerWritten(w http.ResponseWriter) bool {
	if sw, ok := w.(*recorder); ok {
		return sw.wrote
	}
	return false
}

// recorder remembers whether a response was started.
type recorder struct {
	http.ResponseWriter
	wrote bool
}

func (r *recorder) WriteHeader(code int) { r.wrote = true; r.ResponseWriter.WriteHeader(code) }
func (r *recorder) Write(b []byte) (int, error) {
	r.wrote = true
	return r.ResponseWriter.Write(b)
}

// Track wraps a handler so phone() can tell whether it already answered.
func Track(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.ServeHTTP(&recorder{ResponseWriter: w}, r)
	})
}

func serve(w http.ResponseWriter, f render.File) {
	w.Header().Set("Content-Type", f.ContentType)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(f.Body)
}

func ipString(a netip.Addr) string {
	if !a.IsValid() {
		return ""
	}
	return a.String()
}
