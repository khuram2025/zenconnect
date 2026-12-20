package server_test

import (
	"testing"

	"github.com/khuram2025/zenconnect/services/reporting/internal/fixture"
)

// Intraday forecast (P1-05) on 11 weeks of synthetic history in the second company: every day 09:00-16:59
// Dubai time has (ISO weekday + 1) conversations an hour, the even ones through the sales queue. The clock
// is 2026-11-10 00:00 UTC (a Tuesday, 04:00 in Dubai).
func TestIntradayForecast(t *testing.T) {
	e := setup(t)
	tid := e.f.Other
	salesQ := "9" + fixture.Sales.ID[1:]
	e.f.DB.Exec(t, `INSERT INTO rpt_conversations (tenant_id, conversation_id, channel, started_at, handled_by)
	    SELECT $1, gen_random_uuid(), 'voice', (d + make_interval(hours => h, mins => i * 5)) AT TIME ZONE 'Asia/Dubai', 'agent'
	    FROM generate_series('2026-08-25'::timestamp, '2026-11-09'::timestamp, '1 day') d, generate_series(9, 16) h,
	         generate_series(0, extract(isodow FROM d)::int) i`, tid)
	e.f.DB.Exec(t, `INSERT INTO rpt_conversation_segments (tenant_id, conversation_id, kind, source_id, seq, handler, started_at)
	    SELECT tenant_id, conversation_id, 'queue', 'qv-' || conversation_id, 1, $2, started_at FROM rpt_conversations
	    WHERE tenant_id = $1 AND (extract(minute FROM started_at)::int / 5) % 2 = 0`, tid, salesQ)

	base := "/api/v1/tenants/" + tid + "/reporting/forecast/intraday"
	sup := e.token("sup-9", tid, "supervisor")

	m := e.want(e.do("GET", base+"?time_zone=Asia/Dubai", sup, nil), 200).json(t)
	f := m["forecast"].(map[string]any)
	if f["available"] != true || f["date"] != "2026-11-10" || f["weekday"] != "Tuesday" || f["weeks_used"].(float64) != 8 || f["time_zone"] != "Asia/Dubai" {
		t.Fatalf("forecast: %v", f)
	}
	hours := f["hours"].([]any)
	h9, h8 := hours[9].(map[string]any), hours[8].(map[string]any)
	if len(hours) != 24 || h9["forecast"].(float64) != 3 || h8["forecast"].(float64) != 0 || h9["start"] != "2026-11-10T09:00:00" || h9["actual"] != nil {
		t.Fatalf("hours: 8 %v 9 %v", h8, h9)
	}
	if hours[3].(map[string]any)["actual"] == nil {
		t.Fatalf("hour 3 has started (04:00 local) and has an actual: %v", hours[3])
	}
	if f["total_forecast"].(float64) != 24 {
		t.Fatalf("total %v", f["total_forecast"])
	}
	acc := f["accuracy"].(map[string]any)
	if acc["days_tested"].(float64) != 28 || acc["wape_pct"].(float64) != 0 || acc["bias_pct"].(float64) != 0 {
		t.Fatalf("accuracy %v", acc)
	}

	// One queue, by name: only conversations that visited it.
	m = e.want(e.do("GET", base+"?time_zone=Asia/Dubai&queue="+fixture.Sales.Name, sup, nil), 200).json(t)
	f = m["forecast"].(map[string]any)
	if q := m["queue"].(map[string]any); q["id"] != salesQ || f["hours"].([]any)[9].(map[string]any)["forecast"].(float64) != 2 {
		t.Fatalf("queue: %v %v", m["queue"], f["hours"].([]any)[9])
	}
	// A past date has actuals for every hour and its own accuracy window.
	m = e.want(e.do("GET", base+"?time_zone=Asia/Dubai&date=2026-11-03", sup, nil), 200).json(t)
	f = m["forecast"].(map[string]any)
	if a := f["hours"].([]any)[12].(map[string]any)["actual"]; a == nil || a.(float64) != 3 || f["actual_so_far"].(float64) != 24 {
		t.Fatalf("past day: %v", f)
	}
	// Under four weeks of history: no forecast, and why.
	m = e.want(e.do("GET", base+"?time_zone=Asia/Dubai&date=2026-09-15", sup, nil), 200).json(t)
	if f = m["forecast"].(map[string]any); f["available"] != false || f["reason"] != "A forecast needs 4 weeks of history; there are 3." {
		t.Fatalf("short history: %v", f)
	}
	// The first company has a week of simulated calls only, and never sees the second's.
	acme := e.token("sup-1", e.f.Tenant, "supervisor")
	m = e.want(e.do("GET", "/api/v1/tenants/"+e.f.Tenant+"/reporting/forecast/intraday?time_zone=Asia/Dubai", acme, nil), 200).json(t)
	if f = m["forecast"].(map[string]any); f["available"] != false {
		t.Fatalf("acme: %v", f)
	}

	// Bad input and access.
	e.want(e.do("GET", base+"?date=10-11-2026", sup, nil), 422)
	e.want(e.do("GET", base+"?date=2030-01-01", sup, nil), 422)
	e.want(e.do("GET", base+"?queue=nope", sup, nil), 422)
	e.want(e.do("GET", base+"?time_zone=Mars/Base", sup, nil), 422)
	e.want(e.do("GET", base, e.token("agent-9", tid, "agent"), nil), 403)
	e.want(e.do("GET", base, acme, nil), 403)
}
