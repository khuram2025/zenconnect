package itest

import (
	"testing"
)

// TestSupervisorScope: a supervisor limited to their own queues (migration 115, ADR 0035 s15) lists, opens,
// verifies and controls only recordings and live calls through the queues they supervise or with those queues'
// agents (and their own extension); the rest are not found. With the company rule "company" they see everything.
func TestSupervisorScope(t *testing.T) {
	e := setup(t)
	A, dom := e.a.id, e.a.domain
	ctx, db := e.ctx, e.admin

	// Sara (1005) supervises Sales, whose member is 1001. Support's agent is 1002. 1003 is in no queue.
	exts := map[string]int64{}
	for _, ext := range []string{"1001", "1002", "1003", "1005"} {
		var sub int64
		if err := db.QueryRow(ctx, `INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name)
		  VALUES ($1, $2, $3, repeat('0', 32), repeat('0', 32), 'User ' || $2) RETURNING id`, A, ext, dom).Scan(&sub); err != nil {
			t.Fatal(err)
		}
		exts[ext] = sub
	}
	var saraID, sales, support string
	if err := db.QueryRow(ctx, `INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id)
	    VALUES ($1, 'sara@' || $2, 'Sara', '$argon2id$fixture', ARRAY['supervisor'], $3) RETURNING id::text`, A, dom, exts["1005"]).Scan(&saraID); err != nil {
		t.Fatal(err)
	}
	for _, x := range []struct {
		name, num, sup string
		into           *string
	}{{"sales", "8000", "{1005}", &sales}, {"support", "8001", "{}", &support}} {
		if err := db.QueryRow(ctx, `INSERT INTO acd_queues (tenant_id, name, display_name, number, supervisor_extensions)
		    VALUES ($1, $2, $2, $3, $4) RETURNING id::text`, A, x.name, x.num, x.sup).Scan(x.into); err != nil {
			t.Fatal(err)
		}
	}
	for ext, q := range map[string]string{"1001": sales, "1002": support} {
		var agent string
		if err := db.QueryRow(ctx, `INSERT INTO acd_agents (tenant_id, sip_subscriber_id, display_name) VALUES ($1, $2, 'Agent ' || $3) RETURNING id::text`,
			A, exts[ext], ext).Scan(&agent); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(ctx, `INSERT INTO acd_queue_members (tenant_id, queue_id, agent_id, position) VALUES ($1, $2, $3, 1)`, A, q, agent); err != nil {
			t.Fatal(err)
		}
	}

	// Recordings: through Sales by 1002 (seen: the queue), direct by 1001 (seen: Sales' agent), through Support
	// by 1001 (seen: the agent), through Support by 1002 (not seen), internal 1003 -> 1005 (seen: Sara's own),
	// direct by 1003 (not seen).
	ids := map[string]string{}
	for _, r := range []struct {
		call, queue, agent string
		exts               []string
	}{
		{"rs-sales-1002", sales, "1002", []string{"1002"}}, {"rs-direct-1001", "", "1001", []string{"1001"}},
		{"rs-support-1001", support, "1001", []string{"1001"}}, {"rs-support-1002", support, "1002", []string{"1002"}},
		{"rs-internal-1003", "", "1003", []string{"1003", "1005"}}, {"rs-direct-1003", "", "1003", []string{"1003"}},
	} {
		var id string
		if err := db.QueryRow(ctx, `INSERT INTO rec_recordings (tenant_id, call_id, path, status, direction, queue_id, agent_extension, extensions)
		    VALUES ($1, $2, $3, 'ready', 'inbound', nullif($4, ''), $5, $6) RETURNING id::text`,
			A, r.call, dom+"/20261216/"+r.call+".wav", r.queue, r.agent, r.exts).Scan(&id); err != nil {
			t.Fatal(err)
		}
		ids[r.call] = id
	}

	sara := e.token(A, saraID, "1005", "supervisor")
	base := "/api/v1/tenants/" + A
	listed := func() map[string]bool {
		code, body := e.do("GET", base+"/recordings?limit=200", sara, nil)
		if code != 200 {
			t.Fatalf("list: %d %v", code, body)
		}
		got := map[string]bool{}
		for _, it := range body["items"].([]any) {
			got[it.(map[string]any)["call_id"].(string)] = true
		}
		return got
	}

	// The company rule is "company" (default): Sara sees all six.
	if got := listed(); len(got) != 6 {
		t.Fatalf("company rule: %v", got)
	}

	if _, err := db.Exec(ctx, `INSERT INTO access_policy (tenant_id, supervisors_see) VALUES ($1, 'own_queues')`, A); err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{"rs-sales-1002": true, "rs-direct-1001": true, "rs-support-1001": true, "rs-internal-1003": true}
	got := listed()
	if len(got) != len(want) {
		t.Fatalf("own queues: got %v, want %v", got, want)
	}
	for k := range want {
		if !got[k] {
			t.Fatalf("own queues: %s missing from %v", k, got)
		}
	}
	// Filters still narrow inside the scope; a filter for another queue finds nothing.
	if code, body := e.do("GET", base+"/recordings?queue_id="+support, sara, nil); code != 200 || len(body["items"].([]any)) != 1 {
		t.Fatalf("support filter: %d %v", code, body)
	}
	for call, seen := range map[string]bool{"rs-sales-1002": true, "rs-support-1002": false, "rs-direct-1003": false, "rs-internal-1003": true} {
		wantCode := 404
		if seen {
			wantCode = 200
		}
		if code, _ := e.do("GET", base+"/recordings/"+ids[call], sara, nil); code != wantCode {
			t.Fatalf("open %s: %d, want %d", call, code, wantCode)
		}
		if code, _ := e.do("GET", base+"/recordings/"+ids[call]+"/events", sara, nil); code != wantCode {
			t.Fatalf("events %s: %d, want %d", call, code, wantCode)
		}
	}
	if code, _ := e.do("POST", base+"/recordings/"+ids["rs-support-1002"]+"/verify", sara, nil); code != 404 {
		t.Fatalf("verify outside the scope: %d", code)
	}

	// Live calls: Sara may stop the recording of a Sales call, not of a Support call answered by 1002.
	salesCall, supportCall := uuid(), uuid()
	e.callEvent(A, "answered", map[string]any{"call_id": salesCall, "direction": "inbound", "answered_by_extension": nil, "extensions": []string{}})
	e.callEvent(A, "bridged", map[string]any{"call_id": salesCall, "queue_id": sales, "extension": "1002", "contact_id": "c1"})
	e.callEvent(A, "answered", map[string]any{"call_id": supportCall, "direction": "inbound", "answered_by_extension": nil, "extensions": []string{}})
	e.callEvent(A, "bridged", map[string]any{"call_id": supportCall, "queue_id": support, "extension": "1002", "contact_id": "c2"})
	e.waitEvent("started", salesCall)
	e.waitEvent("started", supportCall)
	if code, body := e.do("GET", base+"/calls/"+supportCall+"/recording", sara, nil); code != 404 {
		t.Fatalf("live state outside the scope: %d %v", code, body)
	}
	if code, _ := e.do("POST", base+"/calls/"+supportCall+"/recording", sara, map[string]any{"action": "stop"}); code != 404 {
		t.Fatalf("stop outside the scope: %d", code)
	}
	if code, body := e.do("GET", base+"/calls/"+salesCall+"/recording", sara, nil); code != 200 || body["controls"].(map[string]any)["stop"] != true {
		t.Fatalf("live state in the scope: %d %v", code, body)
	}
	if code, _ := e.do("POST", base+"/calls/"+salesCall+"/recording", sara, map[string]any{"action": "stop"}); code != 200 {
		t.Fatalf("stop in the scope: %d", code)
	}

	// An administrator is never limited; a token whose subject is not a person here is refused as before.
	adminTok := e.token(A, e.user(A, "tenant_admin"), "", "tenant_admin")
	if code, body := e.do("GET", base+"/recordings?limit=200", adminTok, nil); code != 200 || len(body["items"].([]any)) < 6 {
		t.Fatalf("admin list: %d %v", code, body)
	}
}
