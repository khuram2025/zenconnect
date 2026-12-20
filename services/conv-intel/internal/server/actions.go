package server

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/actions"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/events"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/gateway"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// ---- copilot actions (build plan P2-11) ----------------------------------------------------
//
// The agent runs a catalogue action from the AI assist panel. conv-intel is the runtime (ADR 0023):
// it asks the AI gateway for the binding check under the person's permission and the copilot's
// (on_behalf_of), then invokes the action in services/integrations with the single-use grant. Every
// decided attempt is recorded (insight_copilot_actions) and audited with the person as actor, and a
// live event puts the result chip in the transcript.

// actionView is a catalogue entry as the agent desktop shows it.
type actionView struct {
	Name          string          `json:"name"`
	Description   string          `json:"description"`
	InputSchema   json.RawMessage `json:"input_schema"`
	Kind          string          `json:"kind"`
	Risk          string          `json:"risk"`
	Reversible    bool            `json:"reversible"`
	DefaultEffect string          `json:"default_effect"`
}

func (s *Server) listActions(w http.ResponseWriter, r *http.Request) {
	conv, ok := s.conversation(w, r)
	if !ok {
		return
	}
	ctx, tid := r.Context(), r.PathValue("tenant_id")
	out := struct {
		Available bool                    `json:"available"`
		Note      string                  `json:"note,omitempty"`
		Catalogue []actionView            `json:"catalogue"`
		Proposals []store.Suggestion      `json:"proposals"`
		Runs      []store.CopilotAction   `json:"runs"`
		Approvals []store.CopilotApproval `json:"approvals"`
	}{Catalogue: []actionView{}, Proposals: []store.Suggestion{}}
	cat, err := s.Actions.Catalogue(ctx, tid)
	switch {
	case errors.Is(err, actions.ErrDisabled) || s.Engine == nil || s.Engine.Gateway == nil:
		out.Note = "Actions are not set up on this system."
	case err != nil:
		s.Log.Warn("action catalogue", "err", err)
		out.Note = "The action catalogue could not be reached."
	default:
		out.Available = true
		for _, a := range cat {
			out.Catalogue = append(out.Catalogue, actionView(a))
		}
	}
	sugg, err := s.Store.Suggestions(ctx, tid, conv.ID)
	if err != nil {
		s.fail(w, err)
		return
	}
	for _, g := range sugg {
		if g.Kind == "action" && g.Action != nil {
			out.Proposals = append(out.Proposals, g)
		}
	}
	if out.Runs, err = s.Store.CopilotActions(ctx, tid, conv.ID); err != nil {
		s.fail(w, err)
		return
	}
	s.expireApprovals(ctx, tid)
	if out.Approvals, err = s.Store.CopilotApprovals(ctx, tid, conv.ID); err != nil {
		s.fail(w, err)
		return
	}
	for i := range out.Approvals {
		out.Approvals[i].Arguments = nil
	}
	writeJSON(w, 200, out)
}

