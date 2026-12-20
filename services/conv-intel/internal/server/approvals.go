package server

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/events"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/gateway"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// ---- copilot approvals (P2-11 with P3-04) -------------------------------------------------
//
// An agent's copilot action that the company reserves for a supervisor is filed as a request
// (insight_copilot_approvals). Supervisors list the waiting requests next to the voice agent's and decide;
// on approval conv-intel authorizes again for the agent with the supervisor's approval and runs the action,
// so the run, the grant and the audit name both people. Requests nobody answers expire (ApprovalWait).

func (s *Server) listApprovals(w http.ResponseWriter, r *http.Request) {
	ctx, tid := r.Context(), r.PathValue("tenant_id")
	s.expireApprovals(ctx, tid)
	items, err := s.Store.CopilotApprovals(ctx, tid, "")
	if sc := scopeFrom(ctx); sc != nil && err == nil {
		// A supervisor limited to their own queues decides only for their agents.
		items = slices.DeleteFunc(items, func(a store.CopilotApproval) bool {
			return a.AgentExtension == nil || !slices.Contains(sc.exts, *a.AgentExtension)
		})
	}
	s.respond(w, 200, map[string]any{"items": items, "wait_s": int(s.ApprovalWait.Seconds())}, err)
}

func (s *Server) decideApproval(w http.ResponseWriter, r *http.Request) {
	c := claimsFrom(r.Context())
	if c.IsService() {
		problem(w, 403, "forbidden", "Only a signed-in person can approve an action", "")
		return
	}
	var in struct {
		Approved *bool  `json:"approved"`
		Note     string `json:"note"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Approved == nil {
		problem(w, 422, "invalid", "approved: true or false is required", "")
		return
	}
	note := strings.TrimSpace(in.Note)
	if len([]rune(note)) > 500 {
		problem(w, 422, "invalid", "note: at most 500 characters", "")
		return
	}
	ctx, tid, id := r.Context(), r.PathValue("tenant_id"), r.PathValue("id")
	if !uuidRe.MatchString(id) {
		problem(w, 404, "not_found", "Not found", "")
		return
	}
	s.expireApprovals(ctx, tid)
	cur, err := s.Store.CopilotApproval(ctx, tid, id)
	if err != nil {
		s.fail(w, err)
		return
	}
	if sc := scopeFrom(ctx); sc != nil && (cur.AgentExtension == nil || !slices.Contains(sc.exts, *cur.AgentExtension)) {
		problem(w, 404, "not_found", "Not found", "")
		return
	}
	if c.Subject == cur.RequestedBy {
		problem(w, 403, "forbidden", "Someone else has to approve your own request", "")
		return
	}
	role := ""
	for _, rl := range c.Roles {
		if slices.Contains(cur.ApproverRoles, rl) {
			role = rl
			break
		}
	}
	if role == "" {
		problem(w, 403, "forbidden", "Only a "+strings.ReplaceAll(strings.Join(cur.ApproverRoles, " or "), "_", " ")+" can decide this", "")
		return
	}
	var notePtr *string
	if note != "" {
		notePtr = &note
	}
	ap, err := s.Store.ClaimCopilotApproval(context.WithoutCancel(ctx), tid, id, *in.Approved, c.Subject, role, notePtr)
	if errors.Is(err, store.ErrNotPending) {
		problem(w, 409, "not_pending", "This request was already decided or has expired", "")
		return
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	conv, err := s.Store.ConversationByID(ctx, tid, ap.ConversationID)
	if err != nil {
		s.fail(w, err)
		return
	}
	out := struct {
		Approval store.CopilotApproval `json:"approval"`
		Run      *store.CopilotAction  `json:"run"`
	}{Approval: ap}
	run, err := s.outcome(ctx, tid, conv, ap)
	if err != nil {
		s.Log.Warn("copilot approval: outcome", "approval", ap.ID, "err", err)
	} else {
		out.Run = &run
		out.Approval.CopilotActionID = &run.ID
		if err := s.Store.LinkApprovalRun(context.WithoutCancel(ctx), tid, ap.ID, run.ID); err != nil {
			s.Log.Warn("copilot approval: link run", "approval", ap.ID, "err", err)
		}
	}
	out.Approval.Arguments = nil
	s.publishApproval(tid, "approval_decided", out.Approval, out.Run)
	writeJSON(w, 200, out)
}

// outcome runs an approved request for the agent, or records why it did not run.
func (s *Server) outcome(ctx context.Context, tid string, conv store.Conversation, ap store.CopilotApproval) (store.CopilotAction, error) {
	person := gateway.Person{UserID: ap.RequestedBy, Roles: ap.RequestedRoles}
	notRun := func(status, msg string) (store.CopilotAction, error) {
		rec := store.CopilotAction{SuggestionID: ap.SuggestionID, Tool: ap.Tool, ArgsSHA256: ap.ArgsSHA256, ToolCallID: ap.ToolCallID,
			By: ap.RequestedBy, ByRoles: ap.RequestedRoles, CustomerConfirmed: ap.CustomerConfirmed, ApprovalID: &ap.ID,
			ApprovedBy: nil, Status: status}
		m := clipText(msg, 500)
		rec.Reason = &m
		rec.Summary = actionSummary(ap.Tool, status, nil)
		saved, err := s.Store.AddCopilotAction(context.WithoutCancel(ctx), tid, conv.ID, conv.CallID, rec)
		if err == nil {
			s.publishRun(tid, conv, saved)
		}
		return saved, err
	}
	switch ap.Status {
	case "refused":
		msg := "A " + strings.ReplaceAll(deref(ap.DecidedRole), "_", " ") + " refused this, nothing was changed"
		if ap.Note != nil {
			msg += ": " + *ap.Note
		}
		return notRun("refused", msg)
	case "expired":
		return notRun("refused", "Nobody approved this in time, nothing was changed")
	}
	if s.Engine == nil || s.Engine.Gateway == nil {
		return notRun("failed", "Actions are not set up on this system, nothing was changed")
	}
	act, found, err := s.Actions.Find(ctx, tid, ap.Tool)
	if err != nil || !found {
		return notRun("failed", "The action is no longer in the catalogue, nothing was changed")
	}
	saved, _, err := s.attempt(ctx, tid, conv, attempt{Action: act, Args: ap.Arguments, Person: person,
		Approvals: []gateway.Approval{{Role: deref(ap.DecidedRole), By: deref(ap.DecidedBy)}}, CustomerConfirmed: ap.CustomerConfirmed,
		SuggestionID: ap.SuggestionID, ToolCallID: ap.ToolCallID, ApprovalID: &ap.ID, ApprovedBy: ap.DecidedBy})
	return saved, err
}

// expireApprovals expires a company's overdue requests: the agent sees "not run" in the transcript.
func (s *Server) expireApprovals(ctx context.Context, tid string) {
	if s.Store == nil {
		return
	}
	expired, err := s.Store.ExpireCopilotApprovals(context.WithoutCancel(ctx), tid)
	if err != nil {
		s.Log.Warn("copilot approvals: expire", "tenant", tid, "err", err)
		return
	}
	for _, ap := range expired {
		conv, err := s.Store.ConversationByID(ctx, tid, ap.ConversationID)
		if err != nil {
			continue
		}
		run, err := s.outcome(ctx, tid, conv, ap)
		var rp *store.CopilotAction
		if err == nil {
			rp = &run
			ap.CopilotActionID = &run.ID
			_ = s.Store.LinkApprovalRun(context.WithoutCancel(ctx), tid, ap.ID, run.ID)
		}
		s.publishApproval(tid, "approval_expired", ap, rp)
	}
}

// ExpireLoop expires overdue requests of every company every period (until ctx ends).
func (s *Server) ExpireLoop(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		tenants, err := s.Store.ApprovalsDue(ctx)
		if err != nil {
			s.Log.Warn("copilot approvals: due", "err", err)
			continue
		}
		for _, tid := range tenants {
			s.expireApprovals(ctx, tid)
		}
	}
}

// publishApproval: zc.<tid>.insight.approval_requested | approval_decided | approval_expired. The
// arguments stay out of the event (supervisors read them from the list while the request waits).
func (s *Server) publishApproval(tid, name string, ap store.CopilotApproval, run *store.CopilotAction) {
	data := map[string]any{
		"call_id": ap.CallID, "copilot_approval_id": ap.ID, "tool": ap.Tool, "status": ap.Status, "requested_by": ap.RequestedBy,
		"agent_extension": ap.AgentExtension, "approver_roles": ap.ApproverRoles, "reasons": ap.Reasons,
		"expires_at": ap.ExpiresAt.UTC().Format(time.RFC3339Nano), "decided_by": ap.DecidedBy, "decided_role": ap.DecidedRole,
	}
	if run != nil {
		data["copilot_action_id"] = run.ID
		data["run_status"] = run.Status
		data["summary"] = run.Summary
	}
	s.Pub.Publish(tid, events.Event{Name: name, CallID: ap.CallID, Data: data})
}

func deref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}
