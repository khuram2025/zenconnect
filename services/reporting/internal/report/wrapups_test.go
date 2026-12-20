package report_test

import (
	"context"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/fixture"
	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
)

// Wrap-ups (build plan P2-12, migration 080): drafted at hang-up by conv-intel, confirmed or edited by the agent.
// The source reports the ready time and the edited share; the reason reaches the conversation facts.
func TestWrapUpReport(t *testing.T) {
	f := fixture.SeedWith(t, 1, false)
	t0 := fixture.Start.Add(10 * time.Hour)
	sales := fixture.Sales.ID
	n := 0
	add := func(tid, ext, queue string, ready time.Duration, status string, edited any, reason, disp, method string) string {
		n++
		conv := "d0000000-0000-4000-8000-00000000000" + string(rune('0'+n))
		call := "c0000000-0000-4000-8000-00000000010" + string(rune('0'+n))
		f.DB.Exec(t, `INSERT INTO insight_conversations (id, tenant_id, call_id, channel, status, agent_extension, queue_id, language,
		    started_at, ended_at) VALUES ($1, $2, $3, 'voice', 'ended', $4, $5, 'en', $6, $7)`,
			conv, tid, call, ext, queue, t0.Add(-5*time.Minute), t0)
		var gen any
		if ready >= 0 {
			gen = t0.Add(ready)
		}
		f.DB.Exec(t, `INSERT INTO insight_summaries (conversation_id, tenant_id, summary, disposition, reason, method, status, generated_at,
		    edited, confirmed_at) VALUES ($1, $2, 'Customer asked about a bill.', $3, $4, $5, $6, $7, $8,
		    CASE WHEN $6 = 'confirmed' THEN $9::timestamptz END)`,
			conv, tid, disp, reason, method, status, gen, edited, t0.Add(time.Minute))
		return call
	}
	c1 := add(f.Tenant, "1001", sales, 2*time.Second, "confirmed", false, "billing", "resolved", "extractive")
	add(f.Tenant, "1001", sales, 3*time.Second, "confirmed", true, "billing", "follow_up", "human")
	add(f.Tenant, "1002", sales, 9*time.Second, "draft", nil, "delivery", "resolved", "model")
	add(f.Tenant, "1002", "", -1, "confirmed", nil, "other", "other", "human") // written by hand, no draft
	add(f.Other, "1001", "", time.Second, "confirmed", true, "billing", "resolved", "model")

	per := semantic.Period{From: "2026-11-02", To: "2026-11-02"}
	all := []string{"wrapups_drafted", "wrapups_confirmed", "wrapups_edited", "wrapup_edited_pct", "wrapup_ready_avg_seconds", "wrapup_ready_5s_pct"}
	r := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: all})
	tot := r.Totals
	if val(t, tot, "wrapups_drafted") != 3 || val(t, tot, "wrapups_confirmed") != 3 || val(t, tot, "wrapups_edited") != 1 ||
		val(t, tot, "wrapup_edited_pct") != 50 || val(t, tot, "wrapup_ready_avg_seconds") != 4.7 ||
		val(t, tot, "wrapup_ready_5s_pct") != 66.7 {
		t.Fatalf("wrap-up totals %v", tot)
	}
	rr := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: []string{"wrapups_drafted"}, Dimensions: []string{"contact_reason"}})
	got := map[string]float64{}
	for _, row := range rr.Rows {
		if v, ok := row["wrapups_drafted"].(*float64); ok && v != nil {
			got[row["contact_reason"].(string)] = *v
		}
	}
	if got["billing"] != 2 || got["delivery"] != 1 {
		t.Fatalf("by reason %v", rr.Rows)
	}
	rq := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: []string{"wrapups_confirmed"},
		Filters: []semantic.Filter{{Dimension: "queue", Values: []string{"sales"}}, {Dimension: "extension", Values: []string{"1001"}}}})
	if val(t, rq.Totals, "wrapups_confirmed") != 2 {
		t.Fatalf("filtered %v", rq.Totals)
	}
	ro := f.Run(t, f.Other, semantic.Spec{Period: per, Metrics: []string{"wrapups_edited", "wrapups_drafted"}})
	if val(t, ro.Totals, "wrapups_edited") != 1 || val(t, ro.Totals, "wrapups_drafted") != 1 {
		t.Fatalf("other company %v", ro.Totals)
	}

	// The reason reaches the conversation facts: on a facts row created later, and when the summary changes.
	f.DB.Exec(t, `INSERT INTO rpt_conversations (tenant_id, conversation_id, call_id, channel, direction, started_at)
	    VALUES ($1, 'b0000000-0000-4000-8000-0000000000e1', $2, 'voice', 'inbound', $3)`, f.Tenant, c1, t0)
	if got := reasonOf(t, f, c1); got != "billing" {
		t.Fatalf("facts reason on insert %q", got)
	}
	f.DB.Exec(t, `UPDATE insight_summaries SET reason = 'delivery' WHERE tenant_id = $1 AND conversation_id = 'd0000000-0000-4000-8000-000000000001'`, f.Tenant)
	if got := reasonOf(t, f, c1); got != "delivery" {
		t.Fatalf("facts reason after the agent's change %q", got)
	}
}

func reasonOf(t *testing.T, f *fixture.F, call string) string {
	t.Helper()
	var r *string
	if err := f.DB.Admin.QueryRow(context.Background(), `SELECT reason FROM rpt_conversations WHERE call_id = $1`, call).Scan(&r); err != nil {
		t.Fatal(err)
	}
	if r == nil {
		return ""
	}
	return *r
}
