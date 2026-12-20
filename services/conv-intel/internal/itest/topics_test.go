package itest

import (
	"context"
	"encoding/json"
	"net/url"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/testpg"
)

// TestTopicsAndSignals covers build plan P2-14 end to end on the real schema: topic counts against the
// previous period with signals, the managed list (merge, rename, opportunity, hide; tenant admins only;
// one level of merging), the hourly surge check (raised once per hour, published), the mood series, and
// company isolation.
func TestTopicsAndSignals(t *testing.T) {
	db := testpg.Start(t)
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	a := seedTenant(t, ctx, admin, "acme")
	b := seedTenant(t, ctx, admin, "beta")
	e := start(t, a.id, db.AppURL, t.TempDir())
	adminA := e.token(a.id, "admin-a", "tenant_admin")
	supA := e.token(a.id, "sup-a", "supervisor")
	supB := e.token(b.id, "sup-b", "supervisor")
	agentA := e.token(a.id, a.users["1001"], "agent")

	now := time.Now().UTC()
	// n conversations about topic, started `ago` before now (spread over 30 minutes), with a sentiment.
	seed := func(tid, topic string, n int, ago time.Duration, sent float64) {
		t.Helper()
		if _, err := admin.Exec(ctx, `
			WITH c AS (
			  INSERT INTO insight_conversations (tenant_id, call_id, status, started_at, ended_at, customer_sentiment, post_call_status)
			  SELECT $1, 'p214-' || gen_random_uuid(), 'ended', $3::timestamptz - (g * interval '17 seconds'),
			         $3::timestamptz - (g * interval '17 seconds') + interval '3 minutes', $5, 'done'
			    FROM generate_series(1, $4) g RETURNING tenant_id, id)
			INSERT INTO insight_call_insights (tenant_id, conversation_id, topics, method) SELECT tenant_id, id, ARRAY[$2], 'rules' FROM c`,
			tid, topic, now.Add(-ago), n, sent); err != nil {
			t.Fatal(err)
		}
	}
	day := 24 * time.Hour
	seed(a.id, "delivery delay", 30, 2*day, -0.5)
	seed(a.id, "delivery delay", 20, 9*day, -0.5)
	seed(a.id, "Late Delivery", 10, 3*day, -0.4)
	seed(a.id, "app login problem", 10, 1*day, 0)
	seed(a.id, "app login problem", 15, 5*time.Minute, -0.3) // a surge in the last hour
	seed(a.id, "app login problem", 2, 10*day, 0)
	seed(a.id, "invoice copy", 10, 4*day, 0.6)
	seed(a.id, "invoice copy", 20, 11*day, 0.6)
	seed(a.id, "older history", 3, 20*day, 0) // the company has data from before the previous period
	seed(a.id, "plan upgrade", 12, 2*day, 0.8)
	seed(a.id, "test call", 40, 2*day, 0)
	seed(b.id, "beta only topic", 30, 2*day, 0)

	q := "?from=" + url.QueryEscape(now.Add(-7*day).Format(time.RFC3339)) + "&to=" + url.QueryEscape(now.Add(time.Minute).Format(time.RFC3339))
	topics := func(tok string) (int, map[string]map[string]any, map[string]any) {
		code, body := e.do("GET", "/api/v1/tenants/"+a.id+"/insights/topics"+q, tok, nil)
		rows := map[string]map[string]any{}
		if items, ok := body["items"].([]any); ok {
			for _, it := range items {
				r := it.(map[string]any)
				rows[r["key"].(string)] = r
			}
		}
		return code, rows, body
	}

	t.Run("counts against the previous period, with signals", func(t *testing.T) {
		code, rows, body := topics(supA)
		if code != 200 {
			t.Fatalf("topics %d %v", code, body)
		}
		if body["previous_complete"] != true {
			t.Errorf("previous_complete = %v, want true", body["previous_complete"])
		}
		if body["conversations"].(float64) != 30+10+25+10+12+40 {
			t.Errorf("conversations = %v", body["conversations"])
		}
		check := func(key string, count, prev float64, signal string) {
			r := rows[key]
			if r == nil || r["count"].(float64) != count || r["previous"].(float64) != prev || r["signal"] != signal {
				t.Errorf("%s = %v, want count %v previous %v signal %s", key, r, count, prev, signal)
			}
		}
		check("delivery delay", 30, 20, "rising")
		check("late delivery", 10, 0, "steady")
		check("app login problem", 25, 2, "new_spike")
		check("invoice copy", 10, 20, "falling")
		if rows["late delivery"]["label"] != "Late Delivery" || rows["delivery delay"]["label"] != "Delivery delay" {
			t.Errorf("labels: %v / %v", rows["late delivery"]["label"], rows["delivery delay"]["label"])
		}
		if _, ok := rows["beta only topic"]; ok {
			t.Error("another company's topic is visible")
		}
		if code, _ := e.do("GET", "/api/v1/tenants/"+a.id+"/insights/topics"+q, agentA, nil); code != 403 {
			t.Errorf("agent reads topics: %d", code)
		}
		if code, _ := e.do("GET", "/api/v1/tenants/"+a.id+"/insights/topics"+q, supB, nil); code != 403 {
			t.Errorf("other company's supervisor: %d", code)
		}
		// beta's data starts inside the current period: no trend against an empty previous period.
		code, body = e.do("GET", "/api/v1/tenants/"+b.id+"/insights/topics"+q, supB, nil)
		items, _ := body["items"].([]any)
		if code != 200 || body["previous_complete"] != false || len(items) != 1 {
			t.Fatalf("beta topics %d %v", code, body)
		}
		if r := items[0].(map[string]any); r["signal"] != "steady" || r["change_pct"] != nil {
			t.Errorf("beta topic without history = %v, want steady with no change", r)
		}
	})

	t.Run("managed list: merge, rename, opportunity, hide", func(t *testing.T) {
		put := func(tok, key string, body map[string]any) (int, map[string]any) {
			return e.do("PUT", "/api/v1/tenants/"+a.id+"/insights/managed-topics/"+url.PathEscape(key), tok, body)
		}
		if code, _ := put(supA, "late delivery", map[string]any{"merged_into": "delivery delay"}); code != 403 {
			t.Errorf("supervisor changes topics: %d", code)
		}
		if code, b := put(adminA, "late delivery", map[string]any{"merged_into": "Delivery  Delay"}); code != 200 || b["merged_into"] != "delivery delay" {
			t.Fatalf("merge %d %v", code, b)
		}
		if code, b := put(adminA, "delivery delay", map[string]any{"merged_into": "invoice copy"}); code != 409 {
			t.Errorf("a merge target merged elsewhere: %d %v", code, b)
		}
		if code, b := put(adminA, "invoice copy", map[string]any{"merged_into": "late delivery"}); code != 409 {
			t.Errorf("a merge into a merged topic: %d %v", code, b)
		}
		if code, _ := put(adminA, "Delivery Delay", map[string]any{"display_name": "x"}); code != 400 {
			t.Errorf("unfolded key accepted: %d", code)
		}
		put(adminA, "delivery delay", map[string]any{"display_name": "Late or missed delivery"})
		put(adminA, "plan upgrade", map[string]any{"kind": "opportunity"})
		put(adminA, "test call", map[string]any{"hidden": true})
		// A later change keeps the fields it leaves out.
		if code, b := put(adminA, "delivery delay", map[string]any{"kind": "normal"}); code != 200 || b["display_name"] != "Late or missed delivery" {
			t.Errorf("partial change lost the name: %d %v", code, b)
		}
		_, rows, body := topics(supA)
		d := rows["delivery delay"]
		if d == nil || d["count"].(float64) != 40 || d["previous"].(float64) != 20 || d["label"] != "Late or missed delivery" {
			t.Errorf("merged row = %v", d)
		}
		if _, ok := rows["late delivery"]; ok {
			t.Error("merged topic still listed on its own")
		}
		if rows["plan upgrade"]["signal"] != "opportunity" {
			t.Errorf("opportunity = %v", rows["plan upgrade"])
		}
		if _, ok := rows["test call"]; ok || len(body["hidden"].([]any)) != 1 {
			t.Errorf("hidden topic listed: %v", body["hidden"])
		}
		code, list := e.do("GET", "/api/v1/tenants/"+a.id+"/insights/managed-topics", supA, nil)
		if code != 200 || len(list["items"].([]any)) != 4 {
			t.Errorf("managed list %d %v", code, list)
		}
		// Putting the target back as found also un-merges what was merged into it.
		if code, _ := e.do("DELETE", "/api/v1/tenants/"+a.id+"/insights/managed-topics/"+url.PathEscape("delivery delay"), adminA, nil); code != 204 {
			t.Errorf("delete %d", code)
		}
		_, rows, _ = topics(supA)
		if rows["late delivery"] == nil || rows["delivery delay"]["count"].(float64) != 30 {
			t.Errorf("after delete: %v / %v", rows["late delivery"], rows["delivery delay"])
		}
		var other int
		if err := admin.QueryRow(ctx, `SELECT count(*) FROM insight_topics WHERE tenant_id = $1`, b.id).Scan(&other); err != nil || other != 0 {
			t.Errorf("rows in the other company: %d %v", other, err)
		}
	})

	t.Run("hourly surge raised once and published", func(t *testing.T) {
		drain := func() {
			for {
				select {
				case <-e.events:
				default:
					return
				}
			}
		}
		drain()
		raised, err := e.eng.SurgeCheck(ctx, a.id, time.Now())
		if err != nil || len(raised) != 1 || raised[0].Topic != "app login problem" || raised[0].Signal != "new_spike" || raised[0].WindowCount != 15 {
			t.Fatalf("surge check: %v %+v", err, raised)
		}
		again, err := e.eng.SurgeCheck(ctx, a.id, time.Now())
		if err != nil || len(again) != 0 {
			t.Errorf("raised twice in the hour: %v %+v", err, again)
		}
		deadline := time.After(5 * time.Second)
		for got := false; !got; {
			select {
			case m := <-e.events:
				if m.Subject != "zc."+a.id+".insight.topic_signal" {
					continue
				}
				var env struct{ Data map[string]any }
				_ = json.Unmarshal(m.Data, &env)
				if env.Data["topic"] != "app login problem" || env.Data["signal"] != "new_spike" || env.Data["window_count"].(float64) != 15 {
					t.Errorf("event data %v", env.Data)
				}
				got = true
			case <-deadline:
				t.Fatal("no topic_signal event")
			}
		}
		if b, _ := e.eng.SurgeCheck(ctx, b.id, time.Now()); len(b) != 0 {
			t.Errorf("surge in a quiet company: %+v", b)
		}
		code, list := e.do("GET", "/api/v1/tenants/"+a.id+"/insights/topic-signals"+q, supA, nil)
		if code != 200 || len(list["items"].([]any)) != 1 {
			t.Errorf("signals %d %v", code, list)
		}
		_, rows, _ := topics(supA)
		if rows["app login problem"]["surge_at"] == nil {
			t.Errorf("topic row has no surge time: %v", rows["app login problem"])
		}
	})

	t.Run("mood per day", func(t *testing.T) {
		code, body := e.do("GET", "/api/v1/tenants/"+a.id+"/insights/mood"+q+"&time_zone=Asia/Dubai", supA, nil)
		if code != 200 {
			t.Fatalf("mood %d %v", code, body)
		}
		days := body["days"].([]any)
		var convs, pos, neg float64
		for _, d := range days {
			m := d.(map[string]any)
			convs += m["conversations"].(float64)
			if p, ok := m["positive_pct"].(float64); ok {
				pos += p * m["with_mood"].(float64) / 100
			}
			if n, ok := m["negative_pct"].(float64); ok {
				neg += n * m["with_mood"].(float64) / 100
			}
		}
		if convs != 127 || int(pos+0.5) != 22 || int(neg+0.5) != 55 {
			t.Errorf("mood totals: %v conversations, %.1f positive, %.1f negative (%v)", convs, pos, neg, days)
		}
		if code, _ := e.do("GET", "/api/v1/tenants/"+a.id+"/insights/mood"+q+"&time_zone=Mars/Base", supA, nil); code != 400 {
			t.Errorf("bad time zone: %d", code)
		}
	})
}
