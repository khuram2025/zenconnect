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

// CallChecker asks pbx-control which calls still exist. ok is false when there
// is no clear answer.
type CallChecker interface {
	CallsAlive(ctx context.Context, tenantID string, callIDs []string) (alive []string, ok bool)
}

// callsPerCheck is the most calls pbx-control takes in one calls_alive request.
const callsPerCheck = 200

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
	Calls     CallChecker // nil: calls are not checked (no NATS)
	Clock     engine.Clock
	Log       *slog.Logger
	// DecisionTime receives routing pass durations (metrics).
	DecisionTime func(time.Duration)
	// OnDecision receives the choices predictive routing looked at.
	OnDecision func(tenantID string, d engine.RoutingDecision)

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
	if m.OnDecision != nil {
		e.OnDecision = func(d engine.RoutingDecision) { m.OnDecision(tid, d) }
	}
	for qid, d := range live.Day {
		e.RestoreDay(qid, d)
	}
	e.RestoreAnswered(live.Answered)
	restored := 0
	var calls []engine.ContactRecord
	for _, c := range live.Contacts {
		if c.ConnectedCall() {
			calls = append(calls, c)
		} else if e.RestoreContact(c) {
			restored++
		}
	}
	status := make(map[string]engine.AgentStatusRecord, len(live.Agents))
	for _, a := range live.Agents {
		status[a.AgentID] = a
	}
	for i := len(calls) - 1; i >= 0; i-- { // newest first
		if e.RestoreCall(calls[i], status[calls[i].AgentID]) {
			restored++
		}
	}
	for _, a := range live.Agents {
		e.RestoreAgent(a)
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

// CheckCalls asks pbx-control about every tenant's calls with agents and closes
// those that are over although no event said so.
func (m *Manager) CheckCalls(ctx context.Context) {
	if m.Calls == nil {
		return
	}
	for _, tid := range m.Tenants() {
		if e := m.Existing(tid); e != nil {
			m.checkCalls(ctx, tid, e)
		}
	}
}

func (m *Manager) checkCalls(ctx context.Context, tid string, e *engine.Engine) {
	var ask []engine.CallCheck
	for _, k := range e.CallsToCheck() {
		// pbx-control refuses a whole request with an id that is not a call's.
		if store.ValidUUID(k.CallID) {
			ask = append(ask, k)
		}
	}
	for len(ask) > 0 {
		batch := ask[:min(len(ask), callsPerCheck)]
		ask = ask[len(batch):]
		ids := make([]string, len(batch))
		for i, k := range batch {
			ids[i] = k.CallID
		}
		alive, ok := m.Calls.CallsAlive(ctx, tid, ids)
		if !ok {
			m.Log.Warn("call check without a clear answer", "tenant", tid, "calls", len(ids))
		}
		if n := e.CallsChecked(batch, alive, ok); n > 0 {
			m.Log.Warn("closed calls that ended without an event", "tenant", tid, "calls", n)
		}
	}
}

// RunCallChecks checks calls now and then every interval until ctx ends.
func (m *Manager) RunCallChecks(ctx context.Context, interval time.Duration) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		m.CheckCalls(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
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
