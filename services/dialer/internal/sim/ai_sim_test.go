package sim

import (
	"context"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
)

func aiParams() Params {
	p := DefaultParams()
	p.Agents = 3 // people behind the AI agent's handover queue
	p.AMDDelay = 1200 * time.Millisecond
	p.AMDFalseHuman = 0.1
	p.AISessions = 10
	p.AIStartDelay = 400 * time.Millisecond
	p.AIMeanTalk = 90 * time.Second
	p.AIHandoffRate = 0.15
	return p
}

func aiCampaign(c *campaign.Campaign) {
	c.Mode = "ai_agent"
	c.AIAgentID = "renewals"
	c.AI.MaxConcurrent = 10
	c.AMD.Enabled = true
	c.ResultsToCRM = true
	c.Retry = map[string]campaign.RetryRule{
		campaign.OutNoAnswer: {AfterMinutes: 30, Max: 2}, campaign.OutBusy: {AfterMinutes: 10, Max: 2},
		campaign.OutMachine: {AfterMinutes: 60, Max: 1}, campaign.OutAbandoned: {AfterMinutes: 60, Max: 1},
	}
}

// TestAIAgentCampaign500 is plan task P4-08's acceptance test in the simulator: a 500-number GB campaign run
// by an AI agent completes, the abandon rate stays inside the pack's 3%, every AI session is told to state
// that it is automated (the GB pack requires it), the AI never runs more sessions than allowed, contained
// calls are dispositioned by the AI and every finished attempt is queued for the CRM.
func TestAIAgentCampaign500(t *testing.T) {
	p := aiParams()
	w, st, c := setup(t, "ai_agent", 500, p, aiCampaign)
	ctx := context.Background()
	for _, r := range st.Records {
		r.Consent = map[string]bool{"ai_voice": true}
		_ = st.SaveRecord(ctx, "t", r)
	}
	w.Run(36*time.Hour, c.ID)

	open := 0
	for _, r := range st.Records {
		if r.Status != campaign.RecDone && r.Status != campaign.RecBlocked {
			open++
		}
	}
	if open > 0 {
		t.Fatalf("%d of 500 records not finished", open)
	}
	s, _ := w.Engine.Stats(c.ID)
	if s.Abandon.RatePct > 3.0 || w.MaxRatePct > 3.0 {
		t.Fatalf("abandon rate %.2f%% (max %.2f%%) over the GB pack's 3%%", s.Abandon.RatePct, w.MaxRatePct)
	}
	if w.AIStarted == 0 || w.AIContained == 0 || w.AIHandoffs == 0 {
		t.Fatalf("AI started %d, contained %d, handed over %d", w.AIStarted, w.AIContained, w.AIHandoffs)
	}
	if w.AIDisclosed != w.AIStarted {
		t.Fatalf("%d of %d AI sessions were told to disclose", w.AIDisclosed, w.AIStarted)
	}
	if w.AIMaxBusy > 10 {
		t.Fatalf("AI ran %d sessions at once, limit 10", w.AIMaxBusy)
	}
	byAI, pending, aiAttempts := 0, 0, 0
	for _, a := range st.Attempts {
		if a.Outcome == campaign.OutSkipped {
			continue
		}
		if a.CRMStatus != "pending" {
			t.Fatalf("attempt %s (%s) has CRM status %q, want pending", a.ID, a.Outcome, a.CRMStatus)
		}
		pending++
		if a.AIStartedAt != nil {
			aiAttempts++
			if a.AIAgentID != "renewals" || a.AISessionID == "" || a.AIOutcome == "" {
				t.Fatalf("AI attempt %s lacks its AI result: %+v", a.ID, a)
			}
		}
		if len(a.DispositionedBy) > 3 && a.DispositionedBy[:3] == "ai:" {
			byAI++
		}
	}
	if byAI == 0 {
		t.Fatal("no attempt was dispositioned by the AI agent")
	}
	t.Logf("dials=%d AI started=%d contained=%d handoffs=%d unavailable=%d maxBusy=%d abandon=%.2f%% (max %.2f%%) AI attempts=%d disposed by AI=%d CRM pending=%d",
		w.Dials, w.AIStarted, w.AIContained, w.AIHandoffs, w.AIUnavailable, w.AIMaxBusy, s.Abandon.RatePct, w.MaxRatePct, aiAttempts, byAI, pending)
}

