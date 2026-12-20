package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/khuram2025/zenconnect/services/integrations/internal/mockcourier"
)

// P3-10: an administrator builds a courier-status action against the mock courier with no code,
// credentials are encrypted and never returned, internal addresses outside the allow-list are refused,
// and AI agents run it through custom_action_read / custom_action_write.

const adminUser = "0b7a6c1e-1111-4a2b-9c3d-000000000001"

type caEnv struct {
	*actEnv
	admin   string
	courier *mockcourier.Service
	mock    *httptest.Server
}

func caSetup(t *testing.T) *caEnv {
	a := actionSetup(t)
	c := mockcourier.New()
	m := httptest.NewServer(c)
	t.Cleanup(m.Close)
	return &caEnv{actEnv: a, admin: a.token(adminUser, tA, "tenant_admin"), courier: c, mock: m}
}

func (c *caEnv) courierAction(extra map[string]any) map[string]any {
	a := map[string]any{
		"name": "courier_status", "label": "Courier shipment status", "kind": "read", "method": "GET",
		"description": "Status of a shipment by tracking number",
		"url":         c.mock.URL + "/v1/shipments/{{input.tracking_number}}",
		"auth":        map[string]any{"type": "bearer"},
		"input_fields": []any{map[string]any{"name": "tracking_number", "type": "string", "required": true,
			"pattern": "[A-Za-z0-9-]{6,40}"}},
		"output_fields": []any{
			map[string]any{"name": "status", "path": "$.shipment.status"},
			map[string]any{"name": "eta", "path": "$.shipment.eta"},
			map[string]any{"name": "last_city", "path": "shipment.last_scan.city"},
		},
		"secrets": map[string]any{"token": mockcourier.DefaultToken},
	}
	for k, v := range extra {
		a[k] = v
	}
	return a
}

func (c *caEnv) allowLoopback() {
	c.t.Helper()
	if s, _, raw := c.do("POST", base(tA)+"/egress_allow", c.admin, map[string]any{"cidr": "127.0.0.1", "note": "mock courier"}); s != 201 {
		c.t.Fatalf("allow: %d %s", s, raw)
	}
}

