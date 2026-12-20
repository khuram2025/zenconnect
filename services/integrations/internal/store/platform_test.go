package store_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/netip"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/integrations/internal/customaction"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
	"github.com/khuram2025/zenconnect/services/integrations/internal/testpg"
)

// Migrations 083-085 as zen_app: custom actions, the egress allow-list, the write queue and webhook
// deliveries are invisible to other companies; cross-company scans return ids only.
func TestPlatformTablesUnderRLS(t *testing.T) {
	db := testpg.Start(t)
	seed(t, db.AdminURL)
	ctx := context.Background()
	st, err := store.OpenPostgres(ctx, db.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// ---- 083 custom actions + allow-list
	d := customaction.Definition{TenantID: tA, Name: "courier_status", Label: "Courier", Kind: "read", Method: "GET",
		URL: "https://courier.example.com/v1/{{input.id}}", Auth: customaction.Auth{Type: "bearer"},
		InputFields:  []customaction.InputField{{Name: "id", Type: "string", Required: true}},
		OutputFields: []customaction.OutputField{{Name: "status", Path: "$.status"}},
		Body:         nil, Enabled: true, SecretKeyID: "k1", SecretCipher: []byte{1, 2, 3}, SecretFields: []string{"token"}}
	if fe := customaction.Validate(&d); len(fe) > 0 {
		t.Fatal(fe)
	}
	created, err := st.CreateCustomAction(ctx, d)
	if err != nil || created.Version != 1 || created.SecretFields[0] != "token" || created.NotFoundStatus[0] != 404 {
		t.Fatalf("create: %v %+v", err, created)
	}
	if _, err := st.CreateCustomAction(ctx, d); !errors.Is(err, store.ErrConflict) {
		t.Errorf("duplicate name: %v", err)
	}
	created.Label = "Courier v2"
	upd, err := st.UpdateCustomAction(ctx, created, 1)
	if err != nil || upd.Version != 2 || upd.Label != "Courier v2" {
		t.Fatalf("update: %v %+v", err, upd)
	}
	if _, err := st.UpdateCustomAction(ctx, created, 1); !errors.Is(err, store.ErrVersion) {
		t.Errorf("stale update: %v", err)
	}
	if got, err := st.CustomActionByName(ctx, tB, "courier_status"); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("other company sees the action: %v %+v", err, got)
	}
	if _, err := st.AddEgressAllow(ctx, tA, store.AllowEntry{CIDR: netip.MustParsePrefix("10.0.4.0/24"), Note: "erp"}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AddEgressAllow(ctx, tA, store.AllowEntry{CIDR: netip.MustParsePrefix("0.0.0.0/0")}); err == nil {
		t.Error("an everything range was accepted")
	}
	if l, _ := st.ListEgressAllow(ctx, tB); len(l) != 0 {
		t.Errorf("other company sees the allow-list: %v", l)
	}

	// ---- 084 write queue (with a queued run, status added to 072's check)
	run, _, err := st.BeginActionRun(ctx, store.ActionRun{TenantID: tA, Tool: "create_booking", IdempotencyKey: "k1",
		ArgsSHA256: "1111111111111111111111111111111111111111111111111111111111111111"}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.FinishActionRun(ctx, tA, run.ID, store.RunFinish{Status: store.RunQueued, Result: json.RawMessage(`{"queued":true}`)}); err != nil {
		t.Fatalf("queued run: %v", err)
	}
	w, err := st.EnqueueWrite(ctx, store.QueuedWrite{TenantID: tA, RunID: run.ID, Tool: "create_booking", Target: "records:booking",
		TargetLabel: "booking system", IdempotencyKey: "k1", ArgsKeyID: "k1", ArgsCipher: []byte{9, 9}, NextAttemptAt: time.Now().Add(-time.Second),
		ExpiresAt: time.Now().Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}
	due, err := st.DueWrites(ctx, 10)
	if err != nil || len(due) != 1 || due[0].ID != w.ID {
		t.Fatalf("due: %v %v", err, due)
	}
	if _, ok, _ := st.ClaimWrite(ctx, tB, w.ID, time.Minute); ok {
		t.Error("other company claimed the write")
	}
	c1, ok, err := st.ClaimWrite(ctx, tA, w.ID, time.Minute)
	if err != nil || !ok || c1.Attempts != 1 || c1.Status != store.WriteSending {
		t.Fatalf("claim: %v %v %+v", err, ok, c1)
	}
	if _, ok, _ := st.ClaimWrite(ctx, tA, w.ID, time.Minute); ok {
		t.Error("claimed twice")
	}
	if err := st.FinishWrite(ctx, tA, w.ID, store.WriteDone, "", "", time.Now()); err != nil {
		t.Fatal(err)
	}
	if got, _ := st.GetWrite(ctx, tA, w.ID); got.Status != store.WriteDone || got.ArgsCipher != nil || got.DoneAt == nil {
		t.Errorf("done keeps the arguments: %+v", got)
	}
	// The same run queued again later (claimed again after a failure) reuses the row with a new id.
	w2, err := st.EnqueueWrite(ctx, store.QueuedWrite{ID: "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b99", TenantID: tA, RunID: run.ID, Tool: "create_booking",
		Target: "records:booking", IdempotencyKey: "k1", ArgsKeyID: "k1", ArgsCipher: []byte{7}, NextAttemptAt: time.Now(), ExpiresAt: time.Now().Add(time.Hour)})
	if err != nil || w2.ID != "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b99" || w2.Status != store.WriteQueued || w2.Attempts != 0 {
		t.Fatalf("queued again: %v %+v", err, w2)
	}

	// ---- 085 webhooks
	sub, err := st.CreateWebhook(ctx, store.WebhookSub{TenantID: tA, Name: "crm", URL: "https://hooks.example.com/zc", Events: []string{"call.ended"},
		Enabled: true, SecretKeyID: "k1", SecretCipher: []byte{1}, SecretHint: "whsec_AbCd"})
	if err != nil {
		t.Fatal(err)
	}
	ds := []store.Delivery{{SubscriptionID: sub.ID, EventID: "e1", EventType: "call.ended", Payload: json.RawMessage(`{"id":"e1"}`)}}
	if n, err := st.EnqueueDeliveries(ctx, tA, ds); err != nil || n != 1 {
		t.Fatalf("enqueue: %v %d", err, n)
	}
	if n, _ := st.EnqueueDeliveries(ctx, tA, ds); n != 0 {
		t.Errorf("same event twice: %d", n)
	}
	refs, err := st.DueDeliveries(ctx, 10)
	if err != nil || len(refs) != 1 {
		t.Fatalf("due deliveries: %v %v", err, refs)
	}
	list, _ := st.ListDeliveries(ctx, tA, sub.ID, 10)
	id := list[0].ID
	if _, ok, _ := st.ClaimDelivery(ctx, tA, id, time.Minute); !ok {
		t.Fatal("claim delivery")
	}
	rs, lat := 204, 35
	if err := st.FinishDelivery(ctx, tA, id, store.DeliveryDelivered, &rs, &lat, "", time.Now()); err != nil {
		t.Fatal(err)
	}
	stats, err := st.WebhookStats(ctx, tA, time.Now().Add(-time.Hour))
	if err != nil || stats[sub.ID].Delivered != 1 || stats[sub.ID].AvgLatencyMS != 35 || *stats[sub.ID].LastStatus != 204 {
		t.Fatalf("stats: %v %+v", err, stats)
	}
	if l, _ := st.ListWebhooks(ctx, tB); len(l) != 0 {
		t.Errorf("other company sees webhooks: %v", l)
	}
	if _, err := st.RedeliverDelivery(ctx, tA, id); err != nil {
		t.Errorf("redeliver: %v", err)
	}

	// zen_app cannot read raw rows of another company even by id, and zen_report_reader gets nothing.
	c, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(ctx)
	for _, tbl := range []string{"integration_custom_actions", "integration_egress_allow", "integration_write_queue",
		"integration_webhook_subscriptions", "integration_webhook_deliveries", "api_keys", "api_callback_requests"} {
		var forced bool
		if err := c.QueryRow(ctx, `SELECT relforcerowsecurity FROM pg_class WHERE relname = $1`, tbl).Scan(&forced); err != nil || !forced {
			t.Errorf("%s: FORCE RLS %v %v", tbl, forced, err)
		}
		var n int
		_ = c.QueryRow(ctx, `SELECT count(*) FROM information_schema.role_table_grants WHERE table_name = $1 AND grantee = 'zen_report_reader'`, tbl).Scan(&n)
		if n != 0 {
			t.Errorf("%s: zen_report_reader has grants", tbl)
		}
	}
	var leaked string
	_ = c.QueryRow(ctx, `SELECT coalesce(string_agg(DISTINCT privilege_type, ','), '') FROM information_schema.role_column_grants
		WHERE table_name = 'api_keys' AND grantee = 'zen_definer' AND column_name NOT IN
		('id','tenant_id','prefix','secret_sha256','scopes','rate_per_minute','expires_at','revoked_at','last_used_at')`).Scan(&leaked)
	if leaked != "" {
		t.Errorf("zen_definer has more api_keys columns than the lookup needs: %s", leaked)
	}
}
