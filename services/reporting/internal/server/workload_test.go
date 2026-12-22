package server_test

import (
	"testing"

	"github.com/khuram2025/zenconnect/services/reporting/internal/fixture"
)

// Workload forecast (ADR 0036) on 11 weeks of synthetic calls in the second company. The clock is
// 2026-11-10 04:00 in Dubai, a Tuesday.
func TestWorkloadForecast(t *testing.T) {
	e := setup(t)
	tid := e.f.Other
	salesQ, supportQ := "9"+fixture.Sales.ID[1:], "9"+fixture.Support.ID[1:]
	// Every day at 09:00 local: 100 calls to sales over the half hour (90 answered, 150 s talk, 30 s wrap-up),
	// 5 callers who hung up at once and 40 chats, which do not count.
	e.f.DB.Exec(t, `SET session_replication_role = replica`) // no per-row triggers for 12,000 calls
	e.f.DB.Exec(t, `INSERT INTO rpt_queue_legs (tenant_id, contact_id, queue_id, channel, leg_started_at, contact_enqueued_at,
	      answered_at, agent_id, outcome, short_abandon, talk_seconds)
	    SELECT $1, gen_random_uuid(), $2, CASE WHEN i >= 105 THEN 'chat' ELSE 'voice' END, at, at,
	           CASE WHEN i < 90 OR i >= 105 THEN at END, CASE WHEN i < 90 THEN 'a0000000-0000-4000-8000-000000000001'::uuid END,
	           CASE WHEN i < 90 OR i >= 105 THEN 'completed' ELSE 'abandoned' END, i >= 100 AND i < 105, CASE WHEN i < 90 THEN 150 WHEN i >= 105 THEN 9000 END
	    FROM generate_series('2026-08-20'::timestamp, '2026-11-09'::timestamp, '1 day') d, generate_series(0, 144) i,
	         LATERAL (SELECT (d + make_interval(hours => 9, secs => i * 10)) AT TIME ZONE 'Asia/Dubai' AS at) x`, tid, salesQ)
	e.f.DB.Exec(t, `INSERT INTO rpt_agent_states (tenant_id, agent_id, state, started_at, ended_at, contact_id)
	    SELECT tenant_id, agent_id, 'wrap_up', leg_started_at + interval '150 seconds' + make_interval(secs => id * 0.000001),
	           leg_started_at + interval '180 seconds' + make_interval(secs => id * 0.000001), contact_id
	    FROM rpt_queue_legs WHERE tenant_id = $1 AND agent_id IS NOT NULL`, tid)
	e.f.DB.Exec(t, `SET session_replication_role = origin`)
	e.f.DB.Exec(t, `INSERT INTO wfm_settings (tenant_id, max_occupancy_pct, shrinkage_pct) VALUES ($1, 100, 20)`, tid)
	e.f.DB.Exec(t, `INSERT INTO wfm_forecast_adjustments (tenant_id, queue_id, day, percent, note) VALUES ($1, $2, '2026-11-12', 50, 'Sale')`, tid, salesQ)

	base := "/api/v1/tenants/" + tid + "/reporting/forecast/workload"
	sup := e.token("sup-9", tid, "supervisor")
	m := e.want(e.do("GET", base+"?time_zone=Asia/Dubai&from=2026-11-10&days=7", sup, nil), 200).json(t)
	if m["from"] != "2026-11-10" || m["time_zone"] != "Asia/Dubai" || m["settings"].(map[string]any)["sla_target_pct"].(float64) != 80 {
		t.Fatalf("header %v %v %v", m["from"], m["time_zone"], m["settings"])
	}
	qs := m["queues"].([]any)
	sales, support := qs[0].(map[string]any), qs[1].(map[string]any)
	if len(qs) != 2 || sales["id"] != salesQ || sales["available"] != true || sales["weeks_used"].(float64) != 8 {
		t.Fatalf("queues %v", qs)
	}
	if support["id"] != supportQ || support["available"] != false || support["reason"] == nil {
		t.Fatalf("a queue without calls has no forecast, and says why: %v", support)
	}
	days := sales["days"].([]any)
	slot := func(day, i int) map[string]any {
		return days[day].(map[string]any)["slots"].([]any)[i].(map[string]any)
	}
	nine := slot(0, 18)
	if len(days) != 7 || nine["start"] != "2026-11-10T05:00:00Z" || nine["calls"].(float64) != 100 || nine["aht_seconds"].(float64) != 180 ||
		nine["agents_answering"].(float64) != 14 || nine["agents_scheduled"].(float64) != 18 || nine["actual"] != nil {
		t.Fatalf("09:00 %v", nine)
	}
	if slot(0, 19)["agents_scheduled"].(float64) != 0 || slot(2, 18)["calls"].(float64) != 150 || days[2].(map[string]any)["adjustment_note"] != "Sale" {
		t.Fatalf("09:30 %v, adjusted day %v", slot(0, 19), slot(2, 18))
	}
	if a := sales["accuracy"].(map[string]any); a["days_tested"].(float64) != 28 || a["wape_pct"].(float64) != 0 {
		t.Fatalf("accuracy %v", a)
	}
	// A past week carries what came in.
	m = e.want(e.do("GET", base+"?time_zone=Asia/Dubai&from=2026-11-02&days=1&queue="+salesQ, sup, nil), 200).json(t)
	days = m["queues"].([]any)[0].(map[string]any)["days"].([]any)
	if len(m["queues"].([]any)) != 1 || slot(0, 18)["actual"].(float64) != 100 {
		t.Fatalf("past day %v", slot(0, 18))
	}

	// Another company's queue, bad input, and who may ask.
	e.want(e.do("GET", base+"?queue="+fixture.Sales.ID, sup, nil), 200)
	if m = e.want(e.do("GET", base+"?queue="+fixture.Sales.ID, sup, nil), 200).json(t); len(m["queues"].([]any)) != 0 {
		t.Fatalf("another company's queue: %v", m["queues"])
	}
	for _, q := range []string{"?from=10-11-2026", "?from=2030-01-01", "?days=0", "?days=15", "?queue=sales", "?time_zone=Mars/Base"} {
		e.want(e.do("GET", base+q, sup, nil), 422)
	}
	e.want(e.do("GET", base, e.token("agent-9", tid, "agent"), nil), 403)
	e.want(e.do("GET", base, e.token("sup-1", e.f.Tenant, "supervisor"), nil), 403)
}
