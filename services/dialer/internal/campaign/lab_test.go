package campaign

import (
	"context"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/compliance"
	"github.com/khuram2025/zenconnect/services/dialer/internal/phone"
)

// With lab numbers on, a lab number is dialled at 03:00 while a UK number in
// the same campaign waits for calling hours.
func TestLabNumbersDialAtAnyHour(t *testing.T) {
	if err := phone.EnableLab("+99900"); err != nil {
		t.Fatal(err)
	}
	defer phone.DisableLab()
	defer compliance.DisableLab()
	if err := compliance.EnableLab(); err != nil {
		t.Fatal(err)
	}
	h := newHarness(t, "progressive", 0)
	h.now = time.Date(2026, 12, 6, 3, 0, 0, 0, time.UTC) // Sunday 03:00 UTC and London
	ctx := context.Background()
	for id, num := range map[string]string{"lab": "+999001000001", "uk": "+447700900001"} {
		_ = h.st.SaveRecord(ctx, "t", &Record{ID: id, CampaignID: "c1", Phone: num, Status: RecPending, NextAttemptAt: h.now.Add(-time.Minute)})
	}
	h.agents(2, 0)
	h.e.Tick(ctx)
	if len(h.pl.dials) != 1 || h.pl.dials[0].ToNumber != "+999001000001" {
		t.Fatalf("want only the lab number dialled, got %+v", h.pl.dials)
	}
	a := h.attemptByCall(t, h.pl.dials[0].CallID)
	if a.PackID != "builtin:"+phone.LabISO {
		t.Errorf("attempt pack %q", a.PackID)
	}
	if r, _ := h.st.GetRecord(ctx, "t", "uk"); r.Status != RecPending || !r.NextAttemptAt.After(h.now) {
		t.Errorf("UK record should wait for calling hours: %+v", r)
	}
}
