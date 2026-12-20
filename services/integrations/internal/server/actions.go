package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/customaction"
	"github.com/khuram2025/zenconnect/services/integrations/internal/engine"
	"github.com/khuram2025/zenconnect/services/integrations/internal/grant"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// ---- AI actions (ADR 0023) -------------------------------------------------------------
//
// Actions are offered to AI agents and the copilot through their runtime.
// The runtime gets "allow" and an action grant from the AI gateway's
// tool_authorizations, then calls invoke with the gateway's canonical
// arguments and the grant. Only service tokens may invoke. Write actions
// always need a grant; read actions check one when it is sent.

// Action declares one action.
type Action struct {
	Name          string               `json:"name"`
	Description   string               `json:"description"`
	InputSchema   map[string]any       `json:"input_schema"`
	Kind          string               `json:"kind"` // read | write
	Risk          string               `json:"risk"` // low | medium | high
	Reversible    bool                 `json:"reversible"`
	Undo          string               `json:"undo,omitempty"`
	Idempotency   string               `json:"idempotency"` // tool_call | none
	Capability    connector.Capability `json:"capability"`
	DefaultEffect string               `json:"default_effect"`
	// SideEffects is the older field ("none" for reads), kept for readers of v1.
	SideEffects string `json:"side_effects"`
	// RatePerMinute caps runs per company and action (0: the kind's default).
	RatePerMinute int `json:"rate_per_minute"`
	// UndoWindowSeconds: how long after a run its undo is offered (reversible actions).
	UndoWindowSeconds int `json:"undo_window_seconds,omitempty"`
	// OnlyFor limits who may run it (service subjects, e.g. service:dialer); empty: any service.
	OnlyFor []string `json:"only_for,omitempty"`

	run func(s *Server, ctx context.Context, tid string, args json.RawMessage, ic invocation) (outcome, error)
}

// invocation is what an action knows about the call beyond its arguments.
type invocation struct {
	ConversationID string
	IdempotencyKey string
	// DryRun: check the arguments and the target system, change nothing.
	DryRun bool
	// By names who asked (a service subject or a person's user id), for undo records.
	By string
	// Queued: the write queue is sending a kept write again (P3-14); it is not queued a second time.
	Queued bool
}

// outcome is what one run produced.
type outcome struct {
	Result       any
	Ref          map[string]any
	Undo         *undoPlan // set when the change can be reversed
	ConnectionID string
	Connector    string
}

var actions = []Action{
	{
		Name:        "crm_lookup_contact",
		Description: "Find the caller's record in the connected CRMs by phone number. Returns names, companies and record links.",
		InputSchema: map[string]any{
			"type": "object", "additionalProperties": false, "required": []string{"phone"},
			"properties": map[string]any{"phone": map[string]any{"type": "string", "description": "Phone number, ideally E.164"}},
		},
		Kind: "read", Risk: "low", Reversible: true, Idempotency: "none", Capability: connector.CapContactLookup,
		DefaultEffect: "allow", SideEffects: "none", run: runLookup,
	},
	{
		Name:        "create_ticket",
		Description: "Open a support ticket for the customer in the connected helpdesk or CRM. Returns the ticket number.",
		InputSchema: map[string]any{
			"type": "object", "additionalProperties": false, "required": []string{"subject"},
			"properties": map[string]any{
				"subject":  map[string]any{"type": "string", "minLength": 3, "maxLength": 120},
				"details":  map[string]any{"type": "string", "maxLength": 1000},
				"priority": map[string]any{"enum": []string{"normal", "high"}},
			},
		},
		Kind: "write", Risk: "medium", Reversible: false, Idempotency: "tool_call", Capability: connector.CapTicketCreate,
		DefaultEffect: "confirm", SideEffects: "creates a ticket", run: runCreateTicket,
	},
}

func actionByName(name string) (Action, bool) {
	for _, a := range actions {
		if a.Name == name {
			return a, true
		}
	}
	return Action{}, false
}

func (s *Server) listTools(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, 200, map[string]any{"items": actions, "next_cursor": nil})
}

// strictArgs decodes an action's arguments, refusing unknown fields.
func strictArgs(raw json.RawMessage, v any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return err
	}
	if dec.More() {
		return errors.New("trailing data")
	}
	return nil
}

