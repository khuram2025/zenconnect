package itest

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"io"
	"log/slog"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/acd/internal/engine"
	"github.com/khuram2025/zenconnect/services/acd/internal/predict"
	"github.com/khuram2025/zenconnect/services/acd/internal/runtime"
)

// TestPredictiveRouting covers ADR 0005 section 14 against real PostgreSQL (176): settings over REST,
// training from finished calls, a routed call with its decision row, the comparison report, and
// off again. Synthetic tenant, extensions and numbers only.
func TestPredictiveRouting(t *testing.T) {
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, need(t, "ACD_IT_ADMIN_URL"))
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	need(t, "ACD_IT_APP_URL")
	need(t, "ACD_IT_NATS_URL")
	sfx := make([]byte, 4)
	_, _ = rand.Read(sfx)
	tn := seedTenant(t, ctx, admin, "predictive-"+hex.EncodeToString(sfx))
	other := seedTenant(t, ctx, admin, "predictive-other-"+hex.EncodeToString(sfx))
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	e := start(t, ctx, priv)
	defer e.stop()
	A := "/api/v1/tenants/" + tn.id
	tok := e.token(tn.id, "user-admin", "tenant_admin")
	a1 := e.call("POST", A+"/agents", tok, map[string]any{"extension": "1001"}, 201)["id"].(string)
	a2 := e.call("POST", A+"/agents", tok, map[string]any{"extension": "1002"}, 201)["id"].(string)

	for _, bad := range []map[string]any{
		{"predictive_mode": "always"}, {"predictive_goal": "sales"}, {"predictive_control_pct": 0},
		{"predictive_control_pct": 60}, {"predictive_mode": "on", "strategy": "ring_all"},
	} {
		body := map[string]any{"name": "bad", "number": "8090"}
		for k, v := range bad {
			body[k] = v
		}
		e.call("POST", A+"/queues", tok, body, 422)
	}
	q := e.call("POST", A+"/queues", tok, map[string]any{"name": "support", "number": "8000", "members": []string{a1, a2}}, 201)
	qid := q["id"].(string)
	if q["predictive_mode"] != "off" || q["predictive_goal"] != "resolution" || q["predictive_control_pct"] != 20.0 {
		t.Fatalf("defaults: %v", q)
	}

	// Two months of calls: agent 2 solves refund calls far more often, agent 1 everything else.
	if _, err := admin.Exec(ctx, `
	  WITH c AS (
	    SELECT gen_random_uuid() AS id, gen_random_uuid() AS call, i, now() - make_interval(days => 10, mins => i * 45) AS at,
	           CASE WHEN i % 2 = 0 THEN $2::uuid ELSE $3::uuid END AS agent, CASE WHEN i % 4 < 2 THEN 'refund' ELSE 'delivery' END AS intent
	      FROM generate_series(1, 1600) i
	  ), k AS (
	    INSERT INTO acd_contacts (id, tenant_id, queue_id, call_id, intent, language, priority, status, outcome, agent_id,
	        enqueued_at, queue_entered_at, answered_at, ended_at, talk_seconds)
	      SELECT id, $1, $4, call::text, intent, 'ar', 5, 'ended', 'completed', agent, at, at, at, at + interval '3 min', 180 FROM c
	  )
	  INSERT INTO rpt_conversations (tenant_id, conversation_id, call_id, channel, direction, started_at, ended_at, outcome,
	      first_contact_resolution, csat, contact_key)
	    SELECT $1, call, call::text, 'voice', 'inbound', at, at + interval '3 min', 'resolved',
	           (hashtext(i::text) & 255) < CASE WHEN (agent = $3) = (intent = 'refund') THEN 230 ELSE 115 END,
	           CASE WHEN i % 10 = 0 THEN 4 END, rpt_contact_key($1, '+96650' || lpad(i::text, 7, '0')) FROM c`,
		tn.id, a1, a2, qid); err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	e.mgr.Log = log
	eng := e.mgr.Existing(tn.id)
	eng.OnDecision = func(d engine.RoutingDecision) { e.writer.SaveDecision(tn.id, d) }
	trainer := func() { (&runtime.Trainer{Manager: e.mgr, Data: e.st}).RunOnce(ctx) }
	P := A + "/queues/" + qid + "/predictive"
	for _, id := range []string{a1, a2} {
		e.call("PUT", A+"/agents/"+id+"/state", tok, map[string]any{"state": "available"}, 200)
	}

	trainer() // off: nothing is trained
	if r := e.call("GET", P, tok, nil, 200); r["mode"] != "off" || r["model"] != nil || r["verdict"] != "collecting" {
		t.Fatalf("report while off: %v", r)
	}

	e.call("PATCH", A+"/queues/"+qid, tok, map[string]any{"predictive_mode": "on"}, 200)
	trainer()
	r := e.call("GET", P, tok, nil, 200)
	m, _ := r["model"].(map[string]any)
	if m == nil || m["ready"] != true || m["samples"] != 1600.0 || m["agents"] != 2.0 {
		t.Fatalf("model: %v", r)
	}

	// Refund callers suit agent 2 and delivery callers agent 1, whoever has been idle longest.
	sent := map[string]int{}
	for i := range 40 {
		intent := []string{"refund", "delivery"}[i%2]
		res := eng.Enqueue(engine.EnqueueRequest{CallID: engine.NewID(), QueueID: qid, Intent: intent, Language: "ar", CallerNumber: "0501234567"})
		v, _ := eng.Agent(a2)
		if v.State == engine.Reserved {
			sent[intent+" a2"]++
		} else {
			sent[intent+" a1"]++
		}
		eng.CallEnded("", res.ContactID, "test")
	}
	if sent["refund a2"] < 13 || sent["delivery a1"] < 13 {
		t.Errorf("routing: %v", sent)
	}
	eventually(t, "40 decisions", func() bool { return e.call("GET", P, tok, nil, 200)["decisions"] == 40.0 })

	// The comparison: give both arms finished calls whose results are known.
	if _, err := admin.Exec(ctx, `
	  WITH c AS (SELECT gen_random_uuid() AS id, gen_random_uuid() AS call, i, i % 2 = 0 AS model,
	                    now() - make_interval(days => 20, mins => i) AS at FROM generate_series(1, 1200) i
	  ), k AS (
	    INSERT INTO acd_contacts (id, tenant_id, queue_id, call_id, priority, status, outcome, agent_id, enqueued_at,
	        queue_entered_at, talk_seconds)
	      SELECT id, $1, $4, call::text, 5, 'ended', 'completed', CASE WHEN model THEN $3::uuid ELSE $2::uuid END, at, at, 100 FROM c
	      RETURNING id
	  ), v AS (
	    INSERT INTO rpt_conversations (tenant_id, conversation_id, call_id, channel, direction, started_at, outcome, first_contact_resolution)
	      SELECT $1, call, call::text, 'voice', 'inbound', at, 'resolved', i % 20 < CASE WHEN model THEN 16 ELSE 12 END FROM c
	  )
	  SELECT count(*) FROM k`, tn.id, a1, a2, qid); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `
	  INSERT INTO acd_routing_decisions (contact_id, tenant_id, queue_id, decided_at, goal, arm, normal_agent_id,
	      suggested_agent_id, normal_score, suggested_score, candidates)
	    SELECT id, tenant_id, queue_id, enqueued_at, 'resolution', CASE WHEN agent_id = $3 THEN 'predictive' ELSE 'control' END,
	           $2, $3, 0.6, 0.8, 2 FROM acd_contacts WHERE queue_id = $1 AND talk_seconds = 100`, qid, a1, a2); err != nil {
		t.Fatal(err)
	}
	r = e.call("GET", P, tok, nil, 200)
	p, c := r["predictive"].(map[string]any), r["control"].(map[string]any)
	if r["verdict"] != "better" || r["difference_pct"].(float64) < 15 || r["low_pct"].(float64) <= 0 || p["scored"] != 600.0 || c["scored"] != 600.0 {
		t.Errorf("report: %v", r)
	}

	// The other goal has no model and no results of its own.
	e.call("PATCH", A+"/queues/"+qid, tok, map[string]any{"predictive_goal": "satisfaction"}, 200)
	trainer()
	r = e.call("GET", P, tok, nil, 200)
	if m, _ := r["model"].(map[string]any); m == nil || m["ready"] != false || m["reason"] != predict.ReasonNotEnoughCalls || r["decisions"] != 0.0 {
		t.Errorf("satisfaction: %v", r)
	}

	// Go and SQL give a number the same key.
	for _, n := range []string{"+966 50 123 4567", "0501234567", "00966501234567", "1001", "", "0000000000", "123456", "1234567"} {
		var want *string
		if err := admin.QueryRow(ctx, `SELECT rpt_contact_key($1, $2)`, tn.id, n).Scan(&want); err != nil {
			t.Fatal(err)
		}
		if got := predict.CallerKey(tn.id, n); (want == nil && got != "") || (want != nil && got != *want) {
			t.Errorf("key of %q: Go %q, SQL %v", n, got, want)
		}
	}

	// Another company sees nothing of it, and agents may not read the report.
	e.call("GET", "/api/v1/tenants/"+other.id+"/queues/"+qid+"/predictive", e.token(other.id, "x", "tenant_admin"), nil, 404)
	e.call("GET", P, e.token(tn.id, "x", "agent"), nil, 403)
	e.call("DELETE", A+"/queues/"+qid, tok, nil, 204)
}
