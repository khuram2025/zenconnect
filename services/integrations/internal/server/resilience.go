package server

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

// ---- connector resilience (build plan P3-14, ADR 0023 section 10) --------------------------------------
//
// Retries: a call that failed for a reason that may pass (unreachable, 5xx, rate limited) is tried up to
// three times within the request, 200 ms then 600 ms apart (or the system's Retry-After, up to 2 s),
// as long as the request still has time. Reads always qualify; writes only when the system cannot have
// acted on the first try (rate limited, 503, or the connection was refused) or the call carries an
// idempotency key the system honours (the sandbox and the record actions).
// Circuit breaker: connections keep the engine's breaker (3 failures in a row open it for 30 s, doubling
// to 5 min); custom actions get the same rule per action.
// Write queue: a write that may wait (create_booking, update_case, custom writes with queue_when_down) is
// kept when its system stays down (write_queue.go) and the model gets a clear answer at once.

// queueable marks a failed write that may wait in the write queue.
type queueable struct {
	err    error
	target string // connection id, or custom:<action>
	label  string // what the customer hears it called ("booking system")
	say    string // what the AI agent tells the customer (custom actions may set it)
}

func (q *queueable) Error() string { return q.err.Error() }
func (q *queueable) Unwrap() error { return q.err }

// mayQueue wraps err as queueable when trying again later may succeed.
func mayQueue(err error, target, label, say string) error {
	if err == nil || !connector.Retryable(err) {
		return err
	}
	return &queueable{err: err, target: target, label: label, say: say}
}

// retryDelays are the pauses between in-request tries.
var retryDelays = []time.Duration{200 * time.Millisecond, 600 * time.Millisecond}

// retry runs fn up to len(retryDelays)+1 times while it fails with a retryable error that ok accepts
// and the context has at least a second left.
func retry(ctx context.Context, ok func(error) bool, fn func() error) error {
	err := fn()
	for _, d := range retryDelays {
		if err == nil || !connector.Retryable(err) || (ok != nil && !ok(err)) {
			return err
		}
		if ra := connector.RetryAfterOf(err); ra > d {
			if ra > 2*time.Second {
				return err
			}
			d = ra
		}
		if dl, has := ctx.Deadline(); has && time.Until(dl) < d+time.Second {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(d):
		}
		err = fn()
	}
	return err
}

// writeSafeRetry: the system cannot have acted on the failed try.
func writeSafeRetry(err error) bool {
	var e *connector.Error
	if !errors.As(err, &e) {
		return false
	}
	switch {
	case e.Kind == connector.KindRateLimited, e.Status == 503:
		return true
	case e.Kind == connector.KindUnreachable:
		m := strings.ToLower(e.Msg)
		return strings.Contains(m, "connection refused") || strings.Contains(m, "dns") || strings.Contains(m, "no such host") ||
			strings.Contains(m, "skipped until")
	}
	return false
}

// unavailableSay is what an AI agent tells a customer when a system cannot be reached.
func unavailableSay(label string, queued bool) string {
	if label == "" {
		label = "system"
	}
	if queued {
		return "Our " + label + " is not answering right now. Your request is saved and will go through as soon as it is back; " +
			"nothing is lost. Would you like me to put you through to a colleague?"
	}
	return "I can't reach our " + label + " right now. I can put you through to a colleague who can help."
}

// ---- breaker for custom actions -------------------------------------------------------------------

type cbState struct {
	fails     int
	openUntil time.Time
}

type breakerSet struct {
	mu sync.Mutex
	m  map[string]*cbState
}

func (s *Server) cb() *breakerSet {
	s.cbOnce.Do(func() { s.cbs = &breakerSet{m: map[string]*cbState{}} })
	return s.cbs
}

// allow reports whether key may be tried now.
func (b *breakerSet) allow(key string, now time.Time) (bool, time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	st := b.m[key]
	if st == nil || st.openUntil.IsZero() || !now.Before(st.openUntil) {
		return true, time.Time{}
	}
	return false, st.openUntil
}

// done feeds one outcome: remote failures count, answers (not found, refused input) close it.
func (b *breakerSet) done(key string, err error, now time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	k := connector.KindOf(err)
	if err == nil || (k != connector.KindUnreachable && k != connector.KindUpstream) {
		delete(b.m, key)
		return
	}
	st := b.m[key]
	if st == nil {
		st = &cbState{}
		b.m[key] = st
	}
	st.fails++
	if st.fails >= 3 {
		backoff := 30 * time.Second << min(st.fails-3, 4)
		st.openUntil = now.Add(min(backoff, 5*time.Minute))
	}
}

// state returns the open-until time (zero when closed) and the failures in a row.
func (b *breakerSet) state(key string, now time.Time) (time.Time, int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	st := b.m[key]
	if st == nil {
		return time.Time{}, 0
	}
	if !now.Before(st.openUntil) {
		return time.Time{}, st.fails
	}
	return st.openUntil, st.fails
}

func (b *breakerSet) reset(key string) {
	b.mu.Lock()
	delete(b.m, key)
	b.mu.Unlock()
}
