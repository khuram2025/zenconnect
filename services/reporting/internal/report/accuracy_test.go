package report_test

import (
	"context"
	"encoding/json"
	"math"
	"sort"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/reporting/internal/fixture"
	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
	"github.com/khuram2025/zenconnect/services/reporting/internal/sim"
	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
)

func val(t *testing.T, row map[string]any, k string) float64 {
	t.Helper()
	v, ok := row[k].(*float64)
	if !ok || v == nil {
		t.Fatalf("%s is null in %v", k, row)
	}
	return *v
}

func near(a, b, tol float64) bool { return math.Abs(a-b) <= tol }

func TestQueueReportMatchesEvents(t *testing.T) {
	f := fixture.Seed(t, 3)
	period := semantic.Period{From: "2026-11-02", To: "2026-11-04"}
	r := f.Run(t, f.Tenant, semantic.Spec{
		Metrics: []string{"offered", "answered", "abandoned", "short_abandoned", "overflowed", "answered_within_sla",
			"service_level_pct", "asa_seconds", "avg_talk_seconds", "aht_seconds", "handled"},
		Dimensions: []string{"queue"}, Period: period,
	})

	type agg struct {
		offered, answered, abandoned, short, overflowed, within, handled int
		waitAns, talk, handle                                            float64
	}
	truth := map[string]*agg{}
	for _, l := range f.Res.Truth.Legs {
		a := truth[l.QueueID]
		if a == nil {
			a = &agg{}
			truth[l.QueueID] = a
		}
		a.offered++
		switch l.Outcome {
		case "completed":
			a.answered++
			a.handled++
			a.waitAns += l.Wait
			a.talk += l.Talk
			a.handle += l.Talk + l.ACW
			if l.WithinSLA {
				a.within++
			}
		case "abandoned":
			a.abandoned++
			if l.Short {
				a.short++
			}
		case "overflowed":
			a.overflowed++
		}
	}
	if len(r.Rows) != 2 {
		t.Fatalf("want 2 queue rows, got %d: %+v", len(r.Rows), r.Rows)
	}
	total := 0
	for _, row := range r.Rows {
		id, _ := row["queue_id"].(string)
		want := truth[id]
		if want == nil {
			t.Fatalf("unexpected queue %v", row)
		}
		check := func(k string, w int) {
			if got := val(t, row, k); got != float64(w) {
				t.Errorf("%s %s = %v, events say %d", row["queue"], k, got, w)
			}
		}
		check("offered", want.offered)
		check("answered", want.answered)
		check("abandoned", want.abandoned)
		check("short_abandoned", want.short)
		check("overflowed", want.overflowed)
		check("answered_within_sla", want.within)
		check("handled", want.handled)
		sl := 100 * float64(want.within) / float64(want.answered+want.abandoned-want.short)
		if got := val(t, row, "service_level_pct"); !near(got, sl, 0.051) {
			t.Errorf("%s service level = %v, events say %.2f", row["queue"], got, sl)
		}
		if got := val(t, row, "asa_seconds"); !near(got, want.waitAns/float64(want.answered), 0.051) {
			t.Errorf("%s ASA = %v, events say %.2f", row["queue"], got, want.waitAns/float64(want.answered))
		}
		if got := val(t, row, "avg_talk_seconds"); !near(got, want.talk/float64(want.handled), 0.051) {
			t.Errorf("%s avg talk = %v, want %.2f", row["queue"], got, want.talk/float64(want.handled))
		}
		if got := val(t, row, "aht_seconds"); !near(got, want.handle/float64(want.handled), 0.051) {
			t.Errorf("%s AHT = %v, want %.2f", row["queue"], got, want.handle/float64(want.handled))
		}
		total += want.offered
	}
	if got := val(t, r.Totals, "offered"); got != float64(total) {
		t.Errorf("total offered = %v, want %d", got, total)
	}
	if label, _ := r.Rows[0]["queue"].(string); label != "Sales" && label != "Support" {
		t.Errorf("queue label = %v", r.Rows[0]["queue"])
	}

	// Per day adds up to the same totals, and the series has every day of the period.
	byDay := f.Run(t, f.Tenant, semantic.Spec{Metrics: []string{"offered", "service_level_pct"}, Dimensions: []string{"day"}, Period: period})
	if len(byDay.Rows) != 3 || byDay.Chart.Type != "line" || len(byDay.Chart.Labels) != 3 {
		t.Fatalf("by day: %d rows, chart %+v", len(byDay.Rows), byDay.Chart)
	}
	sum := 0.0
	for _, row := range byDay.Rows {
		sum += val(t, row, "offered")
	}
	if sum != float64(total) || val(t, byDay.Totals, "offered") != float64(total) {
		t.Errorf("sum by day %v, totals %v, want %d", sum, byDay.Totals["offered"], total)
	}
}

