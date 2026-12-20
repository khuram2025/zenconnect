package campaign

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/compliance"
	"github.com/khuram2025/zenconnect/services/dialer/internal/pacing"
	"github.com/khuram2025/zenconnect/services/dialer/internal/phone"
)

// Campaigns run by an AI agent (build plan P4-08, ADR 0012 section 10).
//
// The dialer places the call as for any campaign (AMD, compliance, retries). On a live answer pbx-control opens
// a voice agent session for the campaign's AI agent instead of entering an ACD queue (on_answer type ai_agent).
// pbx-control publishes call.ai_started when the agent takes the call, which counts as "connected" for the
// abandon rule; if the AI cannot take it (off, down, at capacity) the caller goes to the agent's handover
// queue and the queue events decide as usual. The voice agent's voice.ended tells what happened (contained,
// handed to a person, abandoned, error), the flow outcome ("promised", "wrong_person", ...) and a summary.
// A contained call whose outcome is a campaign disposition code, or one of the campaign's success outcomes,
// is dispositioned by the AI ("ai:<agent>"); a call the AI handed over is dispositioned by the person.

// CRMGrace is how long after an attempt ends the CRM writer waits for the AI's report.
const CRMGrace = 15 * time.Second

// AIStats is an ai_agent campaign's live picture.
type AIStats struct {
	AgentID       string `json:"agent_id"`
	MaxConcurrent int    `json:"max_concurrent"`
	OnCalls       int    `json:"on_calls"` // answered calls still open (with the AI, or with a person after a handover)
	Dialling      int    `json:"dialling"`
}

// aiCounts returns dials in flight and answered calls still open (lock held).
func (e *Engine) aiCounts(campaignID string) (inFlight, busy int) {
	for _, a := range e.attempts {
		if a.CampaignID != campaignID {
			continue
		}
		switch {
		case a.AnsweredAt == nil:
			inFlight++
		case a.AMDResult != "machine":
			busy++
		}
	}
	return
}

// aiPlan paces an ai_agent campaign (lock held): one line per free AI session (pacing.lines_per_agent lines
// when set, 1-3), never more than pacing.max_lines in flight. While the abandon rate in the pack's window is
// at or above the target share of the limit, it drops back to one line per free session, which cannot
// produce an abandon while the AI agent has capacity.
func (e *Engine) aiPlan(r *run, now time.Time) pacing.Plan {
	c := r.c
	inFlight, busy := e.aiCounts(c.ID)
	slots := c.AI.MaxConcurrent
	lines := c.Pacing.LinesPerAgent
	if lines < 1 {
		lines = 1
	}
	if lines > 3 {
		lines = 3
	}
	why := ""
	target := c.Pacing.TargetAbandonPct
	if target <= 0 {
		target = 75
	}
	if lines > 1 && r.limitPct > 0 && r.pacer.Window.RatePct(now) >= r.limitPct*target/100 {
		lines, why = 1, "abandon rate near the limit: one line per free AI session"
	}
	free := slots - busy
	want := int(float64(free)*lines) - inFlight
	if c.Pacing.MaxLines > 0 && inFlight+want > c.Pacing.MaxLines {
		want = c.Pacing.MaxLines - inFlight
	}
	if want < 0 {
		want = 0
	}
	if why == "" {
		why = fmt.Sprintf("%d of %d AI sessions free, %.1f lines each", max(free, 0), slots, lines)
	}
	return pacing.Plan{Dials: want, Mode: compliance.ModeAIAgent, Why: why}
}

// aiOnAnswer is what pbx-control does with a live answer of an ai_agent campaign.
func aiOnAnswer(c Campaign, rec *Record, a *Attempt, rules compliance.Rules) OnAnswer {
	node := map[string]any{}
	if rules.AIDisclosureRequired || c.AI.Disclose {
		node["disclosure_required"] = true
	}
	if len(c.AI.Opening) > 0 {
		node["greeting"] = c.AI.Opening
	}
	if c.AI.Brief != "" {
		node["campaign_brief"] = c.AI.Brief
	}
	inputs := map[string]any{"direction": "outbound", "campaign": c.Name, "campaign_id": c.ID, "attempt_id": a.ID,
		"attempt_no": a.AttemptNo}
	if rec.ExternalRef != "" {
		inputs["customer_ref"] = rec.ExternalRef
	}
	for k, v := range rec.Fields { // the list's columns (name, amount due...), as the agent's screen shows them
		if len(inputs) >= 30 {
			break
		}
		if _, taken := inputs[k]; taken || !fieldKeyRe.MatchString(k) {
			continue
		}
		switch x := v.(type) {
		case string:
			if len(x) <= 200 {
				inputs[k] = x
			}
		case float64, bool, int:
			inputs[k] = x
		}
	}
	oa := OnAnswer{Type: "ai_agent", Value: c.AIAgentID, Language: c.AI.Language, Node: node, Inputs: inputs}
	if len(node) == 0 {
		oa.Node = nil
	}
	if c.QueueNumber != "" {
		oa.Fallback = &Target{Type: "queue", Value: c.QueueNumber}
	}
	return oa
}

// bestTime runs the best-time plan for a claimed record (P4-11).
func (e *Engine) bestTime(ctx context.Context, c Campaign, rec *Record, now time.Time) (string, int, time.Time) {
	hist, err := e.Store.ContactHours(ctx, e.TID, rec.Phone)
	if err != nil {
		e.log().Warn("contact hours", "err", err)
		return "", -1, time.Time{}
	}
	rules, err := e.rulesFor(ctx, c, rec.Phone)
	if err != nil {
		return "", -1, time.Time{}
	}
	zones, err := compliance.Zones(compliance.Callee{E164: rec.Phone, Timezone: rec.Timezone})
	if err != nil {
		if ctry, ok := phone.Lookup(rec.Phone); !ok || ctry.ISO == "" {
			return GroupNoHistory, -1, time.Time{}
		}
		zones = []*time.Location{time.UTC}
	}
	return BestTimePlan(c.BestTime, rec.ID, hist, rules, zones, now)
}

