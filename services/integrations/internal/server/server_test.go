package server

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/auth"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/hubspot"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/salesforce"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/teams"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/webhook"
	"github.com/khuram2025/zenconnect/services/integrations/internal/engine"
	"github.com/khuram2025/zenconnect/services/integrations/internal/events"
	"github.com/khuram2025/zenconnect/services/integrations/internal/secrets"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

const (
	tA     = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"
	tB     = "7a2d1c9f-3e4b-4c6d-9eaf-1b2c3d4e5f60"
	agentA = "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b10"
)

var secret = "whsec_" + base64.StdEncoding.EncodeToString([]byte("test-only-signing-key-0123456789"))

type env struct {
	t    *testing.T
	srv  *httptest.Server
	priv ed25519.PrivateKey
	st   *store.Memory
	bus  *events.LogBus
	hook *httptest.Server
	s    *Server
}

func setup(t *testing.T) *env {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	st := store.NewMemory()
	bus := &events.LogBus{}
	reg := connector.NewRegistry()
	salesforce.Register(reg)
	hubspot.Register(reg)
	teams.Register(reg)
	webhook.Register(reg)
	box, _ := secrets.Parse("k1:" + strings.Repeat("A", 43) + "=")
	hook := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	t.Cleanup(hook.Close)
	eng := engine.New(engine.Options{Store: st, Registry: reg, Secrets: box, Bus: bus, HTTP: hook.Client(), DefaultCountryCode: "966"})
	s := &Server{Store: st, Engine: eng, Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Verifier: &auth.Verifier{Keys: auth.StaticKeys{"k": pub}, Issuer: "zenconnect", Audience: "integrations"}}
	srv := httptest.NewServer(s.Handler())
	t.Cleanup(srv.Close)
	return &env{t: t, srv: srv, priv: priv, st: st, bus: bus, hook: hook, s: s}
}

func (e *env) token(sub, tid string, roles ...string) string {
	now := time.Now()
	c := map[string]any{"iss": "zenconnect", "aud": "integrations", "sub": sub, "iat": now.Unix(), "exp": now.Add(time.Minute).Unix(), "roles": roles}
	if tid != "" {
		c["tid"] = tid
	}
	tok, _ := auth.Mint(e.priv, "k", c)
	return tok
}

func (e *env) do(method, path, tok string, body any) (int, map[string]any, string) {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, e.srv.URL+path, rd)
	if tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var m map[string]any
	_ = json.Unmarshal(raw, &m)
	return resp.StatusCode, m, string(raw)
}

func base(tid string) string { return "/api/v1/tenants/" + tid + "/integrations" }

func TestAuthAndRoles(t *testing.T) {
	e := setup(t)
	admin := e.token("u-admin", tA, "tenant_admin")
	agent := e.token(agentA, tA, "agent")
	if s, _, _ := e.do("GET", base(tA)+"/connections", "", nil); s != 401 {
		t.Errorf("no token: %d", s)
	}
	if s, _, _ := e.do("GET", base(tB)+"/connections", admin, nil); s != 403 {
		t.Errorf("other tenant: %d", s)
	}
	if s, _, _ := e.do("POST", base(tA)+"/connections", agent, map[string]any{"connector": "webhook"}); s != 403 {
		t.Errorf("agent created a connection: %d", s)
	}
	if s, _, _ := e.do("GET", base(tA)+"/connections", e.token("service:x", tA), nil); s != 403 {
		t.Errorf("service listed admin data: %d", s)
	}
	if s, _, _ := e.do("GET", base(tB)+"/connections", e.token("u-p", "", "platform_admin"), nil); s != 200 {
		t.Errorf("platform admin: %d", s)
	}
	if s, m, _ := e.do("GET", "/api/v1/integrations/connectors", agent, nil); s != 200 || len(m["items"].([]any)) != 4 {
		t.Errorf("catalogue: %d %v", s, m)
	}
	// A token for another audience is refused.
	now := time.Now()
	other, _ := auth.Mint(e.priv, "k", map[string]any{"iss": "zenconnect", "aud": "ai-gateway", "sub": "u", "tid": tA,
		"roles": []string{"tenant_admin"}, "iat": now.Unix(), "exp": now.Add(time.Minute).Unix()})
	if s, _, _ := e.do("GET", base(tA)+"/connections", other, nil); s != 401 {
		t.Errorf("wrong audience: %d", s)
	}
}