var errArgs = errors.New("invalid arguments")

func runLookup(s *Server, ctx context.Context, tid string, raw json.RawMessage, _ invocation) (outcome, error) {
	var a struct {
		Phone string `json:"phone"`
	}
	if err := strictArgs(raw, &a); err != nil {
		return outcome{}, errArgs
	}
	res, err := s.Engine.Lookup(ctx, tid, a.Phone)
	if err != nil {
		return outcome{}, err
	}
	// Give the model only what it needs: no internal ids or owner ids.
	type slim struct {
		Name    string `json:"name"`
		Type    string `json:"type"`
		Company string `json:"company,omitempty"`
		Source  string `json:"source"`
	}
	out := []slim{}
	for _, m := range res.Matches {
		out = append(out, slim{Name: m.DisplayName, Type: m.Type, Company: m.Company, Source: m.Connector})
	}
	return outcome{Result: map[string]any{"phone": res.Phone, "matches": out}, Ref: map[string]any{"matches": len(out)}}, nil
}

func runCreateTicket(s *Server, ctx context.Context, tid string, raw json.RawMessage, ic invocation) (outcome, error) {
	var a struct {
		Subject  string `json:"subject"`
		Details  string `json:"details"`
		Priority string `json:"priority"`
	}
	if err := strictArgs(raw, &a); err != nil || len(strings.TrimSpace(a.Subject)) < 3 || len(a.Subject) > 120 ||
		len(a.Details) > 1000 || (a.Priority != "" && a.Priority != "normal" && a.Priority != "high") {
		return outcome{}, errArgs
	}
	if ic.DryRun {
		// The helpdesk has no dry run; the arguments are checked and nothing is sent.
		return outcome{Result: map[string]any{"dry_run": true, "would": map[string]any{"create": "ticket", "subject": strings.TrimSpace(a.Subject)}}}, nil
	}
	t, err := s.Engine.CreateTicket(ctx, tid, connector.TicketRequest{
		IdempotencyKey: ic.IdempotencyKey, Subject: strings.TrimSpace(a.Subject), Details: a.Details,
		Priority: a.Priority, ConversationID: ic.ConversationID,
	})
	o := outcome{Ref: map[string]any{"connector": t.Connector, "connection_id": t.ConnectionID}, ConnectionID: t.ConnectionID, Connector: t.Connector}
	if err != nil {
		return o, err
	}
	o.Ref["ticket_id"] = t.ID
	result := map[string]any{"ticket_id": t.ID, "created": true}
	if t.URL != "" {
		result["url"] = t.URL
	}
	o.Result = result
	return o, nil
}

