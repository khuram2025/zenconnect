package campaign

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/compliance"
	"github.com/khuram2025/zenconnect/services/dialer/internal/phone"
)

func (h *harness) usage(in, out int) {
	h.e.OnTrunkUsage([]TrunkUse{{TrunkID: "tr1", In: in, Out: out}, {TrunkID: "other", In: 99, Out: 99}}, h.now)
}

// A campaign with many free agents may not take the lines normal calls need (bug 11): on a trunk with 10
// channels it leaves 2 free, whatever the other calls use.
func TestCampaignLeavesLinesForNormalCalls(t *testing.T) {
	h := newHarness(t, "progressive", 40)
	h.st.Trunk = &Trunk{ID: "tr1", MaxChannels: 10}
	ctx := context.Background()
	h.agents(20, 0)
	h.usage(3, 2) // normal calls hold 5 lines
	h.e.Tick(ctx)
	if len(h.pl.dials) != 3 {
		t.Fatalf("10 lines, 5 in use, 2 kept free: want 3 dials, got %d", len(h.pl.dials))
	}
	st, _ := h.e.Stats("c1")
	if st.PacingNote != NoteTrunkFull || st.Trunk == nil || !st.Trunk.Known || st.Trunk.Used != 8 || st.Trunk.Reserve != 2 || st.Trunk.Room != 0 {
		t.Fatalf("stats %q %+v", st.PacingNote, st.Trunk)
	}
	h.now = h.now.Add(time.Second)
	h.e.Tick(ctx)
	if len(h.pl.dials) != 3 {
		t.Fatalf("own dials count before the next report: %d", len(h.pl.dials))
	}
	// The next report has the campaign's 3 calls in it: they are not counted twice.
	h.now = h.now.Add(9 * time.Second)
	h.usage(3, 5)
	h.e.Tick(ctx)
	if st, _ = h.e.Stats("c1"); len(h.pl.dials) != 3 || st.Trunk.Used != 8 {
		t.Fatalf("dials %d, trunk %+v", len(h.pl.dials), st.Trunk)
	}
	// A campaign call ends: its line is free at once, without waiting for a report.
	h.ev("ended", h.pl.dials[0].CallID, func(e *CallEvent) { e.HangupCause = "NO_ANSWER" })
	h.e.Tick(ctx)
	if len(h.pl.dials) != 4 {
		t.Fatalf("one line came free: want 4 dials, got %d", len(h.pl.dials))
	}
	// More normal calls than the reserve: the campaign stops dialling, calls in progress stay.
	h.now = h.now.Add(10 * time.Second)
	h.usage(6, 4)
	h.ev("ended", h.pl.dials[1].CallID, func(e *CallEvent) { e.HangupCause = "NO_ANSWER" })
	h.e.Tick(ctx)
	if len(h.pl.dials) != 4 || h.e.OpenCount("c1") != 2 {
		t.Fatalf("dials %d, open %d", len(h.pl.dials), h.e.OpenCount("c1"))
	}
}

// Without a fresh report on a limited trunk nothing is dialled: the dialer cannot know which lines are free.
func TestUnknownOrOldTrunkUsageHoldsDialling(t *testing.T) {
	h := newHarness(t, "progressive", 10)
	h.st.Trunk = &Trunk{ID: "tr1", MaxChannels: 30}
	ctx := context.Background()
	h.agents(2, 0)
	h.e.Tick(ctx)
	st, _ := h.e.Stats("c1")
	if len(h.pl.dials) != 0 || st.PacingNote != NoteTrunkUnknown || st.Trunk == nil || st.Trunk.Known {
		t.Fatalf("dials %d note %q trunk %+v", len(h.pl.dials), st.PacingNote, st.Trunk)
	}
	h.usage(0, 0)
	h.now = h.now.Add(TrunkUsageMaxAge + time.Second)
	h.e.Tick(ctx)
	if len(h.pl.dials) != 0 {
		t.Fatalf("a report older than %s must not be used", TrunkUsageMaxAge)
	}
	h.usage(0, 0)
	h.e.Tick(ctx)
	if len(h.pl.dials) != 2 {
		t.Fatalf("fresh report: want 2 dials, got %d", len(h.pl.dials))
	}
	// An event that was under way for a long time is as old as it says.
	h.agents(9, 0)
	h.now = h.now.Add(TrunkUsageMaxAge + time.Second)
	h.e.OnTrunkUsage([]TrunkUse{{TrunkID: "tr1"}}, h.now.Add(-TrunkUsageMaxAge-time.Second))
	h.e.Tick(ctx)
	if len(h.pl.dials) != 2 {
		t.Fatalf("late event used as a fresh one: %d dials", len(h.pl.dials))
	}
}

