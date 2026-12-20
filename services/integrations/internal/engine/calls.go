package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/events"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// flexString accepts a JSON string or number.
type flexString string

func (f *flexString) UnmarshalJSON(b []byte) error {
	var s string
	if json.Unmarshal(b, &s) == nil {
		*f = flexString(s)
		return nil
	}
	var n json.Number
	if err := json.Unmarshal(b, &n); err != nil {
		return nil // ignore other shapes rather than reject the event
	}
	*f = flexString(n.String())
	return nil
}

// callData is the union of the zc.call.* data shapes (ADR 0004,
// dataschema zc.call.<event>/v1). Field aliases accept earlier drafts.
type callData struct {
	CallID              string     `json:"call_id"`
	CallUUID            string     `json:"call_uuid"`
	SIPCallID           string     `json:"sip_call_id"`
	Direction           string     `json:"direction"`
	CallerIDNumber      string     `json:"caller_id_number"`
	FromNumber          string     `json:"from_number"`
	CallerIDName        string     `json:"caller_id_name"`
	DestinationNumber   string     `json:"destination_number"`
	ToNumber            string     `json:"to_number"`
	Extensions          []string   `json:"extensions"`
	Extension           flexString `json:"extension"`
	AnsweredByExtension flexString `json:"answered_by_extension"`
	QueueID             flexString `json:"queue_id"`
	ContactID           flexString `json:"contact_id"`
	StartedAt           *time.Time `json:"started_at"`
	AnsweredAt          *time.Time `json:"answered_at"`
	EndedAt             *time.Time `json:"ended_at"`
	DurationSec         int        `json:"duration_sec"`
	Billsec             int        `json:"billsec"`
	HangupCause         string     `json:"hangup_cause"`
	Recording           bool       `json:"recording"`
	Origin              *struct {
		Connector string `json:"connector"`
		RecordID  string `json:"record_id"`
	} `json:"origin"`
}

func (d *callData) id(env events.Envelope) string {
	for _, s := range []string{d.CallID, d.CallUUID, env.CorrelationID} {
		if s != "" {
			return s
		}
	}
	return ""
}

func (d *callData) from() string { return first(d.CallerIDNumber, d.FromNumber) }
func (d *callData) to() string   { return first(d.DestinationNumber, d.ToNumber) }

func first(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}

// callState is what the engine remembers about a live call.
type callState struct {
	mu         sync.Mutex
	callID     string
	direction  string
	from       string
	fromName   string
	to         string
	extensions []string
	answeredBy string
	queueID    string
	startedAt  time.Time
	answeredAt *time.Time
	lookup     *LookupResult
	origin     string
}

// CallScreenPop is the screen-pop for one call (API and event payload).
type CallScreenPop struct {
	CallID     string              `json:"call_id"`
	Direction  string              `json:"direction"`
	Phone      string              `json:"phone"`
	Extensions []string            `json:"extensions"`
	Extension  string              `json:"extension,omitempty"`
	QueueID    string              `json:"queue_id,omitempty"`
	Matches    []connector.Contact `json:"matches"`
	Sources    []SourceStatus      `json:"sources"`
}

func (s *callState) screenPop() CallScreenPop {
	sp := CallScreenPop{CallID: s.callID, Direction: s.direction, Extensions: append([]string{}, s.extensions...),
		Extension: s.answeredBy, QueueID: s.queueID, Matches: []connector.Contact{}, Sources: []SourceStatus{}}
	if s.direction == connector.DirInbound {
		sp.Phone = s.from
	} else {
		sp.Phone = s.to
	}
	if s.lookup != nil {
		sp.Phone = s.lookup.Phone
		sp.Matches = s.lookup.Matches
		sp.Sources = s.lookup.Sources
	}
	return sp
}

func (e *Engine) state(tenantID, callID string) *callState {
	key := tenantID + "|" + callID
	now := e.opt.Now()
	e.mu.Lock()
	defer e.mu.Unlock()
	if st, ok := e.calls.get(key, now); ok {
		return st
	}
	st := &callState{callID: callID}
	e.calls.put(key, st, now.Add(4*time.Hour))
	return st
}