func (s *Server) invokeTool(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	act, ok := actionByName(r.PathValue("tool"))
	if !ok {
		problem(w, 404, "not_found", "Unknown tool", "")
		return
	}
	var req struct {
		Arguments      json.RawMessage `json:"arguments"`
		Grant          string          `json:"grant"`
		ConversationID string          `json:"conversation_id"`
		ToolCallID     string          `json:"tool_call_id"`
		DryRun         bool            `json:"dry_run"`
		// AuthorizationID is the v1 field; it was never checked and is ignored.
		AuthorizationID string `json:"authorization_id"`
	}
	if !decode(w, r, &req) {
		return
	}
	if len(bytes.TrimSpace(req.Arguments)) == 0 || bytes.Equal(bytes.TrimSpace(req.Arguments), []byte("null")) {
		req.Arguments = json.RawMessage(`{}`)
	}
	source := ""
	if c := claimsOf(r); c != nil {
		source = c.Subject
	}
	argsHash, _ := grant.ArgsHash(req.Arguments)
	detail := map[string]any{
		"tool": act.Name, "kind": act.Kind, "risk": act.Risk, "source": source, "args_sha256": argsHash,
		"conversation_id": req.ConversationID, "tool_call_id": req.ToolCallID,
	}
	refuse := func(status int, code, title, reason string) {
		detail["outcome"], detail["error"] = "refused", reason
		s.auditAction(r, tid, "ai.action.refused", act.Name, detail)
		problem(w, status, code, title, reason)
	}

	if req.DryRun {
		// Nothing changes, so no grant is needed (and none is used up); the run is audited as checked.
		detail["dry_run"] = true
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()
		o, err := act.run(s, ctx, tid, req.Arguments, invocation{ConversationID: req.ConversationID, DryRun: true, By: source})
		s.finishInvoke(w, r, tid, act, detail, o, err, nil, nil)
		return
	}
	if wait := s.limiter().take(tid, act, time.Now()); wait > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(int(wait.Seconds())+1))
		refuse(429, "rate_limited", "This action ran too often in the last minute", "rate limit")
		return
	}

	if len(act.OnlyFor) > 0 && !slices.Contains(act.OnlyFor, source) {
		refuse(403, "caller_not_allowed", "This action is only run by "+strings.Join(act.OnlyFor, ", "), "caller not allowed")
		return
	}

	var g *grant.Claims
	if act.Kind == "write" || req.Grant != "" || s.RequireGrantForReads {
		if req.Grant == "" {
			refuse(403, "grant_required", "This action needs an action grant from the AI gateway", "no grant")
			return
		}
		var err error
		g, err = s.Grants.Consume(req.Grant, tid, act.Name, req.Arguments)
		if g != nil {
			detail["grant_id"], detail["effect"], detail["caller_confirmed"], detail["approvals"] =
				g.ID, g.Effect, g.CallerConfirmed, g.Approvals
			if g.OnBehalfOf != "" {
				detail["on_behalf_of"] = g.OnBehalfOf
			}
			if req.ConversationID == "" {
				detail["conversation_id"] = g.ConversationID
			}
			if req.ToolCallID == "" {
				detail["tool_call_id"] = g.ToolCallID
			}
		}
		if g != nil && len(act.OnlyFor) > 0 && !slices.Contains(act.OnlyFor, g.Source) {
			refuse(403, "grant_invalid", "The action grant does not allow this call", "grant issued to another caller")
			return
		}
		switch {
		case errors.Is(err, grant.ErrUsed) && act.Kind == "write":
			// The runtime sent the same call again (a lost reply): the run log answers with the first
			// result and nothing runs a second time (P3-02).
			detail["grant_reused"] = true
		case errors.Is(err, grant.ErrUsed):
			refuse(409, "grant_used", "This action grant was already used", "grant already used")
			return
		case err != nil:
			refuse(403, "grant_invalid", "The action grant does not allow this call", err.Error())
			return
		}
	}

	ic := invocation{ConversationID: req.ConversationID, By: source}
	if g != nil {
		if ic.ConversationID == "" {
			ic.ConversationID = g.ConversationID
		}
		ic.IdempotencyKey = idempotencyKey(tid, ic.ConversationID, g.ToolCallID, g.ID)
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	// Write actions run once per idempotency key: a retry (with a fresh grant for the same tool call)
	// gets the first run's result back instead of a second change.
	var run *store.ActionRun
	if act.Kind == "write" {
		got, created, err := s.Store.BeginActionRun(ctx, store.ActionRun{TenantID: tid, Tool: act.Name, IdempotencyKey: ic.IdempotencyKey,
			ArgsSHA256: argsHash, ConversationID: ic.ConversationID, Source: source, Approved: g != nil && len(g.Approvals) > 0}, 2*time.Minute)
		if err != nil {
			s.internal(w, r, err)
			return
		}
		detail["run_id"] = got.ID
		if !created {
			switch {
			case got.ArgsSHA256 != argsHash:
				refuse(409, "idempotency_conflict", "This tool call already ran with other arguments", "idempotency key reused with other arguments")
			case got.Status == store.RunRunning:
				refuse(409, "in_progress", "This tool call is still running", "a run with this key is in progress")
			default:
				s.replay(w, r, tid, act, detail, got, g)
			}
			return
		}
		run = &got
	}
	o, err := act.run(s, ctx, tid, req.Arguments, ic)
	var q *queueable
	if run != nil && errors.As(err, &q) && s.queueWrite(w, r, tid, act, detail, req.Arguments, ic, *run, g, o, q) {
		return
	}
	s.finishInvoke(w, r, tid, act, detail, o, err, g, run)
}

