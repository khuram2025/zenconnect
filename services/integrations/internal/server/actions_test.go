package server

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/grant"
)

// mintGrant signs a grant the way the AI gateway does (services/ai-gateway/internal/grant).
func mintGrant(t *testing.T, priv ed25519.PrivateKey, kid, typ string, c map[string]any) string {
	t.Helper()
	h, _ := json.Marshal(map[string]string{"alg": "EdDSA", "typ": typ, "kid": kid})
	p, _ := json.Marshal(c)
	in := base64.RawURLEncoding.EncodeToString(h) + "." + base64.RawURLEncoding.EncodeToString(p)
	return in + "." + base64.RawURLEncoding.EncodeToString(ed25519.Sign(priv, []byte(in)))
}

func grantClaims(tid, tool, args, jti string) map[string]any {
	h, _ := grant.ArgsHash([]byte(args))
	now := time.Now()
	return map[string]any{"iss": grant.Issuer, "aud": grant.Audience, "sub": "service:ai-gateway", "tid": tid, "jti": jti,
		"iat": now.Unix(), "exp": now.Add(60 * time.Second).Unix(), "tool": tool, "args_sha256": h,
		"conversation_id": "conv-1", "tool_call_id": "tc-1", "effect": "confirm", "caller_confirmed": true,
		"approvals": []any{}, "source": "service:voice-agent"}
}

// The ADR 0023 path in integrations: a write action runs only with a valid,
// unused grant for its tenant, tool and arguments; every attempt is audited.
func TestCreateTicketNeedsAGrantAndIsAudited(t *testing.T) {
	e := setup(t)
	gpub, gpriv, _ := ed25519.GenerateKey(rand.Reader)
	_, otherPriv, _ := ed25519.GenerateKey(rand.Reader)
	e.s.Grants = &grant.Verifier{Keys: map[string]ed25519.PublicKey{"ai-gateway": gpub}}

	var mu sync.Mutex
	var got []map[string]any
	var ids []string
	desk := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		var ev map[string]any
		_ = json.Unmarshal(b, &ev)
		mu.Lock()
		got = append(got, ev)
		ids = append(ids, r.Header.Get("Webhook-Id"))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id": "T-1001", "url": "https://helpdesk.example/t/1001"}`))
	}))
	defer desk.Close()

	admin := e.token("u-admin", tA, "tenant_admin")
	if s, _, raw := e.do("POST", base(tA)+"/connections", admin, map[string]any{
		"connector": "webhook", "name": "helpdesk",
		"config":  map[string]any{"url": e.hook.URL + "/events", "live_events": false, "ticket_url": desk.URL + "/tickets"},
		"secrets": map[string]any{"signing_secret": secret},
	}); s != 201 {
		t.Fatalf("create connection: %d %s", s, raw)
	}
	runtime := e.token("service:voice-agent", tA)
	path := base(tA) + "/tools/create_ticket/invoke"
	args := `{"subject":"Printer offline","priority":"high"}`
	var argsObj map[string]any
	_ = json.Unmarshal([]byte(args), &argsObj)
	body := func(g string, a map[string]any) map[string]any {
		return map[string]any{"arguments": a, "grant": g, "conversation_id": "conv-1", "tool_call_id": "tc-1"}
	}

	// The catalogue declares kinds and risks.
	_, cat, _ := e.do("GET", base(tA)+"/tools", e.token(agentA, tA, "agent"), nil)
	kinds := map[string]string{}
	for _, it := range cat["items"].([]any) {
		m := it.(map[string]any)
		kinds[m["name"].(string)] = m["kind"].(string) + "/" + m["risk"].(string) + "/" + m["default_effect"].(string)
	}
	if kinds["create_ticket"] != "write/medium/confirm" || kinds["crm_lookup_contact"] != "read/low/allow" {
		t.Fatalf("catalogue: %v", kinds)
	}

	cases := []struct {
		name   string
		grant  string
		args   map[string]any
		status int
		code   string
	}{
		{"no grant", "", argsObj, 403, "grant_required"},
		{"bearer token as grant", runtime, argsObj, 403, "grant_invalid"},
		{"signed by another key", mintGrant(t, otherPriv, "ai-gateway", grant.Type, grantClaims(tA, "create_ticket", args, "g0")), argsObj, 403, "grant_invalid"},
		{"other tenant", mintGrant(t, gpriv, "ai-gateway", grant.Type, grantClaims(tB, "create_ticket", args, "g1")), argsObj, 403, "grant_invalid"},
		{"other action", mintGrant(t, gpriv, "ai-gateway", grant.Type, grantClaims(tA, "crm_lookup_contact", args, "g2")), argsObj, 403, "grant_invalid"},
		{"other arguments", mintGrant(t, gpriv, "ai-gateway", grant.Type, grantClaims(tA, "create_ticket", args, "g3")),
			map[string]any{"subject": "Refund everyone", "priority": "high"}, 403, "grant_invalid"},
	}
	for _, c := range cases {
		if s, m, _ := e.do("POST", path, runtime, body(c.grant, c.args)); s != c.status || m["code"] != c.code {
			t.Errorf("%s: %d %v", c.name, s, m)
		}
	}
	expired := grantClaims(tA, "create_ticket", args, "g4")
	expired["iat"], expired["exp"] = time.Now().Add(-3*time.Minute).Unix(), time.Now().Add(-2*time.Minute).Unix()
	if s, m, _ := e.do("POST", path, runtime, body(mintGrant(t, gpriv, "ai-gateway", grant.Type, expired), argsObj)); s != 403 {
		t.Errorf("expired grant: %d %v", s, m)
	}
	mu.Lock()
	if len(got) != 0 {
		t.Fatalf("a refused call reached the helpdesk: %v", got)
	}
	mu.Unlock()

	// A good grant runs once; the same grant again is refused. Key order and
	// spacing of the arguments do not matter, only their values.
	good := mintGrant(t, gpriv, "ai-gateway", grant.Type, grantClaims(tA, "create_ticket", `{ "priority": "high", "subject": "Printer offline" }`, "g-ok"))
	s, m, raw := e.do("POST", path, runtime, body(good, argsObj))
	if s != 200 || m["grant_id"] != "g-ok" {
		t.Fatalf("good grant: %d %s", s, raw)
	}
	res := m["result"].(map[string]any)
	if res["ticket_id"] != "T-1001" || res["url"] != "https://helpdesk.example/t/1001" {
		t.Fatalf("result: %v", res)
	}
	// The same request again (a runtime retrying after a lost reply) gets the first result back and
	// nothing reaches the helpdesk a second time (P3-02 run log).
	if s, m, _ := e.do("POST", path, runtime, body(good, argsObj)); s != 200 || m["replayed"] != true ||
		m["result"].(map[string]any)["ticket_id"] != "T-1001" {
		t.Errorf("replayed grant: %d %v", s, m)
	}
	mu.Lock()
	if len(got) != 1 || got[0]["type"] != "zc.integration.ticket.create" || ids[0] != got[0]["id"] {
		t.Fatalf("helpdesk got %d events: %v", len(got), got)
	}
	data := got[0]["data"].(map[string]any)
	if data["subject"] != "Printer offline" || data["priority"] != "high" || data["conversation_id"] != "conv-1" {
		t.Errorf("ticket data: %v", data)
	}
	mu.Unlock()

	// Audit: one row per attempt after authentication, grant ids and who agreed, no arguments.
	rows := e.st.AuditRows(tA)
	var executed, refused int
	for _, r := range rows {
		if r.Target != "action/create_ticket" {
			t.Errorf("target %q", r.Target)
		}
		if _, leak := r.Detail["arguments"]; leak {
			t.Error("arguments stored in the audit log")
		}
		switch r.Action {
		case "ai.action.executed":
			executed++
			if r.Detail["grant_id"] != "g-ok" || r.Detail["ticket_id"] != "T-1001" || r.Detail["caller_confirmed"] != true ||
				r.Detail["effect"] != "confirm" || r.Detail["source"] != "service:voice-agent" || r.Detail["kind"] != "write" {
				t.Errorf("executed row: %v", r.Detail)
			}
		case "ai.action.refused":
			refused++
		}
	}
	if executed != 1 || refused != 7 || len(rows) != 9 { // + one ai.action.replayed row
		t.Errorf("audit rows: executed %d refused %d (%d rows)", executed, refused, len(rows))
	}
}