func (s *Server) runAction(w http.ResponseWriter, r *http.Request) {
	c := claimsFrom(r.Context())
	if c.IsService() {
		problem(w, 403, "forbidden", "Only a signed-in person can run an action", "")
		return
	}
	conv, ok := s.conversation(w, r)
	if !ok {
		return
	}
	var in struct {
		Tool              string          `json:"tool"`
		Arguments         json.RawMessage `json:"arguments"`
		CustomerConfirmed bool            `json:"customer_confirmed"`
		SuggestionID      string          `json:"suggestion_id"`
	}
	if !decode(w, r, &in) {
		return
	}
	ctx, tid := r.Context(), r.PathValue("tenant_id")
	if s.Engine == nil || s.Engine.Gateway == nil {
		problem(w, 503, "unavailable", "Actions are not set up on this system", "no AI gateway")
		return
	}
	act, found, err := s.Actions.Find(ctx, tid, in.Tool)
	switch {
	case errors.Is(err, actions.ErrDisabled):
		problem(w, 503, "unavailable", "Actions are not set up on this system", "no integrations service")
		return
	case err != nil:
		s.Log.Warn("action catalogue", "err", err)
		problem(w, 503, "unavailable", "The action catalogue could not be reached", "")
		return
	case !found:
		problem(w, 422, "not_in_catalogue", "Only actions from the catalogue can run", "tool: not in the action catalogue")
		return
	}
	args := bytes.TrimSpace(in.Arguments)
	if len(args) == 0 || bytes.Equal(args, []byte("null")) {
		args = []byte("{}")
	}
	if len(args) > 4000 {
		problem(w, 422, "invalid", "arguments: at most 4000 bytes", "")
		return
	}
	if errs := validateArgs(act.InputSchema, args); len(errs) > 0 {
		writeJSON(w, 422, map[string]any{"type": "https://zenconnect.dev/errors/invalid", "title": "Check the action's fields",
			"status": 422, "code": "invalid", "detail": strings.Join(errs, "; "), "errors": errs})
		return
	}
	var suggestionID *string
	if in.SuggestionID != "" {
		if !uuidRe.MatchString(in.SuggestionID) {
			problem(w, 422, "invalid", "suggestion_id: not a proposal of this conversation", "")
			return
		}
		sugg, err := s.Store.Suggestions(ctx, tid, conv.ID)
		if err != nil {
			s.fail(w, err)
			return
		}
		ok := false
		for _, g := range sugg {
			ok = ok || (g.ID == in.SuggestionID && g.Action != nil && g.Action.Tool == act.Name)
		}
		if !ok {
			problem(w, 422, "invalid", "suggestion_id: not a proposal of this conversation for this action", "")
			return
		}
		suggestionID = &in.SuggestionID
	}

	roles := append([]string(nil), c.Roles...)
	sort.Strings(roles)
	saved, d, err := s.attempt(ctx, tid, conv, attempt{Action: act, Args: args, Person: gateway.Person{UserID: c.Subject, Roles: roles},
		CustomerConfirmed: in.CustomerConfirmed, SuggestionID: suggestionID, ToolCallID: "copilot-" + newID(), SelfApprove: true})
	if err != nil {
		s.fail(w, err)
		return
	}
	out := struct {
		store.CopilotAction
		Approval *store.CopilotApproval `json:"approval,omitempty"`
	}{CopilotAction: saved}
	if saved.Status == "needs_approval" && len(d.ApproverRoles) > 0 && s.ApprovalWait > 0 {
		// Route it to a supervisor (P3-04's approval queue) instead of dropping it.
		ap, err := s.Store.AddCopilotApproval(context.WithoutCancel(ctx), tid, store.CopilotApproval{ConversationID: conv.ID,
			CallID: conv.CallID, AgentExtension: conv.AgentExtension, SuggestionID: suggestionID, Tool: act.Name, Arguments: args,
			ArgsSHA256: saved.ArgsSHA256, Reasons: d.Reasons, ApproverRoles: d.ApproverRoles, ToolCallID: saved.ToolCallID,
			CustomerConfirmed: in.CustomerConfirmed, RequestedBy: c.Subject, RequestedRoles: roles}, s.ApprovalWait)
		if err != nil {
			s.Log.Warn("copilot approval: file", "tool", act.Name, "err", err)
		} else {
			out.Approval = &ap
			s.publishApproval(tid, "approval_requested", ap, nil)
		}
	}
	writeJSON(w, 200, out)
}

// attempt is one authorization + invocation of a catalogue action for a person.
type attempt struct {
	Action            actions.Action
	Args              []byte
	Person            gateway.Person
	Approvals         []gateway.Approval
	SelfApprove       bool // the person's own approval counts when they hold an approver role
	CustomerConfirmed bool
	SuggestionID      *string
	ToolCallID        string
	ApprovalID        *string
	ApprovedBy        *string
}

