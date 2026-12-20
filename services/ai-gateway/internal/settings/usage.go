package settings

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/meter"
)

// UsageStore keeps AI usage and daily budgets in Postgres (migration 095,
// ADR 0028). Every query runs in a transaction scoped to one tenant.
type UsageStore struct{ Store *Store }

var _ meter.Store = UsageStore{}

// Totals reads the month (YYYY-MM) and the day (YYYY-MM-DD).
func (u UsageStore) Totals(ctx context.Context, tid, month, day string) (meter.Totals, error) {
	t := meter.Totals{DayAgent: map[string]float64{}, DayFeature: map[string]float64{}}
	start, err := time.Parse("2006-01", month)
	if err != nil {
		return t, err
	}
	err = u.Store.Tx(ctx, Scope{TenantID: tid}, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `
			SELECT coalesce(sum(cost_usd), 0)::float8, coalesce(sum(input_tokens), 0)::int8,
			       coalesce(sum(output_tokens), 0)::int8, coalesce(sum(requests), 0)::int8
			  FROM ai_usage_daily
			 WHERE tenant_id = $1 AND day >= $2::date AND day < ($2::date + interval '1 month')`,
			tid, start).Scan(&t.MonthCost, &t.MonthIn, &t.MonthOut, &t.MonthN); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `
			SELECT agent_id, feature, sum(cost_usd)::float8 FROM ai_usage_daily
			 WHERE tenant_id = $1 AND day = $2::date GROUP BY agent_id, feature`, tid, day)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var agent, feature string
			var c float64
			if err := rows.Scan(&agent, &feature, &c); err != nil {
				return err
			}
			t.DayCost += c
			t.DayAgent[agent] += c
			t.DayFeature[feature] += c
		}
		return rows.Err()
	})
	return t, err
}

// Add adds increments; a row that exists is added to, never replaced.
func (u UsageStore) Add(ctx context.Context, tid string, rows []meter.Row) error {
	if len(rows) == 0 {
		return nil
	}
	return u.Store.Tx(ctx, Scope{TenantID: tid}, func(tx pgx.Tx) error {
		b := &pgx.Batch{}
		for _, r := range rows {
			b.Queue(`
				INSERT INTO ai_usage_daily AS u (tenant_id, day, agent_id, feature, route, provider, model,
				                                 requests, unpriced_requests, input_tokens, output_tokens, cost_usd)
				VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
				ON CONFLICT (tenant_id, day, agent_id, feature, route, provider, model) DO UPDATE
				   SET requests = u.requests + EXCLUDED.requests,
				       unpriced_requests = u.unpriced_requests + EXCLUDED.unpriced_requests,
				       input_tokens = u.input_tokens + EXCLUDED.input_tokens,
				       output_tokens = u.output_tokens + EXCLUDED.output_tokens,
				       cost_usd = u.cost_usd + EXCLUDED.cost_usd,
				       updated_at = now()`,
				tid, r.Day, r.Agent, r.Feature, r.Route, r.Provider, r.Model, r.Requests, r.Unpriced, r.InputTokens, r.OutputTokens, r.CostUSD)
		}
		if err := tx.SendBatch(ctx, b).Close(); err != nil {
			return rejected(err)
		}
		return nil
	})
}

// rejected marks constraint and data errors: the batch can never be written, so it is not retried.
func rejected(err error) error {
	var pe *pgconn.PgError
	if errors.As(err, &pe) && (strings.HasPrefix(pe.Code, "22") || strings.HasPrefix(pe.Code, "23")) {
		return fmt.Errorf("%w: %v", meter.ErrRejected, err)
	}
	return err
}

// Budgets lists the tenant's daily budgets.
func (u UsageStore) Budgets(ctx context.Context, tid string) ([]meter.Budget, error) {
	out := []meter.Budget{}
	err := u.Store.Tx(ctx, Scope{TenantID: tid}, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT scope, scope_id, daily_usd::float8, action, warn_pct, coalesce(note, '') FROM ai_budgets
			 WHERE tenant_id = $1 ORDER BY CASE scope WHEN 'company' THEN 0 WHEN 'agent' THEN 1 ELSE 2 END, scope_id`, tid)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var b meter.Budget
			if err := rows.Scan(&b.Scope, &b.ScopeID, &b.DailyUSD, &b.Action, &b.WarnPct, &b.Note); err != nil {
				return err
			}
			out = append(out, b)
		}
		return rows.Err()
	})
	return out, err
}

// ReplaceBudgets replaces every budget of the tenant (one transaction).
func (u UsageStore) ReplaceBudgets(ctx context.Context, tid string, bs []meter.Budget, by *string) error {
	return u.Store.Tx(ctx, Scope{TenantID: tid}, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "DELETE FROM ai_budgets WHERE tenant_id = $1", tid); err != nil {
			return err
		}
		for _, b := range bs {
			var note *string
			if b.Note != "" {
				note = &b.Note
			}
			if _, err := tx.Exec(ctx, `
				INSERT INTO ai_budgets (tenant_id, scope, scope_id, daily_usd, action, warn_pct, note, updated_by)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, tid, b.Scope, b.ScopeID, b.DailyUSD, b.Action, b.WarnPct, note, by); err != nil {
				return mapErr(err)
			}
		}
		return nil
	})
}

