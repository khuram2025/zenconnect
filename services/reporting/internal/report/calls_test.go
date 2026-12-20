package report_test

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/fixture"
	"github.com/khuram2025/zenconnect/services/reporting/internal/ingest"
	"github.com/khuram2025/zenconnect/services/reporting/internal/report"
	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"

	"github.com/jackc/pgx/v5"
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
	// Queue calls: the phone system answers them itself (hold music), so the CDR's answer time is
	// not a person answering. One reaches agent 1001 after 30 s, the other hangs up in the queue.
	for i, agent := range []string{"1001", ""} {
		start := day.Add(time.Duration(8+i) * time.Minute)
		id := "c0000000-0000-4000-8000-00000000001" + string(rune('0'+i))
		end := start.Add(130 * time.Second)
		var agentAt any
		if agent != "" {
			agentAt = start.Add(30 * time.Second)
		} else {
			end = start.Add(50 * time.Second)
		}
		db.Exec(t, `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, answer_stamp, end_stamp,
		    duration, billsec, hangup_cause, trunk_id)
		  VALUES ($1, $2, '+971500000000', '8000', $3, $4, $5, $6, $6 - 2, 'NORMAL_CLEARING', $7)`,
			f.Tenant, id, start, start.Add(2*time.Second), end, int(end.Sub(start).Seconds()), trunk)
		db.Exec(t, `INSERT INTO rpt_calls (tenant_id, call_id, direction, started_at, answered_at, ended_at) VALUES ($1, $2, 'inbound', $3, $4, $5)`,
			f.Tenant, id, start, start.Add(2*time.Second), end)
		db.Exec(t, `INSERT INTO rpt_queue_legs (tenant_id, contact_id, call_id, queue_id, leg_started_at, contact_enqueued_at, answered_at, extension, ended_at, outcome)
		  VALUES ($1, gen_random_uuid(), $2, $3, $4, $4, $5, nullif($6, ''), $7, CASE WHEN $6 = '' THEN 'abandoned' ELSE 'completed' END)`,
			f.Tenant, id, fixture.Sales.ID, start.Add(2*time.Second), agentAt, agent, end)
	}
	per := semantic.Period{From: "2026-11-02", To: "2026-11-02"}

	r := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: []string{"calls", "calls_inbound", "calls_outbound", "calls_internal",
		"calls_missed", "call_answer_rate_pct", "inbound_answer_rate_pct", "avg_ring_seconds", "max_call_talk_seconds", "total_call_talk_seconds"}})
	want := map[string]float64{"calls": 10, "calls_inbound": 5, "calls_outbound": 3, "calls_internal": 2, "calls_missed": 2,
		"call_answer_rate_pct": 50, "inbound_answer_rate_pct": 60, "avg_ring_seconds": 10.8, "max_call_talk_seconds": 700,
		"total_call_talk_seconds": 1065}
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
	check("call_status", byDim("call_status", "calls"), map[string]float64{"answered": 5, "abandoned": 1, "no_answer": 2, "busy": 1, "failed": 1})
	check("duration_band", byDim("duration_band", "calls"), map[string]float64{"0-30s": 1, "30-60s": 1, "1-3m": 1, "3-5m": 1, "10-30m": 1, "-": 5})
	check("extension", byDim("extension", "calls"), map[string]float64{"1001 · Alice": 3, "1002 · Bilal": 2, "1003 · Chen": 3, "-": 2})
	check("trunk", byDim("trunk", "calls"), map[string]float64{"Etisalat": 7, "-": 3})
	check("call_class", byDim("call_class", "calls"), map[string]float64{"mobile": 1, "international": 1, "internal": 2, "national": 1, "-": 5})

	// Filters by trunk name and by extension.
	r = f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: []string{"calls"}, Filters: []semantic.Filter{{Dimension: "trunk", Values: []string{"etisalat"}}}})
	if v := val(t, r.Totals, "calls"); v != 7 {
		t.Errorf("trunk filter: %v calls, want 7", v)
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

func TestIvrBridgeReports(t *testing.T) {
	f := fixture.SeedWith(t, 1, false)
	ctx := t.Context()
	id := "c0000000-0000-4000-8000-000000000046"
	start := fixture.Start.Add(9 * time.Hour)
	end := start.Add(33 * time.Second)
	f.DB.Exec(t, `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, caller_extension, destination_number, start_stamp,
		answer_stamp, end_stamp, duration, billsec, hangup_cause) VALUES ($1,$2,'1003','1003','zc_ivr',$3,$3,$4,33,33,'NORMAL_CLEARING')`,
		f.Tenant, id, start, end)
	data, err := json.Marshal(map[string]any{"call_id": id, "started_at": start, "ended_at": end, "direction": "internal",
		"destination_number": "8013", "extensions": []string{"1003", "1002"}, "bridge_extension": "1002", "bridge_at": end.Add(-9 * time.Second)})
	if err != nil {
		t.Fatal(err)
	}
	ev := &ingest.Envelope{Type: "zc.call.ended", Time: end, TenantID: f.Tenant, Data: data}
	for range 2 {
		if err := f.St.InTenant(ctx, f.Tenant, func(tx pgx.Tx) error { return ingest.Apply(ctx, tx, ev) }); err != nil {
			t.Fatal(err)
		}
	}
	per := semantic.Period{From: "2026-11-02", To: "2026-11-02"}
	req := report.ListRequest{Key: "call_detail", Period: per, TimeZone: "UTC", Filters: map[string][]string{"number": {"8013"}, "answered": {"true"}}}
	detail, err := f.Eng.List(ctx, f.Tenant, req)
	if err != nil {
		t.Fatal(err)
	}
	if len(detail.Items) != 1 || detail.Items[0]["answered_by_extension"] != "1002" || detail.Items[0]["destination_number"] != "8013" || detail.Items[0]["talk_seconds"] != float64(9) {
		t.Fatalf("wrong IVR detail: %v", detail.Items)
	}
	r := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: []string{"calls_answered", "total_call_talk_seconds"}, Dimensions: []string{"answered_extension"}})
	if len(r.Rows) != 1 || r.Rows[0]["answered_extension"] != "1002" || val(t, r.Totals, "calls_answered") != 1 || val(t, r.Totals, "total_call_talk_seconds") != 9 {
		t.Fatalf("wrong IVR totals: %v", r.Rows)
	}
}