// HandleCallEvent processes one zc.<tid>.call.* event. A returned error
// asks the bus to redeliver; everything it does is idempotent.
func (e *Engine) HandleCallEvent(ctx context.Context, subject string, env events.Envelope) error {
	tid := events.TenantFromSubject(subject)
	if tid == "" || env.TenantID != tid {
		e.log.Warn("dropping call event with mismatched tenant", "subject", subject, "tenantid", env.TenantID)
		return nil
	}
	var d callData
	if err := json.Unmarshal(env.Data, &d); err != nil {
		e.log.Warn("dropping call event with bad data", "subject", subject, "err", err)
		return nil
	}
	callID := d.id(env)
	if callID == "" {
		return nil
	}
	st := e.state(tid, callID)
	st.mu.Lock()
	if d.Direction != "" {
		st.direction = d.Direction
	}
	if f := d.from(); f != "" {
		st.from = f
	}
	if d.CallerIDName != "" {
		st.fromName = d.CallerIDName
	}
	if t := d.to(); t != "" {
		st.to = t
	}
	if len(d.Extensions) > 0 {
		st.extensions = d.Extensions
	}
	if d.QueueID != "" {
		st.queueID = string(d.QueueID)
	}
	if d.StartedAt != nil {
		st.startedAt = *d.StartedAt
	}
	if d.AnsweredAt != nil {
		st.answeredAt = d.AnsweredAt
	}
	if d.Origin != nil && d.Origin.RecordID != "" {
		st.origin = d.Origin.RecordID
	}
	st.mu.Unlock()

	switch env.Type {
	case "zc.call.started":
		e.onStarted(ctx, tid, env, st)
		e.deliverLive(tid, env, d)
	case "zc.call.answered":
		e.onAgent(ctx, tid, env, st, string(d.AnsweredByExtension))
		e.deliverLive(tid, env, d)
	case "zc.call.bridged":
		e.onAgent(ctx, tid, env, st, string(d.Extension))
	case "zc.call.ended":
		return e.onEnded(ctx, tid, env, st, d)
	}
	return nil
}

func (e *Engine) onStarted(ctx context.Context, tid string, env events.Envelope, st *callState) {
	st.mu.Lock()
	dir, num := st.direction, st.from
	if dir != connector.DirInbound {
		num = st.to
	}
	st.mu.Unlock()
	if dir == connector.DirInternal || num == "" {
		return
	}
	res, err := e.Lookup(ctx, tid, num)
	if err != nil {
		if err != ErrBadPhone {
			e.log.Warn("screen-pop lookup failed", "call", st.callID, "err", err)
		}
		return
	}
	st.mu.Lock()
	st.lookup = &res
	sp := st.screenPop()
	st.mu.Unlock()
	if len(res.Matches) > 0 {
		// The customer's record is ready before anyone answers (P3-11 counts these).
		e.Count(tid, res.Matches[0].ConnectionID, store.ActScreenPop, store.ActorSystem)
	}
	e.opt.Bus.Publish(ctx, tid, "integration.contact.matched", st.callID, "call/"+st.callID, sp)
}

// onAgent handles an extension taking the call: it re-sends the screen-pop
// addressed to that agent and marks the extension busy for presence sync.
func (e *Engine) onAgent(ctx context.Context, tid string, env events.Envelope, st *callState, ext string) {
	ext = normExt(ext)
	if ext == "" {
		return
	}
	st.mu.Lock()
	st.answeredBy = ext
	sp := st.screenPop()
	hasMatches := st.lookup != nil && len(st.lookup.Matches) > 0
	st.mu.Unlock()
	if hasMatches {
		e.opt.Bus.Publish(ctx, tid, "integration.contact.matched", st.callID, "call/"+st.callID, sp)
	}
	e.setOnCall(tid, ext, st.callID, true)
}