// Read actions still run without a grant for service callers (v1 callers),
// check a grant when one is sent, and need one when the switch is on.
func TestReadActionGrantRules(t *testing.T) {
	e := setup(t)
	gpub, gpriv, _ := ed25519.GenerateKey(rand.Reader)
	e.s.Grants = &grant.Verifier{Keys: map[string]ed25519.PublicKey{"ai-gateway": gpub}}
	runtime := e.token("service:voice-agent", tA)
	path := base(tA) + "/tools/crm_lookup_contact/invoke"
	args := map[string]any{"phone": "+966501234567"}
	if s, _, raw := e.do("POST", path, runtime, map[string]any{"arguments": args}); s != 200 {
		t.Fatalf("read without grant: %d %s", s, raw)
	}
	wrong := mintGrant(t, gpriv, "ai-gateway", grant.Type, grantClaims(tA, "crm_lookup_contact", `{"phone":"+966500000000"}`, "r1"))
	if s, _, _ := e.do("POST", path, runtime, map[string]any{"arguments": args, "grant": wrong}); s != 403 {
		t.Errorf("read with a grant for other arguments: %d", s)
	}
	ok := mintGrant(t, gpriv, "ai-gateway", grant.Type, grantClaims(tA, "crm_lookup_contact", `{"phone":"+966501234567"}`, "r2"))
	if s, m, _ := e.do("POST", path, runtime, map[string]any{"arguments": args, "grant": ok}); s != 200 || m["grant_id"] != "r2" {
		t.Errorf("read with grant: %d %v", s, m)
	}
	e.s.RequireGrantForReads = true
	if s, m, _ := e.do("POST", path, runtime, map[string]any{"arguments": args}); s != 403 || m["code"] != "grant_required" {
		t.Errorf("read without grant when required: %d %v", s, m)
	}
	// No ticket connection: the write action fails cleanly and is audited as failed.
	tg := mintGrant(t, gpriv, "ai-gateway", grant.Type, grantClaims(tA, "create_ticket", `{"subject":"abc"}`, "w1"))
	if s, m, _ := e.do("POST", base(tA)+"/tools/create_ticket/invoke", runtime, map[string]any{"arguments": map[string]any{"subject": "abc"}, "grant": tg}); s != 409 || m["code"] != "no_connection" {
		t.Errorf("no ticket connection: %d %v", s, m)
	}
}
