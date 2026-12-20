package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/engine"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// ---- record actions, undo, rate limits and trimming (build plan P3-02, ADR 0023 section 7) ----------
//
// Record actions read and change bookings, cases and orders in a connected system that implements the
// record capabilities (the built-in sandbox today; Oracle, Dynamics and Salesforce in P3). Write actions
// run once per idempotency key (store.ActionRuns), offer a dry run, and record how to undo them: the
// connection, the record and the values to put back, guarded by the record's version.

const undoWindow = 24 * 60 * 60 // seconds an undo is offered

func init() {
	actions = append(actions,
		Action{
			Name:        "get_record",
			Description: "Read one booking, case, order or call activity by its id. Returns its fields, or found=false.",
			InputSchema: obj([]string{"object", "id"}, map[string]any{
				"object": map[string]any{"enum": []string{"booking", "case", "order", "activity"}},
				"id":     map[string]any{"type": "string", "pattern": `^[A-Za-z0-9-]{1,40}$`},
			}),
			Kind: "read", Risk: "low", Reversible: false, Idempotency: "none", Capability: connector.CapRecordRead,
			DefaultEffect: "allow", SideEffects: "none", run: runGetRecord,
		},
		Action{
			Name:        "search_records",
			Description: "Find bookings, cases, orders or call activities of a customer by phone number, optionally by status. At most 10.",
			InputSchema: obj([]string{"object"}, map[string]any{
				"object":         map[string]any{"enum": []string{"booking", "case", "order"}},
				"customer_phone": map[string]any{"type": "string", "pattern": `^\+?[0-9]{6,15}$`},
				"status":         map[string]any{"type": "string", "maxLength": 30},
				"limit":          map[string]any{"type": "integer", "minimum": 1, "maximum": 10},
			}),
			Kind: "read", Risk: "low", Reversible: false, Idempotency: "none", Capability: connector.CapRecordRead,
			DefaultEffect: "allow", SideEffects: "none", run: runSearchRecords,
		},
		Action{
			Name:        "create_booking",
			Description: "Book an appointment for the customer. Returns the booking id. Can be undone for 24 hours.",
			InputSchema: obj([]string{"customer_phone", "service", "start"}, map[string]any{
				"customer_phone": map[string]any{"type": "string", "pattern": `^\+?[0-9]{6,15}$`},
				"customer_name":  map[string]any{"type": "string", "maxLength": 80},
				"service":        map[string]any{"type": "string", "minLength": 3, "maxLength": 80},
				"start":          map[string]any{"type": "string", "format": "date-time"},
				"duration_min":   map[string]any{"type": "integer", "minimum": 15, "maximum": 480},
				"notes":          map[string]any{"type": "string", "maxLength": 500},
			}),
			Kind: "write", Risk: "medium", Reversible: true, Undo: "undo_action", Idempotency: "tool_call",
			Capability: connector.CapRecordWrite, DefaultEffect: "confirm", SideEffects: "creates a booking",
			UndoWindowSeconds: undoWindow, run: runCreateBooking,
		},
		Action{
			Name:        "update_case",
			Description: "Change a support case's status or priority, or add a note. Can be undone for 24 hours.",
			InputSchema: obj([]string{"case_id"}, map[string]any{
				"case_id":  map[string]any{"type": "string", "pattern": `^[A-Za-z0-9-]{1,40}$`},
				"status":   map[string]any{"enum": []string{"open", "pending", "resolved", "closed"}},
				"priority": map[string]any{"enum": []string{"normal", "high", "urgent"}},
				"note":     map[string]any{"type": "string", "maxLength": 500},
			}),
			Kind: "write", Risk: "medium", Reversible: true, Undo: "undo_action", Idempotency: "tool_call",
			Capability: connector.CapRecordWrite, DefaultEffect: "confirm", SideEffects: "changes a case",
			UndoWindowSeconds: undoWindow, run: runUpdateCase,
		},
		Action{
			Name: "log_call_outcome",
			Description: "Log the result of an outbound campaign call on the customer in the connected CRM or ERP: who " +
				"handled it, the outcome and a short summary. One record per call attempt (the attempt id is the key).",
			InputSchema: callOutcomeSchema,
			Kind:        "write", Risk: "low", Reversible: false, Idempotency: "tool_call", Capability: connector.CapRecordWrite,
			DefaultEffect: "allow", SideEffects: "creates a call activity record", RatePerMinute: 600,
			OnlyFor: []string{"service:dialer"}, run: runLogCallOutcome,
		},
		Action{
			Name:        "undo_action",
			Description: "Reverse an earlier booking or case change by its run id, within 24 hours, if nobody changed the record since.",
			InputSchema: obj([]string{"run_id"}, map[string]any{
				"run_id": map[string]any{"type": "string", "pattern": `^[0-9a-f-]{36}$`},
			}),
			Kind: "write", Risk: "medium", Reversible: false, Idempotency: "tool_call", Capability: connector.CapRecordWrite,
			DefaultEffect: "confirm", SideEffects: "reverses an earlier action", RatePerMinute: 10, run: runUndoAction,
		},
	)
}