func TestTrunkSettingsThatCannotBeReadHoldDialling(t *testing.T) {
	h := newHarness(t, "progressive", 10)
	h.st.TrunkErr = errors.New("database down")
	ctx := context.Background()
	h.agents(2, 0)
	h.e.Tick(ctx)
	if len(h.pl.dials) != 0 {
		t.Fatalf("limits unknown: %d dials", len(h.pl.dials))
	}
	h.st.TrunkErr = nil // no default trunk: pbx-control answers no_route, as before
	h.now = h.now.Add(trunkReadEvery)
	h.e.Tick(ctx)
	if len(h.pl.dials) != 2 {
		t.Fatalf("no limited trunk: want 2 dials, got %d", len(h.pl.dials))
	}
}

func TestTrunkWithoutALimitNeedsNoReport(t *testing.T) {
	h := newHarness(t, "progressive", 10)
	h.st.Trunk = &Trunk{ID: "tr1"}
	h.agents(4, 0)
	h.e.Tick(context.Background())
	if st, _ := h.e.Stats("c1"); len(h.pl.dials) != 4 || st.Trunk != nil {
		t.Fatalf("dials %d trunk %+v", len(h.pl.dials), st.Trunk)
	}
}

func TestOutgoingLimitAndReserve(t *testing.T) {
	for _, tc := range []struct {
		name            string
		trunk           Trunk
		pct, in, out    int
		wantDials, kept int
	}{
		{"outgoing cap is the smaller one", Trunk{ID: "tr1", MaxChannels: 30, MaxOutbound: 5}, 0, 10, 1, 3, 1},
		{"total is the smaller one", Trunk{ID: "tr1", MaxChannels: 10, MaxOutbound: 9}, 0, 6, 0, 2, 2},
		{"own share", Trunk{ID: "tr1", MaxChannels: 10}, 50, 0, 0, 5, 5},
		{"no reserve", Trunk{ID: "tr1", MaxChannels: 10}, -1, 0, 0, 10, 0},
		{"the only line stays free", Trunk{ID: "tr1", MaxChannels: 1}, 0, 0, 0, 0, 1},
	} {
		h := newHarness(t, "progressive", 40)
		tr := tc.trunk
		h.st.Trunk, h.e.TrunkReservePct = &tr, tc.pct
		h.agents(30, 0)
		h.usage(tc.in, tc.out)
		h.e.Tick(context.Background())
		st, _ := h.e.Stats("c1")
		if len(h.pl.dials) != tc.wantDials || st.Trunk == nil || st.Trunk.Reserve != tc.kept {
			t.Errorf("%s: %d dials, trunk %+v; want %d dials, reserve %d", tc.name, len(h.pl.dials), st.Trunk, tc.wantDials, tc.kept)
		}
	}
}

func TestCampaignsShareTheFreeLines(t *testing.T) {
	h := newHarness(t, "progressive", 20)
	ctx := context.Background()
	h.st.Trunk = &Trunk{ID: "tr1", MaxChannels: 10}
	c2 := *h.c
	c2.ID, c2.Name, c2.QueueID, c2.QueueNumber = "c2", "second", "q2", "8051"
	h.st.Campaigns["c2"] = &c2
	for i := 0; i < 20; i++ {
		_ = h.st.SaveRecord(ctx, "t", &Record{ID: fmt.Sprintf("s%d", i), CampaignID: "c2",
			Phone: fmt.Sprintf("+447700901%03d", i), Status: RecPending, NextAttemptAt: t0.Add(-time.Minute)})
	}
	if err := h.e.Upsert(ctx, c2); err != nil {
		t.Fatal(err)
	}
	h.agents(20, 0)
	h.e.OnQueueStats(QueueStats{QueueID: "q2", At: h.now, Agents: h.e.queues["q1"].agents})
	h.usage(0, 0)
	h.e.Tick(ctx)
	if len(h.pl.dials) != 8 || h.e.OpenCount("c1") != 4 || h.e.OpenCount("c2") != 4 {
		t.Fatalf("dials %d, c1 %d, c2 %d", len(h.pl.dials), h.e.OpenCount("c1"), h.e.OpenCount("c2"))
	}
}