func TestConnectionLifecycleKeepsSecretsWriteOnly(t *testing.T) {
	e := setup(t)
	admin := e.token("u-admin", tA, "tenant_admin")
	s, m, raw := e.do("POST", base(tA)+"/connections", admin, map[string]any{
		"connector": "webhook", "name": "n8n",
		"config":  map[string]any{"url": e.hook.URL + "/hook", "live_events": false},
		"secrets": map[string]any{"signing_secret": secret},
	})
	if s != 201 {
		t.Fatalf("create: %d %s", s, raw)
	}
	if strings.Contains(raw, secret) || m["secrets_set"].([]any)[0] != "signing_secret" || m["status"] != "unchecked" {
		t.Fatalf("create response leaks or misses secrets_set: %s", raw)
	}
	id := m["id"].(string)
	stored, _ := e.st.GetConnection(context.Background(), tA, id)
	if bytes.Contains(stored.SecretCipher, []byte("test-only-signing")) || stored.SecretKeyID != "k1" {
		t.Fatal("secret stored in clear")
	}
	if s, _, _ := e.do("POST", base(tA)+"/connections", admin, map[string]any{"connector": "webhook", "name": "n8n",
		"config": map[string]any{"url": e.hook.URL}, "secrets": map[string]any{"signing_secret": secret}}); s != 409 {
		t.Errorf("duplicate name: %d", s)
	}
	// Test the connection: the webhook receiver answers 204.
	if s, m, raw := e.do("POST", base(tA)+"/connections/"+id+"/test", admin, nil); s != 200 || m["status"] != "ok" {
		t.Errorf("test: %d %s", s, raw)
	}
	// Patch config only: the secret is kept.
	s, m, raw = e.do("PATCH", base(tA)+"/connections/"+id, admin, map[string]any{"name": "n8n prod", "config": map[string]any{"live_events": true}})
	if s != 200 || m["name"] != "n8n prod" || len(m["secrets_set"].([]any)) != 1 || m["config"].(map[string]any)["live_events"] != true {
		t.Fatalf("patch: %d %s", s, raw)
	}
	// Removing a required secret is refused with a field error.
	s, m, _ = e.do("PATCH", base(tA)+"/connections/"+id, admin, map[string]any{"secrets": map[string]any{"signing_secret": nil}})
	if s != 422 || m["errors"].([]any)[0].(map[string]any)["field"] != "secrets.signing_secret" {
		t.Errorf("secret removal: %d %v", s, m)
	}
	// Tenant B cannot see it, even by id.
	adminB := e.token("u-b", tB, "tenant_admin")
	if s, _, _ := e.do("GET", base(tB)+"/connections/"+id, adminB, nil); s != 404 {
		t.Errorf("cross-tenant read: %d", s)
	}
	if s, m, _ := e.do("GET", base(tA)+"/connections", admin, nil); s != 200 || len(m["items"].([]any)) != 1 {
		t.Errorf("list: %d %v", s, m)
	}
	if s, _, _ := e.do("DELETE", base(tA)+"/connections/"+id, admin, nil); s != 204 {
		t.Errorf("delete: %d", s)
	}
	if len(e.bus.Sent()) < 3 {
		t.Errorf("audit events: %d", len(e.bus.Sent()))
	}
}

func TestValidation(t *testing.T) {
	e := setup(t)
	admin := e.token("u-admin", tA, "tenant_admin")
	s, m, _ := e.do("POST", base(tA)+"/connections", admin, map[string]any{
		"connector": "salesforce", "name": "SF",
		"config":  map[string]any{"instance_url": "http://acme.my.salesforce.com", "client_secret": "x"},
		"secrets": map[string]any{},
	})
	if s != 422 {
		t.Fatalf("status %d", s)
	}
	got := map[string]bool{}
	for _, fe := range m["errors"].([]any) {
		got[fe.(map[string]any)["field"].(string)] = true
	}
	for _, want := range []string{"config.instance_url", "config.client_secret", "config.client_id", "secrets.client_secret"} {
		if !got[want] {
			t.Errorf("missing field error %s in %v", want, m["errors"])
		}
	}
	if s, _, _ := e.do("POST", base(tA)+"/connections", admin, map[string]any{"connector": "nope", "name": "x"}); s != 422 {
		t.Errorf("unknown connector: %d", s)
	}
	if s, _, _ := e.do("POST", base(tA)+"/connections", admin, map[string]any{"connector": "webhook", "name": "x", "extra": 1}); s != 400 {
		t.Errorf("unknown body field: %d", s)
	}
}