func obj(required []string, props map[string]any) map[string]any {
	return map[string]any{"type": "object", "additionalProperties": false, "required": required, "properties": props}
}

var (
	reRecordID = regexp.MustCompile(`^[A-Za-z0-9-]{1,40}$`)
	rePhone    = regexp.MustCompile(`^\+?[0-9]{6,15}$`)
	reRunID    = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	objects    = map[string]bool{"booking": true, "case": true, "order": true, "activity": true}
)

// recordView is what the model sees of a record.
func recordView(rec connector.Record) map[string]any {
	out := map[string]any{"object": rec.Object, "id": rec.ID, "fields": rec.Fields}
	if rec.URL != "" {
		out["url"] = rec.URL
	}
	return out
}

func runGetRecord(s *Server, ctx context.Context, tid string, raw json.RawMessage, _ invocation) (outcome, error) {
	var a struct {
		Object string `json:"object"`
		ID     string `json:"id"`
	}
	if err := strictArgs(raw, &a); err != nil || !objects[a.Object] || !reRecordID.MatchString(a.ID) {
		return outcome{}, errArgs
	}
	recs, err := s.Engine.RecordsFor(ctx, tid, a.Object, false, "")
	if err != nil {
		return outcome{}, err
	}
	o := outcome{ConnectionID: recs.ConnectionID, Connector: recs.Connector, Ref: map[string]any{"connector": recs.Connector, "connection_id": recs.ConnectionID}}
	var rec connector.Record
	err = retry(ctx, nil, func() error {
		var e error
		rec, e = recs.Reader.GetRecord(ctx, a.Object, a.ID)
		recs.Done(e)
		return e
	})
	if errors.Is(err, connector.ErrRecordNotFound) {
		o.Result = map[string]any{"found": false, "object": a.Object, "id": a.ID}
		return o, nil
	}
	if err != nil {
		return o, err
	}
	o.Result = map[string]any{"found": true, "record": recordView(rec)}
	return o, nil
}

func runSearchRecords(s *Server, ctx context.Context, tid string, raw json.RawMessage, _ invocation) (outcome, error) {
	var a struct {
		Object        string `json:"object"`
		CustomerPhone string `json:"customer_phone"`
		Status        string `json:"status"`
		Limit         int    `json:"limit"`
	}
	if err := strictArgs(raw, &a); err != nil || !objects[a.Object] || (a.CustomerPhone != "" && !rePhone.MatchString(a.CustomerPhone)) ||
		len(a.Status) > 30 || a.Limit < 0 || a.Limit > 10 {
		return outcome{}, errArgs
	}
	if a.Limit == 0 {
		a.Limit = 5
	}
	q := connector.RecordQuery{Where: map[string]string{}, Limit: a.Limit}
	if a.CustomerPhone != "" {
		q.Where["customer_phone"] = normalPhone(a.CustomerPhone)
	}
	if a.Status != "" {
		q.Where["status"] = a.Status
	}
	recs, err := s.Engine.RecordsFor(ctx, tid, a.Object, false, "")
	if err != nil {
		return outcome{}, err
	}
	o := outcome{ConnectionID: recs.ConnectionID, Connector: recs.Connector, Ref: map[string]any{"connector": recs.Connector, "connection_id": recs.ConnectionID}}
	var found []connector.Record
	err = retry(ctx, nil, func() error {
		var e error
		found, e = recs.Reader.SearchRecords(ctx, a.Object, q)
		recs.Done(e)
		return e
	})
	if err != nil {
		return o, err
	}
	list := make([]any, 0, len(found))
	for _, rec := range found {
		list = append(list, recordView(rec))
	}
	o.Ref["matches"] = len(found)
	o.Result = map[string]any{"records": list, "count": len(found)}
	return o, nil
}

