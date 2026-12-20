package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
	"github.com/khuram2025/zenconnect/services/integrations/internal/testpg"
)

// P4-06: reminders written for channels, quiet hours from the company's settings, idempotency, cancel by
// booking, isolation under RLS.
func TestRemindersUnderRLS(t *testing.T) {
	db := testpg.Start(t)
	seed(t, db.AdminURL)
	ctx := context.Background()
	st, err := store.OpenPostgres(ctx, db.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	if _, err := admin.Exec(ctx, `INSERT INTO chn_reminder_settings (tenant_id, time_zone, quiet_start, quiet_end)
	  VALUES ($1, 'Asia/Riyadh', '21:00', '08:00')`, tA); err != nil {
		t.Fatal(err)
	}
	// 22:30 Riyadh (19:30 UTC) is quiet: 08:00 Riyadh next day (05:00 UTC). Globex has the default (UTC 21-08).
	at := time.Date(2026, 12, 20, 19, 30, 0, 0, time.UTC)
	if due, err := st.ReminderDue(ctx, tA, at); err != nil || !due.Equal(time.Date(2026, 12, 21, 5, 0, 0, 0, time.UTC)) {
		t.Fatalf("due acme %v %v", due, err)
	}
	if due, _ := st.ReminderDue(ctx, tB, at); !due.Equal(at) {
		t.Fatalf("due globex %v", due)
	}
	start := time.Date(2026, 12, 22, 9, 0, 0, 0, time.UTC)
	r := store.Reminder{Channel: "sms", To: "+15550142", CustomerName: "Layla", Text: "Your visit is tomorrow.", SendAt: at,
		NotAfter: &start, RefObject: "booking", RefID: "BK-5001", CreatedBy: "service:voice-agent", IdempotencyKey: "k-1"}
	got, created, err := st.ScheduleReminder(ctx, tA, r)
	if err != nil || !created || got.ID == "" || got.Status != "scheduled" || !got.DueAt.Equal(time.Date(2026, 12, 21, 5, 0, 0, 0, time.UTC)) {
		t.Fatalf("schedule %+v %v %v", got, created, err)
	}
	again, created, err := st.ScheduleReminder(ctx, tA, r)
	if err != nil || created || again.ID != got.ID {
		t.Fatalf("replay %+v %v %v", again, created, err)
	}
	if n, err := st.CancelRemindersFor(ctx, tB, "booking", "BK-5001", "x"); err != nil || n != 0 {
		t.Fatalf("globex cancelled acme's: %d %v", n, err)
	}
	if n, err := st.CancelRemindersFor(ctx, tA, "booking", "BK-5001", "booking changed"); err != nil || n != 1 {
		t.Fatalf("cancel %d %v", n, err)
	}
	var status, source, reason string
	if err := admin.QueryRow(ctx, `SELECT status, source, reason FROM chn_reminders WHERE id = $1`, got.ID).Scan(&status, &source, &reason); err != nil ||
		status != "cancelled" || source != "ai" || reason != "booking changed" {
		t.Fatalf("row %s %s %s %v", status, source, reason, err)
	}
}
