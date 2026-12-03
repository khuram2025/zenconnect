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

// With AMD on, a pack that counts from the end of the greeting starts the
// connect clock at AMD's result; a pack that counts from the answer does not.
func TestConnectClockStartsAtGreetingEndWithAMD(t *testing.T) {
	if err := phone.EnableLab("+99900"); err != nil {
		t.Fatal(err)
	}
	defer phone.DisableLab()
	if err := compliance.EnableLab(); err != nil {
		t.Fatal(err)
	}
	defer compliance.DisableLab()
	for _, tc := range []struct {
		country, number string
		wantAbandoned   bool
		wantWaitMS      int64
	}{
		{"ZZ", "+999001000001", false, 1300}, // greeting_end: 3.0 s after answer, 1.3 s after AMD
		{"GB", "+447700900001", true, 3000},  // answer: 3.0 s after answer is over 2 s
	} {
		h := newHarness(t, "progressive", 0)
		ctx := context.Background()
		h.c.DefaultCountry, h.c.AMD.Enabled = tc.country, true
		if err := h.e.Upsert(ctx, *h.c); err != nil {
			t.Fatal(err)
		}
		_ = h.st.SaveRecord(ctx, "t", &Record{ID: "r", CampaignID: "c1", Phone: tc.number, Status: RecPending, NextAttemptAt: h.now.Add(-time.Minute)})
		h.agents(1, 0)
		h.e.Tick(ctx)
		if len(h.pl.dials) != 1 {
			t.Fatalf("%s: dials %d", tc.country, len(h.pl.dials))
		}
		id := h.pl.dials[0].CallID
		start := h.now
		h.ev("answered", id, nil)
		h.now = start.Add(1700 * time.Millisecond)
		h.ev("amd", id, func(e *CallEvent) { e.AMD = "human" })
		h.now = start.Add(1750 * time.Millisecond)
		h.ev("enqueued", id, nil)
		h.now = start.Add(3 * time.Second)
		h.ev("connected", id, func(e *CallEvent) { e.Extension = "1001" })
		h.now = start.Add(60 * time.Second)
		h.ev("ended", id, func(e *CallEvent) { e.HangupCause = "NORMAL_CLEARING" })
		a := h.attemptByCall(t, id)
		if a.Abandoned != tc.wantAbandoned || a.WaitToConnectMS == nil || *a.WaitToConnectMS != tc.wantWaitMS {
			t.Errorf("%s: abandoned=%v wait=%v, want %v and %d ms", tc.country, a.Abandoned, a.WaitToConnectMS, tc.wantAbandoned, tc.wantWaitMS)
		}
	}
}