// "capacity" means wait and try again: the number was not called, so the record keeps its attempts, the
// compliance history stays empty, and the rest of the list is not run through while the lines are full.
func TestCapacityReplyWaitsAndRetries(t *testing.T) {
	h := newHarness(t, "progressive", 5)
	ctx := context.Background()
	h.pl.reply = Reply{Code: "capacity"}
	h.agents(1, 0)
	h.e.Tick(ctx)
	first := h.attemptByCall(t, h.pl.dials[0].CallID)
	rec, _ := h.st.GetRecord(ctx, "t", first.RecordID)
	if first.Outcome != OutSkipped || rec.Status != RecPending || rec.Attempts != 0 || len(rec.OutcomeCounts) != 0 {
		t.Fatalf("attempt %+v record %+v", first, rec)
	}
	if hist, _ := h.st.NumberHistory(ctx, "t", first.Phone, h.now); len(hist.Attempts) != 0 {
		t.Fatalf("a call that was never placed counts against the number's limits: %v", hist.Attempts)
	}
	h.now = h.now.Add(500 * time.Millisecond)
	h.e.Tick(ctx)
	if st, _ := h.e.Stats("c1"); len(h.pl.dials) != 1 || st.PacingNote != NoteNoCapacity {
		t.Fatalf("dials %d note %q", len(h.pl.dials), st.PacingNote)
	}
	h.pl.reply = Reply{}
	h.now = h.now.Add(capacityHold)
	h.e.Tick(ctx)
	if len(h.pl.dials) != 2 {
		t.Fatalf("dialling must go on after the wait: %d", len(h.pl.dials))
	}
	// No answer from pbx-control: the call may have been placed, so it does count for the number.
	h.now = h.now.Add(time.Hour)
	h.ev("ended", h.pl.dials[1].CallID, func(e *CallEvent) { e.HangupCause = "NO_ANSWER" })
	h.pl.reply = Reply{Code: "timeout"}
	h.e.Tick(ctx)
	late := h.attemptByCall(t, h.pl.dials[2].CallID)
	if hist, _ := h.st.NumberHistory(ctx, "t", late.Phone, h.now); len(hist.Attempts) != 1 {
		t.Fatalf("timeout: history %v", hist.Attempts)
	}
}

// Preview calls are placed by a person, but they are campaign calls: they may not use the reserve either. The
// agent keeps the card and can try again.
func TestPreviewLeavesTheReserve(t *testing.T) {
	h := newHarness(t, "preview", 2)
	ctx := context.Background()
	h.st.Trunk = &Trunk{ID: "tr1", MaxChannels: 10}
	h.e.Tick(ctx) // reads the trunk's limits
	a, _, err := h.e.PreviewNext(ctx, "c1", "1001")
	if err != nil {
		t.Fatal(err)
	}
	h.usage(8, 0)
	if err := h.e.PreviewDial(ctx, a.ID, "1001"); !errors.Is(err, ErrLinesBusy) || len(h.pl.origs) != 0 {
		t.Fatalf("got %v, %d calls", err, len(h.pl.origs))
	}
	if r, _ := h.st.GetRecord(ctx, "t", a.RecordID); r.Attempts != 0 {
		t.Fatalf("a refused call is not an attempt: %+v", r)
	}
	h.usage(7, 0)
	if err := h.e.PreviewDial(ctx, a.ID, "1001"); err != nil || len(h.pl.origs) != 1 {
		t.Fatalf("a line is free: %v, %d calls", err, len(h.pl.origs))
	}
}

// Lab numbers go to the lab loopback trunk, never to the carrier.
func TestLabCampaignIgnoresTheCarrierTrunk(t *testing.T) {
	if err := phone.EnableLab("+99900"); err != nil {
		t.Fatal(err)
	}
	defer phone.DisableLab()
	defer compliance.DisableLab()
	if err := compliance.EnableLab(); err != nil {
		t.Fatal(err)
	}
	h := newHarness(t, "progressive", 0)
	ctx := context.Background()
	h.st.Trunk = &Trunk{ID: "tr1", MaxChannels: 2}
	h.c.DefaultCountry = phone.LabISO
	if err := h.e.Upsert(ctx, *h.c); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 5; i++ {
		_ = h.st.SaveRecord(ctx, "t", &Record{ID: fmt.Sprintf("l%d", i), CampaignID: "c1",
			Phone: fmt.Sprintf("+99900100000%d", i), Status: RecPending, NextAttemptAt: h.now.Add(-time.Minute)})
	}
	h.agents(5, 0)
	h.e.Tick(ctx)
	if len(h.pl.dials) != 5 {
		t.Fatalf("dials %d", len(h.pl.dials))
	}
}