// Without recorded consent for AI voice calls the GB pack blocks the number before any dial.
func TestAIAgentCampaignNeedsConsent(t *testing.T) {
	w, st, c := setup(t, "ai_agent", 20, aiParams(), aiCampaign)
	w.Run(10*time.Minute, c.ID)
	if w.Dials != 0 {
		t.Fatalf("%d dials without consent", w.Dials)
	}
	for _, r := range st.Records {
		if r.Status != campaign.RecBlocked || r.BlockReason != "no_consent" {
			t.Fatalf("record %s: %s/%s, want blocked/no_consent", r.ID, r.Status, r.BlockReason)
		}
	}
}

// Two lines per free AI session fill the AI faster; when the AI is full the caller goes to the people's queue
// (call.ai_unavailable) and the abandon rule still holds.
func TestAIAgentOverdialStaysLegal(t *testing.T) {
	p := aiParams()
	p.HumanRate = 0.5
	w, st, c := setup(t, "ai_agent", 2000, p, func(c *campaign.Campaign) {
		aiCampaign(c)
		c.Pacing.LinesPerAgent = 2
	})
	ctx := context.Background()
	for _, r := range st.Records {
		r.Consent = map[string]bool{"ai_voice": true}
		_ = st.SaveRecord(ctx, "t", r)
	}
	w.Run(3*time.Hour, c.ID)
	s, _ := w.Engine.Stats(c.ID)
	if s.Abandon.RatePct > 3.0 || w.MaxRatePct > 3.0 {
		t.Fatalf("abandon rate %.2f%% (max %.2f%%)", s.Abandon.RatePct, w.MaxRatePct)
	}
	if w.AIUnavailable == 0 {
		t.Fatal("expected some calls to find the AI full at two lines per session")
	}
	t.Logf("dials=%d AI started=%d unavailable=%d abandon=%.2f%% (max %.2f%%)", w.Dials, w.AIStarted, w.AIUnavailable, s.Abandon.RatePct, w.MaxRatePct)
}

// Best time to call (P4-11): a number that answers at 17:00 is held back until then; a number without history
// is dialled in the default order straight away; the holdout group is dialled straight away too and its
// attempts are marked "control".
func TestBestTimeDefersToTheNumbersHour(t *testing.T) {
	p := DefaultParams()
	p.Agents = 5
	w, st, c := setup(t, "progressive", 3, p, func(c *campaign.Campaign) { c.BestTime.Enabled = true })
	ctx := context.Background()
	// r000000 answered three times at 17:00 UTC (17:00 London in December).
	for i := 0; i < 3; i++ {
		_ = st.RecordDialHour(ctx, "t", "+447700000000", time.Date(2026, 12, 1+i, 17, 5, 0, 0, time.UTC), true)
	}
	w.Run(time.Minute, c.ID)
	r0 := st.Records["r000000"]
	if r0.Status != campaign.RecPending || r0.NextAttemptAt.Hour() != 17 {
		t.Fatalf("r000000: %s next %v, want pending until 17:xx", r0.Status, r0.NextAttemptAt)
	}
	for _, id := range []string{"r000001", "r000002"} {
		if st.Records[id].Attempts != 1 {
			t.Fatalf("%s should be dialled now (no history), attempts %d", id, st.Records[id].Attempts)
		}
	}
	w.Run(8*time.Hour, c.ID)
	var got *campaign.Attempt
	for _, a := range st.Attempts {
		if a.RecordID == "r000000" {
			if got == nil || a.DialedAt.Before(*got.DialedAt) {
				got = a
			}
		}
	}
	if got == nil || got.DialedAt.Hour() != 17 || got.BestTimeGroup != campaign.GroupBestTime || got.BestHour == nil || *got.BestHour != 17 {
		t.Fatalf("first attempt of r000000: %+v", got)
	}
	for _, a := range st.Attempts {
		if a.RecordID != "r000000" && a.BestTimeGroup != campaign.GroupNoHistory {
			t.Fatalf("attempt %s group %q, want no_history", a.ID, a.BestTimeGroup)
		}
	}
	// Every dial adds to the number's hours.
	h, _ := st.ContactHours(ctx, "t", "+447700000000")
	if h[17].Dials < 4 {
		t.Fatalf("hour 17 dials %d, want at least 4", h[17].Dials)
	}
}
