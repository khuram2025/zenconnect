package store

import (
	"cmp"
	"context"
	"errors"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Activity kinds and actors (migration 077).
const (
	ActRead      = "read"
	ActWrite     = "write"
	ActScreenPop = "screen_pop"
	ActFailed    = "failed"
	ActApproved  = "approved"

	ActorAI     = "ai"
	ActorPerson = "person"
	ActorSystem = "system"

	// NoConnection stands for activity no single connection owns.
	NoConnection = "00000000-0000-0000-0000-000000000000"
)

// ActivityKey is one counter: a company's connection, hour, kind and actor.
type ActivityKey struct {
	TenantID     string
	ConnectionID string
	Hour         time.Time
	Kind         string
	Actor        string
}

// ActivityRow is a counter with its value.
type ActivityRow struct {
	ConnectionID string    `json:"connection_id"`
	Hour         time.Time `json:"hour"`
	Kind         string    `json:"kind"`
	Actor        string    `json:"actor"`
	N            int       `json:"n"`
}

// Activity is the hourly activity store. Postgres and Memory implement it.
type Activity interface {
	// AddActivity adds the deltas (several companies at once). It drains deltas: what was written,
	// and what can never be written (a company deleted since), is removed, so on an error deltas
	// holds exactly what is still to be written. Retrying only that never counts anything twice.
	AddActivity(ctx context.Context, deltas map[ActivityKey]int) error
	// ActivitySince lists a company's counters from the hour of since on.
	ActivitySince(ctx context.Context, tenantID string, since time.Time) ([]ActivityRow, error)
	PurgeActivity(ctx context.Context, keep time.Duration) (int64, error)
}

// ---- Postgres ---------------------------------------------------------------------------

func (p *Postgres) AddActivity(ctx context.Context, deltas map[ActivityKey]int) error {
	var firstErr error
	byTenant := map[string][]ActivityKey{}
	for k := range deltas {
		byTenant[k.TenantID] = append(byTenant[k.TenantID], k)
	}
	for tid, keys := range byTenant {
		// Same order in every transaction, so two writers never deadlock on the same rows.
		sort.Slice(keys, func(i, j int) bool { return keyLess(keys[i], keys[j]) })
		err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
			b := &pgx.Batch{}
			for _, k := range keys {
				b.Queue(`INSERT INTO integration_activity (tenant_id, connection_id, hour, kind, actor, n)
					VALUES ($1, $2, $3, $4, $5, $6)
					ON CONFLICT (tenant_id, hour, connection_id, kind, actor) DO UPDATE SET n = integration_activity.n + EXCLUDED.n`,
					tid, k.ConnectionID, k.Hour.UTC().Truncate(time.Hour), k.Kind, k.Actor, deltas[k])
			}
			return tx.SendBatch(ctx, b).Close()
		})
		var pe *pgconn.PgError
		if err != nil && !(errors.As(err, &pe) && pe.Code == "23503") {
			firstErr = cmp.Or(firstErr, err)
			continue // kept in deltas for the next flush; other companies are still written
		}
		// Written, or the company is gone (foreign key): either way never to be sent again.
		for _, k := range keys {
			delete(deltas, k)
		}
	}
	return firstErr
}

func keyLess(a, b ActivityKey) bool {
	if !a.Hour.Equal(b.Hour) {
		return a.Hour.Before(b.Hour)
	}
	if a.ConnectionID != b.ConnectionID {
		return a.ConnectionID < b.ConnectionID
	}
	if a.Kind != b.Kind {
		return a.Kind < b.Kind
	}
	return a.Actor < b.Actor
}

func (p *Postgres) ActivitySince(ctx context.Context, tid string, since time.Time) ([]ActivityRow, error) {
	out := []ActivityRow{}
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT connection_id::text, hour, kind, actor, n FROM integration_activity
			WHERE hour >= $1 ORDER BY hour, connection_id, kind, actor`, since.UTC().Truncate(time.Hour))
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var r ActivityRow
			if err := rows.Scan(&r.ConnectionID, &r.Hour, &r.Kind, &r.Actor, &r.N); err != nil {
				return err
			}
			r.Hour = r.Hour.UTC()
			out = append(out, r)
		}
		return rows.Err()
	})
	return out, err
}

func (p *Postgres) PurgeActivity(ctx context.Context, keep time.Duration) (int64, error) {
	var n int64
	err := p.pool.QueryRow(ctx, `SELECT integrations_purge_activity(make_interval(secs => $1))`, keep.Seconds()).Scan(&n)
	return n, err
}

// ---- Memory -----------------------------------------------------------------------------

// activity returns the counters; m.mu must be held.
func (m *Memory) activity() map[ActivityKey]int {
	if m.act == nil {
		m.act = map[ActivityKey]int{}
	}
	return m.act
}

func (m *Memory) AddActivity(_ context.Context, deltas map[ActivityKey]int) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	a := m.activity()
	for k, n := range deltas {
		delete(deltas, k)
		k.Hour = k.Hour.UTC().Truncate(time.Hour)
		a[k] += n
	}
	return nil
}

func (m *Memory) ActivitySince(_ context.Context, tid string, since time.Time) ([]ActivityRow, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	from := since.UTC().Truncate(time.Hour)
	out := []ActivityRow{}
	for k, n := range m.activity() {
		if k.TenantID == tid && !k.Hour.Before(from) {
			out = append(out, ActivityRow{ConnectionID: k.ConnectionID, Hour: k.Hour, Kind: k.Kind, Actor: k.Actor, N: n})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return keyLess(ActivityKey{Hour: out[i].Hour, ConnectionID: out[i].ConnectionID, Kind: out[i].Kind, Actor: out[i].Actor},
			ActivityKey{Hour: out[j].Hour, ConnectionID: out[j].ConnectionID, Kind: out[j].Kind, Actor: out[j].Actor})
	})
	return out, nil
}

func (m *Memory) PurgeActivity(context.Context, time.Duration) (int64, error) { return 0, nil }
