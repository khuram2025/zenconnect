package server

import (
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// P4-06: schedule_reminder for a booking, idempotent per tool call, never after the booking; change_booking and
// undoing the booking cancel its reminders.
func TestRemindersForBookings(t *testing.T) {
	a := actionSetup(t)
	mem := a.st
	start := time.Now().Add(72 * time.Hour).UTC().Truncate(time.Minute)
	s, m := a.call("create_booking", "tc-b1", map[string]any{"customer_phone": "+15550142", "service": "site survey", "start": start.Format(time.RFC3339)})
	if s != 200 {
		t.Fatalf("booking: %d %v", s, m)
	}
	bookingRun := m["run_id"].(string)
	booking := m["result"].(map[string]any)["booking_id"].(string)
	args := map[string]any{"channel": "sms", "customer_phone": "+15550142", "customer_name": "Layla", "booking_id": booking,
		"send_at": start.Add(-24 * time.Hour).Format(time.RFC3339), "message": "Reminder: your site survey is tomorrow."}
	var first string
	for i := 0; i < 2; i++ { // the same tool call twice: one reminder
		s, m = a.call("schedule_reminder", "tc-r1", args)
		if s != 200 {
			t.Fatalf("schedule try %d: %d %v", i, s, m)
		}
		res := m["result"].(map[string]any)
		if i == 0 {
			first = res["reminder_id"].(string)
		} else if res["reminder_id"] != first {
			t.Fatalf("second call made another reminder: %v", res)
		}
	}
	rs := mem.MemReminders(tA)
	if len(rs) != 1 || rs[0].RefObject != "booking" || rs[0].RefID != booking || rs[0].To != "+15550142" || rs[0].NotAfter == nil ||
		!rs[0].NotAfter.Equal(start) || rs[0].CreatedBy != "service:voice-agent" {
		t.Fatalf("stored %+v", rs)
	}
	// Refused: after the booking starts, an unknown booking, bad channel/address, card-like digits.
	refuse := func(tc string, change map[string]any, status int, code string) {
		t.Helper()
		b := map[string]any{}
		for k, v := range args {
			b[k] = v
		}
		for k, v := range change {
			if v == nil {
				delete(b, k)
			} else {
				b[k] = v
			}
		}
		if s, m := a.call("schedule_reminder", tc, b); s != status || (code != "" && m["code"] != code) {
			t.Fatalf("%s: %d %v", tc, s, m)
		}
	}
	refuse("tc-x1", map[string]any{"send_at": start.Add(time.Hour).Format(time.RFC3339)}, 422, "after_booking")
	refuse("tc-x2", map[string]any{"booking_id": "BK-99999"}, 404, "not_found")
	refuse("tc-x3", map[string]any{"channel": "fax"}, 422, "")
	refuse("tc-x4", map[string]any{"channel": "email", "customer_phone": nil, "customer_email": "not-an-address"}, 422, "")
	refuse("tc-x5", map[string]any{"message": "card 4111111111111111"}, 422, "")
	refuse("tc-x6", map[string]any{"send_at": time.Now().Add(-time.Hour).Format(time.RFC3339)}, 422, "invalid_time")
	// Email works without a booking.
	if s, m := a.call("schedule_reminder", "tc-r2", map[string]any{"channel": "email", "customer_email": "pat@example.test",
		"send_at": time.Now().Add(time.Hour).Format(time.RFC3339), "message": "Your documents are ready."}); s != 200 {
		t.Fatalf("email: %d %v", s, m)
	}

	// Moving the booking cancels its reminder; undoing the move is possible.
	s, m = a.call("change_booking", "tc-c1", map[string]any{"booking_id": booking, "start": start.Add(24 * time.Hour).Format(time.RFC3339)})
	if s != 200 || m["result"].(map[string]any)["reminders_cancelled"].(float64) != 1 {
		t.Fatalf("change: %d %v", s, m)
	}
	changeRun := m["run_id"].(string)
	if st := statusOfReminder(mem.MemReminders(tA), first); st != "cancelled" {
		t.Fatalf("reminder after change: %s", st)
	}
	if s, m = a.call("change_booking", "tc-c2", map[string]any{"booking_id": booking}); s != 422 {
		t.Fatalf("neither start nor cancel: %d %v", s, m)
	}
	// A new reminder for the new time; undoing the move cancels it too (the booking is back at its old time).
	args["send_at"] = start.Format(time.RFC3339)
	if s, m = a.call("schedule_reminder", "tc-r3", args); s != 200 {
		t.Fatalf("reschedule reminder: %d %v", s, m)
	}
	second := m["result"].(map[string]any)["reminder_id"].(string)
	if s, m = a.call("undo_action", "tc-u1", map[string]any{"run_id": changeRun}); s != 200 {
		t.Fatalf("undo change: %d %v", s, m)
	}
	if st := statusOfReminder(mem.MemReminders(tA), second); st != "cancelled" {
		t.Fatalf("reminder after the change was undone: %s", st)
	}
	// A cancelled booking takes no reminder; its creation can no longer be undone (it changed since).
	if s, m = a.call("change_booking", "tc-c3", map[string]any{"booking_id": booking, "cancel": true}); s != 200 {
		t.Fatalf("cancel booking: %d %v", s, m)
	}
	if s, m = a.call("undo_action", "tc-u2", map[string]any{"run_id": bookingRun}); s != 409 {
		t.Fatalf("undo of a changed booking: %d %v", s, m)
	}
	if s, m = a.call("schedule_reminder", "tc-r4", args); s != 409 || m["code"] != "booking_cancelled" {
		t.Fatalf("reminder for a cancelled booking: %d %v", s, m)
	}
	if len(mem.MemReminders(tB)) != 0 {
		t.Fatal("another company has reminders")
	}
}

func statusOfReminder(rs []store.Reminder, id string) string {
	for _, r := range rs {
		if r.ID == id {
			return r.Status
		}
	}
	return "missing"
}
