package report_test

import (
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/fixture"
	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
)

// Call analytics (Analytics page): direction, missed calls, status, talk-time bands, the
// extension on the call and the trunk, from cdrs joined with pbx-control's call facts.
func TestCallAnalytics(t *testing.T) {
	f := fixture.SeedWith(t, 1, false)
	db := f.DB
	day := fixture.Start.Add(9 * time.Hour)
	var trunk string
	if err := db.Admin.QueryRow(t.Context(), `INSERT INTO sip_trunks (tenant_id, name, host, auth_mode, register, inbound_cidrs, caller_id_mode)
	    VALUES ($1, 'Etisalat', 'sip.example.net', 'ip', false, '{192.0.2.0/24}', 'extension') RETURNING id`, f.Tenant).Scan(&trunk); err != nil {
		t.Fatal(err)
	}
	type call struct {
		dir                  string // rpt_calls direction; "" = no event row
		class, ext, answerer string
		answered             bool
		talk                 int
		cause                string
		trunk                bool
	}
	calls := []call{
		{dir: "inbound", answerer: "1001", answered: true, talk: 20, cause: "NORMAL_CLEARING", trunk: true},
		{dir: "inbound", answerer: "1001", answered: true, talk: 200, cause: "NORMAL_CLEARING", trunk: true},
		{dir: "inbound", cause: "ORIGINATOR_CANCEL", trunk: true},
		{dir: "outbound", class: "mobile", ext: "1002", answered: true, talk: 45, cause: "NORMAL_CLEARING", trunk: true},
		{dir: "outbound", class: "international", ext: "1002", cause: "USER_BUSY", trunk: true},
		{dir: "internal", class: "internal", ext: "1003", answered: true, talk: 700, cause: "NORMAL_CLEARING"},
		// No event row: direction comes from the CDR's call class.
		{class: "internal", ext: "1003", cause: "NO_ANSWER"},
		{class: "national", ext: "1003", cause: "UNALLOCATED_NUMBER"},
	}
	for i, c := range calls {
		start := day.Add(time.Duration(i) * time.Minute)
		var ans *time.Time
		if c.answered {
			a := start.Add(6 * time.Second)
			ans = &a
		}
		end := start.Add(time.Duration(6+c.talk) * time.Second)
		id := "c0000000-0000-4000-8000-00000000000" + string(rune('0'+i))
		var tr any
		if c.trunk {
			tr = trunk
		}
		db.Exec(t, `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, answer_stamp, end_stamp,
		    duration, billsec, hangup_cause, call_class, caller_extension, trunk_id)
		  VALUES ($1, $2, '+971500000000', '2000', $3, $4, $5, $6, $7, $8, nullif($9, ''), nullif($10, ''), $11)`,
			f.Tenant, id, start, ans, end, 6+c.talk, c.talk, c.cause, c.class, c.ext, tr)
		if c.dir != "" {
			db.Exec(t, `INSERT INTO rpt_calls (tenant_id, call_id, direction, answered_by_extension, started_at, answered_at, ended_at)
			  VALUES ($1, $2, $3, nullif($4, ''), $5, $6, $7)`, f.Tenant, id, c.dir, c.answerer, start, ans, end)
		}
	}
	per := semantic.Period{From: "2026-11-02", To: "2026-11-02"}

	r := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: []string{"calls", "calls_inbound", "calls_outbound", "calls_internal",
		"calls_missed", "call_answer_rate_pct", "inbound_answer_rate_pct", "avg_ring_seconds", "max_call_talk_seconds", "total_call_talk_seconds"}})
	want := map[string]float64{"calls": 8, "calls_inbound": 3, "calls_outbound": 3, "calls_internal": 2, "calls_missed": 1,
		"call_answer_rate_pct": 50, "inbound_answer_rate_pct": 66.7, "avg_ring_seconds": 6, "max_call_talk_seconds": 700,
		"total_call_talk_seconds": 965}
	for k, w := range want {
		if v := val(t, r.Totals, k); !near(v, w, 0.05) {
			t.Errorf("%s = %v, want %v", k, v, w)
		}
	}

	byDim := func(dim, metric string) map[string]float64 {
		t.Helper()
		r := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: []string{metric}, Dimensions: []string{dim}})
		out := map[string]float64{}
		for _, row := range r.Rows {
			k, _ := row[dim].(string)
			if k == "" {
				k = "-"
			}
			out[k] = val(t, row, metric)
		}
		return out
	}
	check := func(name string, got, want map[string]float64) {
		t.Helper()
		for k, w := range want {
			if got[k] != w {
				t.Errorf("%s[%s] = %v, want %v (all: %v)", name, k, got[k], w, got)
			}
		}
		if len(got) != len(want) {
			t.Errorf("%s = %v, want %v", name, got, want)
		}
	}
	check("call_status", byDim("call_status", "calls"), map[string]float64{"answered": 4, "no_answer": 2, "busy": 1, "failed": 1})
	check("duration_band", byDim("duration_band", "calls"), map[string]float64{"0-30s": 1, "30-60s": 1, "3-5m": 1, "10-30m": 1, "-": 4})
	check("extension", byDim("extension", "calls"), map[string]float64{"1001 · Alice": 2, "1002 · Bilal": 2, "1003 · Chen": 3, "-": 1})
	check("trunk", byDim("trunk", "calls"), map[string]float64{"Etisalat": 5, "-": 3})
	check("call_class", byDim("call_class", "calls"), map[string]float64{"mobile": 1, "international": 1, "internal": 2, "national": 1, "-": 3})

	// Filters by trunk name and by extension.
	r = f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: []string{"calls"}, Filters: []semantic.Filter{{Dimension: "trunk", Values: []string{"etisalat"}}}})
	if v := val(t, r.Totals, "calls"); v != 5 {
		t.Errorf("trunk filter: %v calls, want 5", v)
	}
	r = f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: []string{"calls"}, Filters: []semantic.Filter{{Dimension: "extension", Values: []string{"1003"}}}})
	if v := val(t, r.Totals, "calls"); v != 3 {
		t.Errorf("extension filter: %v calls, want 3", v)
	}
	// The other tenant sees none of it.
	r = f.Run(t, f.Other, semantic.Spec{Period: per, Metrics: []string{"calls"}})
	if v := val(t, r.Totals, "calls"); v != 0 {
		t.Errorf("other tenant sees %v calls", v)
	}
}
