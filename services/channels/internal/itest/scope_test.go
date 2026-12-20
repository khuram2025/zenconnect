package itest

import (
	"sort"
	"strings"
	"testing"
)

// TestSupervisorScope: a supervisor limited to their own queues (migration 115, ADR 0035 s16) lists, opens, counts
// and acts on only conversations through the queues they supervise or handled (or offered) to their agents; the
// live inbox stream gives them refresh hints only; company-wide lists (surveys, reminders) and customer merges
// refuse them. With the company rule "company" they see everything; administrators are never limited.
func TestSupervisorScope(t *testing.T) {
	e := newEnv(t)
	const (
		sales   = "5a1e5000-0000-4000-8000-000000000001"
		support = "5a1e5000-0000-4000-8000-000000000002"
		acct    = "5a1e5000-0000-4000-8000-0000000000a1"
		ann     = "5a1e5000-0000-4000-8000-0000000000b1" // 1001, Sales agent
		ben     = "5a1e5000-0000-4000-8000-0000000000b2" // 1002, Support agent
		sara    = "5a1e5000-0000-4000-8000-0000000000b5" // 1005, supervises Sales
		boss    = "5a1e5000-0000-4000-8000-0000000000b9"
	)
	e.admin(`
	  WITH s AS (INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name)
	             SELECT $1, x, 'acme.local', repeat('0', 32), repeat('0', 32), 'User ' || x FROM unnest(ARRAY['1001', '1002', '1005']) x
	             RETURNING id, username)
	  INSERT INTO web_users (id, tenant_id, email, display_name, password_hash, roles, sip_subscriber_id)
	  SELECT CASE s.username WHEN '1001' THEN $2::uuid WHEN '1002' THEN $3::uuid ELSE $4::uuid END, $1, s.username || '@acme.local',
	         'User ' || s.username, '$argon2id$fixture', CASE s.username WHEN '1005' THEN ARRAY['supervisor'] ELSE ARRAY['agent'] END, s.id
	    FROM s`, tA, ann, ben, sara)
	e.admin(`INSERT INTO web_users (id, tenant_id, email, display_name, password_hash, roles) VALUES ($2, $1, 'boss@acme.local', 'Boss', '$argon2id$fixture', ARRAY['tenant_admin', 'supervisor'])`, tA, boss)
	e.admin(`INSERT INTO acd_queues (id, tenant_id, name, display_name, number, supervisor_extensions) VALUES
	    ($2, $1, 'sales', 'Sales', '8000', '{1005}'), ($3, $1, 'support', 'Support', '8001', '{}')`, tA, sales, support)
	e.admin(`WITH a AS (INSERT INTO acd_agents (tenant_id, sip_subscriber_id, user_id, display_name)
	           SELECT $1, s.id, u.id, s.username FROM sip_subscribers s JOIN web_users u ON u.sip_subscriber_id = s.id
	            WHERE s.tenant_id = $1 AND s.username IN ('1001', '1002') RETURNING id, display_name)
	         INSERT INTO acd_queue_members (tenant_id, queue_id, agent_id, position)
	         SELECT $1, CASE a.display_name WHEN '1001' THEN $2::uuid ELSE $3::uuid END, a.id, 1 FROM a`, tA, sales, support)
	e.admin(`INSERT INTO chn_accounts (id, tenant_id, kind, name, public_key) VALUES ($2, $1, 'chat', 'Scope chat', 'scopechatkey00000001')`, tA, acct)
	// Conversations: assigned to Ann (seen: Sales' agent), queued in Sales (seen), assigned to Ben in Support
	// (not seen), offered to Ann through Support (seen: Sales' agent), in the bot with no queue (not seen).
	convs := map[string]string{}
	for _, c := range []struct{ name, status, queue, user, offer string }{
		{"ann", "assigned", "", ann, ""}, {"sales", "queued", sales, "", ""}, {"ben", "assigned", support, ben, ""},
		{"offer", "offered", support, "", ann}, {"bot", "bot", "", "", ""},
	} {
		id := "5a1e5000-0000-4000-8000-0000000001" + map[string]string{"ann": "01", "sales": "02", "ben": "03", "offer": "04", "bot": "05"}[c.name]
		e.admin(`WITH cu AS (INSERT INTO chn_customers (tenant_id, display_name) VALUES ($1, $2) RETURNING id)
		  INSERT INTO chn_conversations (id, tenant_id, account_id, channel, customer_id, status, queue_id, user_id, offer_user_id, offer_expires_at, last_message_at)
		  SELECT $3, $1, $4, 'chat', cu.id, $5, nullif($6, '')::uuid, nullif($7, '')::uuid, nullif($8, '')::uuid,
		         CASE WHEN $5 = 'offered' THEN now() + interval '1 minute' END, now() FROM cu`,
			tA, "Customer "+c.name, id, acct, c.status, c.queue, c.user, c.offer)
		convs[c.name] = id
	}
	base := "/api/v1/tenants/" + tA
	saraTok := e.token(tA, sara, "supervisor")
	names := func(path string) string {
		var out struct {
			Items []map[string]any `json:"items"`
		}
		e.must(e.call("GET", base+path, saraTok, nil), 200).json(t, &out)
		var got []string
		for _, it := range out.Items {
			id, _ := it["id"].(string)
			if id == "" {
				if c, ok := it["conversation"].(map[string]any); ok {
					id, _ = c["id"].(string)
				}
			}
			for n, v := range convs {
				if v == id {
					got = append(got, n)
				}
			}
		}
		sort.Strings(got)
		return strings.Join(got, ",")
	}

	if got := names("/conversations?limit=50"); got != "ann,ben,bot,offer,sales" {
		t.Fatalf("company rule: %s", got)
	}
	e.admin(`INSERT INTO access_policy (tenant_id, supervisors_see) VALUES ($1, 'own_queues')`, tA)

	if got := names("/conversations?limit=50"); got != "ann,offer,sales" {
		t.Fatalf("own queues, conversations: %s", got)
	}
	if got := names("/inbox?view=all&limit=50"); got != "ann,offer,sales" {
		t.Fatalf("own queues, inbox: %s", got)
	}
	var st map[string]any
	e.must(e.call("GET", base+"/inbox/stats", saraTok, nil), 200).json(t, &st)
	if st["open"] != 3.0 {
		t.Fatalf("own queues, stats: %v", st)
	}
	e.must(e.call("GET", base+"/conversations/"+convs["sales"], saraTok, nil), 200)
	e.must(e.call("GET", base+"/conversations/"+convs["ben"], saraTok, nil), 404)
	e.must(e.call("GET", base+"/conversations/"+convs["ben"]+"/messages", saraTok, nil), 404)
	if r := e.call("POST", base+"/conversations/"+convs["ben"]+"/close", saraTok, map[string]any{}); r.Status != 403 && r.Status != 404 {
		t.Fatalf("close outside the scope: %d %s", r.Status, r.Body)
	}
	if r := e.call("POST", base+"/conversations/"+convs["bot"]+"/takeover", saraTok, nil); r.Status != 403 && r.Status != 404 {
		t.Fatalf("take over outside the scope: %d %s", r.Status, r.Body)
	}
	for _, p := range []string{"/surveys", "/reminders"} {
		e.must(e.call("GET", base+p, saraTok, nil), 403)
	}
	// Inside the scope a supervisor acts as before: close Ann's conversation.
	e.must(e.call("POST", base+"/conversations/"+convs["ann"]+"/close", saraTok, map[string]any{}), 200)

	// An administrator who is also a supervisor is never limited.
	var all struct {
		Items []any `json:"items"`
	}
	e.must(e.call("GET", base+"/conversations?limit=50", e.token(tA, boss, "tenant_admin", "supervisor"), nil), 200).json(t, &all)
	if len(all.Items) != 5 {
		t.Fatalf("administrator: %d", len(all.Items))
	}
}