func applyAIResult(a *Attempt, r AIResult) {
	a.AIOutcome, a.AIFlowOutcome, a.AIHandoffReason = r.Outcome, r.FlowOutcome, r.HandoffReason
	if len(r.Summary) > 2000 {
		r.Summary = r.Summary[:2000]
	}
	a.AISummary, a.AIDisclosed = r.Summary, r.Disclosed
	if r.SessionID != "" {
		a.AISessionID = r.SessionID
	}
	if r.AgentID != "" && a.AIAgentID == "" {
		a.AIAgentID = r.AgentID
	}
	if !r.EndedAt.IsZero() {
		t := r.EndedAt
		a.AIEndedAt = &t
	}
}

// OnAIResult applies the voice agent's report (voice.ended) to the attempt of that call, if it is one of this
// tenant's campaign calls, and lets the AI disposition a call it finished itself. It reports whether the
// call belonged to a campaign.
func (e *Engine) OnAIResult(ctx context.Context, r AIResult) bool {
	if r.CallID == "" || !validAIOutcome(r.Outcome) {
		return false
	}
	e.lock()
	a := e.byCall[r.CallID]
	var attemptID, campaignID string
	if a != nil {
		applyAIResult(a, r)
		attemptID, campaignID = a.ID, a.CampaignID
	} else if ra, ok := e.recentAI[r.CallID]; ok {
		attemptID, campaignID = ra.attemptID, ra.campaignID
	}
	var c Campaign
	if run := e.runs[campaignID]; run != nil {
		c = run.c
	}
	e.unlock(ctx)
	if attemptID == "" {
		e.log().Info("voice.ended for a call that is not a campaign attempt here", "call", r.CallID)
		return false
	}
	if err := e.Store.SaveAIResult(ctx, e.TID, attemptID, r); err != nil {
		e.log().Error("save AI result", "attempt", attemptID, "err", err)
	} else {
		e.log().Info("AI result", "attempt", attemptID, "call", r.CallID, "outcome", r.Outcome, "flow_outcome", r.FlowOutcome)
	}
	if c.ID == "" || r.Outcome != "contained" {
		return true
	}
	code := aiDisposition(c, r.FlowOutcome)
	if code == "" {
		return true
	}
	if _, err := e.Dispose(ctx, c, attemptID, DispositionInput{Code: code, By: "ai:" + firstNonEmpty(r.AgentID, c.AIAgentID)}); err != nil {
		e.log().Info("AI disposition not applied", "attempt", attemptID, "code", code, "err", err)
	}
	return true
}

// provisionalAIResult turns pbx-control's call.ai_ended into an AI result for the attempt (open, or closed in the
// last two hours) when the voice agent's voice.ended has not filled it: how the session ended is known from
// the media side even if the runtime's report is late or lost (the runtime died, the bus dropped it). The
// runtime's own report replaces it when it comes (lock held).
func (e *Engine) provisionalAIResult(a *Attempt, ev CallEvent) {
	attemptID := ""
	switch {
	case a != nil:
		if a.AIOutcome != "" {
			return
		}
		attemptID = a.ID
	default:
		ra, ok := e.recentAI[ev.CallID]
		if !ok {
			return
		}
		attemptID = ra.attemptID
	}
	r := AIResult{CallID: ev.CallID, SessionID: ev.SessionID, AgentID: ev.AgentID, EndedAt: ev.At, Provisional: true}
	switch ev.Reason {
	case "handoff":
		r.Outcome, r.FlowOutcome = "handoff", "handoff"
	case "caller_hangup":
		r.Outcome, r.FlowOutcome = "abandoned", "hangup"
	case "no_end_frame": // the runtime vanished; pbx-control sent the caller to people
		r.Outcome, r.FlowOutcome, r.HandoffReason = "handoff", "handoff", "runtime_lost"
	default: // an end frame: the runtime finished the call
		if validAIOutcome(ev.Outcome) {
			r.Outcome = ev.Outcome
		} else {
			r.Outcome, r.FlowOutcome = "contained", ev.Outcome
		}
	}
	if a != nil {
		applyAIResult(a, r)
	}
	tid := e.TID
	e.later(func(ctx context.Context) {
		if err := e.Store.SaveAIResult(ctx, tid, attemptID, r); err != nil && !errors.Is(err, ErrNotFound) {
			e.log().Error("save provisional AI result", "attempt", attemptID, "err", err)
		}
	})
}

func validAIOutcome(o string) bool {
	switch o {
	case "contained", "handoff", "abandoned", "error":
		return true
	}
	return false
}

// aiDisposition maps the AI agent's call outcome to one of the campaign's dispositions: the code itself when
// the campaign has it (wrong_number, not_interested, do_not_call, ...), "success" for a success outcome.
// Callbacks need a time, which the AI does not give, so they stay for people.
func aiDisposition(c Campaign, flowOutcome string) string {
	o := strings.ToLower(strings.TrimSpace(flowOutcome))
	if o == "" {
		return ""
	}
	if o == "wrong_person" {
		o = "wrong_number"
	}
	if d, ok := c.Disposition(o); ok && !d.Callback {
		return d.Code
	}
	for _, s := range c.AI.SuccessOutcomes {
		if s == o {
			for _, d := range c.Dispositions {
				if d.Success && !d.Callback {
					return d.Code
				}
			}
		}
	}
	return ""
}

// fieldKeyRe limits which list columns become session inputs.
var fieldKeyRe = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]{0,39}$`)
