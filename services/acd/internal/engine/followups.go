package engine

// Queue follow-ups (ADR 0005 section 13): caller-requested callbacks, supervisor
// notifications (lost calls, SLA breaches, callback results) and the
// first_responder assignment of digital contacts.

import (
	"regexp"
	"sort"
	"time"
)

// callbackStartDelay lets the caller hear the confirmation and hang up before
// an agent's phone rings for the callback.
const callbackStartDelay = 5 * time.Second

// callbackDialLimit is the longest the ACD waits for the result of a callback
// whose agent answered (the caller's phone is ringing); pbx-control reports
// sooner.
const callbackDialLimit = 3 * time.Minute

var callbackNumberRe = regexp.MustCompile(`^\+?[0-9]{3,20}$`)

// ---------------------------------------------------------------------------
// Callbacks
// ---------------------------------------------------------------------------

// RequestCallback handles queue.cmd.callback: the waiting caller pressed the
// queue's callback key. The contact keeps its place, the caller's call may
// end, and an agent calls back when the contact's turn comes.
func (e *Engine) RequestCallback(callID, contactID string) CallbackRequestResult {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.clock.Now()
	e.rollDay(now)
	var c *contact
	if contactID != "" {
		c = e.contacts[contactID]
		if c != nil && callID != "" && c.callID != callID {
			c = nil
		}
	} else if callID != "" {
		c = e.byCall[contactKey(ChannelVoice, callID, "")]
	}
	if c == nil || c.digital() {
		return CallbackRequestResult{Code: "not_found", Message: "no waiting caller with this call"}
	}
	q := c.q
	if c.callback {
		return CallbackRequestResult{OK: true, ContactID: c.id, Prompt: q.cfg.CallbackPrompt}
	}
	if !q.cfg.CallbackEnabled {
		return CallbackRequestResult{Code: "callback_disabled", Message: "this queue does not offer callbacks"}
	}
	if !callbackNumberRe.MatchString(c.callerNumber) {
		return CallbackRequestResult{Code: "no_number", Message: "the caller's number is unknown or cannot be dialled"}
	}
	switch c.status {
	case StatusWaiting:
	case StatusOffered:
		// Stop the ring: the caller chose a callback instead.
		e.sink.Command(e.tenantID, e.cancelOffer(c))
		for len(c.group) > 0 {
			e.dropLeg(c, c.group[0], now, "callback_requested")
		}
		c.group = nil
		if a := c.agent; a != nil {
			a.contact = nil
			if a.pending != "" {
				e.applyPending(a, nil)
			} else {
				e.setState(a, Available, "", nil)
			}
			e.emit("queue.contact.offer_failed", c, map[string]any{
				"contact_id": c.id, "queue_id": q.cfg.ID, "agent_id": a.cfg.ID, "extension": nullStr(a.cfg.Extension),
				"attempt": c.attempts, "cause": "callback_requested", "wait_seconds": secs(now.Sub(c.enqueuedAt)),
			})
		}
	default:
		return CallbackRequestResult{Code: "connected", Message: "the call is already with an agent"}
	}
	c.status, c.agent = StatusWaiting, nil
	c.callback, c.cbRequestedAt = true, now
	c.timeoutHandled, c.noAgentsHandled = true, true // nobody is on the line to send elsewhere
	c.notBefore = now.Add(callbackStartDelay)
	if e.byCall[c.key()] == c {
		delete(e.byCall, c.key()) // the caller's call ends; its events no longer apply
	}
	q.dirty = true
	e.emit("queue.callback.requested", c, map[string]any{
		"contact_id": c.id, "queue_id": q.cfg.ID, "wait_seconds": secs(now.Sub(c.enqueuedAt)), "position": e.position(c),
	})
	e.save(c)
	return CallbackRequestResult{OK: true, ContactID: c.id, Prompt: q.cfg.CallbackPrompt}
}

// callbackName is what the agent's phone shows for a callback.
func callbackName(c *contact) string {
	who := c.callerName
	if who == "" {
		who = c.callerNumber
	}
	return "[" + c.q.cfg.Name + "] Callback " + who
}

