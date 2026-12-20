package itest

// Supervisors limited to their own queues (migration 115, ADR 0035 s11): with the company's rule set to
// own_queues, a supervisor who is not an administrator sees only conversations through their queues or
// handled by their agents' extensions; company-wide figures (insights, coverage, calibration) refuse them.

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/testpg"
)

func TestSupervisorScope(t *testing.T) {
	db := testpg.Start(t)
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	a := seedTenant(t, ctx, admin, "acme")
	e := start(t, a.id, db.AppURL, t.TempDir())

	// Sara (extension 1005) supervises Sales, whose member is 1001. Support has no supervisor.
	var saraID, sales, support string
	if err := admin.QueryRow(ctx, `WITH s AS (INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name)
	    VALUES ($1, '1005', $2, repeat('0', 32), repeat('0', 32), 'Sara') RETURNING id)
	  INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id)
	    SELECT $1, 'sara@' || $2, 'Sara', '$argon2id$dummy', ARRAY['supervisor'], id FROM s RETURNING id::text`, a.id, a.domain).Scan(&saraID); err != nil {
		t.Fatal(err)
	}
	if err := admin.QueryRow(ctx, `INSERT INTO acd_queues (tenant_id, name, display_name, number, supervisor_extensions)
	    VALUES ($1, 'sales', 'Sales', '8000', '{1005}') RETURNING id::text`, a.id).Scan(&sales); err != nil {
		t.Fatal(err)
	}
	if err := admin.QueryRow(ctx, `INSERT INTO acd_queues (tenant_id, name, display_name, number)
	    VALUES ($1, 'support', 'Support', '8001') RETURNING id::text`, a.id).Scan(&support); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `INSERT INTO acd_queue_members (tenant_id, queue_id, agent_id, position)
	    SELECT $1, $2, a.id, 1 FROM acd_agents a JOIN sip_subscribers s ON s.id = a.sip_subscriber_id
	     WHERE a.tenant_id = $1 AND s.username = '1001'`, a.id, sales); err != nil {
		t.Fatal(err)
	}

	feeder := e.token(a.id, "service:pbx", "tenant_admin")
	sara := e.token(a.id, saraID, "supervisor")
	adminTok := e.token(a.id, "0b0c0d0e-0000-4000-8000-0000000000bb", "tenant_admin")
	base := "/api/v1/tenants/" + a.id

	// sales-1002 through Sales (seen), direct-1001 by Sales' agent (seen), support-1001 by Sales' agent
	// through Support (seen), support-1002 (not seen).
	for _, c := range []struct{ id, ext, queue string }{
		{"sc-sales-1002", "1002", sales}, {"sc-direct-1001", "1001", ""}, {"sc-support-1001", "1001", support}, {"sc-support-1002", "1002", support},
	} {
		conv := map[string]any{"channel": "voice", "agent_extension": c.ext}
		if c.queue != "" {
			conv["queue_id"] = c.queue
		}
		if code, out := e.do("POST", base+"/conversations/"+c.id+"/segments", feeder, map[string]any{"speaker": "customer",
			"text": "I would like to ask about my scope order", "lang": "en", "start_ms": 0, "end_ms": 2000, "conversation": conv}); code != 201 {
			t.Fatalf("seed %s: %d %v", c.id, code, out)
		}
	}
	list := func(tok, qs string) string {
		t.Helper()
		code, out := e.do("GET", base+"/conversations?limit=50"+qs, tok, nil)
		if code != 200 {
			t.Fatalf("list: %d %v", code, out)
		}
		var ids []string
		for _, it := range out["items"].([]any) {
			ids = append(ids, it.(map[string]any)["call_id"].(string))
		}
		sort.Strings(ids)
		return strings.Join(ids, ",")
	}
	search := func(tok string) int {
		t.Helper()
		code, out := e.do("GET", base+"/transcripts/search?q=scope+order", tok, nil)
		if code != 200 {
			t.Fatalf("search: %d %v", code, out)
		}
		return len(out["items"].([]any))
	}
	all := "sc-direct-1001,sc-sales-1002,sc-support-1001,sc-support-1002"

	// The company rule (default): the whole company.
	if got := list(sara, ""); got != all {
		t.Fatalf("company rule: %s", got)
	}
	if code, _ := e.do("GET", base+"/insights/overview", sara, nil); code != 200 {
		t.Fatalf("company rule insights: %d", code)
	}

	// Limited.
	if _, err := admin.Exec(ctx, `INSERT INTO access_policy (tenant_id, supervisors_see) VALUES ($1, 'own_queues')`, a.id); err != nil {
		t.Fatal(err)
	}
	if got, want := list(sara, ""), "sc-direct-1001,sc-sales-1002,sc-support-1001"; got != want {
		t.Fatalf("limited list: %s, want %s", got, want)
	}
	if got := list(sara, "&agent_extension=1002"); got != "" {
		t.Fatalf("limited, another queue's agent: %q", got)
	}
	if got := list(sara, "&agent_extension=1001"); got != "sc-direct-1001,sc-support-1001" {
		t.Fatalf("limited, their agent: %q", got)
	}
	if got := list(adminTok, ""); got != all {
		t.Fatalf("admin: %s", got)
	}
	for id, want := range map[string]int{"sc-sales-1002": 200, "sc-support-1001": 200, "sc-support-1002": 404} {
		if code, _ := e.do("GET", base+"/conversations/"+id+"/transcript", sara, nil); code != want {
			t.Fatalf("transcript %s: %d, want %d", id, code, want)
		}
	}
	if n, m := search(sara), search(adminTok); n != 3 || m != 4 {
		t.Fatalf("search: limited %d admin %d", n, m)
	}
	for _, p := range []string{"/insights/overview", "/insights/topics", "/quality/coverage", "/quality/agreement", "/insights/managed-topics"} {
		code, out := e.do("GET", base+p, sara, nil)
		if code != 403 || !strings.Contains(fmt.Sprint(out), "limited to their own queues") {
			t.Fatalf("%s: %d %v", p, code, out)
		}
	}
	if code, _ := e.do("GET", base+"/insights/overview", adminTok, nil); code != 200 {
		t.Fatalf("admin insights: %d", code)
	}
	if code, _ := e.do("GET", base+"/scorecards", sara, nil); code != 200 {
		t.Fatalf("scorecards: %d", code)
	}
}
