// Package ingest turns JetStream events into report facts (rpt_* tables).
//
// Every apply function is idempotent: a redelivered event rewrites the same
// row with the same values, so at-least-once delivery gives exact counts.
// Events are applied in stream order (one message in flight per consumer).
package ingest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Envelope is the ADR 0003 CloudEvents envelope.
type Envelope struct {
	SpecVersion string          `json:"specversion"`
	ID          string          `json:"id"`
	Type        string          `json:"type"`
	Source      string          `json:"source"`
	Time        time.Time       `json:"time"`
	TenantID    string          `json:"tenantid"`
	Correlation string          `json:"correlationid"`
	Subject     string          `json:"subject"`
	Data        json.RawMessage `json:"data"`
}

// ErrMalformed marks events that can never be applied (they are terminated, not retried).
var ErrMalformed = errors.New("malformed event")

var uuidRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// Parse decodes an envelope and checks it against the NATS subject.
func Parse(subject string, body []byte) (*Envelope, error) {
	var e Envelope
	if err := json.Unmarshal(body, &e); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrMalformed, err)
	}
	parts := strings.Split(subject, ".")
	if len(parts) < 4 || parts[0] != "zc" {
		return nil, fmt.Errorf("%w: subject %q", ErrMalformed, subject)
	}
	if !uuidRe.MatchString(parts[1]) {
		return nil, fmt.Errorf("%w: tenant %q in subject", ErrMalformed, parts[1])
	}
	if e.TenantID != parts[1] {
		return nil, fmt.Errorf("%w: tenantid %q does not match subject tenant %q", ErrMalformed, e.TenantID, parts[1])
	}
	want := "zc." + strings.Join(parts[2:], ".")
	if e.Type != want {
		return nil, fmt.Errorf("%w: type %q does not match subject %q", ErrMalformed, e.Type, subject)
	}
	if len(e.Data) == 0 || e.Data[0] != '{' {
		return nil, fmt.Errorf("%w: data is not an object", ErrMalformed)
	}
	if e.Time.IsZero() {
		return nil, fmt.Errorf("%w: missing time", ErrMalformed)
	}
	return &e, nil
}

// Apply writes one event's facts in tx (already scoped to the event's tenant).
// Unknown types are ignored.
func Apply(ctx context.Context, tx pgx.Tx, e *Envelope) error {
	if err := applyFacts(ctx, tx, e); err != nil {
		return err
	}
	return refreshConversation(ctx, tx, e)
}

func applyFacts(ctx context.Context, tx pgx.Tx, e *Envelope) error {
	switch e.Type {
	case "zc.queue.contact.enqueued":
		return applyEnqueued(ctx, tx, e)
	case "zc.queue.contact.offered":
		return applyOffered(ctx, tx, e)
	case "zc.queue.contact.offer_failed":
		return applyOfferFailed(ctx, tx, e)
	case "zc.queue.contact.answered":
		return applyAnswered(ctx, tx, e)
	case "zc.queue.contact.abandoned", "zc.queue.contact.overflowed", "zc.queue.contact.completed":
		return applyLegEnd(ctx, tx, e)
	case "zc.agent.state_changed":
		return applyAgentState(ctx, tx, e)
	case "zc.call.started", "zc.call.answered", "zc.call.ended":
		return applyCall(ctx, tx, e)
	case "zc.voice.ended":
		return applyVoice(ctx, tx, e)
	case "zc.insight.evaluation_completed":
		return applyEvaluation(ctx, tx, e)
	}
	return nil
}

func decode(e *Envelope, v any) error {
	if err := json.Unmarshal(e.Data, v); err != nil {
		return fmt.Errorf("%w: %s data: %v", ErrMalformed, e.Type, err)
	}
	return nil
}

// uuidOrNil returns nil for empty or non-UUID strings (they never become SQL casts).
func uuidOrNil(s *string) any {
	if s == nil || !uuidRe.MatchString(strings.ToLower(*s)) {
		return nil
	}
	return strings.ToLower(*s)
}

func needUUID(field string, s *string) (string, error) {
	if s == nil || !uuidRe.MatchString(strings.ToLower(*s)) {
		return "", fmt.Errorf("%w: %s must be a UUID", ErrMalformed, field)
	}
	return strings.ToLower(*s), nil
}

func str(s *string) any {
	if s == nil || *s == "" {
		return nil
	}
	return *s
}