// CallbackResult handles zc.<tid>.call.callback_result from pbx-control.
func (e *Engine) CallbackResult(contactID string, attempt int, outcome, callID, cause string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.clock.Now()
	e.rollDay(now)
	c := e.contacts[contactID]
	if c == nil || !c.callback || c.status != StatusOffered || (attempt != 0 && attempt != c.attempts) || c.agent == nil {
		return false
	}
	a := c.agent
	switch outcome {
	case CallbackAgentAnswered, CallbackCustomerAnswered:
		if !c.cbDialing {
			c.cbDialing = true
			if callID != "" {
				c.cbCallID = callID
				e.byCall[contactKey(ChannelVoice, callID, "")] = c
			}
			c.offerDeadline = now.Add(callbackDialLimit)
			e.setState(a, OnCall, "", c)
			e.emit("queue.callback.dialing", c, map[string]any{
				"contact_id": c.id, "queue_id": c.q.cfg.ID, "agent_id": a.cfg.ID,
				"extension": nullStr(a.cfg.Extension), "attempt": c.cbAttempts + 1,
			})
		}
		if outcome == CallbackAgentAnswered {
			e.save(c)
			return true
		}
		c.cbDialing = false
		e.answered(c, a, now)
		e.emit("queue.callback.completed", c, map[string]any{
			"contact_id": c.id, "queue_id": c.q.cfg.ID, "agent_id": a.cfg.ID,
			"extension": nullStr(a.cfg.Extension), "attempts": c.cbAttempts + 1,
			"wait_seconds": secs(now.Sub(c.enqueuedAt)),
		})
		e.notify(c, NotifyCallbackCompleted, now, a)
	case CallbackCustomerMissed, CallbackCustomerBusy:
		e.callbackMissed(c, now, outcome)
	case CallbackFailed:
		if cause == "no_route" || cause == "invalid" {
			e.releaseCallbackAgent(c)
			e.callbackGiveUp(c, now, cause)
		} else if c.cbDialing {
			e.callbackMissed(c, now, "failed")
		} else {
			e.offerFailed(c, now, "command_failed", true)
		}
	case CallbackAgentMissed:
		if cause == "" {
			cause = "no_answer"
		}
		e.offerFailed(c, now, cause, false)
	default:
		return false
	}
	e.dispatch()
	return true
}

// releaseCallbackAgent frees the agent of a callback that ended without a conversation.
func (e *Engine) releaseCallbackAgent(c *contact) {
	a := c.agent
	c.agent, c.cbDialing = nil, false
	if c.cbCallID != "" {
		if k := contactKey(ChannelVoice, c.cbCallID, ""); e.byCall[k] == c {
			delete(e.byCall, k)
		}
		c.cbCallID = ""
	}
	if a == nil {
		return
	}
	if a.contact == c {
		a.contact = nil
	}
	if a.pending != "" {
		e.applyPending(a, nil)
	} else {
		e.setState(a, Available, "", nil)
	}
}

// callbackMissed counts a callback call that did not reach the caller and
// either schedules the next try or gives up.
func (e *Engine) callbackMissed(c *contact, now time.Time, cause string) {
	q := c.q
	agentID := ""
	if c.agent != nil {
		agentID = c.agent.cfg.ID
	}
	e.releaseCallbackAgent(c)
	c.cbAttempts++
	c.cbCause = cause
	e.emit("queue.callback.attempt_failed", c, map[string]any{
		"contact_id": c.id, "queue_id": q.cfg.ID, "agent_id": nullStr(agentID),
		"attempts": c.cbAttempts, "max_attempts": q.cfg.CallbackMaxAttempts, "cause": cause,
	})
	if c.cbAttempts >= q.cfg.CallbackMaxAttempts {
		e.callbackGiveUp(c, now, cause)
		return
	}
	c.status = StatusWaiting
	c.notBefore = now.Add(time.Duration(q.cfg.CallbackRetrySeconds) * time.Second)
	q.dirty = true
	e.save(c)
}