func normalPhone(p string) string {
	if strings.HasPrefix(p, "+") {
		return p
	}
	return "+" + p
}

func runCreateBooking(s *Server, ctx context.Context, tid string, raw json.RawMessage, ic invocation) (outcome, error) {
	var a struct {
		CustomerPhone string `json:"customer_phone"`
		CustomerName  string `json:"customer_name"`
		Service       string `json:"service"`
		Start         string `json:"start"`
		DurationMin   int    `json:"duration_min"`
		Notes         string `json:"notes"`
	}
	if err := strictArgs(raw, &a); err != nil || !rePhone.MatchString(a.CustomerPhone) || len(a.CustomerName) > 80 ||
		len(strings.TrimSpace(a.Service)) < 3 || len(a.Service) > 80 || len(a.Notes) > 500 ||
		(a.DurationMin != 0 && (a.DurationMin < 15 || a.DurationMin > 480)) {
		return outcome{}, errArgs
	}
	start, err := time.Parse(time.RFC3339, a.Start)
	if err != nil {
		return outcome{}, errArgs
	}
	if a.DurationMin == 0 {
		a.DurationMin = 60
	}
	fields := map[string]any{"customer_phone": normalPhone(a.CustomerPhone), "service": strings.TrimSpace(a.Service),
		"start": start.UTC().Format(time.RFC3339), "duration_min": a.DurationMin, "status": "confirmed"}
	if a.CustomerName != "" {
		fields["customer_name"] = a.CustomerName
	}
	if a.Notes != "" {
		fields["notes"] = a.Notes
	}
	recs, err := s.Engine.RecordsFor(ctx, tid, "booking", true, "")
	if err != nil {
		return outcome{}, queueRecords(err, ic, "records:booking", "booking system")
	}
	o := outcome{ConnectionID: recs.ConnectionID, Connector: recs.Connector, Ref: map[string]any{"connector": recs.Connector, "connection_id": recs.ConnectionID}}
	if ic.DryRun {
		o.Result = map[string]any{"dry_run": true, "would": map[string]any{"create": "booking", "fields": fields}}
		return o, nil
	}
	// The booking is created once per idempotency key, so a retry is safe.
	var rec connector.Record
	err = retry(ctx, nil, func() error {
		var e error
		rec, e = recs.Writer.CreateRecord(ctx, "booking", fields, ic.IdempotencyKey)
		recs.Done(e)
		return e
	})
	if err != nil {
		return o, queueRecords(err, ic, recs.ConnectionID, "booking system")
	}
	o.Ref["record_id"] = rec.ID
	o.Result = map[string]any{"booking_id": rec.ID, "created": true, "start": fields["start"], "status": "confirmed"}
	o.Undo = &undoPlan{ConnectionID: recs.ConnectionID, Object: "booking", ID: rec.ID, IfVersion: rec.Version,
		Fields: map[string]any{"status": "cancelled"}, Says: "booking cancelled"}
	return o, nil
}

// queueRecords lets a record write wait in the write queue (P3-14) when its system is down.
func queueRecords(err error, ic invocation, target, label string) error {
	if ic.Queued || ic.DryRun {
		return err
	}
	return mayQueue(err, target, label, "")
}

