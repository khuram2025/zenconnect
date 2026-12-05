// Package router runs a request down a route's failover chain, skipping
// providers whose circuit is open or that the tenant may not use.
package router

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/config"
)

// Attempt outcomes.
const (
	OK                = "ok"
	Failed            = "error"
	TimedOut          = "timeout"
	SkippedOpen       = "skipped_circuit_open"
	SkippedOnPrem     = "skipped_on_prem_only"
	SkippedNoProvider = "skipped_unavailable"
)

// Attempt records one step of the chain for the audit trail.
type Attempt struct {
	Provider  string `json:"provider"`
	Model     string `json:"model"`
	Outcome   string `json:"outcome"`
	Error     string `json:"error,omitempty"`
	LatencyMS int64  `json:"latency_ms"`
}

// ErrAllFailed is returned when no target produced an answer.
var ErrAllFailed = errors.New("every provider in the route failed")

// ErrStreamBroken is returned when a stream failed after text was sent to
// the caller; failing over then would repeat or contradict what was said.
var ErrStreamBroken = errors.New("provider failed mid-stream")

// Router is safe for concurrent use.
type Router struct {
	providers   map[string]ai.Provider
	unavailable map[string]string
	locality    map[string]ai.Locality
	mu          sync.Mutex
	breakers    map[string]*breaker
	Threshold   int
	Cooldown    time.Duration
	now         func() time.Time
}

// New builds a router. locality comes from config so that a self-hosted
// OpenAI-compatible server counts as local.
func New(providers map[string]ai.Provider, unavailable map[string]string, cfgs map[string]config.ProviderConfig) *Router {
	loc := map[string]ai.Locality{}
	for n, c := range cfgs {
		loc[n] = c.LocalityOf()
	}
	return &Router{
		providers: providers, unavailable: unavailable, locality: loc,
		breakers: map[string]*breaker{}, Threshold: 3, Cooldown: 30 * time.Second, now: time.Now,
	}
}

// Locality returns a provider's locality (cloud when unknown).
func (r *Router) Locality(name string) ai.Locality {
	if l, ok := r.locality[name]; ok {
		return l
	}
	return ai.Cloud
}

// Prepare adapts a request for a target (redaction, model, options).
type Prepare func(t config.Target, loc ai.Locality) ai.Request

// Run executes the chain. With emit == nil it calls Complete; otherwise Stream.
func (r *Router) Run(ctx context.Context, route config.Route, onPremOnly bool, prepare Prepare, emit func(string) error) (*ai.Response, []Attempt, error) {
	var attempts []Attempt
	for _, t := range route.Targets {
		a := Attempt{Provider: t.Provider, Model: t.Model}
		p, ok := r.providers[t.Provider]
		loc := r.Locality(t.Provider)
		if t.Instance != nil {
			p, ok, loc = t.Instance, true, t.Instance.Locality()
		}
		if !ok {
			a.Outcome, a.Error = SkippedNoProvider, r.unavailable[t.Provider]
			attempts = append(attempts, a)
			continue
		}
		if onPremOnly && loc != ai.Local {
			a.Outcome = SkippedOnPrem
			attempts = append(attempts, a)
			continue
		}
		b := r.breaker(t.Provider)
		if !b.allow(r.now()) {
			a.Outcome = SkippedOpen
			attempts = append(attempts, a)
			continue
		}
		req := prepare(t, loc)
		start := r.now()
		resp, sent, err := r.call(ctx, p, route, req, emit)
		a.LatencyMS = r.now().Sub(start).Milliseconds()
		if err == nil {
			b.success()
			a.Outcome = OK
			attempts = append(attempts, a)
			return resp, attempts, nil
		}
		if ctx.Err() != nil {
			// The caller went away (hang-up); not the provider's fault.
			a.Outcome, a.Error = Failed, ctx.Err().Error()
			attempts = append(attempts, a)
			return nil, attempts, ctx.Err()
		}
		b.failure(r.now(), r.Threshold, r.Cooldown)
		a.Outcome, a.Error = Failed, err.Error()
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			a.Outcome, a.Error = TimedOut, "no answer within the route's timeout"
		}
		attempts = append(attempts, a)
		if sent {
			return nil, attempts, ErrStreamBroken
		}
	}
	return nil, attempts, ErrAllFailed
}

func (r *Router) call(ctx context.Context, p ai.Provider, route config.Route, req ai.Request, emit func(string) error) (*ai.Response, bool, error) {
	actx, cancel := context.WithTimeout(ctx, route.AttemptTimeout())
	defer cancel()
	if emit == nil {
		resp, err := p.Complete(actx, req)
		return resp, false, err
	}
	// Streaming: the first token must arrive within FirstTokenTimeout, so a
	// stalled provider is abandoned while there is still time to fail over.
	var mu sync.Mutex
	sent := false
	timer := time.AfterFunc(route.FirstTokenTimeout(), func() {
		mu.Lock()
		defer mu.Unlock()
		if !sent {
			cancel()
		}
	})
	defer timer.Stop()
	resp, err := p.Stream(actx, req, func(d string) error {
		mu.Lock()
		sent = true
		mu.Unlock()
		return emit(d)
	})
	mu.Lock()
	defer mu.Unlock()
	if err == nil && actx.Err() != nil && !sent {
		err = actx.Err()
	}
	return resp, sent, err
}

func (r *Router) breaker(name string) *breaker {
	r.mu.Lock()
	defer r.mu.Unlock()
	b, ok := r.breakers[name]
	if !ok {
		b = &breaker{}
		r.breakers[name] = b
	}
	return b
}

// Available reports whether a policy-file provider can be called (it has
// its key) right now, ignoring the circuit breaker.
func (r *Router) Available(name string) bool {
	_, ok := r.providers[name]
	return ok
}

// Status describes a provider for the health endpoint.
type Status struct {
	Name      string `json:"name"`
	Locality  string `json:"locality"`
	Available bool   `json:"available"`
	Reason    string `json:"reason,omitempty"`
	Circuit   string `json:"circuit"`
	Failures  int    `json:"consecutive_failures"`
}

// Statuses lists every configured provider.
func (r *Router) Statuses() []Status {
	var out []Status
	now := r.now()
	for name := range r.locality {
		s := Status{Name: name, Locality: string(r.Locality(name)), Circuit: "closed"}
		if _, ok := r.providers[name]; ok {
			s.Available = true
		} else {
			s.Reason = r.unavailable[name]
		}
		b := r.breaker(name)
		b.mu.Lock()
		s.Failures = b.failures
		if b.openUntil.After(now) {
			s.Circuit = "open"
		} else if !b.openUntil.IsZero() {
			s.Circuit = "half_open"
		}
		b.mu.Unlock()
		out = append(out, s)
	}
	return out
}

// breaker opens after Threshold consecutive failures and lets one probe
// through after Cooldown (half-open). A success closes it.
type breaker struct {
	mu        sync.Mutex
	failures  int
	openUntil time.Time
	probing   bool
}

func (b *breaker) allow(now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.openUntil.IsZero() {
		return true
	}
	if now.Before(b.openUntil) {
		return false
	}
	if b.probing {
		return false
	}
	b.probing = true
	return true
}

func (b *breaker) success() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.failures, b.openUntil, b.probing = 0, time.Time{}, false
}

func (b *breaker) failure(now time.Time, threshold int, cooldown time.Duration) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.failures++
	b.probing = false
	if b.failures >= threshold {
		b.openUntil = now.Add(cooldown)
	}
}
