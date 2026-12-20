package server

// Integration tests against a real PostgreSQL with the repository's schema
// (initdb 001 + migrations), connecting as zen_provision exactly like the
// service. Start one with:  eval "$(scripts/test-db.sh start)"

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/auth"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/events"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/phonesim"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/pki"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/secrets"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/store"
)

type env struct {
	t        *testing.T
	srv      *Server
	admin    *httptest.Server
	https    *httptest.Server
	http     *httptest.Server
	priv     ed25519.PrivateKey
	db       *pgxpool.Pool // superuser, for seeding and checks only
	mem      *events.Memory
	acme     string
	globex   string
	domain   string
	caPool   *x509.CertPool
	vendorCA []byte
}

func randMAC() string {
	b := make([]byte, 6)
	rand.Read(b)
	b[0] = 0x80
	return fmt.Sprintf("%x", b)
}

func setup(t *testing.T) *env {
	url, adminURL := os.Getenv("PROV_TEST_DATABASE_URL"), os.Getenv("PROV_TEST_ADMIN_URL")
	if url == "" || adminURL == "" {
		t.Skip("PROV_TEST_DATABASE_URL / PROV_TEST_ADMIN_URL not set; run eval \"$(scripts/test-db.sh start)\"")
	}
	ctx := context.Background()
	db, err := pgxpool.New(ctx, adminURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	st, err := store.Open(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Pool.Close)

	e := &env{t: t, db: db, mem: &events.Memory{}}
	suffix := strings.ToLower(randMAC()[6:])
	e.domain = "acme-" + suffix + ".test"
	if err := db.QueryRow(ctx, "INSERT INTO tenants (slug, name, sip_domain) VALUES ($1, 'Acme', $2) RETURNING id::text", "acme-"+suffix, e.domain).Scan(&e.acme); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(ctx, "INSERT INTO tenants (slug, name, sip_domain) VALUES ($1, 'Globex', $2) RETURNING id::text", "globex-"+suffix, "globex-"+suffix+".test").Scan(&e.globex); err != nil {
		t.Fatal(err)
	}
	for _, s := range []struct{ tid, dom, user, name string }{
		{e.acme, e.domain, "1001", "Front Desk"}, {e.acme, e.domain, "1002", "Bob"}, {e.acme, e.domain, "1003", ""},
		{e.globex, "globex-" + suffix + ".test", "1001", "Globex 1001"},
	} {
		if _, err := db.Exec(ctx, "INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name) VALUES ($1, $2, $3, repeat('0', 32), repeat('0', 32), NULLIF($4, ''))",
			s.tid, s.user, s.dom, s.name); err != nil {
			t.Fatal(err)
		}
	}

	key := make([]byte, 32)
	rand.Read(key)
	sealer, _ := secrets.NewSealer("k1", base64.StdEncoding.EncodeToString(key), "")
	ca, _, err := pki.NewCA("test CA")
	if err != nil {
		t.Fatal(err)
	}
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	e.priv = priv
	e.caPool = x509.NewCertPool()
	e.caPool.AddCert(ca.Cert)
	vendors, _ := pki.LoadVendorPool("")
	fwDir := t.TempDir()
	os.WriteFile(filepath.Join(fwDir, "T54W-96.86.0.200.rom"), []byte("firmware-bytes"), 0o644)

	e.admin = httptest.NewUnstartedServer(nil)
	e.https = httptest.NewUnstartedServer(nil)
	e.http = httptest.NewUnstartedServer(nil)
	port := func(s *httptest.Server) int { return s.Listener.Addr().(*net.TCPAddr).Port }

	e.srv = &Server{
		Cfg: Config{PublicHost: "127.0.0.1", HTTPSPort: port(e.https), HTTPPort: port(e.http), SIPHost: "192.0.2.10",
			SIPPort: 5060, SIPPortTLS: 5061, FirmwareDir: fwDir, ActivationTTL: time.Hour, BindGrace: time.Nanosecond},
		Store: st, Sealer: sealer, CA: ca, Vendors: vendors, Pub: e.mem,
		Resync:   &events.Resyncer{Pub: e.mem},
		Verifier: &auth.Verifier{Keys: auth.StaticKeys{"t": pub}, Issuer: "zenconnect", Audience: "device-provisioning"},
		Log:      slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	cert, err := ca.ServerCert("127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	e.admin.Config.Handler = e.srv.AdminHandler()
	e.https.Config.Handler = e.srv.PhoneHandler(true)
	e.https.TLS = &tls.Config{Certificates: []tls.Certificate{cert}, ClientAuth: tls.RequestClientCert, MinVersion: tls.VersionTLS12}
	e.http.Config.Handler = e.srv.PhoneHandler(false)
	e.admin.Start()
	e.https.StartTLS()
	e.http.Start()
	t.Cleanup(func() { e.admin.Close(); e.https.Close(); e.http.Close() })
	return e
}

func (e *env) token(tid string, roles ...string) string {
	now := time.Now()
	c := map[string]any{"iss": "zenconnect", "sub": "user-1", "aud": "device-provisioning", "iat": now.Unix(), "exp": now.Add(time.Minute).Unix(), "roles": roles}
	if tid != "" {
		c["tid"] = tid
	}
	tok, _ := auth.Mint(e.priv, "t", c)
	return tok
}

// api calls the admin API as a tenant_admin of tid (or with the given token).
func (e *env) api(method, path, tok string, body any) (int, map[string]any) {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, e.admin.URL+path, rd)
	if tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	out := map[string]any{}
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

func (e *env) as(tid string) string { return e.token(tid, "tenant_admin") }

func (e *env) createDevice(tid string, body map[string]any) map[string]any {
	e.t.Helper()
	code, out := e.api("POST", "/api/v1/tenants/"+tid+"/devices", e.as(tid), body)
	if code != 201 {
		e.t.Fatalf("create device: %d %v", code, out)
	}
	return out
}

func (e *env) ha1(tid, user string) string {
	var h string
	if err := e.db.QueryRow(context.Background(), "SELECT ha1 FROM sip_subscribers WHERE tenant_id = $1 AND username = $2", tid, user).Scan(&h); err != nil {
		e.t.Fatal(err)
	}
	return h
}

func (e *env) eventsOf(typ string) []events.Envelope {
	var out []events.Envelope
	for _, ev := range e.mem.Events() {
		if ev.Type == typ {
			out = append(out, ev)
		}
	}
	return out
}

func (e *env) phone(vendor, model, mac, fw string) *phonesim.Phone {
	return &phonesim.Phone{Vendor: vendor, Model: model, MAC: mac, Firmware: fw, Log: e.t.Logf}
}

func TestIntegration(t *testing.T) {
	e := setup(t)
	A := "/api/v1/tenants/" + e.acme

	t.Run("auth and tenant checks", func(t *testing.T) {
		if code, _ := e.api("GET", "/api/v1/phone-models", "", nil); code != 401 {
			t.Fatalf("no token: %d", code)
		}
		if code, out := e.api("GET", "/api/v1/phone-models", e.as(e.acme), nil); code != 200 || len(out["items"].([]any)) != 18 {
			t.Fatalf("models: %d %v", code, out)
		}
		if code, _ := e.api("GET", A+"/devices", e.as(e.globex), nil); code != 403 {
			t.Fatalf("other tenant's token: %d", code)
		}
		if code, _ := e.api("POST", A+"/devices", e.token(e.acme, "supervisor"), map[string]any{}); code != 403 {
			t.Fatalf("supervisor write: %d", code)
		}
		if code, _ := e.api("GET", A+"/devices", e.token(e.acme, "agent"), nil); code != 403 {
			t.Fatalf("agent read: %d", code)
		}
		if code, _ := e.api("GET", A+"/devices", e.token("", "platform_admin"), nil); code != 200 {
			t.Fatalf("platform admin: %d", code)
		}
	})

	t.Run("validation errors use field paths", func(t *testing.T) {
		code, out := e.api("POST", A+"/devices", e.as(e.acme), map[string]any{
			"mac": "80:5e:c0:00:00:01", "model": "cisco-8845",
			"lines": []map[string]any{{"extension": "1001"}, {"extension": "4444"}},
			"keys":  []map[string]any{{"index": 1, "type": "intercom", "value": "1002"}, {"index": 9, "type": "blf", "value": "1002"}},
		})
		fields := map[string]bool{}
		for _, x := range out["errors"].([]any) {
			fields[x.(map[string]any)["field"].(string)] = true
		}
		if code != 422 || !fields["keys[0].type"] || !fields["keys[1].index"] || !fields["lines[1].extension"] {
			t.Fatalf("%d %v", code, out)
		}
	})

	ymac := randMAC()
	var ydev map[string]any
	var yphone *phonesim.Phone
	t.Run("yealink: activation URL, bootstrap over HTTP, bind, device certificate", func(t *testing.T) {
		before := e.ha1(e.acme, "1001")
		ydev = e.createDevice(e.acme, map[string]any{
			"mac": ymac, "model": "yealink-t54w", "label": "Reception",
			"lines": []map[string]any{{"extension": "1001", "label": "Reception"}},
			"keys": []map[string]any{{"index": 1, "type": "line", "value": "1"}, {"index": 2, "type": "blf", "value": "1002", "label": "Bob"},
				{"index": 3, "type": "park_slot", "value": "7001", "label": "Park 1"}},
		})
		if r := ydev["rotated_extensions"]; r == nil || r.([]any)[0] != "1001" {
			t.Fatalf("1001 had no stored secret, expected a rotation: %v", ydev)
		}
		if e.ha1(e.acme, "1001") == before {
			t.Fatal("HA1 not updated")
		}
		id := ydev["id"].(string)

		code, pv := e.api("GET", A+"/devices/"+id+"/config/preview", e.as(e.acme), nil)
		body := pv["files"].([]any)[0].(map[string]any)["body"].(string)
		if code != 200 || !strings.Contains(body, "account.1.password = ********") || strings.Contains(body, "set-at-activation") {
			t.Fatalf("preview %d: %s", code, body)
		}

		// Existing previews pick up tenant changes without rotating line credentials.
		ctx := context.Background()
		if _, err := e.db.Exec(ctx, "INSERT INTO pbx_feature_settings (tenant_id,profile) VALUES ($1,'3cx')", e.acme); err != nil {
			t.Fatal(err)
		}
		if err := e.srv.Store.InTenant(ctx, e.globex, func(tx *store.Tx) error {
			codes, err := tx.PhoneCodes(ctx)
			if err != nil {
				return err
			}
			if codes["pickup_directed"] != "**" || codes["voicemail_access"] != "*98" || codes["park_auto"] != "*70" {
				t.Fatal("a tenant inherited another tenant's feature codes")
			}
			var leaked int
			if err = tx.QueryRow(ctx, "SELECT count(tenant_id) FROM pbx_feature_settings WHERE tenant_id=$1", e.acme).Scan(&leaked); err != nil {
				return err
			}
			if leaked != 0 {
				t.Fatal("cross-tenant dial codes visible")
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		code, custom := e.api("GET", A+"/devices/"+id+"/config/preview", e.as(e.acme), nil)
		if code != 200 {
			t.Fatalf("tenant preview status %d", code)
		}
		cfg := custom["files"].([]any)[0].(map[string]any)["body"].(string)
		for _, want := range []string{"voice_mail.number.1 = 6666", "features.pickup.direct_pickup_code = *20*", "features.call_park.enable = 0"} {
			if !strings.Contains(cfg, want) {
				t.Fatalf("missing %s", want)
			}
		}
		if _, err := e.db.Exec(ctx, "DELETE FROM pbx_feature_settings WHERE tenant_id=$1", e.acme); err != nil {
			t.Fatal(err)
		}

		code, act := e.api("POST", A+"/devices/"+id+"/activation", e.as(e.acme), map[string]any{})
		if code != 201 {
			t.Fatalf("activation: %d %v", code, act)
		}
		// The phone starts over plain HTTP (DHCP option 66 style) and trusts nothing yet.
		yphone = e.phone("yealink", "T54W", ymac, "96.86.0.100")
		if err := yphone.Boot(act["http_url"].(string)); err != nil {
			t.Fatal(err)
		}
		user, pw, dom, proxy := yphone.SIPAccount()
		if user != "1001" || dom != e.domain || proxy != "192.0.2.10:5061" {
			t.Fatalf("account %s %s %s", user, dom, proxy)
		}
		// Kamailio authenticates with the HA1 in sip_subscribers: the phone's
		// password must produce exactly that hash.
		if h, _ := secrets.HA1(user, dom, pw); h != e.ha1(e.acme, "1001") {
			t.Fatal("phone password does not match the HA1 Kamailio checks")
		}
		if yphone.DeviceCert == nil {
			t.Fatal("no device certificate delivered")
		}
		if !strings.Contains(yphone.ProvURL, "https://127.0.0.1:") || yphone.ProvURL == act["https_url"] {
			t.Fatalf("phone must move to its own HTTPS URL, got %s", yphone.ProvURL)
		}
		_, d := e.api("GET", A+"/devices/"+id, e.as(e.acme), nil)
		if d["state"] != "bound" || d["bind_method"] != "activation" || d["last_seen_firmware"] != "96.86.0.100" || d["cert_serial"] == nil {
			t.Fatalf("device after bind: %v", d)
		}
		if len(e.eventsOf("zc.pbx.device.bound")) != 1 {
			t.Fatal("no device.bound event")
		}
		// The bootstrap answer over HTTP carried no secret.
		req, _ := http.NewRequest("GET", act["http_url"].(string)+ymac+".cfg", nil)
		req.Header.Set("User-Agent", yphone.UA())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if strings.Contains(string(b), "password") || !strings.Contains(string(b), "https://") {
			t.Fatalf("bootstrap: %s", b)
		}
		// Later checks work with the client certificate alone, and with Basic alone.
		yphone.User, yphone.Pass = "", ""
		if err := yphone.Resync(); err != nil {
			t.Fatalf("resync with certificate: %v", err)
		}
		cert := yphone.DeviceCert
		yphone.DeviceCert = nil
		yphone.User, yphone.Pass = ymac, yphone.Config["static.auto_provision.server.password"]
		if err := yphone.Resync(); err != nil {
			t.Fatalf("resync with basic auth: %v", err)
		}
		yphone.DeviceCert = cert
		// The activation URL is single-use.
		clone := e.phone("yealink", "T54W", ymac, "96.86.0.100")
		clone.RootCAs = e.caPool
		if err := clone.Boot(act["https_url"].(string)); err == nil {
			t.Fatal("activation URL worked twice")
		}
	})

	t.Run("anti-cloning", func(t *testing.T) {
		n := len(e.eventsOf("zc.pbx.device.clone_suspected"))
		clone := e.phone("yealink", "T54W", ymac, "96.86.0.100")
		clone.RootCAs = e.caPool
		// Knowing the phone's URL is not enough.
		var se *phonesim.StatusError
		if err := clone.Boot(yphone.ProvURL); err == nil || !asStatus(err, &se) || se.Status != 401 {
			t.Fatalf("no credentials: %v", err)
		}
		clone.User, clone.Pass = ymac, "guessed-password"
		if err := clone.Boot(yphone.ProvURL); err == nil {
			t.Fatal("wrong password accepted")
		}
		if len(e.eventsOf("zc.pbx.device.clone_suspected")) <= n {
			t.Fatal("no clone_suspected event")
		}
		// Another phone's URL, even with valid credentials of its own, is refused.
		other := e.phone("yealink", "T54W", randMAC(), "96.86.0.100")
		other.RootCAs = e.caPool
		if err := other.Boot(yphone.ProvURL); err == nil {
			t.Fatal("URL of another phone accepted")
		}
		// A phone reporting a different model is refused.
		wrong := e.phone("yealink", "T46U", ymac, "108.86.0.1")
		wrong.RootCAs, wrong.User, wrong.Pass = e.caPool, yphone.User, yphone.Pass
		if err := wrong.Boot(yphone.ProvURL); err == nil {
			t.Fatal("model mismatch accepted")
		}
	})

	t.Run("poly: zero-touch window via a site URL", func(t *testing.T) {
		code, site := e.api("POST", A+"/sites", e.as(e.acme), map[string]any{"label": "HQ"})
		if code != 201 {
			t.Fatalf("site: %d %v", code, site)
		}
		pmac := randMAC()
		d := e.createDevice(e.acme, map[string]any{
			"mac": pmac, "model": "poly-vvx450", "zero_touch_hours": 1,
			"lines": []map[string]any{{"extension": "1002"}, {"extension": "1003"}},
			"keys": []map[string]any{{"index": 1, "type": "line", "value": "1"}, {"index": 2, "type": "line", "value": "2"},
				{"index": 3, "type": "blf", "value": "1001", "label": "Desk"}, {"index": 4, "type": "speed_dial", "value": "9196", "label": "Echo"},
				{"module": 1, "index": 1, "type": "park_slot", "value": "7001", "label": "P1"}},
		})
		p := e.phone("poly", "VVX_450", pmac, "6.4.6.2175")
		p.RootCAs = e.caPool
		if err := p.Boot(site["https_url"].(string)); err != nil {
			t.Fatal(err)
		}
		user, pw, dom, _ := p.SIPAccount()
		if h, _ := secrets.HA1(user, dom, pw); user != "1002" || h != e.ha1(e.acme, "1002") {
			t.Fatal("Poly line 1 credentials do not match HA1")
		}
		if p.Config["reg.2.address"] != "1003" || p.Config["attendant.resourceList.1.address"] != "1001@"+e.domain || p.Config["lineKey.13.category"] != "BLF" {
			t.Fatalf("poly config: %v", p.Config)
		}
		for _, f := range p.Fetched {
			if strings.HasSuffix(f.URL, "-directory.xml") && f.Status != 200 {
				t.Fatalf("directory: %+v", f)
			}
		}
		_, got := e.api("GET", A+"/devices/"+d["id"].(string), e.as(e.acme), nil)
		if got["bind_method"] != "zero_touch_window" || got["auto_bind_until"] != nil {
			t.Fatalf("%v", got)
		}
		if err := p.Resync(); err != nil {
			t.Fatalf("poly resync: %v", err)
		}
	})

	t.Run("cisco: refused without window, then bound by factory certificate", func(t *testing.T) {
		_, site := e.api("POST", A+"/sites", e.as(e.acme), map[string]any{"label": "Branch"})
		cmac := randMAC()
		e.createDevice(e.acme, map[string]any{"mac": cmac, "model": "cisco-8845", "lines": []map[string]any{{"extension": "1003"}}})
		p := e.phone("cisco", "8845", cmac, "12.0.1")
		p.RootCAs = e.caPool
		var se *phonesim.StatusError
		if err := p.Boot(site["https_url"].(string)); !asStatus(err, &se) || se.Status != 403 {
			t.Fatalf("pending phone without window: %v", err)
		}
		if len(e.eventsOf("zc.pbx.device.bind_refused")) == 0 {
			t.Fatal("no bind_refused event")
		}
		caPEM, _, pair := pkiFactory(t, "CP-8845-3PCC-SEP"+strings.ToUpper(cmac))
		e.srv.Vendors.AddPEM(caPEM)
		p.FactoryCrt = &pair
		if err := p.Boot(site["https_url"].(string)); err != nil {
			t.Fatal(err)
		}
		if p.Config["User_ID_1_"] != "1003" || !strings.HasPrefix(p.Config["Profile_Rule"], "[--uid "+cmac+" --pwd ") {
			t.Fatalf("cisco config: %v", p.Config)
		}
		if err := p.Resync(); err != nil {
			t.Fatalf("cisco resync: %v", err)
		}
	})

	t.Run("unknown phones are listed as discovered", func(t *testing.T) {
		_, site := e.api("POST", A+"/sites", e.as(e.acme), map[string]any{"label": "Lobby", "expires_hours": 1})
		mac := randMAC()
		p := e.phone("yealink", "T46U", mac, "108.86.0.1")
		p.RootCAs = e.caPool
		if err := p.Boot(site["https_url"].(string)); err == nil {
			t.Fatal("unknown phone got a config")
		}
		_, out := e.api("GET", A+"/discovered-phones", e.as(e.acme), nil)
		found := false
		for _, x := range out["items"].([]any) {
			if x.(map[string]any)["mac"] == mac && x.(map[string]any)["model"] == "yealink-t46u" {
				found = true
			}
		}
		if !found {
			t.Fatalf("not discovered: %v", out)
		}
		// Revoked site URLs stop working.
		code, _ := e.api("DELETE", A+"/sites/"+site["site"].(map[string]any)["id"].(string), e.as(e.acme), nil)
		resp, _ := http.Get(site["http_url"].(string) + mac + ".cfg")
		if code != 204 || resp.StatusCode != 404 {
			t.Fatalf("revoke %d, then %d", code, resp.StatusCode)
		}
	})

	t.Run("profile, firmware pin and resync held during a call", func(t *testing.T) {
		code, prof := e.api("POST", A+"/profiles", e.as(e.acme), map[string]any{"name": "HQ", "is_default": true,
			"settings": map[string]any{"timezone": "Asia/Riyadh", "voice_vlan": map[string]any{"id": 30, "priority": 5},
				"firmware": map[string]any{"yealink-t54w": map[string]any{"version": "96.86.0.200", "file": "T54W-96.86.0.200.rom", "rollout_percent": 100}}}})
		if code != 201 {
			t.Fatalf("profile: %d %v", code, prof)
		}
		code, bad := e.api("PATCH", A+"/profiles/"+prof["id"].(string), e.as(e.acme), map[string]any{"settings": map[string]any{"srtp": "required", "sip_transport": "udp"}})
		if code != 422 || bad["errors"].([]any)[0].(map[string]any)["field"] != "settings.srtp" {
			t.Fatalf("profile validation: %d %v", code, bad)
		}
		id := ydev["id"].(string)
		_, d := e.api("GET", A+"/devices/"+id, e.as(e.acme), nil)
		if d["config_pending"] != true || d["firmware_target"] != "96.86.0.200" || d["firmware_current"] != false {
			t.Fatalf("status after profile change: %v", d)
		}
		if err := yphone.Resync(); err != nil {
			t.Fatal(err)
		}
		fw := yphone.Config["static.firmware.url"]
		if !strings.HasSuffix(fw, "/firmware/T54W-96.86.0.200.rom") || yphone.Config["static.network.vlan.internet_port_vid"] != "30" {
			t.Fatalf("firmware/vlan not applied: %v", yphone.Config)
		}
		resp, err := yphoneClient(e).Get(fw)
		if err != nil || resp.StatusCode != 200 {
			t.Fatalf("firmware download: %v", err)
		}
		resp.Body.Close()
		yphone.Firmware = "96.86.0.200" // the phone upgraded
		yphone.Resync()
		_, d = e.api("GET", A+"/devices/"+id, e.as(e.acme), nil)
		if d["config_pending"] != false || d["firmware_current"] != true {
			t.Fatalf("after upgrade: %v", d)
		}

		// Rotating 1001's password while 1001 is in a call: the resync waits.
		e.srv.Resync.CallStarted(e.acme, "call-9", []string{"1001", "2000"})
		before := len(e.eventsOf("zc.pbx.cmd.device_check_sync"))
		code, rot := e.api("POST", A+"/extensions/1001/sip-secret/rotate", e.as(e.acme), nil)
		if code != 200 {
			t.Fatalf("rotate: %d %v", code, rot)
		}
		if h, _ := secrets.HA1("1001", e.domain, rot["password"].(string)); h != e.ha1(e.acme, "1001") {
			t.Fatal("rotated password does not match HA1")
		}
		if len(e.eventsOf("zc.pbx.cmd.device_check_sync")) != before || !e.srv.Resync.Pending(e.acme, id) {
			t.Fatal("resync was not held during the call")
		}
		e.srv.Resync.CallEnded(context.Background(), e.acme, "call-9", []string{"1001", "2000"})
		cmds := e.eventsOf("zc.pbx.cmd.device_check_sync")
		if len(cmds) != before+1 {
			t.Fatal("resync not sent after the call ended")
		}
		var data map[string]any
		json.Unmarshal(cmds[len(cmds)-1].Data, &data)
		if data["mac"] != ymac || data["extension"] != "1001" || data["sip_domain"] != e.domain || data["event"] != "check-sync;reboot=false" {
			t.Fatalf("command data %v", data)
		}
		for _, ev := range e.mem.Events() {
			if strings.Contains(string(ev.Data), rot["password"].(string)) {
				t.Fatalf("event %s carries the SIP password", ev.Type)
			}
		}
		// The phone picks the new password up on its next check.
		if err := yphone.Resync(); err != nil {
			t.Fatal(err)
		}
		if _, pw, _, _ := yphone.SIPAccount(); pw != rot["password"] {
			t.Fatal("phone did not receive the rotated password")
		}
		// The service token of pbx-provisioner may rotate too; agents may not.
		svc := mintSub(e, e.acme, "service:pbx-provisioner")
		if code, _ := e.api("POST", A+"/extensions/1002/sip-secret/rotate", svc, nil); code != 200 {
			t.Fatalf("pbx-provisioner rotate: %d", code)
		}
		if code, _ := e.api("POST", A+"/extensions/1002/sip-secret/rotate", e.token(e.acme, "agent"), nil); code != 403 {
			t.Fatalf("agent rotate: %d", code)
		}
		if code, _ := e.api("POST", A+"/extensions/9999/sip-secret/rotate", e.as(e.acme), nil); code != 404 {
			t.Fatalf("missing extension: %d", code)
		}
	})

	t.Run("row-level security", func(t *testing.T) {
		ctx := context.Background()
		var n int
		// zen_provision with no tenant set sees nothing.
		if err := e.srv.Store.Pool.QueryRow(ctx, "SELECT count(*) FROM prov_devices").Scan(&n); err != nil || n != 0 {
			t.Fatalf("no tenant: %d %v", n, err)
		}
		e.srv.Store.InTenant(ctx, e.globex, func(tx *store.Tx) error {
			tx.QueryRow(ctx, "SELECT count(*) FROM prov_devices").Scan(&n)
			return nil
		})
		if n != 0 {
			t.Fatalf("globex sees %d acme devices", n)
		}
		// globex cannot attach a secret to an acme subscriber.
		var acmeSub int64
		e.db.QueryRow(ctx, "SELECT id FROM sip_subscribers WHERE tenant_id = $1 AND username = '1003'", e.acme).Scan(&acmeSub)
		err := e.srv.Store.InTenant(ctx, e.globex, func(tx *store.Tx) error {
			_, err := tx.Exec(ctx, "INSERT INTO sip_device_secrets (subscriber_id, tenant_id, secret_ciphertext, nonce, key_id) VALUES ($1, $2, 'x', '123456789012', 'k1') ON CONFLICT (subscriber_id) DO NOTHING", acmeSub, e.globex)
			return err
		})
		if err == nil {
			t.Fatal("cross-tenant secret insert allowed")
		}
		// and cannot rewrite acme HA1s.
		e.srv.Store.InTenant(ctx, e.globex, func(tx *store.Tx) error {
			ct, _ := tx.Exec(ctx, "UPDATE sip_subscribers SET ha1 = repeat('1', 32) WHERE id = $1", acmeSub)
			n = int(ct.RowsAffected())
			return nil
		})
		if n != 0 {
			t.Fatal("globex updated an acme HA1")
		}
		// A MAC is assigned once per appliance.
		if code, _ := e.api("POST", "/api/v1/tenants/"+e.globex+"/devices", e.as(e.globex), map[string]any{
			"mac": ymac, "model": "yealink-t54w", "lines": []map[string]any{{"extension": "1001"}}}); code != 409 {
			t.Fatalf("duplicate MAC across tenants: %d", code)
		}
	})

	t.Run("disable and re-activate", func(t *testing.T) {
		id := ydev["id"].(string)
		if code, _ := e.api("PATCH", A+"/devices/"+id, e.as(e.acme), map[string]any{"disabled": true}); code != 200 {
			t.Fatal(code)
		}
		if err := yphone.Resync(); err == nil {
			t.Fatal("disabled phone got a config")
		}
		e.api("PATCH", A+"/devices/"+id, e.as(e.acme), map[string]any{"disabled": false})
		if err := yphone.Resync(); err != nil {
			t.Fatal(err)
		}
		code, act := e.api("POST", A+"/devices/"+id+"/activation", e.as(e.acme), map[string]any{})
		if code != 409 {
			t.Fatalf("activation of a bound phone without reset: %d %v", code, act)
		}
		_, act = e.api("POST", A+"/devices/"+id+"/activation", e.as(e.acme), map[string]any{"reset": true})
		if err := yphone.Resync(); err == nil {
			t.Fatal("old credentials still work after reset")
		}
		fresh := e.phone("yealink", "T54W", ymac, "96.86.0.200")
		fresh.RootCAs = e.caPool
		if err := fresh.Boot(act["https_url"].(string)); err != nil {
			t.Fatal(err)
		}
		code, rev := e.api("POST", A+"/devices/"+id+"/admin-password/reveal", e.as(e.acme), nil)
		if code != 200 || "admin:"+rev["admin_password"].(string) != fresh.Config["static.security.user_password"] {
			t.Fatalf("admin password: %d %v", code, rev)
		}
		if code, _ := e.api("DELETE", A+"/devices/"+id, e.as(e.acme), nil); code != 204 {
			t.Fatal("delete")
		}
		if err := fresh.Resync(); err == nil {
			t.Fatal("deleted phone still provisioned")
		}
	})

	t.Run("failure limiter bans a scanning IP", func(t *testing.T) {
		var last int
		for i := 0; i < 25; i++ {
			resp, err := http.Get(fmt.Sprintf("%s/p/not-a-token-%d/805ec0aabbcc.cfg", e.http.URL, i))
			if err != nil {
				t.Fatal(err)
			}
			last = resp.StatusCode
			resp.Body.Close()
		}
		if last != 429 {
			t.Fatalf("still answering after 25 bad tokens: %d", last)
		}
	})
}

func asStatus(err error, target **phonesim.StatusError) bool {
	se, ok := err.(*phonesim.StatusError)
	if ok {
		*target = se
	}
	return ok
}

func mintSub(e *env, tid, sub string) string {
	now := time.Now()
	tok, _ := auth.Mint(e.priv, "t", map[string]any{"iss": "zenconnect", "sub": sub, "aud": "device-provisioning", "tid": tid,
		"iat": now.Unix(), "exp": now.Add(time.Minute).Unix()})
	return tok
}

func yphoneClient(e *env) *http.Client {
	return &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: e.caPool}}}
}

// pkiFactory makes a vendor-style manufacturing CA and a phone certificate
// whose CN carries the MAC, as factory certificates do.
func pkiFactory(t *testing.T, cn string) ([]byte, *x509.Certificate, tls.Certificate) {
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	caT := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Vendor Manufacturing CA"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().AddDate(20, 0, 0), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageCertSign}
	caDER, _ := x509.CreateCertificate(rand.Reader, caT, caT, &key.PublicKey, key)
	caCert, _ := x509.ParseCertificate(caDER)
	lk, _ := rsa.GenerateKey(rand.Reader, 2048)
	lt := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: cn},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().AddDate(20, 0, 0),
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}, KeyUsage: x509.KeyUsageDigitalSignature}
	der, _ := x509.CreateCertificate(rand.Reader, lt, caCert, &lk.PublicKey, key)
	leaf, _ := x509.ParseCertificate(der)
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}), leaf, tls.Certificate{Certificate: [][]byte{der}, PrivateKey: lk, Leaf: leaf}
}