// attempt asks the AI gateway for the binding check under the person's permission and the copilot's
// (on_behalf_of), invokes the action with the grant on allow, records the outcome (row + audit) and
// publishes the transcript chip. It returns the record and the gateway's last decision.
func (s *Server) attempt(ctx context.Context, tid string, conv store.Conversation, at attempt) (store.CopilotAction, gateway.Decision, error) {
	started := time.Now()
	act, args := at.Action, at.Args
	rec := store.CopilotAction{SuggestionID: at.SuggestionID, Tool: act.Name, ArgsSHA256: argsHash(args), ToolCallID: at.ToolCallID,
		By: at.Person.UserID, ByRoles: at.Person.Roles, CustomerConfirmed: at.CustomerConfirmed, ApprovalID: at.ApprovalID,
		ApprovedBy: at.ApprovedBy}
	person := at.Person
	areq := gateway.AuthorizeRequest{TenantID: tid, ConversationID: conv.CallID, ToolCallID: rec.ToolCallID, Tool: act.Name,
		Arguments: args, CallerConfirmed: at.CustomerConfirmed, OnBehalfOf: &person, Approvals: at.Approvals}
	actx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 20*time.Second)
	defer cancel()
	d, err := s.Engine.Gateway.Authorize(actx, areq)
	if err == nil && d.Decision == "needs_approval" && at.SelfApprove {
		n := len(areq.Approvals)
		for _, role := range person.Roles {
			if slices.Contains(d.ApproverRoles, role) {
				areq.Approvals = append(areq.Approvals, gateway.Approval{Role: role, By: person.UserID})
			}
		}
		if len(areq.Approvals) > n {
			d, err = s.Engine.Gateway.Authorize(actx, areq)
		}
	}
	reason := func(msg string) *string { m := clipText(msg, 500); return &m }
	switch {
	case err != nil:
		var p *gateway.Problem
		if errors.As(err, &p) && p.Status < 500 {
			rec.Status, rec.Reason = "refused", reason(firstNonEmpty(p.Detail, "The AI gateway refused this action"))
		} else {
			s.Log.Warn("copilot action: authorization", "tool", act.Name, "err", err)
			rec.Status, rec.Reason = "failed", reason("The AI gateway could not be reached, nothing was changed")
		}
	case d.Decision == "allow":
		run := args
		if len(d.Arguments) > 0 && !bytes.Equal(d.Arguments, []byte("null")) {
			run = d.Arguments // the gateway's canonical arguments, which the grant is bound to
		}
		if d.GrantID != "" {
			rec.GrantID = &d.GrantID
		}
		res, err := s.Actions.Invoke(actx, tid, act.Name, run, d.Grant, conv.CallID, rec.ToolCallID)
		var p *actions.Problem
		switch {
		case err == nil:
			rec.Status = "succeeded"
			if res.RunID != "" {
				rec.RunID = &res.RunID
			}
			if len(res.Result) > 0 && len(res.Result) <= 8000 {
				rec.Result = res.Result
			}
		case errors.As(err, &p):
			rec.Status, rec.Reason = "failed", reason(firstNonEmpty(p.Title, "The action did not complete")+", nothing was changed")
			if p.Code == "validation_failed" && p.Detail != "" {
				rec.Reason = reason(p.Title + ": " + p.Detail)
			}
		default:
			s.Log.Warn("copilot action: invoke", "tool", act.Name, "err", err)
			rec.Status, rec.Reason = "failed", reason("The action service could not be reached, nothing was changed")
		}
	case d.Decision == "needs_confirmation":
		rec.Status, rec.Reason = "needs_confirmation", reason("Ask the customer to agree, tick Customer agreed and run it again. "+strings.Join(d.Reasons, "; "))
	case d.Decision == "needs_approval":
		who := strings.ReplaceAll(firstNonEmpty(strings.Join(d.ApproverRoles, " or "), "supervisor"), "_", " ")
		msg := fmt.Sprintf("Only a %s can run this. %s", who, strings.Join(d.Reasons, "; "))
		if at.SelfApprove && s.ApprovalWait > 0 && len(d.ApproverRoles) > 0 {
			msg = fmt.Sprintf("Sent to a %s for approval; it runs when they approve. %s", who, strings.Join(d.Reasons, "; "))
		}
		rec.Status, rec.Reason = "needs_approval", reason(msg)
	default:
		rec.Status, rec.Reason = "refused", reason(firstNonEmpty(strings.Join(d.Reasons, "; "), "Not allowed by policy"))
	}
	rec.Summary = actionSummary(act.Name, rec.Status, rec.Result)
	if rec.Status == "needs_approval" && at.SelfApprove && s.ApprovalWait > 0 && len(d.ApproverRoles) > 0 {
		rec.Summary = actionLabel(act.Name) + ": waiting for approval"
	}
	rec.DurationMS = int(time.Since(started).Milliseconds())
	saved, err := s.Store.AddCopilotAction(context.WithoutCancel(ctx), tid, conv.ID, conv.CallID, rec)
	if err != nil {
		return saved, d, err
	}
	s.publishRun(tid, conv, saved)
	return saved, d, nil
}