// callbackGiveUp ends a callback that will not be tried again.
func (e *Engine) callbackGiveUp(c *contact, now time.Time, cause string) {
	q := c.q
	c.cbCause = cause
	c.status, c.agent, c.group = StatusWaiting, nil, nil
	e.endContact(c, now, cause)
	e.emit("queue.callback.failed", c, map[string]any{
		"contact_id": c.id, "queue_id": q.cfg.ID, "attempts": c.cbAttempts, "cause": cause,
		"wait_seconds": secs(now.Sub(c.enqueuedAt)),
	})
	e.notify(c, NotifyCallbackFailed, now, nil)
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

// wants reports whether the queue asks for notifications of this kind.
func (q *QueueConfig) wants(kind string) bool {
	switch kind {
	case NotifyLostCall:
		return q.NotifyLostCalls
	case NotifySLABreach:
		return q.NotifySLABreach && q.SLASeconds > 0
	case NotifyCallbackCompleted:
		return q.NotifyCallbacks == "all"
	case NotifyCallbackFailed:
		return q.NotifyCallbacks == "failed" || q.NotifyCallbacks == "all"
	}
	return false
}

// notify publishes zc.<tid>.queue.notification (no caller numbers, for the
// console) and, when the queue has recipients, asks pbx-control to e-mail
// them (call.cmd.queue_notify). pbx-control sends nothing unless the
// appliance turned e-mail on.
func (e *Engine) notify(c *contact, kind string, now time.Time, a *agent) {
	q := &c.q.cfg
	if !q.wants(kind) {
		return
	}
	wait := secs(now.Sub(c.enqueuedAt))
	data := map[string]any{
		"kind": kind, "contact_id": c.id, "queue_id": q.ID, "queue_name": q.Name,
		"wait_seconds": wait, "supervisor_extensions": nonNil(q.SupervisorExtensions),
	}
	if kind == NotifySLABreach {
		data["sla_seconds"] = q.SLASeconds
	}
	if c.callback {
		data["callback_attempts"] = c.cbAttempts
	}
	e.sink.Event(e.tenantID, Event{Type: "queue.notification", Subject: "contact/" + c.id, CorrelationID: c.id,
		Data: data, CoreOnly: true})
	var sups []string
	if q.NotifySupervisors {
		sups = q.SupervisorExtensions
	}
	if len(q.NotifyEmails) == 0 && len(sups) == 0 {
		return
	}
	n := &Notification{
		Kind: kind, QueueName: q.Name, QueueDisplayName: q.DisplayName, QueueNumber: q.Number, Channel: c.channel,
		CallerNumber: c.callerNumber, CallerName: c.callerName, WaitSeconds: wait, At: now,
		Emails: nonNil(q.NotifyEmails), SupervisorExtensions: nonNil(sups),
	}
	if kind == NotifySLABreach {
		n.SLASeconds = q.SLASeconds
	}
	if c.callback {
		n.Attempts, n.Cause = c.cbAttempts, c.cbCause
		if kind == NotifyCallbackCompleted {
			n.Attempts, n.Cause = c.cbAttempts+1, ""
		}
	}
	if a != nil {
		n.AgentExtension = a.cfg.Extension
	}
	e.sink.Command(e.tenantID, Command{Domain: "call", Action: "queue_notify", Data: CommandData{
		CallID: c.callID, ContactID: c.id, QueueID: q.ID, Attempt: c.attempts, Notify: n,
	}})
}

// checkSLA notifies once when a contact has waited longer than the queue's
// service level without being answered.
func (e *Engine) checkSLA(c *contact, now time.Time) {
	q := &c.q.cfg
	if c.slaNotified || c.callback || q.SLASeconds <= 0 || !q.NotifySLABreach {
		return
	}
	if now.Sub(c.enqueuedAt) > time.Duration(q.SLASeconds)*time.Second {
		c.slaNotified = true
		e.notify(c, NotifySLABreach, now, nil)
	}
}

// ---------------------------------------------------------------------------
// first_responder: digital contacts offered to every eligible agent at once
// ---------------------------------------------------------------------------

// byIdle orders candidates longest idle first.
func (e *Engine) byIdle(cands []candidate) []*agent {
	agents := make([]*agent, len(cands))
	for i, x := range cands {
		agents[i] = x.a
	}
	sort.Slice(agents, func(i, j int) bool { return better(LongestIdle, agents[i], 0, agents[j], 0) })
	return agents
}

// offerDigitalGroup offers a conversation to every agent in agents at once:
// each gets its own attempt and a slot of its capacity, one
// conversation.cmd.offer carries them all, and the first to accept gets it.
func (e *Engine) offerDigitalGroup(c *contact, agents []*agent, now time.Time) {
	q := c.q
	c.status, c.agent, c.group = StatusOffered, nil, nil
	c.groupBase = c.attempts + 1
	c.offerDeadline = now.Add(time.Duration(q.cfg.RingTimeoutSeconds)*time.Second + offerGrace)
	offers := make([]DigitalOffer, 0, len(agents))
	for _, a := range agents {
		c.attempts++
		c.group = append(c.group, &ringLeg{a: a, attempt: c.attempts})
		a.lastOfferAt = now
		a.addDigital(c)
		e.emit("queue.contact.offered", c, map[string]any{
			"contact_id": c.id, "queue_id": q.cfg.ID, "agent_id": a.cfg.ID,
			"extension": nullStr(a.cfg.Extension), "attempt": c.attempts, "wait_seconds": secs(now.Sub(c.enqueuedAt)),
			"first_responder": true,
		})
		e.emitAgentPrev(a, a.state, c) // load changed
		e.markAgentQueuesDirty(a)
		offers = append(offers, DigitalOffer{AgentID: a.cfg.ID, UserID: a.cfg.UserID, Attempt: c.attempts})
	}
	e.sink.Command(e.tenantID, Command{Domain: "conversation", Action: "offer", Data: CommandData{
		ConversationID: c.convID, ContactID: c.id, QueueID: q.cfg.ID, Attempt: c.groupBase,
		AgentID: agents[0].cfg.ID, UserID: agents[0].cfg.UserID, OfferTimeoutSeconds: q.cfg.RingTimeoutSeconds,
		Offers: offers,
	}})
	q.dirty = true
	e.save(c)
}

// digitalLeg finds the leg of a first_responder offer an event is about.
func (c *contact) digitalLeg(attempt int, agentID string) *ringLeg {
	for _, l := range c.group {
		if attempt != 0 && attempt != c.groupBase && l.attempt != attempt {
			continue
		}
		if agentID != "" && l.a.cfg.ID != agentID {
			continue
		}
		if agentID == "" && l.attempt != attempt {
			continue
		}
		return l
	}
	return nil
}

// dropDigitalLeg withdraws one agent's slot of a first_responder offer.
func (e *Engine) dropDigitalLeg(c *contact, l *ringLeg, now time.Time, cause string) {
	for i, x := range c.group {
		if x == l {
			c.group = append(c.group[:i], c.group[i+1:]...)
			break
		}
	}
	l.a.removeDigital(c)
	e.emit("queue.contact.offer_failed", c, map[string]any{
		"contact_id": c.id, "queue_id": c.q.cfg.ID, "agent_id": l.a.cfg.ID,
		"extension": nullStr(l.a.cfg.Extension), "attempt": l.attempt, "cause": cause, "wait_seconds": secs(now.Sub(c.enqueuedAt)),
	})
	if cause == "agent_offline" {
		e.digitalOfferMissed(l.a, c, cause, false)
	} else {
		e.loadChanged(l.a, c) // declining one of several offers is not a missed contact
	}
}

func (e *Engine) digitalGroupAccepted(c *contact, attempt int, agentID string, now time.Time) bool {
	l := c.digitalLeg(attempt, agentID)
	if l == nil {
		return false
	}
	for _, x := range append([]*ringLeg(nil), c.group...) {
		if x != l {
			e.dropDigitalLeg(c, x, now, "answered_elsewhere")
		}
	}
	c.group, c.agent = nil, l.a
	e.answered(c, l.a, now)
	e.emitAgentPrev(l.a, l.a.state, c)
	e.markAgentQueuesDirty(l.a)
	e.dispatch()
	return true
}

func (e *Engine) digitalGroupDeclined(c *contact, attempt int, agentID, cause string, now time.Time) bool {
	if cause == "" {
		cause = "declined"
	}
	if agentID == "" && (attempt == 0 || attempt == c.groupBase) {
		e.digitalGroupFailed(c, now) // the offer as a whole ran out
		e.dispatch()
		return true
	}
	l := c.digitalLeg(attempt, agentID)
	if l == nil {
		return false
	}
	e.dropDigitalLeg(c, l, now, cause)
	if len(c.group) == 0 {
		c.group, c.status = nil, StatusWaiting
		c.notBefore = now.Add(ringAllPause)
		c.q.dirty = true
		e.save(c)
	}
	e.dispatch()
	return true
}

// digitalGroupFailed ends a first_responder offer nobody accepted.
func (e *Engine) digitalGroupFailed(c *contact, now time.Time) {
	for len(c.group) > 0 {
		e.dropDigitalLeg(c, c.group[0], now, "timeout")
	}
	c.group, c.status = nil, StatusWaiting
	c.notBefore = now.Add(ringAllPause)
	c.q.dirty = true
	e.save(c)
}
