package report_test

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/fixture"
	"github.com/khuram2025/zenconnect/services/reporting/internal/ingest"
	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"

	"github.com/jackc/pgx/v5"
)

// Stored call outcomes (migration 109): reports read the outcome stored for a finished call while the call
// record still matches what it was worked out from, so storing outcomes changes speed, never results; changes to
// a call's facts remove its stored outcome; other companies' outcomes are never stored or read.
func TestStoredCallOutcomes(t *testing.T) {
	f := fixture.Seed(t, 3)
	ctx := t.Context()
	per := semantic.Period{From: "2026-11-02", To: "2026-11-04"}
	specs := []semantic.Spec{
		{Period: per, Metrics: []string{"calls", "calls_answered", "calls_unanswered", "total_call_talk_seconds"}, Dimensions: []string{"day"}},
		{Period: per, Metrics: []string{"calls_answered", "call_answer_rate_pct"}, Dimensions: []string{"answered_extension"}},
		{Period: per, Metrics: []string{"calls"}, Dimensions: []string{"call_status"}},
	}
	render := func() string {
		out := ""
		for _, s := range specs {
			r := f.Run(t, f.Tenant, s)
			b, _ := json.Marshal(map[string]any{"rows": r.Rows, "totals": r.Totals})
			out += string(b) + "\n"
		}
		return out
	}
	stored := func(tid string) int {
		var n int
		if err := f.DB.Admin.QueryRow(ctx, `SELECT count(*) FROM rpt_call_outcomes WHERE tenant_id = $1`, tid).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}

	live := render()
	o := &ingest.OutcomeStore{DB: f.St, Log: f.Log, Batch: 50}
	total := 0
	for {
		n, err := o.RunOnce(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if n == 0 {
			break
		}
		total += n
	}
	if total != f.CDRs || stored(f.Tenant) != f.CDRs || stored(f.Other) != 0 {
		t.Fatalf("stored %d (acme %d, globex %d), want one per call record (%d)", total, stored(f.Tenant), stored(f.Other), f.CDRs)
	}
	if got := render(); got != live {
		t.Fatalf("reports differ with stored outcomes:\nlive:\n%s\nstored:\n%s", live, got)
	}

	// Reports read the stored row: flip one call's stored outcome and the answered count moves.
	var call string
	if err := f.DB.Admin.QueryRow(ctx, `SELECT call_uuid::text FROM rpt_call_outcomes WHERE tenant_id = $1 AND answered ORDER BY call_uuid LIMIT 1`, f.Tenant).Scan(&call); err != nil {
		t.Fatal(err)
	}
	answered := func() float64 {
		return val(t, f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: []string{"calls_answered"}}).Totals, "calls_answered")
	}
	before := answered()
	f.DB.Exec(t, `UPDATE rpt_call_outcomes SET answered = false WHERE tenant_id = $1 AND call_uuid = $2`, f.Tenant, call)
	if got := answered(); got != before-1 {
		t.Fatalf("answered %v after flipping a stored outcome, want %v (stored rows not read)", got, before-1)
	}
	// ...but only while the call record still has the values it was worked out from.
	f.DB.Exec(t, `UPDATE rpt_call_outcomes SET in_bill = in_bill + 1 WHERE tenant_id = $1 AND call_uuid = $2`, f.Tenant, call)
	if got := answered(); got != before {
		t.Fatalf("answered %v with a stale stored outcome, want %v (worked out again)", got, before)
	}

	has := func(id string) bool {
		var n int
		if err := f.DB.Admin.QueryRow(ctx, `SELECT count(*) FROM rpt_call_outcomes WHERE tenant_id = $1 AND call_uuid = $2`, f.Tenant, id).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n == 1
	}
	// A new call event for the call removes its stored outcome.
	if _, err := o.RunOnce(ctx); err != nil || !has(call) {
		t.Fatalf("outcome not stored again: %v", err)
	}
	data, _ := json.Marshal(map[string]any{"call_id": call, "ended_at": fixture.Start.Add(10 * time.Hour), "direction": "inbound"})
	ev := &ingest.Envelope{Type: "zc.call.ended", Time: fixture.Start.Add(10 * time.Hour), TenantID: f.Tenant, Data: data}
	if err := f.St.InTenant(ctx, f.Tenant, func(tx pgx.Tx) error { return ingest.Apply(ctx, tx, ev) }); err != nil {
		t.Fatal(err)
	}
	if has(call) {
		t.Fatal("a call event did not remove the stored outcome")
	}
	// A change to the call record (erasure and retention mask numbers) removes it too.
	if _, err := o.RunOnce(ctx); err != nil || !has(call) {
		t.Fatalf("outcome not stored again: %v", err)
	}
	f.DB.Exec(t, `UPDATE cdrs SET caller_id_number = '+97150******' WHERE tenant_id = $1 AND call_uuid = $2`, f.Tenant, call)
	if has(call) {
		t.Fatal("a call record change did not remove the stored outcome")
	}
	// A queue leg for the call removes it as well.
	if _, err := o.RunOnce(ctx); err != nil || !has(call) {
		t.Fatalf("outcome not stored again: %v", err)
	}
	f.DB.Exec(t, `UPDATE rpt_queue_legs SET outcome = outcome WHERE tenant_id = $1 AND call_id = $2`, f.Tenant, call)
	if has(call) {
		var legs int
		_ = f.DB.Admin.QueryRow(ctx, `SELECT count(*) FROM rpt_queue_legs WHERE tenant_id = $1 AND call_id = $2`, f.Tenant, call).Scan(&legs)
		t.Fatal(fmt.Sprintf("a queue leg change did not remove the stored outcome (%d legs)", legs))
	}
	if got := render(); got != live {
		t.Fatalf("reports differ after the changes:\nlive:\n%s\nnow:\n%s", live, got)
	}
}