// --- queue contact events (ADR 0005 section 8) -------------------------------

type contactData struct {
	ContactID    *string          `json:"contact_id"`
	QueueID      *string          `json:"queue_id"`
	FromQueueID  *string          `json:"from_queue_id"`
	CallID       *string          `json:"call_id"`
	Channel      *string          `json:"channel"`
	Priority     *int             `json:"priority"`
	Language     *string          `json:"language"`
	Intent       *string          `json:"intent"`
	EnqueuedAt   *time.Time       `json:"enqueued_at"`
	AgentID      *string          `json:"agent_id"`
	Extension    *string          `json:"extension"`
	Attempt      *int             `json:"attempt"`
	Cause        *string          `json:"cause"`
	WaitSeconds  *float64         `json:"wait_seconds"`
	WithinSLA    *bool            `json:"within_sla"`
	ShortAbandon *bool            `json:"short_abandon"`
	TalkSeconds  *float64         `json:"talk_seconds"`
	Target       *json.RawMessage `json:"target"`
	Reason       *string          `json:"reason"`
}

func applyEnqueued(ctx context.Context, tx pgx.Tx, e *Envelope) error {
	var d contactData
	if err := decode(e, &d); err != nil {
		return err
	}
	cid, err := needUUID("contact_id", d.ContactID)
	if err != nil {
		return err
	}
	qid, err := needUUID("queue_id", d.QueueID)
	if err != nil {
		return err
	}
	enq := e.Time
	if d.EnqueuedAt != nil && !d.EnqueuedAt.IsZero() {
		enq = *d.EnqueuedAt
	}
	ch := "voice"
	if d.Channel != nil && *d.Channel != "" {
		ch = *d.Channel
	}
	_, err = tx.Exec(ctx, `INSERT INTO rpt_queue_legs (tenant_id, contact_id, call_id, queue_id, channel, leg_started_at,
	      contact_enqueued_at, priority, language, intent)
	    VALUES (app_current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9)
	    ON CONFLICT (tenant_id, contact_id, leg_started_at) DO UPDATE SET call_id = EXCLUDED.call_id,
	      queue_id = EXCLUDED.queue_id, channel = EXCLUDED.channel, contact_enqueued_at = EXCLUDED.contact_enqueued_at,
	      priority = EXCLUDED.priority, language = EXCLUDED.language, intent = EXCLUDED.intent, updated_at = now()`,
		cid, str(d.CallID), qid, ch, e.Time, enq, d.Priority, str(d.Language), str(d.Intent))
	return err
}

func applyOffered(ctx context.Context, tx pgx.Tx, e *Envelope) error {
	var d contactData
	if err := decode(e, &d); err != nil {
		return err
	}
	cid, err := needUUID("contact_id", d.ContactID)
	if err != nil {
		return err
	}
	if d.Attempt == nil {
		return fmt.Errorf("%w: attempt is required", ErrMalformed)
	}
	_, err = tx.Exec(ctx, `INSERT INTO rpt_offers (tenant_id, contact_id, attempt, queue_id, call_id, agent_id, extension,
	      offered_at, wait_seconds)
	    VALUES (app_current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8)
	    ON CONFLICT (tenant_id, contact_id, attempt) DO UPDATE SET queue_id = EXCLUDED.queue_id,
	      agent_id = EXCLUDED.agent_id, extension = EXCLUDED.extension, offered_at = EXCLUDED.offered_at,
	      wait_seconds = EXCLUDED.wait_seconds`,
		cid, *d.Attempt, uuidOrNil(d.QueueID), str(d.CallID), uuidOrNil(d.AgentID), str(d.Extension), e.Time, d.WaitSeconds)
	return err
}

// latestOffer is the newest offer of a contact to an agent.
const latestOffer = `(SELECT id FROM rpt_offers WHERE tenant_id = app_current_tenant() AND contact_id = $1
	AND agent_id IS NOT DISTINCT FROM $2::uuid AND offered_at <= $3 ORDER BY attempt DESC LIMIT 1)`

