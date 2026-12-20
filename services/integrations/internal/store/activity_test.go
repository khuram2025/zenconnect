package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
	"github.com/khuram2025/zenconnect/services/integrations/internal/testpg"
)

// Hourly activity counters (077): upserts add up, each company sees only
// its own rows, and the purge keeps at least 35 days.
func TestActivityCountersUnderRLS(t *testing.T) {
	db := testpg.Start(t)
	seed(t, db.AdminURL)
	ctx := context.Background()
	st, err := store.OpenPostgres(ctx, db.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	conn := "11111111-2222-4333-8444-555555555555"
	now := time.Now().UTC()
	h := now.Truncate(time.Hour)
	k := func(tid, kind, actor string, hour time.Time) store.ActivityKey {
		return store.ActivityKey{TenantID: tid, ConnectionID: conn, Hour: hour, Kind: kind, Actor: actor}
	}
	batch := map[store.ActivityKey]int{
		k(tA, store.ActRead, store.ActorAI, now):                                                                     3,
		k(tA, store.ActWrite, store.ActorAI, now):                                                                    1,
		k(tA, store.ActScreenPop, store.ActorSystem, h.Add(-2*time.Hour)):                                            4,
		k(tB, store.ActRead, store.ActorPerson, now):                                                                 7,
		{TenantID: tA, ConnectionID: store.NoConnection, Hour: now, Kind: store.ActFailed, Actor: store.ActorSystem}: 1,
	}
	if err := st.AddActivity(ctx, batch); err != nil {
		t.Fatal(err)
	}
	if len(batch) != 0 {
		t.Fatalf("written counters stay in the batch: %v", batch)
	}
	// A company deleted since its counters were gathered: its counters are dropped (they can never be
	// written), the others are written, and nothing is reported as failed, so nothing is retried twice.
	gone := "0b0c9f60-5a59-4a4e-9a51-2c1f3f0b0bad"
	mixed := map[store.ActivityKey]int{k(gone, store.ActScreenPop, store.ActorSystem, now): 5, k(tA, store.ActRead, store.ActorAI, now): 2}
	if err := st.AddActivity(ctx, mixed); err != nil || len(mixed) != 0 {
		t.Fatalf("deleted company: %v, left %v", err, mixed)
	}
	rows, err := st.ActivitySince(ctx, tA, h.Add(-3*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]int{}
	for _, r := range rows {
		got[r.Kind+"/"+r.Actor] += r.N
	}
	if len(rows) != 4 || got["read/ai"] != 5 || got["write/ai"] != 1 || got["screen_pop/system"] != 4 || got["failed/system"] != 1 {
		t.Fatalf("tenant A rows %+v", rows)
	}
	if rows, _ := st.ActivitySince(ctx, tA, h.Add(-time.Hour)); len(rows) != 3 {
		t.Fatalf("since filter: %+v", rows)
	}
	if rows, _ := st.ActivitySince(ctx, tB, h.Add(-3*time.Hour)); len(rows) != 1 || rows[0].N != 7 {
		t.Fatalf("tenant B rows %+v", rows)
	}

	// An old row goes; the purge never deletes less than 35 days back.
	c, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(ctx)
	if _, err := c.Exec(ctx, `INSERT INTO integration_activity (tenant_id, connection_id, hour, kind, actor, n) VALUES
		($1, $2, date_trunc('hour', now() - interval '40 days'), 'read', 'ai', 1),
		($1, $2, date_trunc('hour', now() - interval '20 days'), 'read', 'ai', 1)`, tA, conn); err != nil {
		t.Fatal(err)
	}
	if n, err := st.PurgeActivity(ctx, time.Hour); err != nil || n != 1 {
		t.Fatalf("purge: %d %v", n, err)
	}
	// A row whose hour is not on the hour is refused.
	if _, err := c.Exec(ctx, `INSERT INTO integration_activity (tenant_id, connection_id, hour, kind, actor, n)
		VALUES ($1, $2, '2026-01-01 10:30Z', 'read', 'ai', 1)`, tA, conn); err == nil {
		t.Fatal("hour check missing")
	}
}