func runUpdateCase(s *Server, ctx context.Context, tid string, raw json.RawMessage, ic invocation) (outcome, error) {
	var a struct {
		CaseID   string `json:"case_id"`
		Status   string `json:"status"`
		Priority string `json:"priority"`
		Note     string `json:"note"`
	}
	okStatus := map[string]bool{"": true, "open": true, "pending": true, "resolved": true, "closed": true}
	okPriority := map[string]bool{"": true, "normal": true, "high": true, "urgent": true}
	if err := strictArgs(raw, &a); err != nil || !reRecordID.MatchString(a.CaseID) || !okStatus[a.Status] || !okPriority[a.Priority] ||
		len(a.Note) > 500 || (a.Status == "" && a.Priority == "" && a.Note == "") {
		return outcome{}, errArgs
	}
	recs, err := s.Engine.RecordsFor(ctx, tid, "case", true, "")
	if err != nil {
		return outcome{}, queueRecords(err, ic, "records:case", "case system")
	}
	o := outcome{ConnectionID: recs.ConnectionID, Connector: recs.Connector, Ref: map[string]any{"connector": recs.Connector, "connection_id": recs.ConnectionID, "record_id": a.CaseID}}
	var cur connector.Record
	err = retry(ctx, nil, func() error {
		var e error
		cur, e = recs.Reader.GetRecord(ctx, "case", a.CaseID)
		recs.Done(e)
		return e
	})
	if err != nil {
		return o, queueRecords(err, ic, recs.ConnectionID, "case system")
	}
	change := map[string]any{}
	if a.Status != "" {
		change["status"] = a.Status
	}
	if a.Priority != "" {
		change["priority"] = a.Priority
	}
	if a.Note != "" {
		prev, _ := cur.Fields["notes"].(string)
		note := strings.TrimSpace(a.Note)
		if prev != "" {
			note = prev + "\n" + note
		}
		change["notes"] = note
	}
	if ic.DryRun {
		diff := map[string]any{}
		for k, v := range change {
			diff[k] = map[string]any{"from": cur.Fields[k], "to": v}
		}
		o.Result = map[string]any{"dry_run": true, "would": map[string]any{"update": "case", "id": a.CaseID, "changes": diff}}
		return o, nil
	}
	// Not retried here (a lost answer could hide a change that went through); it waits in the write
	// queue instead, which reads the case again before it changes it.
	before, after, err := recs.Writer.UpdateRecord(ctx, "case", a.CaseID, change, cur.Version)
	recs.Done(err)
	if err != nil {
		return o, queueRecords(err, ic, recs.ConnectionID, "case system")
	}
	restore := map[string]any{}
	for k := range change {
		restore[k] = before.Fields[k] // nil when the field was not set: undo removes it
	}
	o.Result = map[string]any{"case_id": a.CaseID, "updated": true, "status": after.Fields["status"], "priority": after.Fields["priority"]}
	o.Undo = &undoPlan{ConnectionID: recs.ConnectionID, Object: "case", ID: a.CaseID, IfVersion: after.Version, Fields: restore,
		Says: "case change reversed"}
	return o, nil
}

// ---- campaign call results (build plan P4-14, ADR 0012 section 12) ---------------------------------------

var callOutcomeSchema = obj([]string{"campaign", "attempt_id", "customer_phone", "outcome", "handled_by", "summary"}, map[string]any{
	"campaign":        map[string]any{"type": "string", "minLength": 1, "maxLength": 80},
	"attempt_id":      map[string]any{"type": "string", "pattern": `^[0-9a-f-]{36}$`},
	"attempt_no":      map[string]any{"type": "integer", "minimum": 1, "maximum": 50},
	"customer_phone":  map[string]any{"type": "string", "pattern": `^\+?[0-9]{6,15}$`},
	"customer_ref":    map[string]any{"type": "string", "maxLength": 80},
	"customer_name":   map[string]any{"type": "string", "maxLength": 80},
	"outcome":         map[string]any{"type": "string", "pattern": `^[a-z_]{2,30}$`},
	"handled_by":      map[string]any{"enum": []string{"none", "person", "ai_agent", "ai_agent_then_person"}},
	"ai_agent":        map[string]any{"type": "string", "pattern": `^[a-z][a-z0-9_-]{1,39}$`},
	"ai_outcome":      map[string]any{"enum": []string{"contained", "handoff", "abandoned", "error"}},
	"disposition":     map[string]any{"type": "string", "pattern": `^[a-z0-9_]{1,40}$`},
	"agent_extension": map[string]any{"type": "string", "pattern": `^[0-9]{2,6}$`},
	"summary":         map[string]any{"type": "string", "minLength": 1, "maxLength": 500},
	"ended_at":        map[string]any{"type": "string", "format": "date-time"},
	"talk_seconds":    map[string]any{"type": "integer", "minimum": 0, "maximum": 86400},
})