// agentTruth replays state_changed events (the raw facts) into seconds per state.
func agentTruth(evs []sim.Event, from, to time.Time) map[string]map[string]float64 {
	type pt struct {
		at    time.Time
		state string
	}
	per := map[string][]pt{}
	for _, ev := range evs {
		if ev.Env.Type != "zc.agent.state_changed" {
			continue
		}
		var d struct {
			AgentID string    `json:"agent_id"`
			State   string    `json:"state"`
			Since   time.Time `json:"since"`
		}
		_ = json.Unmarshal(ev.Env.Data, &d)
		per[d.AgentID] = append(per[d.AgentID], pt{d.Since, d.State})
	}
	out := map[string]map[string]float64{}
	for a, pts := range per {
		sort.Slice(pts, func(i, j int) bool { return pts[i].at.Before(pts[j].at) })
		out[a] = map[string]float64{}
		for i, p := range pts {
			end := to
			if i+1 < len(pts) {
				end = pts[i+1].at
			}
			s, e := p.at, end
			if s.Before(from) {
				s = from
			}
			if e.After(to) {
				e = to
			}
			if e.After(s) {
				out[a][p.state] += e.Sub(s).Seconds()
			}
		}
	}
	return out
}

func TestAgentReportMatchesEvents(t *testing.T) {
	f := fixture.Seed(t, 2)
	from := fixture.Start
	to := fixture.Start.AddDate(0, 0, 2)
	r := f.Run(t, f.Tenant, semantic.Spec{
		Metrics:    []string{"on_call_seconds", "wrap_up_seconds", "away_seconds", "available_seconds", "reserved_seconds", "logged_in_seconds", "occupancy_pct", "handled", "offers", "offers_missed"},
		Dimensions: []string{"agent"}, Period: semantic.Period{From: "2026-11-02", To: "2026-11-03"},
	})
	truth := agentTruth(f.Res.Events, from, to)
	if len(r.Rows) != len(fixture.Agents)+1 {
		t.Fatalf("want %d fixture.Agents and the no-agent row, got %d", len(fixture.Agents), len(r.Rows))
	}
	for _, row := range r.Rows {
		id, ok := row["agent_id"].(string)
		if !ok {
			// Contacts nobody answered (abandoned, overflowed) have no agent.
			if row["agent"] != nil || val(t, row, "handled") != 0 {
				t.Errorf("no-agent row: %v", row)
			}
			continue
		}
		w := truth[id]
		for k, st := range map[string]string{"on_call_seconds": "on_call", "wrap_up_seconds": "wrap_up", "away_seconds": "away",
			"available_seconds": "available", "reserved_seconds": "reserved"} {
			if got := val(t, row, k); !near(got, w[st], 1) { // metric is rounded to whole seconds
				t.Errorf("%s %s = %v, events say %.1f", row["agent"], k, got, w[st])
			}
		}
		in := w["available"] + w["reserved"] + w["on_call"] + w["wrap_up"] + w["away"]
		if got := val(t, row, "logged_in_seconds"); !near(got, in, 1) {
			t.Errorf("%s logged in = %v, want %.1f", row["agent"], got, in)
		}
		occ := 100 * (w["reserved"] + w["on_call"] + w["wrap_up"]) / (w["available"] + w["reserved"] + w["on_call"] + w["wrap_up"])
		if got := val(t, row, "occupancy_pct"); !near(got, occ, 0.051) {
			t.Errorf("%s occupancy = %v, want %.2f", row["agent"], got, occ)
		}
		o := f.Res.Truth.Offers[id]
		if got := val(t, row, "offers"); got != float64(o[0]) {
			t.Errorf("%s offers = %v, want %d", row["agent"], got, o[0])
		}
		if got := val(t, row, "offers_missed"); got != float64(o[2]) {
			t.Errorf("%s missed = %v, want %d", row["agent"], got, o[2])
		}
		if got := val(t, row, "handled"); got != float64(o[1]) {
			t.Errorf("%s handled = %v, want %d", row["agent"], got, o[1])
		}
	}

	// Split by hour: the hours add up to the whole.
	h := f.Run(t, f.Tenant, semantic.Spec{Metrics: []string{"on_call_seconds"}, Dimensions: []string{"hour"},
		Period: semantic.Period{From: "2026-11-02", To: "2026-11-03"}})
	sum := 0.0
	for _, row := range h.Rows {
		sum += val(t, row, "on_call_seconds")
	}
	want := 0.0
	for _, w := range truth {
		want += w["on_call"]
	}
	if !near(sum, want, float64(len(h.Rows))) {
		t.Errorf("hourly on-call sums to %.0f, events say %.0f", sum, want)
	}
}