// finishInvoke records the run (write actions), audits it and answers.
func (s *Server) finishInvoke(w http.ResponseWriter, r *http.Request, tid string, act Action, detail map[string]any,
	o outcome, err error, g *grant.Claims, run *store.ActionRun) {
	for k, v := range o.Ref {
		detail[k] = v
	}
	if run != nil {
		f := runFinish(act, o, err)
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
		if ferr := s.Store.FinishActionRun(ctx, tid, run.ID, f); ferr != nil {
			s.Log.Error("finish action run", "tool", act.Name, "run", run.ID, "err", ferr)
		}
		cancel()
		if f.UndoUntil != nil {
			detail["undo_until"] = f.UndoUntil.Format(time.RFC3339)
		}
	}
	s.countInvoke(tid, act, detail, o, err, g)
	audit := "ai.action.executed"
	if detail["dry_run"] == true {
		audit = "ai.action.checked"
	}
	switch {
	case err == nil:
		detail["outcome"] = "executed"
		if detail["dry_run"] == true {
			detail["outcome"] = "checked"
		}
		s.auditAction(r, tid, audit, act.Name, detail)
		out := map[string]any{"result": trimForModel(o.Result)}
		if g != nil {
			out["grant_id"] = g.ID
		}
		if run != nil {
			out["run_id"] = run.ID
			if u, ok := detail["undo_until"]; ok {
				out["undo_until"] = u
			}
		}
		writeJSON(w, 200, out)
	case errors.Is(err, errArgs):
		detail["outcome"], detail["error"] = "refused", "invalid arguments"
		s.auditAction(r, tid, "ai.action.refused", act.Name, detail)
		problem(w, 422, "validation_failed", "Invalid arguments", "")
	case errors.Is(err, engine.ErrBadPhone):
		detail["outcome"], detail["error"] = "refused", "not a phone number"
		s.auditAction(r, tid, "ai.action.refused", act.Name, detail)
		problem(w, 422, "validation_failed", "Invalid phone", "", connector.FieldError{Field: "arguments.phone", Message: "not a phone number"})
	case errors.Is(err, customaction.ErrInput):
		detail["outcome"], detail["error"] = "refused", "invalid input"
		s.auditAction(r, tid, "ai.action.refused", act.Name, detail)
		var ie *customaction.InputError
		errors.As(err, &ie)
		problem(w, 422, "validation_failed", "Invalid input for this action", "", ie.Errors...)
	case errors.Is(err, errNoCustomAction):
		detail["outcome"], detail["error"] = "refused", err.Error()
		s.auditAction(r, tid, "ai.action.refused", act.Name, detail)
		problem(w, 404, "unknown_action", "No enabled custom action with this name", "")
	case errors.Is(err, engine.ErrNoTicketConnection), errors.Is(err, engine.ErrNoRecordConnection):
		detail["outcome"], detail["error"] = "failed", err.Error()
		s.auditAction(r, tid, "ai.action.failed", act.Name, detail)
		problem(w, 409, "no_connection", "No connection is set up for this action", err.Error())
	case errors.Is(err, connector.ErrVersionConflict):
		detail["outcome"], detail["error"] = "failed", err.Error()
		s.auditAction(r, tid, "ai.action.failed", act.Name, detail)
		problem(w, 409, "version_conflict", "The record changed in the meantime", err.Error())
	case errors.Is(err, errUndo):
		detail["outcome"], detail["error"] = "refused", err.Error()
		s.auditAction(r, tid, "ai.action.refused", act.Name, detail)
		var ue *undoError
		errors.As(err, &ue)
		problem(w, ue.status, ue.code, ue.title, ue.Error())
	default:
		detail["outcome"], detail["error"] = "failed", truncate(err.Error(), 300)
		s.auditAction(r, tid, "ai.action.failed", act.Name, detail)
		if k := connector.KindOf(err); k != "" {
			label, say := "system", ""
			var q *queueable
			if errors.As(err, &q) {
				label, say = q.label, q.say
			}
			if say == "" {
				say = unavailableSay(label, false)
			}
			problemExt(w, 502, string(k), "The connected system did not complete the action", truncate(err.Error(), 300), map[string]any{
				"customer_message": say, "offer_person": connector.Retryable(err) || k == connector.KindAuth || k == connector.KindConfig,
			})
			return
		}
		s.internal(w, r, err)
	}
}