func (s *Server) publishRun(tid string, conv store.Conversation, saved store.CopilotAction) {
	s.Pub.Publish(tid, events.Event{Name: "action_run", CallID: conv.CallID, Data: map[string]any{
		"call_id": conv.CallID, "copilot_action_id": saved.ID, "tool": saved.Tool, "status": saved.Status, "summary": saved.Summary,
		"reason": saved.Reason, "run_id": saved.RunID, "suggestion_id": saved.SuggestionID, "by": saved.By,
		"approval_id": saved.ApprovalID, "approved_by": saved.ApprovedBy,
		"agent_extension": conv.AgentExtension, "queue_id": conv.QueueID, "at": saved.CreatedAt.UTC().Format(time.RFC3339Nano),
	}})
}

func actionLabel(tool string) string {
	return strings.ToUpper(tool[:1]) + strings.ReplaceAll(tool[1:], "_", " ")
}

// actionSummary is the transcript chip's text.
func actionSummary(tool, status string, result json.RawMessage) string {
	label := actionLabel(tool)
	switch status {
	case "refused":
		return label + ": not allowed"
	case "needs_confirmation":
		return label + ": needs the customer's agreement"
	case "needs_approval":
		return label + ": needs approval"
	case "failed":
		return label + ": failed"
	}
	var r map[string]any
	_ = json.Unmarshal(result, &r)
	str := func(k string) string {
		if v, ok := r[k]; ok && v != nil {
			return fmt.Sprint(v)
		}
		return ""
	}
	switch {
	case str("ticket_id") != "":
		return "Ticket " + str("ticket_id") + " opened"
	case str("booking_id") != "":
		return "Booking " + str("booking_id") + " made"
	case str("case_id") != "" && r["updated"] == true:
		return "Case " + str("case_id") + " updated"
	case r["found"] == false:
		return fmt.Sprintf("No %s %s found", str("object"), str("id"))
	case r["found"] == true:
		if rec, ok := r["record"].(map[string]any); ok {
			s := fmt.Sprintf("%v %v", rec["object"], rec["id"])
			if f, ok := rec["fields"].(map[string]any); ok && f["status"] != nil {
				s += fmt.Sprintf(": %v", f["status"])
			}
			return strings.ToUpper(s[:1]) + s[1:]
		}
	case str("count") != "":
		return fmt.Sprintf("%s: %s found", label, str("count"))
	case r["matches"] != nil:
		if m, ok := r["matches"].([]any); ok {
			return fmt.Sprintf("%s: %d found", label, len(m))
		}
	}
	return label + ": done"
}