func applyOfferFailed(ctx context.Context, tx pgx.Tx, e *Envelope) error {
	var d contactData
	if err := decode(e, &d); err != nil {
		return err
	}
	cid, err := needUUID("contact_id", d.ContactID)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE rpt_offers SET result = 'failed', cause = $4 WHERE id = `+latestOffer,
		cid, uuidOrNil(d.AgentID), e.Time, str(d.Cause))
	return err
}

// legFor finds the open-or-latest leg of a contact in a queue, creating one
// from the event when the enqueue was never seen (reporting started mid-call).
func legFor(ctx context.Context, tx pgx.Tx, e *Envelope, cid, qid string, d *contactData) (int64, error) {
	var id int64
	err := tx.QueryRow(ctx, `SELECT id FROM rpt_queue_legs WHERE tenant_id = app_current_tenant() AND contact_id = $1
	    AND queue_id = $2 AND leg_started_at <= $3 ORDER BY leg_started_at DESC LIMIT 1`, cid, qid, e.Time).Scan(&id)
	if err == nil {
		return id, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return 0, err
	}
	start := e.Time
	if d.WaitSeconds != nil && *d.WaitSeconds > 0 {
		start = e.Time.Add(-time.Duration(*d.WaitSeconds * float64(time.Second)))
	}
	err = tx.QueryRow(ctx, `INSERT INTO rpt_queue_legs (tenant_id, contact_id, call_id, queue_id, leg_started_at, contact_enqueued_at)
	    VALUES (app_current_tenant(), $1, $2, $3, $4, $4)
	    ON CONFLICT (tenant_id, contact_id, leg_started_at) DO UPDATE SET updated_at = now() RETURNING id`,
		cid, str(d.CallID), qid, start).Scan(&id)
	return id, err
}

func applyAnswered(ctx context.Context, tx pgx.Tx, e *Envelope) error {
	var d contactData
	if err := decode(e, &d); err != nil {
		return err
	}
	cid, err := needUUID("contact_id", d.ContactID)
	if err != nil {
		return err
	}
	qid, err := needUUID("queue_id", d.QueueID)
	if err != nil {
		return err
	}
	leg, err := legFor(ctx, tx, e, cid, qid, &d)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE rpt_queue_legs SET answered_at = $2, agent_id = $3, extension = $4,
	      wait_seconds = $5, within_sla = $6, updated_at = now() WHERE id = $1`,
		leg, e.Time, uuidOrNil(d.AgentID), str(d.Extension), d.WaitSeconds, d.WithinSLA); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE rpt_offers SET result = 'answered', cause = NULL WHERE id = `+latestOffer,
		cid, uuidOrNil(d.AgentID), e.Time)
	return err
}

func applyLegEnd(ctx context.Context, tx pgx.Tx, e *Envelope) error {
	var d contactData
	if err := decode(e, &d); err != nil {
		return err
	}
	cid, err := needUUID("contact_id", d.ContactID)
	if err != nil {
		return err
	}
	qptr := d.QueueID
	if e.Type == "zc.queue.contact.overflowed" {
		qptr = d.FromQueueID
	}
	qid, err := needUUID("queue_id", qptr)
	if err != nil {
		return err
	}
	leg, err := legFor(ctx, tx, e, cid, qid, &d)
	if err != nil {
		return err
	}
	switch e.Type {
	case "zc.queue.contact.abandoned":
		short := d.ShortAbandon != nil && *d.ShortAbandon
		_, err = tx.Exec(ctx, `UPDATE rpt_queue_legs SET outcome = 'abandoned', ended_at = $2, short_abandon = $3,
		    wait_seconds = coalesce($4, wait_seconds), updated_at = now() WHERE id = $1`, leg, e.Time, short, d.WaitSeconds)
	case "zc.queue.contact.overflowed":
		var target any
		if d.Target != nil {
			target = string(*d.Target)
		}
		_, err = tx.Exec(ctx, `UPDATE rpt_queue_legs SET outcome = 'overflowed', ended_at = $2, overflow_reason = $3,
		    overflow_target = $4::jsonb, wait_seconds = coalesce($5, wait_seconds), updated_at = now() WHERE id = $1`,
			leg, e.Time, str(d.Reason), target, d.WaitSeconds)
	case "zc.queue.contact.completed":
		_, err = tx.Exec(ctx, `UPDATE rpt_queue_legs SET outcome = 'completed', ended_at = $2, talk_seconds = $3,
		    agent_id = coalesce(agent_id, $4), extension = coalesce(extension, $5),
		    answered_at = coalesce(answered_at, $2::timestamptz - make_interval(secs => coalesce($3::float8, 0))),
		    wait_seconds = coalesce(wait_seconds, $6), updated_at = now() WHERE id = $1`,
			leg, e.Time, d.TalkSeconds, uuidOrNil(d.AgentID), str(d.Extension), d.WaitSeconds)
	}
	if err != nil {
		return err
	}
	if e.Type != "zc.queue.contact.completed" {
		// Offers still ringing when the contact left the queue were cancelled.
		_, err = tx.Exec(ctx, `UPDATE rpt_offers SET result = 'cancelled' WHERE tenant_id = app_current_tenant()
		    AND contact_id = $1 AND result = 'pending' AND offered_at <= $2`, cid, e.Time)
	}
	return err
}

// --- agent states (ADR 0005 section 8) -----------------------------------------

type agentData struct {
	AgentID     *string    `json:"agent_id"`
	Extension   *string    `json:"extension"`
	DisplayName *string    `json:"display_name"`
	State       *string    `json:"state"`
	Reason      *string    `json:"reason"`
	Since       *time.Time `json:"since"`
	ContactID   *string    `json:"contact_id"`
	QueueID     *string    `json:"queue_id"`
}

var agentStates = map[string]bool{"logged_out": true, "available": true, "reserved": true, "on_call": true, "wrap_up": true, "away": true}

func applyAgentState(ctx context.Context, tx pgx.Tx, e *Envelope) error {
	var d agentData
	if err := decode(e, &d); err != nil {
		return err
	}
	aid, err := needUUID("agent_id", d.AgentID)
	if err != nil {
		return err
	}
	if d.State == nil || !agentStates[*d.State] {
		return fmt.Errorf("%w: unknown agent state", ErrMalformed)
	}
	since := e.Time
	if d.Since != nil && !d.Since.IsZero() {
		since = *d.Since
	}
	// The interval ends where the agent's next known state starts (order-independent).
	if _, err := tx.Exec(ctx, `INSERT INTO rpt_agent_states (tenant_id, agent_id, extension, display_name, state, reason,
	      started_at, contact_id, queue_id, ended_at)
	    VALUES (app_current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8,
	      (SELECT min(started_at) FROM rpt_agent_states WHERE tenant_id = app_current_tenant() AND agent_id = $1 AND started_at > $6))
	    ON CONFLICT (tenant_id, agent_id, started_at) DO UPDATE SET extension = EXCLUDED.extension,
	      display_name = EXCLUDED.display_name, state = EXCLUDED.state, reason = EXCLUDED.reason,
	      contact_id = EXCLUDED.contact_id, queue_id = EXCLUDED.queue_id, ended_at = EXCLUDED.ended_at`,
		aid, str(d.Extension), str(d.DisplayName), *d.State, str(d.Reason), since, uuidOrNil(d.ContactID), uuidOrNil(d.QueueID)); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE rpt_agent_states SET ended_at = $2 WHERE tenant_id = app_current_tenant() AND agent_id = $1
	    AND started_at = (SELECT max(started_at) FROM rpt_agent_states WHERE tenant_id = app_current_tenant()
	                        AND agent_id = $1 AND started_at < $2)`, aid, since)
	return err
}