func TestCustomActionBuiltAndRunByAI(t *testing.T) {
	c := caSetup(t)
	s, m, raw := c.do("POST", base(tA)+"/custom_actions", c.admin, c.courierAction(nil))
	if s != 201 {
		t.Fatalf("create: %d %s", s, raw)
	}
	if strings.Contains(raw, mockcourier.DefaultToken) || m["secrets_set"].([]any)[0] != "token" || len(m["secrets_missing"].([]any)) != 0 {
		t.Fatalf("credentials leaked or not recorded: %s", raw)
	}
	id := m["id"].(string)
	if m["tool"] != "custom_action_read" || m["enabled"] != true || m["version"].(float64) != 1 {
		t.Errorf("created: %v", m)
	}

	// Internal address, not on the list: refused after DNS, on the address dialled.
	s, m, raw = c.do("POST", base(tA)+"/custom_actions/"+id+"/test", c.admin, map[string]any{"input": map[string]any{"tracking_number": "ZC100001"}, "send": true})
	if s != 200 || m["ok"] != false || !strings.Contains(raw, "not on this company's allowed list") {
		t.Fatalf("unlisted loopback: %d %s", s, raw)
	}
	if c.courier == nil {
		t.Fatal("no mock")
	}

	c.allowLoopback()
	// Dry test: the request it would send, credentials masked.
	s, m, raw = c.do("POST", base(tA)+"/custom_actions/"+id+"/test", c.admin, map[string]any{"input": map[string]any{"tracking_number": "ZC100001"}})
	if s != 200 || m["sent"] != false || strings.Contains(raw, mockcourier.DefaultToken) || !strings.Contains(raw, "Bearer •••") {
		t.Fatalf("dry test: %d %s", s, raw)
	}
	s, m, raw = c.do("POST", base(tA)+"/custom_actions/"+id+"/test", c.admin, map[string]any{"input": map[string]any{"tracking_number": "ZC100001"}, "send": true})
	if s != 200 || m["ok"] != true || m["fields"].(map[string]any)["status"] != "in_transit" || m["fields"].(map[string]any)["last_city"] != "Riyadh" {
		t.Fatalf("live test: %d %s", s, raw)
	}

	// The AI agent runs it by name; only mapped fields come back.
	res := c.read("custom_action_read", map[string]any{"action": "courier_status", "input": map[string]any{"tracking_number": "ZC100003"}})
	f := res["fields"].(map[string]any)
	if res["found"] != true || f["status"] != "delivered" || f["eta"] == nil || len(f) != 3 {
		t.Fatalf("AI read: %v", res)
	}
	if res := c.read("custom_action_read", map[string]any{"action": "courier_status", "input": map[string]any{"tracking_number": "ZC999999"}}); res["found"] != false {
		t.Errorf("unknown shipment: %v", res)
	}
	// Input checked against the action's own fields.
	s, m, _ = c.do("POST", base(tA)+"/tools/custom_action_read/invoke", c.runtime, map[string]any{"arguments": map[string]any{"action": "courier_status", "input": map[string]any{"tracking_number": "a b", "x": 1}}})
	if s != 422 || len(m["errors"].([]any)) != 2 {
		t.Errorf("bad input: %d %v", s, m)
	}
	// A read action is not runnable as a write, and unknown names are refused.
	s, m = c.call("custom_action_write", "tc-x", map[string]any{"action": "courier_status", "input": map[string]any{"tracking_number": "ZC100001"}})
	if s != 404 || m["code"] != "unknown_action" {
		t.Errorf("read as write: %d %v", s, m)
	}

	// Wrong credentials: classified as auth, the customer is offered a person.
	tok := "wrong"
	upd := c.courierAction(map[string]any{"version": 1, "secrets": map[string]any{"token": tok}})
	if s, _, raw := c.do("PATCH", base(tA)+"/custom_actions/"+id, c.admin, upd); s != 200 {
		t.Fatalf("update: %d %s", s, raw)
	}
	s, m, _ = c.do("POST", base(tA)+"/tools/custom_action_read/invoke", c.runtime, map[string]any{"arguments": map[string]any{"action": "courier_status", "input": map[string]any{"tracking_number": "ZC100001"}}})
	if s != 502 || m["code"] != "auth_failed" || m["offer_person"] != true || m["customer_message"] == nil {
		t.Errorf("auth failure: %d %v", s, m)
	}
	// Stale version: refused.
	if s, m, _ := c.do("PATCH", base(tA)+"/custom_actions/"+id, c.admin, c.courierAction(map[string]any{"version": 1})); s != 409 || m["code"] != "version_conflict" {
		t.Errorf("stale version: %d %v", s, m)
	}
	// Changes are audited without secrets.
	n := 0
	for _, r := range c.st.AuditRows(tA) {
		if strings.HasPrefix(r.Action, "integration.custom_action.") || strings.HasPrefix(r.Action, "integration.egress_allow.") {
			n++
			b, _ := json.Marshal(r.Detail)
			if strings.Contains(string(b), mockcourier.DefaultToken) {
				t.Errorf("secret in audit: %s", b)
			}
		}
	}
	if n != 3 {
		t.Errorf("config audit rows: %d", n)
	}
}

func TestCustomActionValidationAndGuards(t *testing.T) {
	c := caSetup(t)
	bad := []struct {
		name  string
		patch map[string]any
		field string
	}{
		{"input in host", map[string]any{"url": "https://{{input.tracking_number}}.example.com/x"}, "url"},
		{"secret in path", map[string]any{"url": c.mock.URL + "/v1/{{secret.token}}"}, "url"},
		{"undefined input", map[string]any{"url": c.mock.URL + "/v1/{{input.nope}}"}, "url"},
		{"credentials in URL", map[string]any{"url": "https://user:pw@example.com/x"}, "url"},
		{"bad path", map[string]any{"output_fields": []any{map[string]any{"name": "x", "path": "a..b;c"}}}, "output_fields[0].path"},
		{"host header", map[string]any{"headers": map[string]any{"Host": "evil"}}, "headers"},
		{"read with PUT", map[string]any{"method": "PUT"}, "method"},
		{"queue on read", map[string]any{"queue_when_down": true}, "queue_when_down"},
	}
	for _, b := range bad {
		s, m, raw := c.do("POST", base(tA)+"/custom_actions", c.admin, c.courierAction(b.patch))
		if s != 422 || !strings.Contains(raw, `"field":"`+b.field+`"`) {
			t.Errorf("%s: %d %v", b.name, s, m)
		}
	}
	// Metadata addresses cannot be listed, and nothing wider than a /8.
	for _, cidr := range []string{"169.254.169.254", "169.254.0.0/16", "10.0.0.0/7"} {
		if s, _, _ := c.do("POST", base(tA)+"/egress_allow", c.admin, map[string]any{"cidr": cidr}); s != 422 {
			t.Errorf("allow %s: %d", cidr, s)
		}
	}
	// Supervisors and agents cannot manage actions; another company cannot see them.
	if s, _, _ := c.do("GET", base(tA)+"/custom_actions", c.token("u-sup", tA, "supervisor"), nil); s != 403 {
		t.Errorf("supervisor: %d", s)
	}
	if s, _, _ := c.do("POST", base(tA)+"/custom_actions", c.admin, c.courierAction(nil)); s != 201 {
		t.Fatal("create")
	}
	if s, m, _ := c.do("GET", base(tB)+"/custom_actions", c.token("u-b", tB, "tenant_admin"), nil); s != 200 || len(m["items"].([]any)) != 0 {
		t.Errorf("other company: %d %v", s, m)
	}
	// Templates are served for the wizard.
	if s, m, _ := c.do("GET", base(tA)+"/custom_actions/templates", c.admin, nil); s != 200 || len(m["items"].([]any)) != 3 {
		t.Errorf("templates: %d", s)
	}
}