var (
	reAttemptID   = regexp.MustCompile(`^[0-9a-f-]{36}$`)
	reOutcomeCode = regexp.MustCompile(`^[a-z_]{2,30}$`)
	reAgentID     = regexp.MustCompile(`^[a-z][a-z0-9_-]{1,39}$`)
	reDisposition = regexp.MustCompile(`^[a-z0-9_]{1,40}$`)
	reExtension   = regexp.MustCompile(`^[0-9]{2,6}$`)
)

func runLogCallOutcome(s *Server, ctx context.Context, tid string, raw json.RawMessage, ic invocation) (outcome, error) {
	var a struct {
		Campaign       string `json:"campaign"`
		AttemptID      string `json:"attempt_id"`
		AttemptNo      int    `json:"attempt_no"`
		CustomerPhone  string `json:"customer_phone"`
		CustomerRef    string `json:"customer_ref"`
		CustomerName   string `json:"customer_name"`
		Outcome        string `json:"outcome"`
		HandledBy      string `json:"handled_by"`
		AIAgent        string `json:"ai_agent"`
		AIOutcome      string `json:"ai_outcome"`
		Disposition    string `json:"disposition"`
		AgentExtension string `json:"agent_extension"`
		Summary        string `json:"summary"`
		EndedAt        string `json:"ended_at"`
		TalkSeconds    *int   `json:"talk_seconds"`
	}
	handled := map[string]bool{"none": true, "person": true, "ai_agent": true, "ai_agent_then_person": true}
	aiOut := map[string]bool{"": true, "contained": true, "handoff": true, "abandoned": true, "error": true}
	if err := strictArgs(raw, &a); err != nil || a.Campaign == "" || len(a.Campaign) > 80 || !reAttemptID.MatchString(a.AttemptID) ||
		a.AttemptNo < 0 || a.AttemptNo > 50 || !rePhone.MatchString(a.CustomerPhone) || len(a.CustomerRef) > 80 ||
		len(a.CustomerName) > 80 || !reOutcomeCode.MatchString(a.Outcome) || !handled[a.HandledBy] || !aiOut[a.AIOutcome] ||
		(a.AIAgent != "" && !reAgentID.MatchString(a.AIAgent)) || (a.Disposition != "" && !reDisposition.MatchString(a.Disposition)) ||
		(a.AgentExtension != "" && !reExtension.MatchString(a.AgentExtension)) || strings.TrimSpace(a.Summary) == "" ||
		len(a.Summary) > 500 || (a.TalkSeconds != nil && (*a.TalkSeconds < 0 || *a.TalkSeconds > 86400)) {
		return outcome{}, errArgs
	}
	fields := map[string]any{"type": "outbound_call", "campaign": a.Campaign, "attempt_id": a.AttemptID,
		"customer_phone": normalPhone(a.CustomerPhone), "outcome": a.Outcome, "handled_by": a.HandledBy,
		"summary": strings.TrimSpace(a.Summary)}
	if a.EndedAt != "" {
		t, err := time.Parse(time.RFC3339, a.EndedAt)
		if err != nil {
			return outcome{}, errArgs
		}
		fields["ended_at"] = t.UTC().Format(time.RFC3339)
	}
	for k, v := range map[string]string{"customer_ref": a.CustomerRef, "customer_name": a.CustomerName, "ai_agent": a.AIAgent,
		"ai_outcome": a.AIOutcome, "disposition": a.Disposition, "agent_extension": a.AgentExtension} {
		if v != "" {
			fields[k] = v
		}
	}
	if a.AttemptNo > 0 {
		fields["attempt_no"] = a.AttemptNo
	}
	if a.TalkSeconds != nil {
		fields["talk_seconds"] = *a.TalkSeconds
	}
	recs, err := s.Engine.RecordsFor(ctx, tid, "activity", true, "")
	if err != nil {
		return outcome{}, err
	}
	o := outcome{ConnectionID: recs.ConnectionID, Connector: recs.Connector, Ref: map[string]any{"connector": recs.Connector, "connection_id": recs.ConnectionID}}
	if ic.DryRun {
		o.Result = map[string]any{"dry_run": true, "would": map[string]any{"create": "activity", "fields": fields}}
		return o, nil
	}
	// The key makes a retry return the first record (the run log replays it too; this also covers a run whose
	// write reached the system but whose result was lost).
	key := ic.IdempotencyKey
	if key == "" {
		key = "attempt:" + a.AttemptID
	}
	rec, err := recs.Writer.CreateRecord(ctx, "activity", fields, key)
	recs.Done(err)
	if err != nil {
		return o, err
	}
	o.Ref["record_id"] = rec.ID
	o.Result = map[string]any{"record_id": rec.ID, "created": true}
	return o, nil
}

