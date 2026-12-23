// Package runtime keeps one campaign engine per tenant and ticks them.
package runtime

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
	"github.com/khuram2025/zenconnect/services/dialer/internal/store"
)

// StatsRefresher asks the ACD for queue stats.
type StatsRefresher interface {
	RefreshStats(ctx context.Context, tid string, e *campaign.Engine) error
}

// Manager owns the tenants' engines.
type Manager struct {
	Store  *store.Store
	Placer campaign.Placer
	Pub    campaign.Publisher
	Stats  StatsRefresher // nil without NATS
	Log    *slog.Logger
	// TrunkReservePct is campaign.Engine's setting of the same name.
	TrunkReservePct int

	mu      sync.Mutex
	engines map[string]*campaign.Engine
}

// Existing returns a loaded engine or nil.
func (m *Manager) Existing(tid string) *campaign.Engine {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.engines[tid]
}

// Engine returns a tenant's engine, loading it on first use.
func (m *Manager) Engine(ctx context.Context, tid string) (*campaign.Engine, error) {
	m.mu.Lock()
	if m.engines == nil {
		m.engines = map[string]*campaign.Engine{}
	}
	if e := m.engines[tid]; e != nil {
		m.mu.Unlock()
		return e, nil
	}
	m.mu.Unlock()
	e := &campaign.Engine{TID: tid, Store: m.Store, Placer: m.Placer, Pub: m.Pub, Log: m.Log.With("tenant", tid),
		TrunkReservePct: m.TrunkReservePct}
	if err := e.Load(ctx); err != nil {
		return nil, err
	}
	for _, c := range mustRunning(ctx, m.Store, tid) {
		if n, err := m.Store.RequeueDialing(ctx, tid, c.ID, time.Now()); err == nil && n > 0 {
			m.Log.Info("records put back after restart", "tenant", tid, "campaign", c.ID, "records", n)
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if prev := m.engines[tid]; prev != nil {
		return prev, nil
	}
	m.engines[tid] = e
	if m.Stats != nil {
		go func() {
			sctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
			defer cancel()
			if err := m.Stats.RefreshStats(sctx, tid, e); err != nil {
				m.Log.Warn("queue stats from the ACD", "tenant", tid, "err", err)
			}
		}()
	}
	return e, nil
}

func mustRunning(ctx context.Context, s *store.Store, tid string) []campaign.Campaign {
	cs, _ := s.RunningCampaigns(ctx, tid)
	return cs
}

// LoadAll loads every tenant with running or paused campaigns.
func (m *Manager) LoadAll(ctx context.Context) error {
	tids, err := m.Store.ActiveTenants(ctx)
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

func (m *Manager) all() map[string]*campaign.Engine {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[string]*campaign.Engine, len(m.engines))
	for k, v := range m.engines {
		out[k] = v
	}
	return out
}

// RefreshQueues asks the ACD for a tenant's queue stats now (for example when
// a campaign starts on a queue the dialer has not heard about yet), instead
// of waiting for the next periodic refresh.
func (m *Manager) RefreshQueues(ctx context.Context, tid string) {
	e := m.Existing(tid)
	if e == nil || m.Stats == nil {
		return
	}
	sctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	if err := m.Stats.RefreshStats(sctx, tid, e); err != nil {
		m.Log.Warn("queue stats from the ACD", "tenant", tid, "err", err)
	}
}

// Run ticks every engine until ctx ends, and refreshes queue stats every 10 s
// (the ACD also pushes queue.stats_updated within a second of a change).
func (m *Manager) Run(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	refresh := time.NewTicker(10 * time.Second)
	defer refresh.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			for _, e := range m.all() {
				e.Tick(ctx)
			}
		case <-refresh.C:
			if m.Stats == nil {
				continue
			}
			for tid, e := range m.all() {
				sctx, cancel := context.WithTimeout(ctx, 3*time.Second)
				if err := m.Stats.RefreshStats(sctx, tid, e); err != nil {
					m.Log.Debug("queue stats refresh", "tenant", tid, "err", err)
				}
				cancel()
			}
		}
	}
}