func outcome(dir string, answeredBy string, d callData, answeredAt *time.Time) string {
	cause := strings.ToUpper(d.HangupCause)
	switch {
	case dir == connector.DirInbound && answeredBy != "":
		return connector.OutcomeAnswered
	case dir != connector.DirInbound && (answeredAt != nil || d.Billsec > 0):
		return connector.OutcomeAnswered
	case cause == "USER_BUSY":
		return connector.OutcomeBusy
	case dir == connector.DirInbound,
		cause == "NO_ANSWER", cause == "ORIGINATOR_CANCEL", cause == "NO_USER_RESPONSE", cause == "ALLOTTED_TIMEOUT":
		return connector.OutcomeMissed
	}
	return connector.OutcomeFailed
}

func (e *Engine) onEnded(ctx context.Context, tid string, env events.Envelope, st *callState, d callData) error {
	st.mu.Lock()
	ext := st.answeredBy
	if ext == "" {
		ext = normExt(string(d.AnsweredByExtension))
	}
	if ext == "" && st.direction != connector.DirInbound && len(st.extensions) > 0 {
		ext = normExt(st.extensions[0]) // the caller's own extension
	}
	rec := connector.CallRecord{
		CallID: st.callID, Direction: st.direction, FromNumber: st.from, FromName: st.fromName, ToNumber: st.to,
		Extension: ext, QueueID: st.queueID, StartedAt: st.startedAt, AnsweredAt: st.answeredAt,
		DurationSec: d.DurationSec, TalkSec: d.Billsec, HangupCause: d.HangupCause, Recorded: d.Recording,
		OriginRecord: st.origin,
	}
	if rec.Direction == "" {
		rec.Direction = connector.DirInbound
	}
	if d.EndedAt != nil {
		rec.EndedAt = *d.EndedAt
	} else {
		rec.EndedAt = env.Time
	}
	if rec.StartedAt.IsZero() {
		rec.StartedAt = rec.EndedAt.Add(-time.Duration(d.DurationSec) * time.Second)
	}
	if st.answeredBy == "" && st.direction == connector.DirInbound {
		rec.TalkSec = 0 // talk time with an agent; IVR or voicemail time does not count
	}
	rec.Outcome = outcome(rec.Direction, ext, d, st.answeredAt)
	lookup := st.lookup
	exts := append([]string{}, st.extensions...)
	if st.answeredBy != "" {
		exts = append(exts, st.answeredBy)
	}
	st.mu.Unlock()

	for _, x := range exts {
		if x = normExt(x); x != "" {
			e.setOnCall(tid, x, st.callID, false)
		}
	}

	conns, err := e.opt.Store.EnabledConnections(ctx, tid)
	if err != nil {
		return fmt.Errorf("load connections: %w", err)
	}
	queued := 0
	for _, c := range conns {
		in, err := e.Instance(c)
		if err != nil || !wantsCall(in, rec) {
			continue
		}
		r := rec
		if lookup != nil {
			for i := range lookup.Matches {
				if lookup.Matches[i].ConnectionID == c.ID {
					m := lookup.Matches[i]
					r.Contact = &m
					break
				}
			}
		}
		b, _ := json.Marshal(r)
		created, err := e.opt.Store.EnqueueCallLog(ctx, tid, c.ID, rec.CallID, b)
		if err != nil {
			return fmt.Errorf("queue call log: %w", err)
		}
		if created {
			queued++
		}
	}
	if queued > 0 {
		e.Kick()
	}
	return nil
}