// ---- undo ---------------------------------------------------------------------------------------

// undoPlan is what reverses one run: put Fields on the record if it is still at IfVersion.
type undoPlan struct {
	ConnectionID string         `json:"connection_id"`
	Object       string         `json:"object"`
	ID           string         `json:"id"`
	IfVersion    string         `json:"if_version"`
	Fields       map[string]any `json:"fields"`
	Says         string         `json:"says"`
}

var errUndo = errors.New("undo refused")

type undoError struct {
	status      int
	code, title string
	reason      string
}

func (e *undoError) Error() string   { return e.reason }
func (e *undoError) Is(t error) bool { return t == errUndo }

func undoErr(status int, code, title, reason string) error {
	return &undoError{status: status, code: code, title: title, reason: reason}
}

// undoRun reverses a succeeded run. by is recorded on the run (a service subject or a person's user id).
func (s *Server) undoRun(ctx context.Context, tid, runID, by string) (map[string]any, outcome, error) {
	o := outcome{Ref: map[string]any{"undo_of": runID}}
	run, err := s.Store.GetActionRun(ctx, tid, runID)
	if errors.Is(err, store.ErrNotFound) {
		return nil, o, undoErr(404, "not_found", "No such action run", "unknown run")
	}
	if err != nil {
		return nil, o, err
	}
	o.Ref["undo_tool"] = run.Tool
	switch {
	case run.Status == store.RunUndone:
		return nil, o, undoErr(409, "already_undone", "This action was already undone", "already undone")
	case run.Status != store.RunSucceeded || len(run.Undo) == 0:
		return nil, o, undoErr(409, "not_undoable", "This action cannot be undone", "not reversible")
	case run.UndoUntil == nil || time.Now().After(*run.UndoUntil):
		return nil, o, undoErr(409, "undo_expired", "The time to undo this action has passed", "undo window over")
	}
	var plan undoPlan
	if err := json.Unmarshal(run.Undo, &plan); err != nil {
		return nil, o, undoErr(409, "not_undoable", "This action cannot be undone", "unreadable undo record")
	}
	recs, err := s.Engine.RecordsFor(ctx, tid, plan.Object, true, plan.ConnectionID)
	if err != nil {
		return nil, o, err
	}
	o.ConnectionID, o.Connector = recs.ConnectionID, recs.Connector
	o.Ref["connector"], o.Ref["connection_id"], o.Ref["record_id"] = recs.Connector, recs.ConnectionID, plan.ID
	_, after, err := recs.Writer.UpdateRecord(ctx, plan.Object, plan.ID, plan.Fields, plan.IfVersion)
	recs.Done(err)
	if errors.Is(err, connector.ErrVersionConflict) {
		return nil, o, undoErr(409, "undo_conflict", "The record changed after the action, so it was not undone", "record changed since")
	}
	if err != nil {
		return nil, o, err
	}
	if ok, err := s.Store.MarkActionRunUndone(ctx, tid, runID, by, time.Now()); err != nil || !ok {
		s.Log.Warn("mark run undone", "run", runID, "ok", ok, "err", err)
	}
	if plan.Object == "booking" { // the booking changed (cancelled or moved back): its reminders no longer fit (P4-06)
		if _, err := s.Store.CancelRemindersFor(ctx, tid, "booking", plan.ID, "booking changed"); err != nil {
			s.Log.Error("cancel booking reminders", "booking", plan.ID, "err", err)
		}
	}
	return map[string]any{"undone": true, "run_id": runID, "tool": run.Tool, "says": plan.Says, "record": recordView(after)}, o, nil
}