// --- call facts (ADR 0004 section 3) ---------------------------------------------

type callData struct {
	ConsultLegID        *string          `json:"consult_leg_id"`
	BridgeAt            *time.Time       `json:"bridge_at"`
	BridgeExtension     *string          `json:"bridge_extension"`
	CallID              *string          `json:"call_id"`
	SIPCallID           *string          `json:"sip_call_id"`
	Direction           *string          `json:"direction"`
	CallerIDNumber      *string          `json:"caller_id_number"`
	CallerIDName        *string          `json:"caller_id_name"`
	DestinationNumber   *string          `json:"destination_number"`
	Extensions          []string         `json:"extensions"`
	AnsweredByExtension *string          `json:"answered_by_extension"`
	ContactID           *string          `json:"contact_id"`
	QueueID             *string          `json:"queue_id"`
	Origin              *json.RawMessage `json:"origin"`
	StartedAt           *time.Time       `json:"started_at"`
	AnsweredAt          *time.Time       `json:"answered_at"`
	EndedAt             *time.Time       `json:"ended_at"`
	DurationSec         *float64         `json:"duration_sec"`
	Billsec             *float64         `json:"billsec"`
	HangupCause         *string          `json:"hangup_cause"`
	Recording           *bool            `json:"recording"`
}

func intOrNil(f *float64) any {
	if f == nil {
		return nil
	}
	return int64(*f + 0.5)
}

