package alerts

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/ops/internal/probe"
)

// Alert is one episode of a rule firing for a subject.
type Alert struct {
	ID         int64      `json:"id"`
	TenantID   string     `json:"tenant_id,omitempty"`
	Rule       string     `json:"rule"`
	Subject    string     `json:"subject"`
	Severity   string     `json:"severity"`
	State      string     `json:"state"` // firing, resolved
	Summary    string     `json:"summary"`
	Value      string     `json:"value,omitempty"`
	StartedAt  time.Time  `json:"started_at"`
	LastSeenAt time.Time  `json:"last_seen_at"`
	ResolvedAt *time.Time `json:"resolved_at,omitempty"`
	AckedBy    string     `json:"acked_by,omitempty"`
	AckedAt    *time.Time `json:"acked_at,omitempty"`
}

// Store keeps alerts (PostgreSQL in the service, memory in tests).
type Store interface {
	OpenAlerts(ctx context.Context) ([]Alert, error)
	Fire(ctx context.Context, a *Alert) error
	Touch(ctx context.Context, a Alert) error
	Resolve(ctx context.Context, a Alert) error
}

// Notifier is told about every transition.
type Notifier interface {
	Notify(ctx context.Context, a Alert, transition string)
}

// Transition is what one evaluation changed.
type Transition struct {
	Kind  string // fired, resolved
	Alert Alert
}

type key struct{ tenant, rule, subject string }

// Engine evaluates the rules against snapshots.
type Engine struct {
	Rules    []Rule
	T        Thresholds
	Store    Store
	Notifier Notifier

	mu      sync.Mutex
	loaded  bool
	pending map[key]time.Time
	open    map[key]Alert
}

// Open returns the firing alerts (copy).
func (e *Engine) Open() []Alert {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := make([]Alert, 0, len(e.open))
	for _, a := range e.open {
		out = append(out, a)
	}
	sort.Slice(out, func(i, j int) bool {
		if sevRank(out[i].Severity) != sevRank(out[j].Severity) {
			return sevRank(out[i].Severity) > sevRank(out[j].Severity)
		}
		return out[i].StartedAt.Before(out[j].StartedAt)
	})
	return out
}

func sevRank(s string) int {
	switch s {
	case "critical":
		return 2
	case "warning":
		return 1
	}
	return 0
}

// Evaluate applies every rule to s and records what changed.
func (e *Engine) Evaluate(ctx context.Context, s *probe.Snapshot) ([]Transition, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.loaded {
		open, err := e.Store.OpenAlerts(ctx)
		if err != nil {
			return nil, err
		}
		e.open, e.pending = map[key]Alert{}, map[key]time.Time{}
		for _, a := range open {
			e.open[key{a.TenantID, a.Rule, a.Subject}] = a
		}
		e.loaded = true
	}
	type hit struct {
		r Rule
		c Condition
	}
	now := map[key]hit{}
	for _, r := range e.Rules {
		for _, c := range r.Eval(s, e.T) {
			now[key{c.TenantID, r.ID, c.Subject}] = hit{r, c}
		}
	}
	var out []Transition
	var firstErr error
	keys := make([]key, 0, len(now))
	for k := range now {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i].rule+keys[i].subject < keys[j].rule+keys[j].subject })
	for _, k := range keys {
		h := now[k]
		if a, ok := e.open[k]; ok {
			if a.Summary != h.c.Summary || a.Value != h.c.Value || s.At.Sub(a.LastSeenAt) >= time.Minute {
				a.Summary, a.Value, a.LastSeenAt = h.c.Summary, h.c.Value, s.At
				if err := e.Store.Touch(ctx, a); err != nil && firstErr == nil {
					firstErr = err
				}
				e.open[k] = a
			}
			continue
		}
		since, ok := e.pending[k]
		if !ok {
			since = s.At
			e.pending[k] = since
		}
		if s.At.Sub(since) < h.r.For {
			continue
		}
		a := Alert{TenantID: k.tenant, Rule: k.rule, Subject: k.subject, Severity: h.r.Severity, State: "firing",
			Summary: h.c.Summary, Value: h.c.Value, StartedAt: since, LastSeenAt: s.At}
		if err := e.Store.Fire(ctx, &a); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		delete(e.pending, k)
		e.open[k] = a
		out = append(out, Transition{"fired", a})
		if e.Notifier != nil {
			e.Notifier.Notify(ctx, a, "fired")
		}
	}
	for k := range e.pending {
		if _, ok := now[k]; !ok {
			delete(e.pending, k)
		}
	}
	for k, a := range e.open {
		if _, ok := now[k]; ok {
			continue
		}
		if unread(s, k) {
			continue
		}
		at := s.At
		a.State, a.ResolvedAt = "resolved", &at
		if err := e.Store.Resolve(ctx, a); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		delete(e.open, k)
		out = append(out, Transition{"resolved", a})
		if e.Notifier != nil {
			e.Notifier.Notify(ctx, a, "resolved")
		}
	}
	return out, firstErr
}

// unread reports whether the source an alert came from could not be read this time: then nothing says that the
// condition has cleared, and the alert stays open.
func unread(s *probe.Snapshot, k key) bool {
	switch k.rule {
	case "trunk_down", "trunk_lines_full", "connector_down", "ai_provider_failing", "audit_chain_broken":
		return s.CompaniesUnread
	case "audio_ports_low", "server_busy", "memory_low":
		return s.Load == nil
	case "standby_not_ready", "standby_files_missing", "witness_lost", "standby_agent_stopped", "working_alone", "standby_took_over":
		return s.PairUnread
	case "service_down", "service_degraded":
		for _, x := range s.Services {
			if x.Name == k.subject {
				return x.State == probe.Unknown
			}
		}
	}
	return false
}

// Acknowledged marks an open alert as acknowledged in memory (the store records it).
func (e *Engine) Acknowledged(id int64, by string, at time.Time) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	for k, a := range e.open {
		if a.ID == id {
			a.AckedBy, a.AckedAt = by, &at
			e.open[k] = a
			return true
		}
	}
	return false
}

// MemStore keeps alerts in memory (tests, and when the database is unavailable at start).
type MemStore struct {
	mu     sync.Mutex
	next   int64
	Alerts []Alert
}

func (m *MemStore) OpenAlerts(context.Context) ([]Alert, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []Alert
	for _, a := range m.Alerts {
		if a.State == "firing" {
			out = append(out, a)
		}
	}
	return out, nil
}

func (m *MemStore) Fire(_ context.Context, a *Alert) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.next++
	a.ID = m.next
	m.Alerts = append(m.Alerts, *a)
	return nil
}

func (m *MemStore) set(a Alert) {
	for i := range m.Alerts {
		if m.Alerts[i].ID == a.ID {
			m.Alerts[i] = a
		}
	}
}

func (m *MemStore) Touch(_ context.Context, a Alert) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.set(a)
	return nil
}

func (m *MemStore) Resolve(_ context.Context, a Alert) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.set(a)
	return nil
}