func runUndoAction(s *Server, ctx context.Context, tid string, raw json.RawMessage, ic invocation) (outcome, error) {
	var a struct {
		RunID string `json:"run_id"`
	}
	if err := strictArgs(raw, &a); err != nil || !reRunID.MatchString(a.RunID) {
		return outcome{}, errArgs
	}
	if ic.DryRun {
		run, err := s.Store.GetActionRun(ctx, tid, a.RunID)
		if err != nil {
			return outcome{}, undoErr(404, "not_found", "No such action run", "unknown run")
		}
		ok := run.Status == store.RunSucceeded && len(run.Undo) > 0 && run.UndoUntil != nil && time.Now().Before(*run.UndoUntil)
		return outcome{Result: map[string]any{"dry_run": true, "would": map[string]any{"undo": run.Tool, "possible": ok}}}, nil
	}
	res, o, err := s.undoRun(ctx, tid, a.RunID, ic.By)
	o.Result = res
	return o, err
}

// undoByPerson: POST .../tools/runs/{run_id}/undo for supervisors and admins in the console. People do
// not need an action grant; the undo is audited with their user id.
func (s *Server) undoByPerson(w http.ResponseWriter, r *http.Request) {
	tid, runID := r.PathValue("tenant_id"), r.PathValue("run_id")
	if !reRunID.MatchString(runID) {
		problem(w, 404, "not_found", "No such action run", "")
		return
	}
	c := claimsOf(r)
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	res, o, err := s.undoRun(ctx, tid, runID, c.Subject)
	detail := map[string]any{"tool": "undo_action", "kind": "write", "source": "person", "by": c.Subject}
	for k, v := range o.Ref {
		detail[k] = v
	}
	actor := ""
	if uuidRe.MatchString(c.Subject) {
		actor = c.Subject
	}
	entry := func(action string) {
		actx, acancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
		defer acancel()
		if aerr := s.Store.AppendAudit(actx, tid, store.AuditEntry{ActorUserID: actor, Action: action, Target: "action/undo_action", Detail: detail}); aerr != nil {
			s.Log.Error("audit undo", "err", aerr)
		}
		s.Engine.Bus().Publish(actx, tid, "integration.action."+strings.TrimPrefix(action, "ai.action."), correlationID(r), "action/undo_action", detail)
	}
	var ue *undoError
	switch {
	case err == nil:
		detail["outcome"] = "executed"
		entry("ai.action.executed")
		writeJSON(w, 200, res)
	case errors.As(err, &ue):
		detail["outcome"], detail["error"] = "refused", ue.reason
		entry("ai.action.refused")
		problem(w, ue.status, ue.code, ue.title, ue.reason)
	case errors.Is(err, engine.ErrNoRecordConnection):
		detail["outcome"], detail["error"] = "failed", err.Error()
		entry("ai.action.failed")
		problem(w, 409, "no_connection", "The system this action changed is no longer connected", err.Error())
	default:
		detail["outcome"], detail["error"] = "failed", truncate(err.Error(), 300)
		entry("ai.action.failed")
		if k := connector.KindOf(err); k != "" {
			problem(w, 502, string(k), "The connected system did not complete the undo", truncate(err.Error(), 300))
			return
		}
		s.internal(w, r, err)
	}
}

// ---- run log for the console ------------------------------------------------------------------------

func runJSON(run store.ActionRun) map[string]any {
	b, _ := json.Marshal(run)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	m["undoable"] = run.Status == store.RunSucceeded && len(run.Undo) > 0 && run.UndoUntil != nil && time.Now().Before(*run.UndoUntil)
	return m
}

