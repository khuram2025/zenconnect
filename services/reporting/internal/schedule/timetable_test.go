package schedule_test

import (
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/schedule"
)

func ip(i int) *int { return &i }

func TestTimetableNext(t *testing.T) {
	after := time.Date(2026, 12, 2, 5, 0, 0, 0, time.UTC) // Wed 09:00 in Dubai, 00:00 in New York
	for _, c := range []struct {
		tt   schedule.Timetable
		want string
	}{
		{schedule.Timetable{Frequency: "daily", AtTime: "07:00", TimeZone: "Asia/Dubai"}, "2026-12-03T07:00:00+04:00"},
		{schedule.Timetable{Frequency: "daily", AtTime: "10:30", TimeZone: "Asia/Dubai"}, "2026-12-02T10:30:00+04:00"},
		{schedule.Timetable{Frequency: "weekly", AtTime: "08:00", Weekday: ip(0), TimeZone: "Asia/Dubai"}, "2026-12-06T08:00:00+04:00"},
		{schedule.Timetable{Frequency: "monthly", AtTime: "06:00", MonthDay: ip(1), TimeZone: "Asia/Dubai"}, "2027-01-01T06:00:00+04:00"},
		// Across the March clock change in New York the local time stays 07:00.
		{schedule.Timetable{Frequency: "monthly", AtTime: "07:00", MonthDay: ip(9), TimeZone: "America/New_York"}, "2026-12-09T07:00:00-05:00"},
	} {
		got, err := c.tt.Next(after)
		if err != nil {
			t.Fatal(err)
		}
		if got.Format(time.RFC3339) != c.want {
			t.Errorf("%+v: %s, want %s", c.tt, got.Format(time.RFC3339), c.want)
		}
	}
	ny := schedule.Timetable{Frequency: "daily", AtTime: "07:00", TimeZone: "America/New_York"}
	got, _ := ny.Next(time.Date(2027, 3, 14, 6, 0, 0, 0, time.UTC)) // DST starts 14 Mar 2027
	if got.Format(time.RFC3339) != "2027-03-14T07:00:00-04:00" {
		t.Errorf("DST: %s", got.Format(time.RFC3339))
	}
	for _, bad := range []schedule.Timetable{
		{Frequency: "hourly", AtTime: "07:00", TimeZone: "UTC"},
		{Frequency: "daily", AtTime: "25:00", TimeZone: "UTC"},
		{Frequency: "daily", AtTime: "07:00", TimeZone: "Local"},
		{Frequency: "weekly", AtTime: "07:00", TimeZone: "UTC"},
		{Frequency: "monthly", AtTime: "07:00", MonthDay: ip(31), TimeZone: "UTC"},
	} {
		if bad.Validate() == nil {
			t.Errorf("%+v accepted", bad)
		}
	}
}