// argsHash is sha256 of the canonical arguments (sorted keys), as integrations hashes them.
func argsHash(raw []byte) string {
	var v any
	if json.Unmarshal(raw, &v) == nil {
		var b bytes.Buffer
		enc := json.NewEncoder(&b)
		enc.SetEscapeHTML(false)
		if enc.Encode(v) == nil {
			raw = bytes.TrimRight(b.Bytes(), "\n")
		}
	}
	h := sha256.Sum256(raw)
	return hex.EncodeToString(h[:])
}

func newID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func firstNonEmpty(v ...string) string {
	for _, s := range v {
		if strings.TrimSpace(s) != "" {
			return s
		}
	}
	return ""
}

func clipText(s string, n int) string {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n-1]) + "…"
}

// validateArgs checks arguments against the catalogue's JSON schema subset (object, required,
// additionalProperties false, type, enum, minLength/maxLength, pattern, minimum/maximum), so the
// agent sees which field is wrong before anything is authorized. integrations checks again.
func validateArgs(schema json.RawMessage, raw []byte) []string {
	var sc struct {
		Required             []string                   `json:"required"`
		AdditionalProperties *bool                      `json:"additionalProperties"`
		Properties           map[string]json.RawMessage `json:"properties"`
	}
	_ = json.Unmarshal(schema, &sc)
	var args map[string]any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&args); err != nil || args == nil {
		return []string{"arguments: must be an object"}
	}
	var errs []string
	for _, k := range sc.Required {
		if v, ok := args[k]; !ok || v == nil || v == "" {
			errs = append(errs, k+": required")
		}
	}
	keys := make([]string, 0, len(args))
	for k := range args {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		ps, ok := sc.Properties[k]
		if !ok {
			if sc.AdditionalProperties != nil && !*sc.AdditionalProperties {
				errs = append(errs, k+": not a field of this action")
			}
			continue
		}
		if msg := checkValue(ps, args[k]); msg != "" {
			errs = append(errs, k+": "+msg)
		}
	}
	return errs
}

func checkValue(schema json.RawMessage, v any) string {
	var p struct {
		Type      string   `json:"type"`
		Enum      []any    `json:"enum"`
		MinLength *int     `json:"minLength"`
		MaxLength *int     `json:"maxLength"`
		Pattern   string   `json:"pattern"`
		Minimum   *float64 `json:"minimum"`
		Maximum   *float64 `json:"maximum"`
	}
	_ = json.Unmarshal(schema, &p)
	if len(p.Enum) > 0 {
		for _, e := range p.Enum {
			if fmt.Sprint(e) == fmt.Sprint(v) {
				return ""
			}
		}
		return "not one of the allowed values"
	}
	switch p.Type {
	case "string":
		s, ok := v.(string)
		if !ok {
			return "must be text"
		}
		n := utf8.RuneCountInString(s)
		if p.MinLength != nil && n < *p.MinLength {
			return fmt.Sprintf("at least %d characters", *p.MinLength)
		}
		if p.MaxLength != nil && n > *p.MaxLength {
			return fmt.Sprintf("at most %d characters", *p.MaxLength)
		}
		if p.Pattern != "" {
			if re, err := regexp.Compile(p.Pattern); err == nil && !re.MatchString(s) {
				return "not in the expected format"
			}
		}
	case "integer", "number":
		n, ok := v.(json.Number)
		if !ok {
			return "must be a number"
		}
		f, err := n.Float64()
		if err != nil || (p.Type == "integer" && strings.ContainsAny(n.String(), ".eE")) {
			return "must be a whole number"
		}
		if p.Minimum != nil && f < *p.Minimum {
			return fmt.Sprintf("at least %v", *p.Minimum)
		}
		if p.Maximum != nil && f > *p.Maximum {
			return fmt.Sprintf("at most %v", *p.Maximum)
		}
	case "boolean":
		if _, ok := v.(bool); !ok {
			return "must be true or false"
		}
	}
	return ""
}
