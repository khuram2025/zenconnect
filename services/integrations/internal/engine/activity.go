package engine

import (
	"context"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// Count adds one to a company's hourly activity counter (P3-11). Counters
// are kept in memory and written every few seconds by FlushActivity, so a
// busy line costs one upsert per hour bucket, not one per call.
func (e *Engine) Count(tenantID, connectionID, kind, actor string) {
	if tenantID == "" {
		return
	}
	if connectionID == "" {
		connectionID = store.NoConnection
	}
	k := store.ActivityKey{TenantID: tenantID, ConnectionID: connectionID, Hour: e.opt.Now().UTC().Truncate(time.Hour), Kind: kind, Actor: actor}
	e.actMu.Lock()
	if e.act == nil {
		e.act = map[store.ActivityKey]int{}
	}
	e.act[k]++
	e.actMu.Unlock()
}

// FlushActivity writes the counters gathered since the last flush. On a
// store error only what was not written is kept for the next flush (the
// store drains the batch), so a company that fails never makes the others
// count twice.
func (e *Engine) FlushActivity(ctx context.Context) {
	e.actMu.Lock()
	batch := e.act
	e.act = nil
	e.actMu.Unlock()
	if len(batch) == 0 {
		return
	}
	if err := e.opt.Store.AddActivity(ctx, batch); err != nil {
		e.log.Warn("write integration activity", "err", err, "counters", len(batch))
		e.actMu.Lock()
		if e.act == nil {
			e.act = map[store.ActivityKey]int{}
		}
		for k, n := range batch {
			e.act[k] += n
		}
		e.actMu.Unlock()
	}
}

// ActorOf maps a token subject to an activity actor: services (the voice
// agent, the copilot, the chat bot) act for AI agents; anyone else is a person.
func ActorOf(subject string) string {
	if strings.HasPrefix(subject, "service:") {
		return store.ActorAI
	}
	return store.ActorPerson
}

// Now is the engine's clock (a fixed clock in tests).
func (e *Engine) Now() time.Time { return e.opt.Now() }

// HealthInterval is the period of the health check (0 when it is off).
func (e *Engine) HealthInterval() time.Duration {
	if e.opt.HealthInterval < 0 {
		return 0
	}
	return e.opt.HealthInterval
}

// RunHealth checks every enabled connection each HealthInterval until ctx
// ends (P3-11: a broken connection turns red within a minute).
func (e *Engine) RunHealth(ctx context.Context) {
	if e.opt.HealthInterval < 0 {
		return
	}
	t := time.NewTicker(e.opt.HealthInterval)
	defer t.Stop()
	for {
		e.HealthOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// HealthOnce checks every enabled connection once, four at a time, each for
// at most 10 seconds. The result is stored (status, detail, last checked);
// a change of status is published as integration.connection.status_changed
// with the previous status.
func (e *Engine) HealthOnce(ctx context.Context) {
	refs, err := e.opt.Store.ActiveConnections(ctx)
	if err != nil {
		if ctx.Err() == nil {
			e.log.Warn("health check: list connections", "err", err)
		}
		return
	}
	sem := make(chan struct{}, 4)
	var wg sync.WaitGroup
	for _, r := range refs {
		c, err := e.opt.Store.GetConnection(ctx, r.TenantID, r.ID)
		if err != nil || !c.Enabled {
			continue
		}
		sem <- struct{}{}
		wg.Add(1)
		go func(c store.Connection) {
			defer func() { <-sem; wg.Done() }()
			cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			status, detail, lat := e.Check(cctx, c)
			cancel()
			if status != c.Status {
				pctx, pcancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
				e.opt.Bus.Publish(pctx, c.TenantID, "integration.connection.status_changed", "", "connection/"+c.ID,
					map[string]any{"connection_id": c.ID, "connector": c.Connector, "name": c.Name, "status": status,
						"previous": c.Status, "detail": detail, "latency_ms": lat.Milliseconds(), "source": "health_check"})
				pcancel()
				e.log.Info("health check: status changed", "connection", c.ID, "connector", c.Connector, "from", c.Status, "to", status)
			}
		}(c)
	}
	wg.Wait()
}