func applyCall(ctx context.Context, tx pgx.Tx, e *Envelope) error {
	var d callData
	if err := decode(e, &d); err != nil {
		return err
	}
	if d.CallID == nil || *d.CallID == "" || len(*d.CallID) > 100 {
		return fmt.Errorf("%w: call_id is required", ErrMalformed)
	}
	started := e.Time
	if d.StartedAt != nil {
		started = *d.StartedAt
	} else if d.EndedAt != nil && d.DurationSec != nil {
		started = d.EndedAt.Add(-time.Duration(*d.DurationSec * float64(time.Second)))
	}
	var origin any
	if d.Origin != nil {
		origin = string(*d.Origin)
	}
	ext := d.Extensions
	if ext == nil {
		ext = []string{}
	}
	var answeredBy any
	if e.Type == "zc.call.answered" {
		answeredBy = str(d.AnsweredByExtension)
	}
	_, err := tx.Exec(ctx, `INSERT INTO rpt_calls (tenant_id, call_id, sip_call_id, direction, caller_id_number, caller_id_name,
	      destination_number, extensions, answered_by_extension, contact_id, queue_id, origin, started_at, answered_at,
	      ended_at, duration_sec, billsec, hangup_cause, recording, bridge_at, bridge_extension, consult_leg_id)
	    VALUES (app_current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
	    ON CONFLICT (tenant_id, call_id) DO UPDATE SET
	      sip_call_id = coalesce(EXCLUDED.sip_call_id, rpt_calls.sip_call_id),
	      direction = coalesce(EXCLUDED.direction, rpt_calls.direction),
	      caller_id_number = coalesce(EXCLUDED.caller_id_number, rpt_calls.caller_id_number),
	      caller_id_name = coalesce(EXCLUDED.caller_id_name, rpt_calls.caller_id_name),
	      destination_number = coalesce(rpt_calls.destination_number, EXCLUDED.destination_number),
	      extensions = ARRAY(SELECT DISTINCT x FROM unnest(rpt_calls.extensions || EXCLUDED.extensions) x ORDER BY x),
	      answered_by_extension = coalesce(rpt_calls.answered_by_extension, EXCLUDED.answered_by_extension),
	      contact_id = coalesce(EXCLUDED.contact_id, rpt_calls.contact_id),
	      queue_id = coalesce(EXCLUDED.queue_id, rpt_calls.queue_id),
	      origin = coalesce(EXCLUDED.origin, rpt_calls.origin),
	      started_at = least(rpt_calls.started_at, EXCLUDED.started_at),
	      answered_at = coalesce(rpt_calls.answered_at, EXCLUDED.answered_at),
	      ended_at = coalesce(EXCLUDED.ended_at, rpt_calls.ended_at),
	      duration_sec = coalesce(EXCLUDED.duration_sec, rpt_calls.duration_sec),
	      billsec = coalesce(EXCLUDED.billsec, rpt_calls.billsec),
	      hangup_cause = coalesce(EXCLUDED.hangup_cause, rpt_calls.hangup_cause),
	      bridge_at = coalesce(rpt_calls.bridge_at, EXCLUDED.bridge_at),
	      bridge_extension = coalesce(rpt_calls.bridge_extension, EXCLUDED.bridge_extension),
	      consult_leg_id = coalesce(EXCLUDED.consult_leg_id, rpt_calls.consult_leg_id),
          recording = coalesce(EXCLUDED.recording, rpt_calls.recording)`,
		*d.CallID, str(d.SIPCallID), str(d.Direction), str(d.CallerIDNumber), str(d.CallerIDName), str(d.DestinationNumber),
		ext, answeredBy, uuidOrNil(d.ContactID), uuidOrNil(d.QueueID), origin, started, d.AnsweredAt, d.EndedAt,
		intOrNil(d.DurationSec), intOrNil(d.Billsec), str(d.HangupCause), d.Recording, d.BridgeAt, str(d.BridgeExtension), uuidOrNil(d.ConsultLegID))
	return err
}

// --- AI sessions (zc.<tid>.voice.ended, services/voice-agent) -----------------------