func TestAIAndQualityReports(t *testing.T) {
	f := fixture.Seed(t, 2)
	period := semantic.Period{From: "2026-11-01", To: "2026-11-05"}
	r := f.Run(t, f.Tenant, semantic.Spec{Metrics: []string{"ai_sessions", "ai_contained", "ai_handoffs", "containment_rate_pct"}, Period: period})
	tr := f.Res.Truth.AI
	n := tr["contained"] + tr["handoff"] + tr["abandoned"] + tr["error"]
	if val(t, r.Totals, "ai_sessions") != float64(n) || val(t, r.Totals, "ai_contained") != float64(tr["contained"]) ||
		val(t, r.Totals, "ai_handoffs") != float64(tr["handoff"]) {
		t.Errorf("AI totals %v, events %v", r.Totals, tr)
	}
	if got, want := val(t, r.Totals, "containment_rate_pct"), 100*float64(tr["contained"])/float64(n); !near(got, want, 0.051) {
		t.Errorf("containment %v want %.2f", got, want)
	}
	q := f.Run(t, f.Tenant, semantic.Spec{Metrics: []string{"evaluations", "avg_quality_score_pct"}, Period: period})
	sum := 0.0
	for _, s := range f.Res.Truth.QA {
		sum += s
	}
	if val(t, q.Totals, "evaluations") != float64(len(f.Res.Truth.QA)) ||
		!near(val(t, q.Totals, "avg_quality_score_pct"), sum/float64(len(f.Res.Truth.QA)), 0.051) {
		t.Errorf("QA totals %v, want %d evaluations avg %.2f", q.Totals, len(f.Res.Truth.QA), sum/float64(len(f.Res.Truth.QA)))
	}
}

func TestRedeliveryIsIdempotent(t *testing.T) {
	f := fixture.Seed(t, 1)
	spec := semantic.Spec{Metrics: []string{"offered", "answered", "abandoned", "offers", "on_call_seconds", "ai_sessions", "evaluations"},
		Period: semantic.Period{Preset: "last_7_days"}}
	before := f.Run(t, f.Tenant, spec)
	f.Load(t, f.Res.Events) // every event delivered a second time
	after := f.Run(t, f.Tenant, spec)
	for _, m := range spec.Metrics {
		if val(t, before.Totals, m) != val(t, after.Totals, m) {
			t.Errorf("%s changed after redelivery: %v -> %v", m, *before.Totals[m].(*float64), *after.Totals[m].(*float64))
		}
	}
}

func TestTenantIsolation(t *testing.T) {
	f := fixture.Seed(t, 1)
	spec := semantic.Spec{Metrics: []string{"offered", "on_call_seconds", "ai_sessions", "evaluations", "calls"},
		Dimensions: []string{"day"}, Period: semantic.Period{Preset: "last_7_days"}}
	r := f.Run(t, f.Other, spec)
	for _, m := range spec.Metrics {
		if v := val(t, r.Totals, m); v != 0 {
			t.Errorf("other tenant sees %s = %v", m, v)
		}
	}
	// A filter naming the first tenant's queue id finds nothing for the other tenant either.
	r = f.Run(t, f.Other, semantic.Spec{Metrics: []string{"offered"}, Filters: []semantic.Filter{{Dimension: "queue", Values: []string{fixture.Sales.ID}}},
		Period: semantic.Period{Preset: "last_7_days"}})
	if v := val(t, r.Totals, "offered"); v != 0 {
		t.Errorf("cross-tenant filter leaked %v", v)
	}
}

func TestReportRoleIsReadOnlyAndNarrow(t *testing.T) {
	f := fixture.Seed(t, 1)
	ctx := context.Background()
	try := func(sql string) error {
		return f.St.ReadReport(ctx, f.Tenant, 5*time.Second, func(tx pgx.Tx) error {
			_, err := store.Rows(ctx, tx, sql)
			return err
		})
	}
	for _, sql := range []string{
		"SELECT * FROM web_users",
		"SELECT ha1 FROM sip_subscribers",
		"SELECT caller_id_number FROM rpt_calls",
		"SELECT caller_id_number FROM cdrs",
		"SELECT dialed_e164 FROM cdrs",
		"SELECT recording_path FROM cdrs",
		"SELECT host FROM sip_trunks",
		"SELECT * FROM sip_trunk_secrets",
		"SELECT * FROM rpt_saved_reports",
		"DELETE FROM rpt_queue_legs",
		"INSERT INTO rpt_questions (tenant_id, user_id, question, status) VALUES (app_current_tenant(), 'x', 'x', 'failed')",
	} {
		if err := try(sql); err == nil {
			t.Errorf("report role could run %q", sql)
		}
	}
	if err := try("SELECT count(*) FROM rpt_queue_legs"); err != nil {
		t.Errorf("report role cannot read report facts: %v", err)
	}
}
