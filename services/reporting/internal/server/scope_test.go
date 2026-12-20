package server_test

import (
	"context"
	"fmt"
	"strings"
	"testing"
)

// A supervisor limited to their own queues (migration 115): reports keep to their queues and agents, sources
// that cannot be limited refuse, entities and runs are cut down, and company-wide forecasts and schedules refuse.
// Administrators and the "company" rule see everything.
func TestSupervisorScope(t *testing.T) {
	e := setup(t)
	db, tid := e.f.DB, e.f.Tenant
	base := "/api/v1/tenants/" + tid + "/reporting"
	ctx := context.Background()
	const supID = "5c0b0000-0000-4000-8000-000000000001"
	var sub int64
	if err := db.Admin.QueryRow(ctx, `INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name)
	    VALUES ($1, '1005', 'acme.test', repeat('0', 32), repeat('0', 32), 'Sara') RETURNING id`, tid).Scan(&sub); err != nil {
		t.Fatal(err)
	}
	db.Exec(t, `INSERT INTO web_users (id, tenant_id, email, display_name, password_hash, roles, sip_subscriber_id)
	    VALUES ($1, $2, 'sara@acme.test', 'Sara', '$argon2id$v=19$m=65536,t=3,p=4$x$y', '{supervisor}', $3)`, supID, tid, sub)
	// Sara supervises Sales; Bilal (1002) answers it.
	db.Exec(t, `UPDATE acd_queues SET supervisor_extensions = '{1005}' WHERE tenant_id = $1 AND name = 'sales'`, tid)
	db.Exec(t, `INSERT INTO acd_queue_members (tenant_id, queue_id, agent_id, position) VALUES ($1, '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000002', 1)`, tid)

	sara := e.token(supID, tid, "supervisor")
	admin := e.token("5c0b0000-0000-4000-8000-0000000000ad", tid, "tenant_admin")
	byQueue := `{"metrics":["offered"],"dimensions":["queue"],"period":{"preset":"last_week"}}`
	queues := func(tok, spec string) map[string]float64 {
		t.Helper()
		out := map[string]float64{}
		for _, r := range e.want(e.do("POST", base+"/query", tok, spec), 200).json(t)["rows"].([]any) {
			m := r.(map[string]any)
			out[fmt.Sprint(m["queue"])] = m["offered"].(float64)
		}
		return out
	}

	// The company rule (default): the whole company.
	all := queues(admin, byQueue)
	if got := queues(sara, byQueue); fmt.Sprint(got) != fmt.Sprint(all) || len(all) != 2 {
		t.Fatalf("company rule: %v vs %v", got, all)
	}

	// Limited: every Sales contact, and of Support only those Bilal (an agent of Sales) answered.
	db.Exec(t, `INSERT INTO access_policy (tenant_id, supervisors_see) VALUES ($1, 'own_queues')`, tid)
	bilal := queues(admin, `{"metrics":["offered"],"dimensions":["queue"],"filters":[{"dimension":"agent","values":["1002"]}],"period":{"preset":"last_week"}}`)
	got := queues(sara, byQueue)
	if got["Sales"] != all["Sales"] || got["Support"] != bilal["Support"] || got["Support"] >= all["Support"] {
		t.Fatalf("limited: %v (all %v, Bilal %v)", got, all, bilal)
	}
	if fmt.Sprint(queues(admin, byQueue)) != fmt.Sprint(all) {
		t.Fatal("administrator limited too")
	}
	// Offers by agent: all of Bilal's (an agent of Sales), and of other agents only Sales contacts.
	offers := func(tok, filter string) map[string]float64 {
		t.Helper()
		out := map[string]float64{}
		spec := `{"metrics":["offers"],"dimensions":["agent"],"period":{"preset":"last_week"}` + filter + `}`
		for _, r := range e.want(e.do("POST", base+"/query", tok, spec), 200).json(t)["rows"].([]any) {
			m := r.(map[string]any)
			out[fmt.Sprint(m["agent"])] = m["offers"].(float64)
		}
		return out
	}
	mine, every, sales := offers(sara, ""), offers(admin, ""), offers(admin, `,"filters":[{"dimension":"queue","values":["sales"]}]`)
	if mine["Bilal"] != every["Bilal"] || mine["Alice"] != sales["Alice"] || mine["Alice"] >= every["Alice"] {
		t.Fatalf("offers by agent: %v (all %v, Sales %v)", mine, every, sales)
	}
	// A supervisor token for someone who is not a person of the company (a test or tool token) is not limited.
	stranger := e.token("5c0b0000-0000-4000-8000-00000000ffff", tid, "supervisor")
	if got := queues(stranger, byQueue); fmt.Sprint(got) != fmt.Sprint(all) {
		t.Fatalf("unknown person: %v vs %v", got, all)
	}
	// Calls: through Sales or answered by its agents.
	e.want(e.do("POST", base+"/query", sara, `{"metrics":["calls"],"period":{"preset":"last_week"}}`), 200)
	// Sources that cannot be limited refuse, with the reason.
	p := e.want(e.do("POST", base+"/query", sara, `{"metrics":["conversations"],"period":{"preset":"last_week"}}`), 422)
	if !strings.Contains(string(p.body), "limited to their own queues") {
		t.Fatalf("conversations: %s", p.body)
	}
	// Entities, forecast and schedules.
	ent := e.want(e.do("GET", base+"/entities", sara, nil), 200).json(t)
	if q, a := ent["queues"].([]any), ent["agents"].([]any); len(q) != 1 || len(a) != 1 || a[0].(map[string]any)["label"] != "Bilal" {
		t.Fatalf("entities: %v", ent)
	}
	e.want(e.do("GET", base+"/forecast/intraday", sara, nil), 403)
	e.want(e.do("GET", base+"/forecast/intraday?queue=support", sara, nil), 422) // as if it did not exist
	e.want(e.do("GET", base+"/forecast/intraday?queue=sales", sara, nil), 200)
	e.want(e.do("POST", base+"/schedules", sara, `{}`), 403)
	// Runs: only their own.
	e.want(e.do("POST", base+"/exports", admin, `{"report":{"standard":"queue_performance"},"period":{"preset":"last_week"},"format":"csv"}`), 201)
	runs := e.want(e.do("GET", base+"/runs", sara, nil), 200).json(t)["items"].([]any)
	if len(runs) != 0 {
		t.Fatalf("someone else's runs: %v", runs)
	}
	others := e.want(e.do("GET", base+"/runs", admin, nil), 200).json(t)["items"].([]any)
	e.want(e.do("GET", base+"/runs/"+others[0].(map[string]any)["id"].(string), sara, nil), 404)
	// Ask: the model is offered only their queues and agents, and the answer is limited like any query.
	e.gw.req = ""
	ans := e.want(e.do("POST", base+"/analytics/ask", sara, map[string]any{"question": "Tell me something interesting about the queues lately"},
		"X-AI-Gateway-Token", "svc-token"), 200).json(t)
	if e.gw.req == "" || !strings.Contains(e.gw.req, "Sales") || strings.Contains(e.gw.req, "Support") {
		t.Fatalf("the model was offered other queues: %.400s", e.gw.req)
	}
	if ans["status"] != "answered" {
		t.Fatalf("ask: %v", ans)
	}
	// The fake model asks for offered by queue over the last 7 days.
	bilal7 := queues(admin, `{"metrics":["offered"],"dimensions":["queue"],"filters":[{"dimension":"agent","values":["1002"]}],"period":{"preset":"last_7_days"}}`)
	for _, r := range ans["result"].(map[string]any)["rows"].([]any) {
		m := r.(map[string]any)
		if m["queue"] == "Support" && m["offered"].(float64) != bilal7["Support"] {
			t.Fatalf("ask answered with all of Support: %v (Bilal's %v)", m, bilal7["Support"])
		}
	}
}
