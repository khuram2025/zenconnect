package report_test

import (
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/fixture"
	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
)

// Office hours in reports (migration 110, build plan P7-01 journey 5): calls are split by the company's
// business-hours schedule as the IVR reads it (holidays first, open only within a holiday's hours, then the
// weekly windows), and calls answered outside office hours are counted.
func TestOfficeHours(t *testing.T) {
	f := fixture.Seed(t, 3) // Mon 2 - Wed 4 November 2026; calls arrive 08:00-10:00 UTC
	ctx := t.Context()
	per := semantic.Period{From: "2026-11-02", To: "2026-11-05"}

	byState := func(tid string) map[string]float64 {
		out := map[string]float64{}
		r := f.Run(t, tid, semantic.Spec{Period: per, Metrics: []string{"calls"}, Dimensions: []string{"office_hours"}})
		for _, row := range r.Rows {
			out[row["office_hours"].(string)] = val(t, row, "calls")
		}
		return out
	}
	outside := func(tid string) (float64, float64) {
		r := f.Run(t, tid, semantic.Spec{Period: per, Metrics: []string{"calls_outside_hours", "calls_answered_outside_hours"}})
		return val(t, r.Totals, "calls_outside_hours"), val(t, r.Totals, "calls_answered_outside_hours")
	}

	// No schedule: every call is no_schedule and nothing is outside office hours.
	if got := byState(f.Tenant); len(got) != 1 || got["no_schedule"] != float64(f.CDRs) {
		t.Fatalf("without a schedule: %v, want all %d calls no_schedule", got, f.CDRs)
	}
	if o, a := outside(f.Tenant); o != 0 || a != 0 {
		t.Fatalf("without a schedule: outside %v, answered outside %v, want 0", o, a)
	}

	// Two schedules, neither called "Business hours": still none chosen.
	f.DB.Exec(t, `INSERT INTO ivr_schedules (tenant_id, name, timezone, weekly, holidays, created_by, updated_by) VALUES
	  ($1, 'Office', 'UTC', '[{"days": ["mon","tue","wed","thu","fri"], "open": "09:00", "close": "17:00"}]',
	   '[{"name": "Founders day", "date": "2026-11-03", "hours": [{"open": "08:30", "close": "09:00"}]}]', 't', 't'),
	  ($1, 'Night line', 'UTC', '[{"days": ["mon"], "open": "00:00", "close": "08:00"}]', '[]', 't', 't')`, f.Tenant)
	if got := byState(f.Tenant); got["no_schedule"] != float64(f.CDRs) {
		t.Fatalf("two unnamed schedules: %v, want all no_schedule", got)
	}

	// Chosen in the report settings: Mon and Wed 08:00-09:00 closed, 09:00-17:00 open; Tue is a holiday,
	// open 08:30-09:00 only.
	var office string
	if err := f.DB.Admin.QueryRow(ctx, `SELECT id::text FROM ivr_schedules WHERE tenant_id = $1 AND name = 'Office'`, f.Tenant).Scan(&office); err != nil {
		t.Fatal(err)
	}
	st := store.DefaultSettings()
	st.OfficeHoursScheduleID = &office
	if _, err := f.St.PutSettings(ctx, f.Tenant, st); err != nil {
		t.Fatal(err)
	}
	want := map[string]float64{}
	rows, err := f.DB.Admin.Query(ctx, `SELECT start_stamp FROM cdrs WHERE tenant_id = $1`, f.Tenant)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var at time.Time
		if err := rows.Scan(&at); err != nil {
			t.Fatal(err)
		}
		at = at.UTC()
		m := at.Hour()*60 + at.Minute()
		switch {
		case at.Day() == 3 && m >= 8*60+30 && m < 9*60:
			want["open"]++
		case at.Day() == 3:
			want["holiday"]++
		case m >= 9*60 && m < 17*60:
			want["open"]++
		default:
			want["closed"]++
		}
	}
	rows.Close()
	got := byState(f.Tenant)
	for _, k := range []string{"open", "closed", "holiday", "no_schedule"} {
		if got[k] != want[k] {
			t.Fatalf("by office hours %v, want %v", got, want)
		}
	}
	if want["closed"] == 0 || want["holiday"] == 0 || want["open"] == 0 {
		t.Fatalf("fixture gives no calls in some state: %v", want)
	}

	// The outside-hours metrics agree with the dimension: inbound calls in closed or holiday time.
	r := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: []string{"calls_inbound", "calls_answered"},
		Dimensions: []string{"office_hours"}, Filters: []semantic.Filter{{Dimension: "direction", Values: []string{"inbound"}}}})
	var inOut, ansOut float64
	for _, row := range r.Rows {
		if s := row["office_hours"]; s == "closed" || s == "holiday" {
			inOut += val(t, row, "calls_inbound")
			ansOut += val(t, row, "calls_answered")
		}
	}
	o, a := outside(f.Tenant)
	if o != inOut || a != ansOut || a == 0 || a > o {
		t.Fatalf("outside %v / answered outside %v, want %v / %v (from the dimension)", o, a, inOut, ansOut)
	}

	// Conversations carry the same split.
	cv := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: []string{"conversations"}, Dimensions: []string{"office_hours"}})
	if len(cv.Rows) == 0 {
		t.Fatal("conversations by office hours: no rows")
	}

	// The other company has no schedule and sees none of this one's.
	if got := byState(f.Other); len(got) > 1 || (len(got) == 1 && got["no_schedule"] == 0) {
		t.Fatalf("other company: %v, want only no_schedule", got)
	}

	// Settings keep the schedule when the field is left out, and "" clears it.
	st.OfficeHoursScheduleID = nil
	if out, err := f.St.PutSettings(ctx, f.Tenant, st); err != nil || out.OfficeHoursScheduleID == nil || *out.OfficeHoursScheduleID != office {
		t.Fatalf("PUT without the field: %+v %v, want the schedule kept", out.OfficeHoursScheduleID, err)
	}
	empty := ""
	st.OfficeHoursScheduleID = &empty
	if out, err := f.St.PutSettings(ctx, f.Tenant, st); err != nil || out.OfficeHoursScheduleID != nil {
		t.Fatalf("PUT \"\": %+v %v, want cleared", out.OfficeHoursScheduleID, err)
	}

	// Renamed "Business hours", it is chosen without a setting; deleted, reports go back to no_schedule and the
	// setting pointing at it is cleared.
	f.DB.Exec(t, `UPDATE ivr_schedules SET name = 'Business hours' WHERE tenant_id = $1 AND id = $2`, f.Tenant, office)
	if got := byState(f.Tenant); got["holiday"] != want["holiday"] {
		t.Fatalf("named Business hours: %v, want %v", got, want)
	}
	st.OfficeHoursScheduleID = &office
	if _, err := f.St.PutSettings(ctx, f.Tenant, st); err != nil {
		t.Fatal(err)
	}
	f.DB.Exec(t, `DELETE FROM ivr_schedules WHERE tenant_id = $1 AND id = $2`, f.Tenant, office)
	if s, err := f.St.Settings(ctx, f.Tenant); err != nil || s.OfficeHoursScheduleID != nil {
		t.Fatalf("after deleting the schedule: %+v %v, want the setting cleared", s.OfficeHoursScheduleID, err)
	}
	// One schedule left (Night line): the company's only schedule is used.
	if got := byState(f.Tenant); got["no_schedule"] != 0 {
		t.Fatalf("one schedule left: %v, want it used", got)
	}
}