// wantsCall reports whether a connection has work for a finished call.
func wantsCall(in *instance, rec connector.CallRecord) bool {
	if _, ok := in.impl.(connector.CallLogger); ok && in.man.Has(connector.CapCallLogging) {
		if _, set := in.cfg.Values["log_calls"]; !set || in.cfg.Values["log_calls"] == true {
			if rec.Direction != connector.DirInternal || in.cfg.Values["log_internal_calls"] == true {
				return true
			}
		}
	}
	if _, ok := in.impl.(connector.MissedCallNotifier); ok && in.man.Has(connector.CapMissedCallNotify) {
		if rec.Direction == connector.DirInbound && rec.Outcome == connector.OutcomeMissed &&
			in.cfg.Secrets["missed_call_webhook_url"] != "" {
			return true
		}
	}
	return false
}

// deliverLive forwards call.started/answered to event sinks, best effort.
func (e *Engine) deliverLive(tid string, env events.Envelope, d callData) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		conns, err := e.opt.Store.EnabledConnections(ctx, tid)
		if err != nil {
			return
		}
		var data map[string]any
		_ = json.Unmarshal(env.Data, &data)
		ev := connector.LiveCallEvent{ID: env.ID, Type: env.Type, Time: env.Time, TenantID: tid,
			CorrelationID: env.CorrelationID, Data: data}
		for _, c := range conns {
			in, err := e.Instance(c)
			if err != nil {
				continue
			}
			sink, ok := in.impl.(connector.CallEventSink)
			if !ok || !in.man.Has(connector.CapCallEvents) {
				continue
			}
			if d.Direction == connector.DirInternal && in.cfg.Values["log_internal_calls"] != true {
				continue
			}
			if ok, _ := e.allow(c.ID); !ok {
				continue
			}
			err = sink.DeliverCallEvent(ctx, ev)
			e.record(c, err)
			if err != nil {
				e.log.Info("live call event not delivered", "connection", c.ID, "err", err)
			}
		}
	}()
}

// setOnCall tracks which extensions are on a call and pushes the change to
// presence publishers (Teams) when an extension goes busy or free.
func (e *Engine) setOnCall(tid, ext, callID string, on bool) {
	key := tid + "|" + ext
	e.mu.Lock()
	set := e.onCall[key]
	before := len(set) > 0
	if on {
		if set == nil {
			set = map[string]bool{}
			e.onCall[key] = set
		}
		set[callID] = true
	} else if set != nil {
		delete(set, callID)
		if len(set) == 0 {
			delete(e.onCall, key)
		}
	}
	after := len(e.onCall[key]) > 0
	e.mu.Unlock()
	if before == after {
		return
	}
	p := connector.Presence{Availability: "available", Activity: "available"}
	if after {
		p = connector.Presence{Availability: "busy", Activity: "in_a_call"}
	}
	go e.pushPresence(tid, ext, p)
}

func (e *Engine) pushPresence(tid, ext string, p connector.Presence) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conns, err := e.opt.Store.EnabledConnections(ctx, tid)
	if err != nil {
		e.log.Warn("presence push: load connections", "err", err)
		return
	}
	for _, c := range conns {
		in, err := e.Instance(c)
		if err != nil {
			continue
		}
		pub, ok := in.impl.(connector.PresencePublisher)
		if !ok || !in.man.Has(connector.CapPresencePublish) {
			continue
		}
		if ok, _ := e.allow(c.ID); !ok {
			continue
		}
		links, err := e.opt.Store.ListUserLinks(ctx, tid, c.ID)
		if err != nil {
			continue
		}
		for _, l := range links {
			if l.Extension != ext {
				continue
			}
			err := pub.PublishPresence(ctx, l.ExternalUserID, p)
			e.record(c, err)
			if err != nil {
				e.log.Info("presence push failed", "connection", c.ID, "extension", ext, "err", err)
			}
		}
	}
}

// ownerFor returns the remote user linked to an extension in a connection.
func (e *Engine) ownerFor(ctx context.Context, c store.Connection, ext string) string {
	if ext == "" {
		return ""
	}
	links, err := e.opt.Store.ListUserLinks(ctx, c.TenantID, c.ID)
	if err != nil {
		return ""
	}
	for _, l := range links {
		if l.Extension == ext {
			return l.ExternalUserID
		}
	}
	return ""
}
