package engine

import (
	"math"
	"time"
)

// Announcement languages: the caller's own, or Arabic and English one after the other.
const (
	AnnounceCaller = "caller"
	AnnounceBoth   = "both"
)

// Finished calls the expected wait is measured on. Fewer than minHandled and
// the caller hears no estimate, because one odd call would decide it.
const (
	handledKept = 50
	minHandled  = 3
)

// PositionResult is the reply to queue.cmd.position: where a waiting caller
// stands now.
type PositionResult struct {
	OK        bool   `json:"ok"`
	ContactID string `json:"contact_id,omitempty"`
	QueueID   string `json:"queue_id,omitempty"`
	// Status is waiting, or offered while an agent's phone rings for the caller.
	Status   string `json:"status,omitempty"`
	Position int    `json:"position,omitempty"`
	// ExpectedWaitSeconds is null when there is nothing to base it on: nobody
	// is working in the queue, or too few calls have finished.
	ExpectedWaitSeconds *int   `json:"expected_wait_seconds"`
	Code                string `json:"code,omitempty"`
	Message             string `json:"message,omitempty"`
}

// CallerPosition handles queue.cmd.position for a waiting voice caller.
func (e *Engine) CallerPosition(callID string) PositionResult {
	e.mu.Lock()
	defer e.mu.Unlock()
	c := e.byCall[contactKey(ChannelVoice, callID, "")]
	if callID == "" || c == nil || c.callback || (c.status != StatusWaiting && c.status != StatusOffered) {
		return PositionResult{Code: "not_waiting", Message: "no caller is waiting with this call"}
	}
	r := PositionResult{OK: true, ContactID: c.id, QueueID: c.q.cfg.ID, Status: string(c.status), Position: e.position(c)}
	if c.status == StatusWaiting {
		r.ExpectedWaitSeconds = e.expectedWait(c, r.Position)
	}
	return r
}

// expectedWait estimates the seconds until the caller at position pos reaches
// an agent: that many calls must finish first, and the queue's working agents
// finish one every (average call + wrap-up) / agents seconds. An agent who also
// serves other queues with callers waiting counts as a share of an agent.
func (e *Engine) expectedWait(c *contact, pos int) *int {
	avg, ok := c.q.averageHandle()
	if !ok || pos < 1 {
		return nil
	}
	busy := e.queuesWithCallers()
	agents := 0.0
	for id := range c.q.cfg.Members {
		a := e.agents[id]
		if a == nil || !a.cfg.Enabled || a.capacity(ChannelVoice) < 1 {
			continue
		}
		switch a.state {
		case Available, Reserved, OnCall, WrapUp:
		default:
			continue
		}
		n := 1
		for _, q := range busy {
			if q != c.q && q.cfg.Members[id] {
				n++
			}
		}
		agents += 1 / float64(n)
	}
	if agents == 0 {
		return nil
	}
	s := int(math.Ceil(float64(pos) * avg / agents))
	return &s
}

// queuesWithCallers lists the queues where a voice caller is waiting now.
func (e *Engine) queuesWithCallers() []*queue {
	var out []*queue
	for _, q := range e.queues {
		for _, c := range q.contacts {
			if c.status == StatusWaiting && !c.digital() {
				out = append(out, q)
				break
			}
		}
	}
	return out
}

// addHandled remembers how long a finished voice call kept its agent busy.
func (q *queue) addHandled(talk time.Duration) {
	if talk <= 0 {
		return
	}
	q.handled = append(q.handled, talk.Seconds())
	if n := len(q.handled); n > handledKept {
		q.handled = append([]float64(nil), q.handled[n-handledKept:]...)
	}
}

// averageHandle is the average call length plus the queue's wrap-up time. After
// a restart it uses today's totals until enough calls have finished.
func (q *queue) averageHandle() (float64, bool) {
	wrap := float64(q.cfg.WrapUpSeconds)
	if len(q.handled) >= minHandled {
		sum := 0.0
		for _, s := range q.handled {
			sum += s
		}
		return sum/float64(len(q.handled)) + wrap, true
	}
	if q.day.Completed >= minHandled && q.day.TalkSeconds > 0 {
		return q.day.TalkSeconds/float64(q.day.Completed) + wrap, true
	}
	return 0, false
}