func TestClickToDialChecksExtensionOwnership(t *testing.T) {
	e := setup(t)
	e.st.WebUserExt[tA+"|"+agentA] = "1001"
	agent := e.token(agentA, tA, "agent")
	body := map[string]any{"from_extension": "1001", "to_number": "0501234567"}
	if s, m, _ := e.do("POST", base(tA)+"/click_to_dial", agent, body); s != 503 || m["code"] != "telephony_unavailable" {
		t.Errorf("no telephony: %d %v", s, m)
	}
	e.bus.Responder = func(string, string, events.Envelope) (any, error) {
		return map[string]any{"ok": true, "call_id": "c-1"}, nil
	}
	if s, m, raw := e.do("POST", base(tA)+"/click_to_dial", agent, body); s != 201 || m["call_id"] != "c-1" || m["to_number"] != "+966501234567" {
		t.Errorf("dial: %d %s", s, raw)
	}
	body["from_extension"] = "1002"
	if s, m, _ := e.do("POST", base(tA)+"/click_to_dial", agent, body); s != 403 || m["code"] != "not_your_extension" {
		t.Errorf("someone else's extension: %d %v", s, m)
	}
	if s, _, _ := e.do("POST", base(tA)+"/click_to_dial", e.token("service:agent-runtime", tA), body); s != 201 {
		t.Errorf("service dial: %d", s)
	}
	body["to_number"] = "not a number"
	if s, _, _ := e.do("POST", base(tA)+"/click_to_dial", e.token("service:agent-runtime", tA), body); s != 422 {
		t.Errorf("bad number: %d", s)
	}
}

func TestLookupToolsAndLogs(t *testing.T) {
	e := setup(t)
	agent := e.token(agentA, tA, "agent")
	if s, m, _ := e.do("GET", base(tA)+"/lookup?phone=%2B966501234567", agent, nil); s != 200 || m["phone"] != "+966501234567" {
		t.Errorf("lookup: %d %v", s, m)
	}
	if s, _, _ := e.do("GET", base(tA)+"/lookup?phone=abc", agent, nil); s != 400 {
		t.Errorf("bad phone: %d", s)
	}
	if s, _, _ := e.do("GET", base(tA)+"/calls/unknown/screen_pop", agent, nil); s != 404 {
		t.Errorf("unknown screen-pop: %d", s)
	}
	args := map[string]any{"arguments": map[string]any{"phone": "+966501234567"}}
	if s, _, _ := e.do("POST", base(tA)+"/tools/crm_lookup_contact/invoke", agent, args); s != 403 {
		t.Errorf("agent invoked a tool directly: %d", s)
	}
	if s, m, _ := e.do("POST", base(tA)+"/tools/crm_lookup_contact/invoke", e.token("service:agent-runtime", tA), args); s != 200 || m["result"] == nil {
		t.Errorf("tool: %d %v", s, m)
	}
	sup := e.token("u-sup", tA, "supervisor")
	if s, _, _ := e.do("GET", base(tA)+"/call_logs?status=failed", sup, nil); s != 200 {
		t.Errorf("call logs: %d", s)
	}
	if s, _, _ := e.do("GET", base(tA)+"/call_logs?status=weird", sup, nil); s != 400 {
		t.Errorf("bad filter: %d", s)
	}
	if s, _, _ := e.do("POST", base(tA)+"/call_logs/1/retry", sup, nil); s != 403 {
		t.Errorf("supervisor retried: %d", s)
	}
}

func TestUserLinksByWebUser(t *testing.T) {
	e := setup(t)
	admin := e.token("u-admin", tA, "tenant_admin")
	e.st.WebUserExt[tA+"|"+agentA] = "1001"
	_, m, _ := e.do("POST", base(tA)+"/connections", admin, map[string]any{"connector": "teams", "name": "Teams",
		"config":  map[string]any{"directory_id": "11111111-2222-3333-4444-555555555555", "client_id": "app"},
		"secrets": map[string]any{"client_secret": "s"}})
	id := m["id"].(string)
	s, m, raw := e.do("PUT", base(tA)+"/connections/"+id+"/user_links", admin, map[string]any{"items": []any{
		map[string]any{"web_user_id": agentA, "external_user_id": "6e2a1f0b-3c4d-4e5f-8a9b-0c1d2e3f4a5b"},
		map[string]any{"extension": "1002", "external_user_id": "7e2a1f0b-3c4d-4e5f-8a9b-0c1d2e3f4a5b"},
	}})
	if s != 200 || len(m["items"].([]any)) != 2 || m["items"].([]any)[0].(map[string]any)["extension"] != "1001" {
		t.Fatalf("links: %d %s", s, raw)
	}
	s, _, _ = e.do("PUT", base(tA)+"/connections/"+id+"/user_links", admin, map[string]any{"items": []any{
		map[string]any{"extension": "1002", "external_user_id": "a"}, map[string]any{"extension": "1002", "external_user_id": "b"}}})
	if s != 422 {
		t.Errorf("duplicate extension: %d", s)
	}
}
