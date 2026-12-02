// Package server has the two HTTP faces of the service: the admin API that
// web-admin calls with service JWTs (/api/v1, ADR 0003), and the
// phone-facing provisioning endpoint (/p/<token>/...) that desk phones call.
package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/auth"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/events"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/models"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/pki"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/secrets"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/store"
)

// Config is the runtime configuration (from environment variables).
type Config struct {
	PublicHost    string // host or IP phones use to reach the provisioning listeners
	HTTPSPort     int    // phone-facing HTTPS (8096)
	HTTPPort      int    // phone-facing bootstrap HTTP (8097)
	SIPHost       string // SIP edge address put in phone configs
	SIPPortTLS    int    // 5061
	SIPPort       int    // 5060 (UDP/TCP)
	SIPCACertPEM  string // CA that signed the SIP edge's TLS certificate
	FirmwareDir   string // firmware files served under /p/<token>/firmware/
	ActivationTTL time.Duration
	BindGrace     time.Duration // after binding, the same IP may fetch the rest of the cycle without credentials
}

// Server holds the dependencies.
type Server struct {
	Cfg      Config
	Store    *store.Store
	Sealer   *secrets.Sealer
	CA       *pki.CA
	Vendors  *pki.VendorPool
	Verifier *auth.Verifier
	Pub      events.Publisher
	Resync   *events.Resyncer
	Log      *slog.Logger
	Ready    func(context.Context) error
	Now      func() time.Time

	limiter limiter
}

func (s *Server) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// ---- problem+json ----

type problem struct {
	Type   string              `json:"type"`
	Title  string              `json:"title"`
	Status int                 `json:"status"`
	Detail string              `json:"detail,omitempty"`
	Code   string              `json:"code"`
	Errors []models.FieldError `json:"errors,omitempty"`
}

func writeProblem(w http.ResponseWriter, status int, code, detail string, errs ...models.FieldError) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(problem{
		Type: "https://zenconnect.dev/errors/" + code, Title: http.StatusText(status), Status: status,
		Detail: detail, Code: code, Errors: errs,
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *Server) storeError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		writeProblem(w, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, store.ErrConflict):
		writeProblem(w, http.StatusConflict, "conflict", err.Error())
	default:
		var ve validationError
		if errors.As(err, &ve) {
			writeProblem(w, http.StatusUnprocessableEntity, "validation_failed", "the request has invalid fields", ve...)
			return
		}
		var ae apiError
		if errors.As(err, &ae) {
			writeProblem(w, ae.status, ae.code, ae.detail)
			return
		}
		s.Log.Error("internal error", "err", err)
		writeProblem(w, http.StatusInternalServerError, "internal", "internal error")
	}
}

type validationError []models.FieldError

func (v validationError) Error() string { return fmt.Sprintf("%d invalid fields", len(v)) }

type apiError struct {
	status       int
	code, detail string
}

func (e apiError) Error() string { return e.detail }

func decode(r *http.Request, v any) error {
	dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 256<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return apiError{http.StatusBadRequest, "bad_json", "invalid JSON body: " + err.Error()}
	}
	return nil
}

// ---- Auth ----

type ctxKey int

const claimsKey ctxKey = 1

func claimsOf(r *http.Request) *auth.Claims {
	c, _ := r.Context().Value(claimsKey).(*auth.Claims)
	return c
}

// Access levels for tenant routes.
const (
	readAccess = iota
	writeAccess
	rotateAccess // writeAccess, or the pbx-provisioner service
)

func (s *Server) authed(level int, h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok || tok == "" {
			w.Header().Set("WWW-Authenticate", `Bearer realm="device-provisioning"`)
			writeProblem(w, http.StatusUnauthorized, "unauthenticated", "bearer token required")
			return
		}
		c, err := s.Verifier.Verify(r.Context(), tok)
		if err != nil {
			w.Header().Set("WWW-Authenticate", `Bearer realm="device-provisioning", error="invalid_token"`)
			writeProblem(w, http.StatusUnauthorized, "invalid_token", err.Error())
			return
		}
		if tid := r.PathValue("tid"); tid != "" {
			if !c.HasRole("platform_admin") && c.TenantID != tid {
				writeProblem(w, http.StatusForbidden, "wrong_tenant", "token is for another tenant")
				return
			}
			if !allowed(c, level) {
				writeProblem(w, http.StatusForbidden, "forbidden", "role not allowed")
				return
			}
		}
		h(w, r.WithContext(context.WithValue(r.Context(), claimsKey, c)))
	}
}

func allowed(c *auth.Claims, level int) bool {
	admin := c.HasRole("platform_admin") || c.HasRole("tenant_admin")
	switch level {
	case readAccess:
		return admin || c.HasRole("supervisor")
	case writeAccess:
		return admin
	case rotateAccess:
		return admin || c.Subject == "service:pbx-provisioner"
	}
	return false
}

func corr(r *http.Request) string {
	if c := r.Header.Get("X-Correlation-Id"); c != "" && len(c) <= 64 {
		return c
	}
	return events.UUIDv7()
}

// ---- Routes ----

