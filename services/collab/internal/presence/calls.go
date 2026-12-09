package presence

import (
	"context"
	"encoding/json"
	"time"
)

// callData is the union of the call.* and agent.state_changed fields collab reads (ADR 0004, 0005).
type callData struct {
	CallID              string   `json:"call_id"`
	Extensions          []string `json:"extensions"`
	DestinationNumber   string   `json:"destination_number"`
	AnsweredByExtension *string  `json:"answered_by_extension"`
	Extension           *string  `json:"extension"`

	AgentID string     `json:"agent_id"`
	State   string     `json:"state"`
	Reason  *string    `json:"reason"`
	Since   *time.Time `json:"since"`
}

// HandleEvent applies a watched NATS event: typ is the subject after the tenant,
// e.g. "call.answered", "agent.state_changed", "pbx.extension.created".
func (e *Engine) HandleEvent(ctx context.Context, tid, typ string, data json.RawMessage) {
	if typ == "pbx.registration.changed" {
		e.handleRegistration(ctx, tid, data)
		return
	}
	if len(typ) > 14 && typ[:14] == "pbx.extension." {
		if err := e.Reload(ctx, tid); err != nil && e.Log != nil {
			e.Log.Warn("presence reload", "tenant", tid, "err", err)
		}
		return
	}
	var d callData
	if err := json.Unmarshal(data, &d); err != nil {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	t, err := e.ensure(ctx, tid)
	if err != nil {
		if e.Log != nil {
			e.Log.Warn("presence load", "tenant", tid, "err", err)
		}
		return
	}
	now := e.now()
	touched := map[string]bool{}
	set := func(ext, phase string) {
		if ext == "" || d.CallID == "" {
			return
		}
		calls := t.calls[ext]
		if calls == nil {
			calls = map[string]*leg{}
			t.calls[ext] = calls
		}
		l := calls[d.CallID]
		if l == nil {
			calls[d.CallID] = &leg{phase: phase, since: now}
		} else if l.phase != phase {
			// "since" counts the call from its first answer; ringing to talking restarts it.
			if l.phase == "ringing" {
				l.since = now
			}
			l.phase = phase
		}
		touched[ext] = true
	}
	drop := func(ext string) {
		if calls := t.calls[ext]; calls != nil {
			if _, ok := calls[d.CallID]; ok {
				delete(calls, d.CallID)
				touched[ext] = true
			}
		}
	}
	on := func(ext string) string {
		if l := t.calls[ext][d.CallID]; l != nil {
			return l.phase
		}
		return ""
	}

	switch typ {
	case "call.started":
		// The caller's extension is busy from the moment it dials; a dialled extension rings.
		for _, ext := range d.Extensions {
			set(ext, "talking")
		}
		if t.isExtension(d.DestinationNumber) && !contains(d.Extensions, d.DestinationNumber) {
			set(d.DestinationNumber, "ringing")
		}
	case "call.answered":
		for _, ext := range d.Extensions {
			set(ext, "talking")
		}
		if d.AnsweredByExtension != nil {
			set(*d.AnsweredByExtension, "talking")
		}
		// Anyone still ringing on this call (ring groups) stops ringing.
		for ext, calls := range t.calls {
			if l := calls[d.CallID]; l != nil && l.phase == "ringing" {
				drop(ext)
			}
		}
	case "call.bridged":
		if d.Extension != nil {
			set(*d.Extension, "talking")
		}
	case "call.bridge_failed":
		if d.Extension != nil {
			drop(*d.Extension)
		}
	case "call.held", "call.resumed":
		phase := "held"
		if typ == "call.resumed" {
			phase = "talking"
		}
		if d.Extension != nil && *d.Extension != "" {
			set(*d.Extension, phase)
		} else {
			for ext, calls := range t.calls {
				if calls[d.CallID] != nil && on(ext) != "ringing" {
					set(ext, phase)
				}
			}
		}
	case "call.ended":
		for ext := range t.calls {
			drop(ext)
		}
	case "agent.state_changed":
		a := &AgentStatus{State: d.State, Since: now}
		if d.Reason != nil {
			a.Reason = *d.Reason
		}
		if d.Since != nil {
			a.Since = *d.Since
		}
		ext := ""
		if d.Extension != nil {
			ext = *d.Extension
		}
		uid := t.byExt[ext]
		if u := t.users[uid]; u != nil {
			a.UserID = uid
			a.Extension = ext
			u.agent = a
			e.emit(tid, t, u)
		} else if ext != "" {
			t.pending[ext] = a
		}
		return
	default:
		return
	}
	for ext := range touched {
		e.emitExt(tid, t, ext)
		if u := t.users[t.byExt[ext]]; u != nil {
			e.emit(tid, t, u)
		}
	}
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

// handleRegistration applies zc.<tid>.pbx.registration.changed {extension, registered}.
func (e *Engine) handleRegistration(ctx context.Context, tid string, data json.RawMessage) {
	var d struct {
		Extension  string `json:"extension"`
		Registered *bool  `json:"registered"`
	}
	if err := json.Unmarshal(data, &d); err != nil || d.Extension == "" || d.Registered == nil {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	t, err := e.ensure(ctx, tid)
	if err != nil {
		return
	}
	if *d.Registered {
		t.reg[d.Extension] = true
	} else if t.regKnown {
		delete(t.reg, d.Extension)
	} else {
		t.reg[d.Extension] = false
	}
	e.emitExt(tid, t, d.Extension)
	if u := t.users[t.byExt[d.Extension]]; u != nil {
		e.emit(tid, t, u)
	}
}
