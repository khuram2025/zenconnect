package store_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
	"github.com/khuram2025/zenconnect/services/integrations/internal/testpg"
)

// Migration 072: one run per (tenant, tool, idempotency key), claimed again after a failure, undone once,
// invisible to other companies, purged by the definer function only when finished and old.
func TestActionRunsUnderRLS(t *testing.T) {
	db := testpg.Start(t)
	seed(t, db.AdminURL)
	ctx := context.Background()
	st, err := store.OpenPostgres(ctx, db.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	h1 := "1111111111111111111111111111111111111111111111111111111111111111"
	h2 := "2222222222222222222222222222222222222222222222222222222222222222"
	in := store.ActionRun{TenantID: tA, Tool: "create_booking", IdempotencyKey: "k1", ArgsSHA256: h1, ConversationID: "c1", Source: "service:voice-agent"}

	r1, created, err := st.BeginActionRun(ctx, in, time.Minute)
	if err != nil || !created || r1.Status != store.RunRunning {
		t.Fatalf("begin: %v %v %+v", err, created, r1)
	}
	again, created, err := st.BeginActionRun(ctx, in, time.Minute)
	if err != nil || created || again.ID != r1.ID {
		t.Fatalf("second begin while running: %v %v %+v", err, created, again)
	}
	// A failed run is claimed again by a retry with the same arguments (same row), not with others.
	if err := st.FinishActionRun(ctx, tA, r1.ID, store.RunFinish{Status: store.RunFailed, Error: "unreachable"}); err != nil {
		t.Fatal(err)
	}
	other := in
	other.ArgsSHA256 = h2
	if r, created, _ := st.BeginActionRun(ctx, other, time.Minute); created || r.Status != store.RunFailed {
		t.Fatalf("other arguments claimed a failed run: %v %+v", created, r)
	}
	r2, created, err := st.BeginActionRun(ctx, in, time.Minute)
	if err != nil || !created || r2.ID != r1.ID || r2.Status != store.RunRunning || r2.Error != "" {
		t.Fatalf("retry after failure: %v %v %+v", err, created, r2)
	}
	until := time.Now().Add(time.Hour).UTC()
	if err := st.FinishActionRun(ctx, tA, r1.ID, store.RunFinish{Status: store.RunSucceeded, ConnectionID: "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b11",
		Connector: "sandbox", Result: json.RawMessage(`{"booking_id":"BK-5005"}`), Ref: map[string]any{"record_id": "BK-5005"},
		Undo: json.RawMessage(`{"object":"booking","id":"BK-5005"}`), UndoUntil: &until}); err != nil {
		t.Fatal(err)
	}
	got, err := st.GetActionRun(ctx, tA, r1.ID)
	if err != nil || got.Status != store.RunSucceeded || string(got.Result) != `{"booking_id": "BK-5005"}` || got.Ref["record_id"] != "BK-5005" ||
		got.UndoUntil == nil || got.Connector != "sandbox" {
		t.Fatalf("finished run: %v %+v %s", err, got, got.Result)
	}
	if _, err := st.GetActionRun(ctx, tB, r1.ID); err == nil {
		t.Fatal("another company reads the run")
	}
	if items, _, _ := st.ListActionRuns(ctx, tB, "", 10); len(items) != 0 {
		t.Fatal("another company lists the run")
	}
	if ok, err := st.MarkActionRunUndone(ctx, tB, r1.ID, "x", time.Now()); err == nil && ok {
		t.Fatal("another company undid the run")
	}
	if ok, err := st.MarkActionRunUndone(ctx, tA, r1.ID, "u-1", time.Now()); err != nil || !ok {
		t.Fatalf("undo: %v %v", ok, err)
	}
	if ok, _ := st.MarkActionRunUndone(ctx, tA, r1.ID, "u-1", time.Now()); ok {
		t.Fatal("undone twice")
	}
	for i := 0; i < 3; i++ {
		x := in
		x.IdempotencyKey = "page" + string(rune('a'+i))
		if _, _, err := st.BeginActionRun(ctx, x, time.Minute); err != nil {
			t.Fatal(err)
		}
	}
	page1, next, err := st.ListActionRuns(ctx, tA, "", 2)
	if err != nil || len(page1) != 2 || next == "" {
		t.Fatalf("page 1: %v %d %q", err, len(page1), next)
	}
	page2, _, err := st.ListActionRuns(ctx, tA, next, 10)
	if err != nil || len(page2) != 2 {
		t.Fatalf("page 2: %v %d", err, len(page2))
	}

	// Retention: only finished runs older than the (at least 7 days) window go.
	c, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(ctx)
	if _, err := c.Exec(ctx, `UPDATE integration_action_runs SET updated_at = now() - interval '40 days'`); err != nil {
		t.Fatal(err)
	}
	n, err := st.PurgeActionRuns(ctx, 30*24*time.Hour)
	if err != nil || n != 1 {
		t.Fatalf("purge: %v %d (only the undone run is finished)", err, n)
	}
}
