package itest

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"testing"

	"github.com/jackc/pgx/v5"
)

// TestQueueTargets covers migration 073 (build plan P1-10) over REST on real PostgreSQL: the service
// level goal and abandon limit are stored apart from sla_seconds, null clears them, bad values are
// refused by the API and the database. Synthetic tenant only.
func TestQueueTargets(t *testing.T) {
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
	tn := seedTenant(t, ctx, admin, "targets-"+hex.EncodeToString(sfx))
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	e := start(t, ctx, priv)
	defer e.stop()
	A := "/api/v1/tenants/" + tn.id
	tok := e.token(tn.id, "user-admin", "tenant_admin")

	q := e.call("POST", A+"/queues", tok, map[string]any{"name": "sales", "number": "8011"}, 201)
	if q["service_level_goal_pct"] != nil || q["abandon_limit_pct"] != nil || q["sla_seconds"].(float64) != 20 {
		t.Fatalf("new queue has no targets: %v", q)
	}
	qid := q["id"].(string)
	p := e.call("PATCH", A+"/queues/"+qid, tok, map[string]any{"service_level_goal_pct": 92.456, "abandon_limit_pct": 0}, 200)
	if p["service_level_goal_pct"].(float64) != 92.46 || p["abandon_limit_pct"].(float64) != 0 || p["sla_seconds"].(float64) != 20 {
		t.Fatalf("targets set: %v", p)
	}
	p = e.call("PATCH", A+"/queues/"+qid, tok, map[string]any{"sla_seconds": 30}, 200)
	if p["service_level_goal_pct"].(float64) != 92.46 || p["sla_seconds"].(float64) != 30 {
		t.Fatalf("changing the threshold keeps the goal: %v", p)
	}
	for _, bad := range []map[string]any{
		{"service_level_goal_pct": 0}, {"service_level_goal_pct": 100.5}, {"service_level_goal_pct": "high"},
		{"abandon_limit_pct": -1}, {"abandon_limit_pct": 101},
	} {
		e.call("PATCH", A+"/queues/"+qid, tok, bad, 422)
	}
	if _, err := admin.Exec(ctx, `UPDATE acd_queues SET abandon_limit_pct = 101 WHERE id = $1`, qid); err == nil {
		t.Fatal("the database must refuse an abandon limit over 100%")
	}
	p = e.call("PATCH", A+"/queues/"+qid, tok, map[string]any{"service_level_goal_pct": nil}, 200)
	if p["service_level_goal_pct"] != nil || p["abandon_limit_pct"].(float64) != 0 {
		t.Fatalf("null clears only the goal: %v", p)
	}
}
