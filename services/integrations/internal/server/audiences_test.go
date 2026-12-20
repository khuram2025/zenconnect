package server

import (
	"testing"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/sandbox"
)

// P4-10: campaign audiences through the API: lists per connection, members with a limit, roles, tenants.
func TestAudiencesAPI(t *testing.T) {
	e := setup(t)
	sandbox.Register(e.s.Engine.Registry())
	admin, sup, agent := e.token("u-admin", tA, "tenant_admin"), e.token("u-sup", tA, "supervisor"), e.token("u-ag", tA, "agent")
	s, m, raw := e.do("POST", base(tA)+"/connections", admin, map[string]any{"connector": "sandbox", "name": "Billing sandbox",
		"config": map[string]any{"audience_size": 80}})
	if s != 201 {
		t.Fatalf("create: %d %s", s, raw)
	}
	cid := m["id"].(string)
	// A connection without lists (webhook) is not offered.
	if s, _, raw := e.do("POST", base(tA)+"/connections", admin, map[string]any{"connector": "webhook", "name": "hook",
		"config": map[string]any{"url": e.hook.URL}, "secrets": map[string]any{"signing_secret": "test-signing-secret-0123456789"}}); s != 201 {
		t.Fatalf("webhook: %d %s", s, raw)
	}

	s, m, raw = e.do("GET", base(tA)+"/audiences", sup, nil)
	if s != 200 {
		t.Fatalf("list: %d %s", s, raw)
	}
	items := m["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("systems %s", raw)
	}
	sys := items[0].(map[string]any)
	if sys["connection_id"] != cid || sys["status"] != "ok" || len(sys["audiences"].([]any)) != 4 {
		t.Fatalf("system %v", sys)
	}
	if s, _, _ := e.do("GET", base(tA)+"/audiences", agent, nil); s != 403 {
		t.Fatalf("agent: %d", s)
	}

	s, m, raw = e.do("GET", base(tA)+"/audiences/"+cid+"/overdue_invoices/members?limit=25", admin, nil)
	if s != 200 || m["total"].(float64) != 80 || len(m["items"].([]any)) != 25 || m["truncated"] != true ||
		m["name"] != "Invoices overdue 30 days" || m["system"] != "Billing sandbox" {
		t.Fatalf("members: %d %s", s, raw)
	}
	first := m["items"].([]any)[0].(map[string]any)
	if first["phone"] == "" || first["fields"].(map[string]any)["Invoice"] == nil {
		t.Fatalf("member %v", first)
	}
	if s, m, _ = e.do("GET", base(tA)+"/audiences/"+cid+"/overdue_invoices/members", sup, nil); s != 200 || m["truncated"] != false {
		t.Fatalf("all members: %d %v", s, m["truncated"])
	}
	for path, want := range map[string]int{
		"/audiences/" + cid + "/nope/members":                                      404,
		"/audiences/00000000-0000-4000-8000-000000000000/overdue_invoices/members": 404,
		"/audiences/" + cid + "/overdue_invoices/members?limit=0":                  400,
		"/audiences/" + cid + "/overdue_invoices/members?limit=50001":              400,
	} {
		if s, _, raw := e.do("GET", base(tA)+path, admin, nil); s != want {
			t.Fatalf("%s: %d %s", path, s, raw)
		}
	}
	// Another company sees none of it.
	if s, m, _ := e.do("GET", base(tB)+"/audiences", e.token("u-b", tB, "tenant_admin"), nil); s != 200 || len(m["items"].([]any)) != 0 {
		t.Fatalf("tenant B: %d %v", s, m)
	}
	if s, _, _ := e.do("GET", base(tB)+"/audiences/"+cid+"/overdue_invoices/members", e.token("u-b", tB, "tenant_admin"), nil); s != 404 {
		t.Fatalf("tenant B members: %d", s)
	}
	// A switched-off connection offers nothing.
	if s, _, raw := e.do("PATCH", base(tA)+"/connections/"+cid, admin, map[string]any{"enabled": false}); s != 200 {
		t.Fatalf("disable: %d %s", s, raw)
	}
	if _, m, _ := e.do("GET", base(tA)+"/audiences", sup, nil); len(m["items"].([]any)) != 0 {
		t.Fatalf("disabled connection listed: %v", m)
	}
}