// runFinish is what a run's row records for an outcome.
func runFinish(act Action, o outcome, err error) store.RunFinish {
	f := store.RunFinish{Status: store.RunSucceeded, ConnectionID: o.ConnectionID, Connector: o.Connector, Ref: o.Ref}
	if err != nil {
		f.Status, f.Error = store.RunFailed, err.Error()
		return f
	}
	f.Result, _ = json.Marshal(trimForModel(o.Result))
	if o.Undo != nil && act.UndoWindowSeconds > 0 {
		f.Undo, _ = json.Marshal(o.Undo)
		until := time.Now().Add(time.Duration(act.UndoWindowSeconds) * time.Second).UTC()
		f.UndoUntil = &until
	}
	return f
}

// countInvoke adds the call to the hourly activity counters behind the
// Integrations overview (P3-11). Dry runs and refusals before the connected
// system was reached are not counted.
func (s *Server) countInvoke(tid string, act Action, detail map[string]any, o outcome, err error, g *grant.Claims) {
	if s.Engine == nil || detail["dry_run"] == true {
		return
	}
	actor := store.ActorAI
	if g == nil {
		src, _ := detail["source"].(string)
		actor = engine.ActorOf(src)
	}
	switch {
	case err == nil:
		kind := store.ActRead
		if act.Kind == "write" {
			kind = store.ActWrite
		}
		s.Engine.Count(tid, o.ConnectionID, kind, actor)
		if g != nil && len(g.Approvals) > 0 {
			s.Engine.Count(tid, o.ConnectionID, store.ActApproved, actor)
		}
	case errors.Is(err, errArgs), errors.Is(err, engine.ErrBadPhone), errors.Is(err, errUndo), errors.Is(err, customaction.ErrInput),
		errors.Is(err, errNoCustomAction):
	default:
		s.Engine.Count(tid, o.ConnectionID, store.ActFailed, actor)
	}
}

// replay answers a retried write with the first run's result (nothing runs again).
func (s *Server) replay(w http.ResponseWriter, r *http.Request, tid string, act Action, detail map[string]any, run store.ActionRun, g *grant.Claims) {
	if run.Status == store.RunFailed {
		// Only reached when the arguments differ; a failed run with the same arguments is claimed again.
		problem(w, 409, "idempotency_conflict", "This tool call already ran with other arguments", "")
		return
	}
	detail["outcome"], detail["replayed"] = "replayed", true
	for k, v := range run.Ref {
		detail[k] = v
	}
	s.auditAction(r, tid, "ai.action.replayed", act.Name, detail)
	var result any
	_ = json.Unmarshal(run.Result, &result)
	out := map[string]any{"result": result, "run_id": run.ID, "replayed": true}
	if g != nil {
		out["grant_id"] = g.ID
	}
	if run.Status == store.RunQueued {
		out["queued"] = true
	}
	if run.Status == store.RunUndone {
		out["undone"] = true
	} else if run.UndoUntil != nil {
		out["undo_until"] = run.UndoUntil.UTC().Format(time.RFC3339)
	}
	writeJSON(w, 200, out)
}

// idempotencyKey is stable for one tool call of one conversation, so a
// runtime that retries the same call does not open a second ticket.
func idempotencyKey(tid, conv, toolCallID, grantID string) string {
	if conv == "" || toolCallID == "" {
		return grantID
	}
	sum := sha256.Sum256([]byte(tid + "|" + conv + "|" + toolCallID))
	return hex.EncodeToString(sum[:16])
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

// auditAction writes the audit_log row and publishes the matching event
// (integration.action.executed|failed|refused). Arguments and results are
// never stored: they can hold customer data; args_sha256 proves which ran.
func (s *Server) auditAction(r *http.Request, tid, action, tool string, detail map[string]any) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer cancel()
	if err := s.Store.AppendAudit(ctx, tid, store.AuditEntry{Action: action, Target: "action/" + tool, Detail: detail}); err != nil {
		s.Log.Error("audit action", "tool", tool, "action", action, "err", err)
	}
	s.Engine.Bus().Publish(ctx, tid, "integration.action."+strings.TrimPrefix(action, "ai.action."), correlationID(r), "action/"+tool, detail)
}
