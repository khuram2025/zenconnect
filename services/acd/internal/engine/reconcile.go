package engine

// Reconciliation with pbx-control: when the event that ends a call is lost, the
// agent would stay reserved or on_call for good. The runtime regularly takes the
// calls that are with agents (CallsToCheck), asks pbx-control which still exist
// and hands the answer back (CallsChecked). The engine itself does no I/O.

import (
	"sort"
	"time"
)

// CallCheckInterval is how often calls should be checked.
const CallCheckInterval = 30 * time.Second

// callCheckAge keeps young calls out of the check: their events are still on the way.
const callCheckAge = 15 * time.Second

// callSeenGap is the longest time between "it exists" and "it is gone" for which
// the first check without the call is still a fair end of it.
const callSeenGap = 2*CallCheckInterval + 10*time.Second

// CallCheck is one call to ask pbx-control about.
type CallCheck struct {
	ContactID string
	CallID    string
}

// checkID is the call of a contact that is ringing at or connected to an agent.
// It is empty for conversations, for waiting callers (the next bridge command
// finds out) and for a callback still being dialled (callbackDialLimit applies).
func (c *contact) checkID() string {
	switch {
	case c.digital():
		return ""
	case c.callback:
		if c.status == StatusConnected {
			return c.cbCallID
		}
		return ""
	case c.status == StatusOffered || c.status == StatusConnected:
		return c.callID
	}
	return ""
}

// CallsToCheck lists the calls that are with agents, except very young ones.
// A demo company has none: its calls are made up.
func (e *Engine) CallsToCheck() []CallCheck {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.demo {
		return nil
	}
	now := e.clock.Now()
	var out []CallCheck
	for _, c := range e.contacts {
		id := c.checkID()
		since := c.enqueuedAt
		if c.status == StatusConnected {
			since = c.answeredAt
		}
		if id == "" || now.Sub(since) < callCheckAge {
			c.goneAt = time.Time{} // not part of this check
			continue
		}
		out = append(out, CallCheck{ContactID: c.id, CallID: id})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ContactID < out[j].ContactID })
	return out
}

// CallsChecked applies pbx-control's answer about the calls in asked: alive are
// those that still exist. known is false when there was no clear answer; then
// nothing is closed. A call is over once two checks in a row did not find it.
// It returns how many calls were closed.
func (e *Engine) CallsChecked(asked []CallCheck, alive []string, known bool) int {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.clock.Now()
	e.rollDay(now)
	exists := make(map[string]bool, len(alive))
	for _, id := range alive {
		exists[id] = true
	}
	closed := 0
	for _, k := range asked {
		c := e.contacts[k.ContactID]
		if c == nil || c.checkID() != k.CallID {
			continue // it ended or moved on while pbx-control answered
		}
		switch {
		case !known:
			c.goneAt = time.Time{}
		case exists[k.CallID]:
			c.seenAt, c.goneAt = now, time.Time{}
		case c.goneAt.IsZero():
			c.goneAt = now
		default:
			e.callGone(c, now)
			closed++
		}
	}
	if closed > 0 {
		e.dispatch()
	}
	return closed
}

// callGone ends a call that pbx-control no longer has. The end of a connected
// call is taken from the checks, so the time until it was noticed is not counted
// as talk time. It is unknown after a restart or a long time without an answer.
func (e *Engine) callGone(c *contact, now time.Time) {
	end := now
	if c.status == StatusConnected {
		if c.seenAt.IsZero() || c.goneAt.Sub(c.seenAt) > callSeenGap {
			c.talkUnknown = true
		} else {
			end = c.goneAt
		}
	}
	e.endContactAt(c, now, end, "call_gone")
}