// RecordHit stores the first warning or stop of a budget on a day.
func (u UsageStore) RecordHit(ctx context.Context, tid string, h meter.Hit) (bool, error) {
	first := false
	err := u.Store.Tx(ctx, Scope{TenantID: tid}, func(tx pgx.Tx) error {
		var one int
		err := tx.QueryRow(ctx, `
			INSERT INTO ai_budget_hits (tenant_id, day, scope, scope_id, kind, spent_usd, budget_usd)
			VALUES ($1, $2::date, $3, $4, $5, $6, $7)
			ON CONFLICT DO NOTHING RETURNING 1`,
			tid, h.Day, h.Budget.Scope, h.Budget.ScopeID, h.Kind, h.Budget.SpentUSD, h.Budget.DailyUSD).Scan(&one)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		first = err == nil
		return err
	})
	return first, err
}

// UsageLine is one row of a usage report.
type UsageLine struct {
	Day          string  `json:"day,omitempty"`
	Agent        *string `json:"agent_id,omitempty"`
	Feature      string  `json:"feature,omitempty"`
	Route        string  `json:"route,omitempty"`
	Provider     string  `json:"provider,omitempty"`
	Model        string  `json:"model,omitempty"`
	Requests     int64   `json:"requests"`
	Unpriced     int64   `json:"unpriced_requests"`
	InputTokens  int64   `json:"input_tokens"`
	OutputTokens int64   `json:"output_tokens"`
	CostUSD      float64 `json:"cost_usd"`
}

// UsageGroups are the ways a usage report can be grouped.
var UsageGroups = map[string][]string{
	"day":     {"day"},
	"agent":   {"agent_id"},
	"feature": {"feature"},
	"model":   {"provider", "model"},
	"detail":  {"day", "agent_id", "feature", "route", "provider", "model"},
}

// ErrUnknownGroup is returned for a group that is not in UsageGroups.
var ErrUnknownGroup = errors.New("unknown group")

// UsageReport sums usage between two days (inclusive) by a group from UsageGroups.
func (u UsageStore) UsageReport(ctx context.Context, tid string, from, to time.Time, group string) ([]UsageLine, error) {
	cols, ok := UsageGroups[group]
	if !ok {
		return nil, fmt.Errorf("%w %q", ErrUnknownGroup, group)
	}
	sel, grp := "", ""
	for i, c := range cols {
		if i > 0 {
			sel += ", "
			grp += ", "
		}
		if c == "day" {
			sel += "to_char(day, 'YYYY-MM-DD')"
		} else {
			sel += c
		}
		grp += fmt.Sprint(i + 1)
	}
	q := `SELECT ` + sel + `, sum(requests)::int8, sum(unpriced_requests)::int8, sum(input_tokens)::int8,
	             sum(output_tokens)::int8, sum(cost_usd)::float8
	        FROM ai_usage_daily WHERE tenant_id = $1 AND day BETWEEN $2::date AND $3::date
	       GROUP BY ` + grp + ` ORDER BY ` + grp
	out := []UsageLine{}
	err := u.Store.Tx(ctx, Scope{TenantID: tid}, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, q, tid, from, to)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var l UsageLine
			dest := []any{}
			for _, c := range cols {
				switch c {
				case "day":
					dest = append(dest, &l.Day)
				case "agent_id":
					dest = append(dest, &l.Agent)
				case "feature":
					dest = append(dest, &l.Feature)
				case "route":
					dest = append(dest, &l.Route)
				case "provider":
					dest = append(dest, &l.Provider)
				case "model":
					dest = append(dest, &l.Model)
				}
			}
			dest = append(dest, &l.Requests, &l.Unpriced, &l.InputTokens, &l.OutputTokens, &l.CostUSD)
			if err := rows.Scan(dest...); err != nil {
				return err
			}
			out = append(out, l)
		}
		return rows.Err()
	})
	return out, err
}
