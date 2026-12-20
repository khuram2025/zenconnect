package alerts

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
)

// PGStore keeps alerts in ops_alerts / ops_alert_events (092).
type PGStore struct{ DB *store.DB }

func scopeOf(tenant string) store.Scope {
	if tenant == "" {
		return store.Scope{Site: true}
	}
	return store.Scope{Tenant: tenant}
}

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

const alertCols = "id, coalesce(tenant_id::text, ''), rule, subject, severity, state, summary, coalesce(value, ''), started_at, last_seen_at, resolved_at, coalesce(acked_by::text, ''), acked_at"

func scanAlert(r pgx.Row) (Alert, error) {
	var a Alert
	err := r.Scan(&a.ID, &a.TenantID, &a.Rule, &a.Subject, &a.Severity, &a.State, &a.Summary, &a.Value, &a.StartedAt, &a.LastSeenAt, &a.ResolvedAt, &a.AckedBy, &a.AckedAt)
	return a, err
}

// OpenAlerts loads the firing alerts of the site and every company.
func (p *PGStore) OpenAlerts(ctx context.Context) ([]Alert, error) {
	var out []Alert
	load := func(sc store.Scope) error {
		return p.DB.Tx(ctx, sc, func(tx pgx.Tx) error {
			rows, err := tx.Query(ctx, "SELECT "+alertCols+" FROM ops_alerts WHERE state = 'firing'")
			if err != nil {
				return err
			}
			as, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Alert, error) { return scanAlert(r) })
			out = append(out, as...)
			return err
		})
	}
	if err := load(store.Scope{Site: true}); err != nil {
		return nil, err
	}
	cs, err := p.DB.Companies(ctx)
	if err != nil {
		return nil, err
	}
	for _, c := range cs {
		if err := load(store.Scope{Tenant: c.ID}); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return strings.ToValidUTF8(s[:n], "")
}

// Fire inserts a firing alert and its event.
func (p *PGStore) Fire(ctx context.Context, a *Alert) error {
	return p.DB.Tx(ctx, scopeOf(a.TenantID), func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `INSERT INTO ops_alerts (tenant_id, rule, subject, severity, state, summary, value, started_at, last_seen_at)
			VALUES ($1, $2, $3, $4, 'firing', $5, $6, $7, $8) RETURNING id`,
			nullable(a.TenantID), a.Rule, clip(a.Subject, 200), a.Severity, clip(a.Summary, 500), nullable(clip(a.Value, 200)), a.StartedAt, a.LastSeenAt).Scan(&a.ID)
		if err != nil {
			return err
		}
		d, _ := json.Marshal(map[string]any{"summary": clip(a.Summary, 500), "value": a.Value})
		_, err = tx.Exec(ctx, "INSERT INTO ops_alert_events (alert_id, tenant_id, at, kind, detail) VALUES ($1, $2, $3, 'fired', $4)", a.ID, nullable(a.TenantID), a.LastSeenAt, d)
		return err
	})
}

// Touch updates what an open alert shows.
func (p *PGStore) Touch(ctx context.Context, a Alert) error {
	return p.DB.Tx(ctx, scopeOf(a.TenantID), func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, "UPDATE ops_alerts SET summary = $2, value = $3, last_seen_at = $4 WHERE id = $1 AND state = 'firing'",
			a.ID, clip(a.Summary, 500), nullable(clip(a.Value, 200)), a.LastSeenAt)
		return err
	})
}

// Resolve closes an alert.
func (p *PGStore) Resolve(ctx context.Context, a Alert) error {
	return p.DB.Tx(ctx, scopeOf(a.TenantID), func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "UPDATE ops_alerts SET state = 'resolved', resolved_at = $2 WHERE id = $1 AND state = 'firing'", a.ID, a.ResolvedAt); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "INSERT INTO ops_alert_events (alert_id, tenant_id, at, kind) VALUES ($1, $2, $3, 'resolved')", a.ID, nullable(a.TenantID), a.ResolvedAt)
		return err
	})
}

// Acknowledge records that someone took an alert on.
func (p *PGStore) Acknowledge(ctx context.Context, sc store.Scope, id int64, by string, at time.Time) (bool, error) {
	ok := false
	err := p.DB.Tx(ctx, sc, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, "UPDATE ops_alerts SET acked_by = $2, acked_at = $3 WHERE id = $1 AND state = 'firing' AND acked_at IS NULL", id, nullable(by), at)
		if err != nil {
			return err
		}
		if ok = ct.RowsAffected() == 1; ok {
			_, err = tx.Exec(ctx, "INSERT INTO ops_alert_events (alert_id, tenant_id, at, kind, actor) SELECT id, tenant_id, $2, 'acknowledged', $3 FROM ops_alerts WHERE id = $1", id, at, nullable(by))
		}
		return err
	})
	return ok, err
}

// History lists alerts newest first (firing and resolved) visible in the scope.
func (p *PGStore) History(ctx context.Context, sc store.Scope, state string, limit int, before int64) ([]Alert, error) {
	var out []Alert
	err := p.DB.Tx(ctx, sc, func(tx pgx.Tx) error {
		q := "SELECT " + alertCols + " FROM ops_alerts WHERE ($1 = '' OR state = $1) AND ($2 = 0 OR id < $2) ORDER BY id DESC LIMIT $3"
		rows, err := tx.Query(ctx, q, state, before, limit)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Alert, error) { return scanAlert(r) })
		return err
	})
	return out, err
}

// Purge removes resolved alerts older than the retention (092 ops_purge).
func (p *PGStore) Purge(ctx context.Context) (int64, error) {
	var n int64
	err := p.DB.Pool.QueryRow(ctx, "SELECT ops_purge()").Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("ops_purge: %w", err)
	}
	return n, nil
}
