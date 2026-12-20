package campaign

import (
	"context"
	"fmt"
	"testing"
	"time"
)

func newAIHarness(t *testing.T, nrec int) *harness {
	h := &harness{st: NewMemStore(), pl: &fakePlacer{}, pub: &recPub{}, now: t0}
	h.c = &Campaign{ID: "c1", Name: "ai", Mode: "ai_agent", AIAgentID: "renewals", Status: StatusRunning, QueueID: "q1",
		QueueNumber: "8050", CallerIDNumber: "+441130000000", DefaultCountry: "GB", ResultsToCRM: true}
	h.c.ApplyDefaults()
	if err := h.c.Validate(); err != nil {
		t.Fatal(err)
	}
	h.st.Campaigns["c1"] = h.c
	for i := 0; i < nrec; i++ {
		_ = h.st.SaveRecord(context.Background(), "t", &Record{ID: fmt.Sprintf("r%d", i), CampaignID: "c1",
			Phone: fmt.Sprintf("+447700900%03d", i), Status: RecPending, NextAttemptAt: t0.Add(-1), Consent: map[string]bool{"ai_voice": true}})
	}
	h.e = &Engine{TID: "t", Store: h.st, Placer: h.pl, Pub: h.pub, Now: func() time.Time { return h.now }, Go: func(f func()) { f() }}
	if err := h.e.Load(context.Background()); err != nil {
		t.Fatal(err)
	}
	return h
}

// TestAIResultFromPBXWhenVoiceEndedIsLateOrLost: pbx-control's call.ai_ended fills an empty AI result (here after
// the attempt closed, as when the customer hangs up first), voice.ended replaces it when it comes, and a
// provisional result never overwrites the runtime's own report.
func TestAIResultFromPBXWhenVoiceEndedIsLateOrLost(t *testing.T) {
	h := newAIHarness(t, 2)
	ctx := context.Background()
	h.e.Tick(ctx)
	if len(h.pl.dials) != 2 {
		t.Fatalf("dials %d", len(h.pl.dials))
	}
	a1, a2 := h.pl.dials[0].CallID, h.pl.dials[1].CallID
	for _, id := range []string{a1, a2} {
		h.ev("answered", id, nil)
		h.ev("ai_started", id, func(e *CallEvent) { e.AgentID = "renewals"; e.SessionID = "s-" + id })
	}

	// 1: the customer hangs up; call.ended first, then call.ai_ended; voice.ended much later.
	h.ev("ended", a1, func(e *CallEvent) { e.HangupCause = "NORMAL_CLEARING" })
	h.ev("ai_ended", a1, func(e *CallEvent) { e.Reason = "caller_hangup"; e.SessionID = "s-" + a1 })
	at := h.attemptByCall(t, a1)
	if at.AIOutcome != "abandoned" || at.AIFlowOutcome != "hangup" || at.AIDisclosed != nil {
		t.Fatalf("provisional result: %+v", at)
	}
	yes := true
	if !h.e.OnAIResult(ctx, AIResult{CallID: a1, SessionID: "s-" + a1, Outcome: "abandoned", FlowOutcome: "hangup", Disclosed: &yes}) {
		t.Fatal("voice.ended not matched to the closed attempt")
	}
	if at = h.attemptByCall(t, a1); at.AIDisclosed == nil || !*at.AIDisclosed {
		t.Fatalf("voice.ended did not replace the provisional result: %+v", at)
	}

	// 2: voice.ended first (the AI finished the call), then the media side's ai_ended: the report stays.
	h.e.OnAIResult(ctx, AIResult{CallID: a2, Outcome: "contained", FlowOutcome: "promised", Disclosed: &yes})
	h.ev("ai_ended", a2, func(e *CallEvent) { e.Reason = "no_end_frame" })
	h.ev("ended", a2, func(e *CallEvent) { e.HangupCause = "NORMAL_CLEARING" })
	h.ev("ai_ended", a2, func(e *CallEvent) { e.Reason = "caller_hangup" }) // late duplicate: ignored
	if at = h.attemptByCall(t, a2); at.AIOutcome != "contained" || at.AIFlowOutcome != "promised" {
		t.Fatalf("provisional overwrote the report: %+v", at)
	}
	for _, id := range []string{a1, a2} {
		if a := h.attemptByCall(t, id); a.CRMStatus != "pending" {
			t.Fatalf("attempt %s not queued for the CRM: %+v", id, a)
		}
	}
}