// AdminHandler is the API on the admin port (8094).
func (s *Server) AdminHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })
	mux.HandleFunc("GET /readyz", s.readyz)
	mux.HandleFunc("GET /api/v1/phone-models", s.authed(readAccess, s.listModels))
	mux.HandleFunc("GET /api/v1/phone-models/{id}", s.authed(readAccess, s.getModel))

	t := "/api/v1/tenants/{tid}"
	mux.HandleFunc("GET "+t+"/devices", s.authed(readAccess, s.listDevices))
	mux.HandleFunc("POST "+t+"/devices", s.authed(writeAccess, s.createDevice))
	mux.HandleFunc("GET "+t+"/devices/{id}", s.authed(readAccess, s.getDevice))
	mux.HandleFunc("PATCH "+t+"/devices/{id}", s.authed(writeAccess, s.patchDevice))
	mux.HandleFunc("DELETE "+t+"/devices/{id}", s.authed(writeAccess, s.deleteDevice))
	mux.HandleFunc("POST "+t+"/devices/{id}/activation", s.authed(writeAccess, s.activate))
	mux.HandleFunc("POST "+t+"/devices/{id}/zero-touch", s.authed(writeAccess, s.zeroTouch))
	mux.HandleFunc("GET "+t+"/devices/{id}/config/preview", s.authed(readAccess, s.preview))
	mux.HandleFunc("POST "+t+"/devices/{id}/resync", s.authed(writeAccess, s.resync))
	mux.HandleFunc("POST "+t+"/devices/{id}/admin-password/reveal", s.authed(writeAccess, s.revealAdmin))
	mux.HandleFunc("GET "+t+"/discovered-phones", s.authed(readAccess, s.listDiscovered))
	mux.HandleFunc("GET "+t+"/profiles", s.authed(readAccess, s.listProfiles))
	mux.HandleFunc("POST "+t+"/profiles", s.authed(writeAccess, s.createProfile))
	mux.HandleFunc("GET "+t+"/profiles/{id}", s.authed(readAccess, s.getProfile))
	mux.HandleFunc("PATCH "+t+"/profiles/{id}", s.authed(writeAccess, s.patchProfile))
	mux.HandleFunc("DELETE "+t+"/profiles/{id}", s.authed(writeAccess, s.deleteProfile))
	mux.HandleFunc("GET "+t+"/sites", s.authed(readAccess, s.listSites))
	mux.HandleFunc("POST "+t+"/sites", s.authed(writeAccess, s.createSite))
	mux.HandleFunc("DELETE "+t+"/sites/{id}", s.authed(writeAccess, s.revokeSite))
	mux.HandleFunc("POST "+t+"/extensions/{ext}/sip-secret/rotate", s.authed(rotateAccess, s.rotateSecret))
	return mux
}

func (s *Server) readyz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := s.Store.Ping(ctx); err != nil {
		writeJSON(w, 503, map[string]string{"status": "unavailable", "reason": "database"})
		return
	}
	if s.Ready != nil {
		if err := s.Ready(ctx); err != nil {
			writeJSON(w, 503, map[string]string{"status": "unavailable", "reason": err.Error()})
			return
		}
	}
	writeJSON(w, 200, map[string]string{"status": "ok"})
}

// ---- URLs ----

func (s *Server) httpsBase(token string) string {
	return fmt.Sprintf("https://%s/p/%s/", hostPort(s.Cfg.PublicHost, s.Cfg.HTTPSPort, 443), token)
}

func (s *Server) httpBase(token string) string {
	return fmt.Sprintf("http://%s/p/%s/", hostPort(s.Cfg.PublicHost, s.Cfg.HTTPPort, 80), token)
}

func hostPort(host string, port, def int) string {
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		host = "[" + host + "]"
	}
	if port == def || port == 0 {
		return host
	}
	return host + ":" + strconv.Itoa(port)
}

// caBundle is what phones must trust: the provisioning CA and the SIP edge CA.
func (s *Server) caBundle() string {
	b := s.CA.CertPEM
	if s.Cfg.SIPCACertPEM != "" && strings.TrimSpace(s.Cfg.SIPCACertPEM) != strings.TrimSpace(s.CA.CertPEM) {
		b = strings.TrimRight(b, "\n") + "\n" + strings.TrimSpace(s.Cfg.SIPCACertPEM) + "\n"
	}
	return b
}

func hash16(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:8])
}

// ---- Failure limiter (fail2ban-style, per source IP) ----

type limiter struct {
	mu   sync.Mutex
	hits map[netip.Addr][]time.Time
	ban  map[netip.Addr]time.Time
}

const (
	limitWindow   = 10 * time.Minute
	limitFailures = 20
	limitBan      = 15 * time.Minute
)

func (l *limiter) blocked(ip netip.Addr, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	until, ok := l.ban[ip]
	if ok && now.Before(until) {
		return true
	}
	if ok {
		delete(l.ban, ip)
	}
	return false
}

// fail records a failure and reports whether the IP is now banned.
func (l *limiter) fail(ip netip.Addr, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.hits == nil {
		l.hits, l.ban = map[netip.Addr][]time.Time{}, map[netip.Addr]time.Time{}
	}
	hs := l.hits[ip][:0]
	for _, t := range l.hits[ip] {
		if now.Sub(t) < limitWindow {
			hs = append(hs, t)
		}
	}
	hs = append(hs, now)
	l.hits[ip] = hs
	if len(hs) >= limitFailures {
		l.ban[ip] = now.Add(limitBan)
		delete(l.hits, ip)
		return true
	}
	if len(l.hits) > 50000 { // bound memory under a scan
		for k := range l.hits {
			delete(l.hits, k)
			break
		}
	}
	return false
}

func clientIP(r *http.Request) netip.Addr {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	a, _ := netip.ParseAddr(host)
	return a.Unmap()
}