type voiceData struct {
	SessionID     *string    `json:"session_id"`
	CallID        *string    `json:"call_id"`
	Channel       *string    `json:"channel"`
	AgentName     *string    `json:"agent_name"`
	FlowID        *string    `json:"flow_id"`
	Language      *string    `json:"language"`
	Intent        *string    `json:"intent"`
	StartedAt     *time.Time `json:"started_at"`
	EndedAt       *time.Time `json:"ended_at"`
	DurationSec   *float64   `json:"duration_sec"`
	Turns         *int       `json:"turns"`
	Outcome       *string    `json:"outcome"`
	HandoffReason *string    `json:"handoff_reason"`
	HandoffQueue  *string    `json:"handoff_queue"`
	ContactID     *string    `json:"contact_id"`
	AgentID       *string    `json:"agent_id"`
	FlowOutcome   *string    `json:"flow_outcome"`
	LanguagesUsed []string   `json:"languages_used"`
	// tools_called is the list of tool names (voice agent, ADR 0011) or a count.
	ToolsCalled json.RawMessage `json:"tools_called"`
	BargeIns    *int            `json:"barge_ins"`
	AIProfile   *string         `json:"ai_profile"`
}

var aiOutcomes = map[string]bool{"contained": true, "handoff": true, "abandoned": true, "error": true}

func applyVoice(ctx context.Context, tx pgx.Tx, e *Envelope) error {
	var d voiceData
	if err := decode(e, &d); err != nil {
		return err
	}
	// One voice.ended per AI session: without a session_id the event id names
	// the session (a redelivered event keeps its id, so this stays idempotent).
	if d.SessionID == nil || *d.SessionID == "" {
		d.SessionID = &e.ID
	}
	if len(*d.SessionID) > 100 {
		return fmt.Errorf("%w: session_id too long", ErrMalformed)
	}
	if (d.CallID == nil || *d.CallID == "") && e.Correlation != "" {
		d.CallID = &e.Correlation // the voice agent sets correlationid = call_id
	}
	var tools *int
	switch t := strings.TrimSpace(string(d.ToolsCalled)); {
	case t == "" || t == "null":
	case strings.HasPrefix(t, "["):
		var names []json.RawMessage
		if err := json.Unmarshal(d.ToolsCalled, &names); err != nil {
			return fmt.Errorf("%w: tools_called: %v", ErrMalformed, err)
		}
		n := len(names)
		tools = &n
	default:
		var n int
		if err := json.Unmarshal(d.ToolsCalled, &n); err != nil {
			return fmt.Errorf("%w: tools_called must be a list or a count", ErrMalformed)
		}
		tools = &n
	}
	if d.Outcome == nil || !aiOutcomes[*d.Outcome] {
		return fmt.Errorf("%w: outcome must be contained, handoff, abandoned or error", ErrMalformed)
	}
	started := e.Time
	if d.StartedAt != nil {
		started = *d.StartedAt
	}
	ch := "voice"
	if d.Channel != nil && *d.Channel != "" {
		ch = *d.Channel
	}
	langs := d.LanguagesUsed
	if langs == nil {
		langs = []string{}
	}
	_, err := tx.Exec(ctx, `INSERT INTO rpt_ai_sessions (tenant_id, session_id, call_id, channel, agent_name, flow_id, language,
	      intent, started_at, ended_at, duration_sec, turns, outcome, handoff_reason, handoff_queue, contact_id, agent_id,
	      flow_outcome, languages_used, tools_called, barge_ins, ai_profile)
	    VALUES (app_current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
	    ON CONFLICT (tenant_id, session_id) DO UPDATE SET call_id = EXCLUDED.call_id, channel = EXCLUDED.channel,
	      agent_name = EXCLUDED.agent_name, flow_id = EXCLUDED.flow_id, language = EXCLUDED.language, intent = EXCLUDED.intent,
	      started_at = EXCLUDED.started_at, ended_at = EXCLUDED.ended_at, duration_sec = EXCLUDED.duration_sec,
	      turns = EXCLUDED.turns, outcome = EXCLUDED.outcome, handoff_reason = EXCLUDED.handoff_reason,
	      handoff_queue = EXCLUDED.handoff_queue, contact_id = EXCLUDED.contact_id, agent_id = EXCLUDED.agent_id,
	      flow_outcome = EXCLUDED.flow_outcome, languages_used = EXCLUDED.languages_used,
	      tools_called = EXCLUDED.tools_called, barge_ins = EXCLUDED.barge_ins, ai_profile = EXCLUDED.ai_profile`,
		*d.SessionID, str(d.CallID), ch, str(d.AgentName), str(d.FlowID), str(d.Language), str(d.Intent), started, d.EndedAt,
		d.DurationSec, d.Turns, *d.Outcome, str(d.HandoffReason), str(d.HandoffQueue), uuidOrNil(d.ContactID), str(d.AgentID),
		str(d.FlowOutcome), langs, tools, d.BargeIns, str(d.AIProfile))
	return err
}