func (s *Server) listActionRuns(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	limit := 50
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 200 {
			problem(w, 400, "bad_request", "limit must be 1-200", "")
			return
		}
		limit = n
	}
	runs, next, err := s.Store.ListActionRuns(r.Context(), tid, r.URL.Query().Get("cursor"), limit)
	var bc store.ErrBadCursor
	if errors.As(err, &bc) {
		problem(w, 400, "bad_request", "Bad cursor", "")
		return
	}
	if err != nil {
		s.internal(w, r, err)
		return
	}
	items := make([]map[string]any, 0, len(runs))
	for _, run := range runs {
		items = append(items, runJSON(run))
	}
	var nc any
	if next != "" {
		nc = next
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nc})
}

func (s *Server) getActionRun(w http.ResponseWriter, r *http.Request) {
	run, err := s.Store.GetActionRun(r.Context(), r.PathValue("tenant_id"), r.PathValue("run_id"))
	if errors.Is(err, store.ErrNotFound) || (err == nil && !reRunID.MatchString(run.ID)) {
		problem(w, 404, "not_found", "No such action run", "")
		return
	}
	if err != nil {
		if !reRunID.MatchString(r.PathValue("run_id")) {
			problem(w, 404, "not_found", "No such action run", "")
			return
		}
		s.internal(w, r, err)
		return
	}
	writeJSON(w, 200, runJSON(run))
}

// ---- rate limits ---------------------------------------------------------------------------------

// rateLimiter counts runs per company and action in a sliding minute (one integrations instance per
// appliance; the HA task moves this to a shared store).
type rateLimiter struct {
	mu   sync.Mutex
	hits map[string][]time.Time
}

func (s *Server) limiter() *rateLimiter {
	s.limitOnce.Do(func() { s.limits = &rateLimiter{hits: map[string][]time.Time{}} })
	return s.limits
}

func rateOf(a Action) int {
	if a.RatePerMinute > 0 {
		return a.RatePerMinute
	}
	if a.Kind == "write" {
		return 30
	}
	return 120
}

// take records one run and returns 0, or how long to wait when the limit is reached.
func (l *rateLimiter) take(tid string, a Action, now time.Time) time.Duration {
	l.mu.Lock()
	defer l.mu.Unlock()
	key := tid + "|" + a.Name
	cut := now.Add(-time.Minute)
	h := l.hits[key]
	i := 0
	for i < len(h) && !h[i].After(cut) {
		i++
	}
	h = h[i:]
	if len(h) >= rateOf(a) {
		l.hits[key] = h
		return h[0].Sub(cut)
	}
	l.hits[key] = append(h, now)
	return 0
}

// ---- trimming results for the model -------------------------------------------------------------------

const maxResultBytes = 4096

// trimForModel keeps results small: long strings and lists are cut, deep nesting is dropped, and
// "truncated": true is added to an object result that lost anything.
func trimForModel(v any) any {
	if v == nil {
		return nil
	}
	b, err := json.Marshal(v)
	if err != nil {
		return v
	}
	var g any
	_ = json.Unmarshal(b, &g)
	if len(b) <= maxResultBytes {
		return g
	}
	for _, lim := range []struct{ str, list int }{{500, 20}, {200, 10}, {100, 5}, {60, 3}} {
		cut := trimValue(g, lim.str, lim.list, 0)
		if out, _ := json.Marshal(cut); len(out) <= maxResultBytes {
			if m, ok := cut.(map[string]any); ok {
				m["truncated"] = true
			}
			return cut
		}
	}
	return map[string]any{"truncated": true, "note": fmt.Sprintf("result too large (%d bytes)", len(b))}
}

func trimValue(v any, maxStr, maxList, depth int) any {
	if depth > 6 {
		return "…"
	}
	switch t := v.(type) {
	case string:
		if len(t) > maxStr {
			return t[:maxStr] + "…"
		}
		return t
	case []any:
		if len(t) > maxList {
			t = t[:maxList]
		}
		out := make([]any, len(t))
		for i, x := range t {
			out[i] = trimValue(x, maxStr, maxList, depth+1)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, x := range t {
			out[k] = trimValue(x, maxStr, maxList, depth+1)
		}
		return out
	}
	return v
}
