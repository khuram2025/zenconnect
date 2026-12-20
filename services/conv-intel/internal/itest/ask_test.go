package itest

import (
	"context"
	"net/url"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/testpg"
)

// TestAskWhy covers the "why" half of Ask your contact center (build plan P2-16) on the real schema: a
// question about a topic gets that topic's numbers against the period before, the share of unhappy and
// resolved customers, the queue most of them reached, example conversations with the customer's own words,
// sources for every number, and a campaign suggestion when the topic is rising; a question about calls in
// general gets the top and rising reasons; the topic's conversations can be listed; agents and other
// companies are refused; a company without topics gets a clarifying answer.
func TestAskWhy(t *testing.T) {
	db := testpg.Start(t)
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	a := seedTenant(t, ctx, admin, "acme")
	b := seedTenant(t, ctx, admin, "beta")
	c := seedTenant(t, ctx, admin, "empty")
	e := start(t, a.id, db.AppURL, t.TempDir())
	supA := e.token(a.id, "sup-a", "supervisor")
	supB := e.token(b.id, "sup-b", "supervisor")
	supC := e.token(c.id, "sup-c", "supervisor")
	agentA := e.token(a.id, a.users["1001"], "agent")

	var queue string
	if err := admin.QueryRow(ctx, `INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1, 'deliveries', 'Deliveries', '8010') RETURNING id::text`, a.id).Scan(&queue); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	day := 24 * time.Hour
	// n conversations about topic, `ago` before now, with a customer mood, outcome, queue and a customer line.
	seed := func(tid, topic string, n int, ago time.Duration, sent float64, outcome, q, line string) {
		t.Helper()
		if _, err := admin.Exec(ctx, `
			WITH c AS (
			  INSERT INTO insight_conversations (tenant_id, call_id, status, started_at, ended_at, customer_sentiment, post_call_status,
			                                     queue_id, contact_id, language)
			  SELECT $1, 'p216-' || gen_random_uuid(), 'ended', $3::timestamptz - (g * interval '23 seconds'),
			         $3::timestamptz - (g * interval '23 seconds') + interval '3 minutes', $5, 'done', nullif($7, ''),
			         'cust-' || (g % 7), 'en'
			    FROM generate_series(1, $4) g RETURNING tenant_id, id),
			ins AS (INSERT INTO insight_call_insights (tenant_id, conversation_id, topics, method) SELECT tenant_id, id, ARRAY[$2], 'rules' FROM c),
			sm AS (INSERT INTO insight_summaries (tenant_id, conversation_id, summary, disposition, method)
			         SELECT tenant_id, id, 'Customer asked about ' || $2 || '.', $6, 'extractive' FROM c)
			INSERT INTO insight_segments (tenant_id, conversation_id, seq, speaker, text, start_ms, end_ms)
			SELECT tenant_id, id, 1, 'customer', $8, 1200, 4000 FROM c WHERE $8 <> ''`,
			tid, topic, now.Add(-ago), n, sent, outcome, q, line); err != nil {
			t.Fatal(err)
		}
	}
	seed(a.id, "delivery delay", 30, 2*day, -0.6, "resolved", queue, "My parcel is three days late again")
	seed(a.id, "delivery delay", 10, 3*day, 0.1, "callback", queue, "")
	seed(a.id, "delivery delay", 20, 40*day, -0.5, "resolved", queue, "") // the period before
	seed(a.id, "invoice copy", 15, 5*day, 0.5, "resolved", "", "")
	seed(a.id, "invoice copy", 30, 45*day, 0.5, "resolved", "", "")
	seed(a.id, "older history", 2, 70*day, 0, "resolved", "", "") // history from before the previous period
	seed(b.id, "beta only topic", 12, 2*day, 0, "resolved", "", "")

	// The customers behind acme's calls (P4-15): cust-0..cust-5 are customers, cust-6 was merged into cust-0,
	// cust-5 has no phone number. So the topic's 7 contacts are 6 customers, 5 of whom can be called.
	if _, err := admin.Exec(ctx, `
		WITH cu AS (
		  INSERT INTO chn_customers (tenant_id, display_name, language)
		  SELECT $1, 'cust-' || g, 'en' FROM generate_series(0, 6) g RETURNING id, display_name),
		ph AS (
		  INSERT INTO chn_customer_identities (tenant_id, customer_id, kind, value)
		  SELECT $1, id, 'phone', '+1555010' || substr(display_name, 6) FROM cu WHERE display_name NOT IN ('cust-5', 'cust-6'))
		INSERT INTO rpt_conversations (tenant_id, conversation_id, call_id, channel, customer_id, started_at)
		SELECT $1, gen_random_uuid(), c.call_id, 'voice', cu.id, c.started_at
		  FROM insight_conversations c JOIN cu ON cu.display_name = c.contact_id WHERE c.tenant_id = $1`, a.id); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `UPDATE chn_customers m SET merged_into = s.id FROM chn_customers s
		WHERE m.tenant_id = $1 AND s.tenant_id = $1 AND m.display_name = 'cust-6' AND s.display_name = 'cust-0'`, a.id); err != nil {
		t.Fatal(err)
	}

	ask := func(tok, tid, q string) (int, map[string]any) {
		return e.do("POST", "/api/v1/tenants/"+tid+"/ask/why", tok, map[string]any{"question": q, "time_zone": "UTC"})
	}

	t.Run("a topic: numbers, sources, examples and a next step", func(t *testing.T) {
		code, body := ask(supA, a.id, "Why are customers calling about late deliveries?")
		if code != 200 || body["status"] != "answered" || body["mode"] != "topic" {
			t.Fatalf("%d %v", code, body)
		}
		topic := body["topic"].(map[string]any)
		if topic["key"] != "delivery delay" || topic["count"].(float64) != 40 || topic["previous"].(float64) != 20 ||
			topic["change_pct"].(float64) != 100 || topic["signal"] != "new_spike" && topic["signal"] != "rising" {
			t.Errorf("topic %v", topic)
		}
		d := body["detail"].(map[string]any)
		if d["conversations"].(float64) != 40 || d["negative"].(float64) != 30 || d["resolved"].(float64) != 30 || d["customers"].(float64) != 7 {
			t.Errorf("detail %v", d)
		}
		if q := d["top_queue"].(map[string]any); q["name"] != "Deliveries" || q["conversations"].(float64) != 40 {
			t.Errorf("top queue %v", q)
		}
		ex := d["examples"].([]any)
		if len(ex) != 5 || ex[0].(map[string]any)["quote"] != "My parcel is three days late again" || ex[0].(map[string]any)["quote_ms"].(float64) != 1200 {
			t.Errorf("examples %v", ex)
		}
		// Every number names a source the answer lists.
		srcs := map[string]bool{}
		for _, s := range body["sources"].([]any) {
			srcs[s.(map[string]any)["id"].(string)] = true
		}
		for _, n := range body["numbers"].([]any) {
			if !srcs[n.(map[string]any)["source"].(string)] {
				t.Errorf("number without a listed source: %v", n)
			}
		}
		if !srcs["topics"] || !srcs["conversations"] {
			t.Errorf("sources %v", body["sources"])
		}
		step, _ := body["next_step"].(map[string]any)
		if step == nil || step["kind"] != "campaign" || step["audience"].(map[string]any)["customers"].(float64) != 5 {
			t.Errorf("next step %v", body["next_step"])
		}
		if n, _ := body["narrative"].(string); n == "" {
			t.Error("no narrative")
		}
	})

	t.Run("calls in general: top and rising reasons", func(t *testing.T) {
		code, body := ask(supA, a.id, "Why are customers calling more in the last 30 days?")
		if code != 200 || body["mode"] != "movers" {
			t.Fatalf("%d %v", code, body)
		}
		top := body["top"].([]any)
		if len(top) < 2 || top[0].(map[string]any)["key"] != "delivery delay" {
			t.Errorf("top %v", top)
		}
	})

	t.Run("the topic's conversations can be opened", func(t *testing.T) {
		q := "?from=" + url.QueryEscape(now.Add(-30*day).Format(time.RFC3339)) + "&to=" + url.QueryEscape(now.Format(time.RFC3339))
		code, body := e.do("GET", "/api/v1/tenants/"+a.id+"/insights/topics/"+url.PathEscape("delivery delay")+"/conversations"+q, supA, nil)
		if code != 200 {
			t.Fatalf("%d %v", code, body)
		}
		d := body["detail"].(map[string]any)
		if d["conversations"].(float64) != 40 || len(d["examples"].([]any)) != 40 {
			t.Errorf("list: %v conversations, %d listed", d["conversations"], len(d["examples"].([]any)))
		}
	})

	t.Run("the topic's campaign audience matches the answer", func(t *testing.T) {
		_, ans := ask(supA, a.id, "Why are customers calling about late deliveries?")
		aud := ans["next_step"].(map[string]any)["audience"].(map[string]any)
		q := "?from=" + url.QueryEscape(aud["from"].(string)) + "&to=" + url.QueryEscape(aud["to"].(string))
		path := "/api/v1/tenants/" + a.id + "/insights/topics/" + url.PathEscape(aud["topic"].(string)) + "/audience" + q
		code, body := e.do("GET", path, supA, nil)
		if code != 200 || body["customers"] != aud["customers"] || body["truncated"] != false {
			t.Fatalf("%d %v (answer said %v)", code, body, aud["customers"])
		}
		items := body["items"].([]any)
		phones := map[string]bool{}
		for _, it := range items {
			m := it.(map[string]any)
			phones[m["phone"].(string)] = true
			if m["name"] == "cust-5" || m["name"] == "cust-6" {
				t.Errorf("not callable or merged: %v", m)
			}
			if m["name"] == "cust-0" && m["conversations"].(float64) < 10 {
				t.Errorf("cust-0 should count cust-6's calls: %v", m)
			}
		}
		if len(items) != 5 || len(phones) != 5 || !phones["+15550100"] {
			t.Errorf("items %v", items)
		}
		if code, body := e.do("GET", path+"&limit=2", supA, nil); code != 200 || len(body["items"].([]any)) != 2 ||
			body["customers"].(float64) != 5 || body["truncated"] != true {
			t.Errorf("limit: %d %v", code, body)
		}
		if code, _ := e.do("GET", path+"&limit=0", supA, nil); code != 400 {
			t.Errorf("limit 0: %d", code)
		}
		if code, _ := e.do("GET", path, agentA, nil); code != 403 {
			t.Errorf("agent: %d", code)
		}
		bpath := "/api/v1/tenants/" + b.id + "/insights/topics/" + url.PathEscape(aud["topic"].(string)) + "/audience" + q
		if code, body := e.do("GET", bpath, supB, nil); code != 200 || body["customers"].(float64) != 0 || len(body["items"].([]any)) != 0 {
			t.Errorf("beta: %d %v", code, body)
		}
	})

	t.Run("access", func(t *testing.T) {
		if code, _ := ask(agentA, a.id, "Why are customers calling about late deliveries?"); code != 403 {
			t.Errorf("agent: %d", code)
		}
		if code, _ := ask(supB, a.id, "Why are customers calling about late deliveries?"); code != 403 {
			t.Errorf("other company's supervisor on acme: %d", code)
		}
		code, body := ask(supB, b.id, "Why are customers calling about late deliveries?")
		if code != 200 || body["mode"] != "movers" {
			t.Fatalf("beta: %d %v", code, body)
		}
		for _, r := range body["top"].([]any) {
			if r.(map[string]any)["key"] != "beta only topic" {
				t.Errorf("beta sees %v", r)
			}
		}
		if code, body := ask(supC, c.id, "Why are customers calling?"); code != 200 || body["status"] != "clarify" {
			t.Errorf("empty company: %d %v", code, body)
		}
		if code, _ := ask(supA, a.id, ""); code != 422 {
			t.Errorf("empty question: %d", code)
		}
	})
}