func TestCustomWriteQueuedWhileDownAndSentOnce(t *testing.T) {
	c := caSetup(t)
	c.allowLoopback()
	act := map[string]any{
		"name": "payment_link", "label": "payment system", "kind": "write", "method": "POST",
		"url": c.mock.URL + "/v1/payment-links", "auth": map[string]any{"type": "header", "name": "X-Api-Key"},
		"body": map[string]any{"amount": "{{input.amount}}", "currency": "{{input.currency}}", "reference": "{{input.reference}}"},
		"input_fields": []any{
			map[string]any{"name": "amount", "type": "number", "required": true, "min": 1, "max": 5000},
			map[string]any{"name": "currency", "type": "enum", "required": true, "enum": []any{"SAR", "USD"}},
			map[string]any{"name": "reference", "type": "string"},
		},
		"output_fields":   []any{map[string]any{"name": "link_id", "path": "$.payment_link.id"}, map[string]any{"name": "url", "path": "$.payment_link.url"}},
		"queue_when_down": true, "secrets": map[string]any{"api_key": mockcourier.DefaultAPIKey},
	}
	if s, _, raw := c.do("POST", base(tA)+"/custom_actions", c.admin, act); s != 201 {
		t.Fatalf("create: %d %s", s, raw)
	}
	down := func(d bool) {
		body := `{"down":false}`
		if d {
			body = `{"down":true,"status":503}`
		}
		resp, err := http.Post(c.mock.URL+"/mock/outage", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
	}
	down(true)
	args := map[string]any{"action": "payment_link", "input": map[string]any{"amount": 120, "currency": "SAR", "reference": "INV-7"}}
	s, m := c.call("custom_action_write", "tc-pay", args)
	if s != 200 || m["queued"] != true {
		t.Fatalf("down: %d %v", s, m)
	}
	r := m["result"].(map[string]any)
	if r["offer_person"] != true || !strings.Contains(r["say"].(string), "saved") {
		t.Errorf("answer for the customer: %v", r)
	}
	// The runtime retries the same tool call: same answer, nothing new kept.
	if s, m := c.call("custom_action_write", "tc-pay", args); s != 200 || m["replayed"] != true || m["queued"] != true {
		t.Errorf("replay while queued: %d %v", s, m)
	}
	ctx := context.Background()
	c.s.DrainWriteQueue(ctx) // not due yet (15 s)
	ws, _ := c.st.ListWrites(ctx, tA, "", 10)
	if len(ws) != 1 || ws[0].Status != "queued" {
		t.Fatalf("queue: %v", ws)
	}
	down(false)
	forceDue(t, c, ws[0].ID)
	c.s.cb().reset("custom:" + mustCustomID(t, c, "payment_link"))
	c.s.DrainWriteQueue(ctx)
	w, _ := c.st.GetWrite(ctx, tA, ws[0].ID)
	if w.Status != "done" || len(w.ArgsCipher) != 0 {
		t.Fatalf("after recovery: %+v", w)
	}
	run, _ := c.st.GetActionRun(ctx, tA, w.RunID)
	if run.Status != "succeeded" {
		t.Errorf("run: %+v", run)
	}
	resp, _ := http.Get(c.mock.URL + "/mock/stats")
	var st map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&st)
	resp.Body.Close()
	if st["payment_links"].(float64) != 1 {
		t.Errorf("payment links created: %v", st)
	}
	var types []string
	for _, e := range c.bus.Sent() {
		if strings.HasPrefix(e.Type, "zc.integration.write.") {
			types = append(types, e.Type)
		}
	}
	if strings.Join(types, ",") != "zc.integration.write.queued,zc.integration.write.completed" {
		t.Errorf("events: %v", types)
	}
}

func mustCustomID(t *testing.T, c *caEnv, name string) string {
	d, err := c.st.CustomActionByName(context.Background(), tA, name)
	if err != nil {
		t.Fatal(err)
	}
	return d.ID
}
