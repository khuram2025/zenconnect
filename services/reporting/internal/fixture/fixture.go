// Package fixture seeds a test database with two tenants, ACD config and a
// deterministic simulation, for tests in several packages.
package fixture

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/reporting/internal/ingest"
	"github.com/khuram2025/zenconnect/services/reporting/internal/report"
	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
	"github.com/khuram2025/zenconnect/services/reporting/internal/sim"
	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
	"github.com/khuram2025/zenconnect/services/reporting/internal/testdb"
)

var (
	Sales   = sim.Queue{ID: "11111111-1111-4111-8111-111111111111", Name: "sales", Display: "Sales", Number: "8000", SLASeconds: 20, ShortAbandonSeconds: 5, MaxWaitSeconds: 90, OverflowTo: "22222222-2222-4222-8222-222222222222"}
	Support = sim.Queue{ID: "22222222-2222-4222-8222-222222222222", Name: "support", Display: "Support", Number: "8001", SLASeconds: 30, ShortAbandonSeconds: 5}
	Agents  = []sim.Agent{
		{ID: "a0000000-0000-4000-8000-000000000001", Extension: "1001", Name: "Alice"},
		{ID: "a0000000-0000-4000-8000-000000000002", Extension: "1002", Name: "Bilal"},
		{ID: "a0000000-0000-4000-8000-000000000003", Extension: "1003", Name: "Chen"},
	}
	Start = time.Date(2026, 11, 2, 0, 0, 0, 0, time.UTC) // a Monday
)

// F is a seeded database.
type F struct {
	DB     *testdb.DB
	St     *store.Store
	Eng    *report.Engine
	Tenant string
	Other  string
	Res    *sim.Result
	CDRs   int // cdrs rows inserted (one per answered call)
	Log    *slog.Logger
}

// Seed creates two tenants with ACD config and loads a simulation of days days
// into the first. The engine's clock is the day after the simulation.
func Seed(t *testing.T, days int) *F { t.Helper(); return SeedWith(t, days, true) }

// SeedWith is Seed; with load false the simulation is generated (f.Res) but
// neither its events nor the cdrs are written, for tests that deliver the
// events another way.
func SeedWith(t *testing.T, days int, load bool) *F {
	t.Helper()
	db := testdb.New(t)
	f := &F{DB: db, Tenant: db.Tenant(t, "acme"), Other: db.Tenant(t, "globex"), Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	for _, tid := range []string{f.Tenant, f.Other} {
		for _, q := range []sim.Queue{Sales, Support} {
			id := q.ID
			if tid == f.Other {
				id = "9" + q.ID[1:]
			}
			db.Exec(t, `INSERT INTO acd_queues (id, tenant_id, name, display_name, number, sla_seconds) VALUES ($1, $2, $3, $4, $5, $6)`,
				id, tid, q.Name, q.Display, q.Number, q.SLASeconds)
		}
	}
	for _, a := range Agents {
		var sub int64
		if err := db.Admin.QueryRow(context.Background(), `INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name)
		  VALUES ($1, $2, 'acme.test', repeat('0', 32), repeat('0', 32), $3) RETURNING id`, f.Tenant, a.Extension, a.Name).Scan(&sub); err != nil {
			t.Fatal(err)
		}
		db.Exec(t, `INSERT INTO acd_agents (id, tenant_id, sip_subscriber_id, display_name) VALUES ($1, $2, $3, $4)`, a.ID, f.Tenant, sub, a.Name)
	}
	st, err := store.Open(context.Background(), db.AppURL, 8, f.Log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	f.St = st
	f.Eng = report.NewEngine(st, 2, 30*time.Second)
	f.Eng.Now = func() time.Time { return Start.AddDate(0, 0, days+1) }
	f.Res = sim.Run(sim.Config{TenantID: f.Tenant, Start: Start, Days: days, ShiftStart: 8 * time.Hour, ShiftLength: 2 * time.Hour,
		Queues: []sim.Queue{Sales, Support}, Agents: Agents, Seed: 42, AbandonPerAg: 0.3, MissRate: 0.05, AIShare: 0.4, QAShare: 0.3,
		CallsWithCDRs: true})
	if !load {
		return f
	}
	f.Load(t, f.Res.Events)
	// The phone system writes cdrs directly (not through events): one per answered call.
	seen := map[string]bool{}
	for _, l := range f.Res.Truth.Legs {
		if l.Outcome != "completed" || seen[l.CallID] {
			continue
		}
		seen[l.CallID] = true
		end := l.LegStart.Add(time.Duration((l.Wait + l.Talk) * float64(time.Second)))
		db.Exec(t, `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, answer_stamp, end_stamp,
		    duration, billsec, hangup_cause) VALUES ($1, $2, '+971500000000', '8000', $3, $3, $4, $5, $6, 'NORMAL_CLEARING')`,
			f.Tenant, l.CallID, l.LegStart, end, int(end.Sub(l.LegStart).Seconds()), int(l.Talk))
		f.CDRs++
	}
	return f
}

// Load applies events as the ingester would.
func (f *F) Load(t *testing.T, evs []sim.Event) {
	t.Helper()
	ctx := context.Background()
	for _, ev := range evs {
		env, err := ingest.Parse(ev.Subject, ev.Body())
		if err != nil {
			t.Fatalf("parse %s: %v", ev.Subject, err)
		}
		if err := f.St.InTenant(ctx, env.TenantID, func(tx pgx.Tx) error { return ingest.Apply(ctx, tx, env) }); err != nil {
			t.Fatalf("apply %s: %v\n%s", ev.Env.Type, err, ev.Env.Data)
		}
	}
}

// Run runs a spec and fails the test on error.
func (f *F) Run(t *testing.T, tid string, spec semantic.Spec) *semantic.Result {
	t.Helper()
	r, err := f.Eng.Run(context.Background(), tid, spec, report.RunOptions{})
	if err != nil {
		t.Fatalf("run %+v: %v", spec, err)
	}
	return r
}
