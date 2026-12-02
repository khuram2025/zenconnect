// Package runtime holds one routing engine per tenant, wires each engine's
// effects to NATS and PostgreSQL, restores live state at start-up and drives
// the engines' timers.
package runtime

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/acd/internal/engine"
	"github.com/khuram2025/zenconnect/services/acd/internal/store"
)

// Publisher sends engine events (zc.<tid>.<type>).
type Publisher interface {
	Publish(tenantID string, e engine.Event)
}

// Commander sends call commands to pbx-control. failed is called (from
// another goroutine) when the command got an error reply or none.
type Commander interface {
	Send(tenantID string, c engine.Command, failed func(code string))
}

// Persister writes live state through to the database.
type Persister interface {
	SaveContact(tenantID string, r engine.ContactRecord)
	SaveAgentStatus(tenantID string, r engine.AgentStatusRecord)
}

// Configs loads configuration and live state.
type Configs interface {
	TenantsWithConfig(ctx context.Context) ([]string, error)
	LoadConfig(ctx context.Context, tenantID string) (engine.Config, error)
	LoadLive(ctx context.Context, tenantID string, dayStart time.Time) (store.LiveState, error)
}

// Manager owns the tenants' engines.
type Manager struct {
	Configs   Configs
	Publisher Publisher
	Commander Commander
	Persister Persister
	Clock     engine.Clock
	Log       *slog.Logger
	// DecisionTime receives routing pass durations (metrics).
	DecisionTime func(time.Duration)

	mu      sync.Mutex
	engines map[string]*engine.Engine
	loading map[string]chan struct{}
}

func (m *Manager) clock() engine.Clock {
	if m.Clock == nil {
		return engine.SystemClock{}
	}
	return m.Clock
}

// Event implements engine.Sink.
func (m *Manager) Event(tid string, e engine.Event) { m.Publisher.Publish(tid, e) }

// Command implements engine.Sink.
func (m *Manager) Command(tid string, c engine.Command) {
	m.Commander.Send(tid, c, func(code string) {
		m.Log.Warn("call command failed", "tenant", tid, "action", c.Action, "call_id", c.Data.CallID, "code", code)
		if e := m.Existing(tid); e != nil {
			e.CommandFailed(c, code)
		}
	})
}

// SaveContact implements engine.Sink.
func (m *Manager) SaveContact(tid string, r engine.ContactRecord) { m.Persister.SaveContact(tid, r) }

// SaveAgentStatus implements engine.Sink.
func (m *Manager) SaveAgentStatus(tid string, r engine.AgentStatusRecord) {
	m.Persister.SaveAgentStatus(tid, r)
}

// Existing returns a tenant's engine if it is loaded.
func (m *Manager) Existing(tid string) *engine.Engine {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.engines[tid]
}

// Engine returns a tenant's engine, loading it (config and live state) on first use.
func (m *Manager) Engine(ctx context.Context, tid string) (*engine.Engine, error) {
	for {
		m.mu.Lock()
		if m.engines == nil {
			m.engines, m.loading = map[string]*engine.Engine{}, map[string]chan struct{}{}
		}
		if e := m.engines[tid]; e != nil {
			m.mu.Unlock()
			return e, nil
		}
		if ch, busy := m.loading[tid]; busy {
			m.mu.Unlock()
			select {
			case <-ch:
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		ch := make(chan struct{})
		m.loading[tid] = ch
		m.mu.Unlock()

		e, err := m.load(ctx, tid)
		m.mu.Lock()
		delete(m.loading, tid)
		if err == nil {
			m.engines[tid] = e
		}
		close(ch)
		m.mu.Unlock()
		return e, err
	}
}

func (m *Manager) load(ctx context.Context, tid string) (*engine.Engine, error) {
	cfg, err := m.Configs.LoadConfig(ctx, tid)
	if err != nil {
		return nil, err
	}
	now := m.clock().Now()
	live, err := m.Configs.LoadLive(ctx, tid, time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC))
	if err != nil {
		return nil, err
	}
	e := engine.New(tid, m.clock(), m, cfg)
	e.DecisionTime = m.DecisionTime
	for qid, d := range live.Day {
		e.RestoreDay(qid, d)
	}
	e.RestoreAnswered(live.Answered)
	for _, a := range live.Agents {
		e.RestoreAgent(a)
	}
	restored := 0
	for _, c := range live.Contacts {
		if e.RestoreContact(c) {
			restored++
		}
	}
	e.Kick()
	m.Log.Info("tenant loaded", "tenant", tid, "queues", len(cfg.Queues), "agents", len(cfg.Agents), "contacts_restored", restored)
	return e, nil
}

// LoadAll loads every tenant that has ACD configuration.
func (m *Manager) LoadAll(ctx context.Context) error {
	tids, err := m.Configs.TenantsWithConfig(ctx)
	if err != nil {
		return err
	}
	for _, tid := range tids {
		if _, err := m.Engine(ctx, tid); err != nil {
			return err
		}
	}
	return nil
}

// Reload re-reads a tenant's configuration after an admin change.
func (m *Manager) Reload(ctx context.Context, tid string) error {
	e, err := m.Engine(ctx, tid)
	if err != nil {
		return err
	}
	cfg, err := m.Configs.LoadConfig(ctx, tid)
	if err != nil {
		return err
	}
	e.ApplyConfig(cfg)
	return nil
}

// Tick runs every loaded engine's timers.
func (m *Manager) Tick() {
	m.mu.Lock()
	es := make([]*engine.Engine, 0, len(m.engines))
	for _, e := range m.engines {
		es = append(es, e)
	}
	m.mu.Unlock()
	for _, e := range es {
		e.Tick()
	}
}

// Run ticks every interval until ctx ends.
func (m *Manager) Run(ctx context.Context, interval time.Duration) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			m.Tick()
		}
	}
}

// Tenants returns the loaded tenant ids.
func (m *Manager) Tenants() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]string, 0, len(m.engines))
	for id := range m.engines {
		out = append(out, id)
	}
	return out
}