// --- quality evaluations (zc.<tid>.insight.evaluation_completed) ---------------------

type evalData struct {
	EvaluationID      *string          `json:"evaluation_id"`
	CallID            *string          `json:"call_id"`
	ContactID         *string          `json:"contact_id"`
	AgentID           *string          `json:"agent_id"`
	Extension         *string          `json:"extension"`
	QueueID           *string          `json:"queue_id"`
	ScorecardID       *string          `json:"scorecard_id"`
	ScorecardName     *string          `json:"scorecard_name"`
	ScorecardVersion  *json.RawMessage `json:"scorecard_version"`
	ScorePct          *float64         `json:"score_pct"`
	Passed            *bool            `json:"passed"`
	AutoFail          *bool            `json:"auto_fail"`
	Evaluator         *string          `json:"evaluator"`
	Status            *string          `json:"status"`
	EvaluatedAt       *time.Time       `json:"evaluated_at"`
	Sections          *json.RawMessage `json:"sections"`
	CustomerSentiment *string          `json:"customer_sentiment"`
}

func applyEvaluation(ctx context.Context, tx pgx.Tx, e *Envelope) error {
	var d evalData
	if err := decode(e, &d); err != nil {
		return err
	}
	if d.EvaluationID == nil || *d.EvaluationID == "" || len(*d.EvaluationID) > 100 {
		return fmt.Errorf("%w: evaluation_id is required", ErrMalformed)
	}
	if d.ScorePct != nil && (*d.ScorePct < 0 || *d.ScorePct > 100) {
		return fmt.Errorf("%w: score_pct must be 0-100", ErrMalformed)
	}
	at := e.Time
	if d.EvaluatedAt != nil {
		at = *d.EvaluatedAt
	}
	var version, sections any
	if d.ScorecardVersion != nil {
		v := strings.Trim(string(*d.ScorecardVersion), `"`)
		version = v
	}
	if d.Sections != nil {
		sections = string(*d.Sections)
	}
	_, err := tx.Exec(ctx, `INSERT INTO rpt_qa_evaluations (tenant_id, evaluation_id, call_id, contact_id, agent_id, extension,
	      queue_id, scorecard_id, scorecard_name, scorecard_version, score_pct, passed, auto_fail, evaluator, status,
	      evaluated_at, sections, customer_sentiment)
	    VALUES (app_current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17)
	    ON CONFLICT (tenant_id, evaluation_id) DO UPDATE SET call_id = EXCLUDED.call_id, contact_id = EXCLUDED.contact_id,
	      agent_id = EXCLUDED.agent_id, extension = EXCLUDED.extension, queue_id = EXCLUDED.queue_id,
	      scorecard_id = EXCLUDED.scorecard_id, scorecard_name = EXCLUDED.scorecard_name,
	      scorecard_version = EXCLUDED.scorecard_version, score_pct = EXCLUDED.score_pct, passed = EXCLUDED.passed,
	      auto_fail = EXCLUDED.auto_fail, evaluator = EXCLUDED.evaluator, status = EXCLUDED.status,
	      evaluated_at = EXCLUDED.evaluated_at, sections = EXCLUDED.sections, customer_sentiment = EXCLUDED.customer_sentiment
	    WHERE EXCLUDED.evaluated_at >= rpt_qa_evaluations.evaluated_at`,
		*d.EvaluationID, str(d.CallID), uuidOrNil(d.ContactID), uuidOrNil(d.AgentID), str(d.Extension), uuidOrNil(d.QueueID),
		str(d.ScorecardID), str(d.ScorecardName), version, d.ScorePct, d.Passed, d.AutoFail, str(d.Evaluator), str(d.Status),
		at, sections, str(d.CustomerSentiment))
	return err
}
