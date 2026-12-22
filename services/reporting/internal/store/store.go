// Package store is the reporting service's database layer. Tenant work runs in
// transactions that start with set_config('app.tenant_id', ..., true) (ADR 0003
// section 6). Report queries additionally run READ ONLY, with a statement
// timeout, as the NOLOGIN role zen_report_reader (migration 013).
package store

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
)

// ErrNotFound is returned when a row does not exist (or belongs to another tenant).
var ErrNotFound = errors.New("not found")

// ErrConflict is returned on a unique violation.
var ErrConflict = errors.New("already exists")

// Store wraps the connection pool.
type Store struct {
	Pool *pgxpool.Pool
	Log  *slog.Logger
}

// Open connects to PostgreSQL as zen_app.
func Open(ctx context.Context, url string, maxConns int32, log *slog.Logger) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	if maxConns > 0 {
		cfg.MaxConns = maxConns
	}
	cfg.ConnConfig.RuntimeParams["application_name"] = "zenconnect-reporting"
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return &Store{Pool: pool, Log: log}, nil
}

// Close closes the pool.
func (s *Store) Close() { s.Pool.Close() }

// Ping checks the database.
func (s *Store) Ping(ctx context.Context) error { return s.Pool.Ping(ctx) }

// InTenant runs fn in a read-write transaction scoped to one tenant.
func (s *Store) InTenant(ctx context.Context, tenantID string, fn func(pgx.Tx) error) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
	if _, err := tx.Exec(ctx, "SELECT set_config('app.tenant_id', $1, true)", tenantID); err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// ReadReport runs fn in a READ ONLY, REPEATABLE READ transaction for one
// tenant, as zen_report_reader, with a statement timeout. Every statement in fn
// sees the same snapshot, so a report and its comparison period agree.
func (s *Store) ReadReport(ctx context.Context, tenantID string, timeout time.Duration, fn func(pgx.Tx) error) error {
	tx, err := s.Pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly, IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
	if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true),
	        set_config('statement_timeout', $2, true), set_config('work_mem', '32MB', true),
	        set_config('jit', 'off', true)`, // JIT compiling costs more than it saves at report sizes
		tenantID, fmt.Sprint(timeout.Milliseconds())); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, "SET LOCAL ROLE zen_report_reader"); err != nil {
		return err
	}
	return fn(tx)
}

// InTenantReadOnly runs fn as zen_app in a READ ONLY transaction with a
// statement timeout (list reports, which may show caller numbers).
func (s *Store) InTenantReadOnly(ctx context.Context, tenantID string, timeout time.Duration, fn func(pgx.Tx) error) error {
	tx, err := s.Pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
	if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true), set_config('statement_timeout', $2, true)`,
		tenantID, fmt.Sprint(timeout.Milliseconds())); err != nil {
		return err
	}
	return fn(tx)
}

// Rows runs a query and returns its rows keyed by column name.
func Rows(ctx context.Context, tx pgx.Tx, sql string, args ...any) ([]semantic.RawRow, error) {
	rows, err := tx.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	fields := rows.FieldDescriptions()
	var out []semantic.RawRow
	for rows.Next() {
		vals, err := rows.Values()
		if err != nil {
			return nil, err
		}
		r := make(semantic.RawRow, len(vals))
		for i, f := range fields {
			r[f.Name] = vals[i]
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// IsTimeout reports whether err is a cancelled statement (statement_timeout).
func IsTimeout(err error) bool {
	var pe *pgconn.PgError
	return errors.As(err, &pe) && pe.Code == "57014"
}

func isUnique(err error) bool {
	var pe *pgconn.PgError
	return errors.As(err, &pe) && pe.Code == "23505"
}

// AllTenants lists every tenant id (ids only; migration 013 rpt_all_tenants).
func (s *Store) AllTenants(ctx context.Context) ([]string, error) {
	rows, err := s.Pool.Query(ctx, "SELECT t::text FROM rpt_all_tenants() AS t")
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// DueSchedule is a schedule whose next run time has passed.
type DueSchedule struct{ TenantID, ScheduleID string }

// DueSchedules lists due schedules across tenants (ids only).
func (s *Store) DueSchedules(ctx context.Context, max int) ([]DueSchedule, error) {
	rows, err := s.Pool.Query(ctx, "SELECT tenant_id::text, schedule_id::text FROM rpt_due_schedules($1)", max)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (DueSchedule, error) {
		var d DueSchedule
		err := r.Scan(&d.TenantID, &d.ScheduleID)
		return d, err
	})
}

// Settings are a tenant's report settings.
type Settings struct {
	TimeZone string `json:"time_zone"`
	// Zone is the zone reports use: TimeZone once the company chose one, else the zone of its business hours,
	// else UTC (rpt_company_zone, migration 148). The console shows the same zone.
	Zone                    string   `json:"-"`
	WeekStart               int      `json:"week_start"`
	RetentionDays           int      `json:"retention_days"`
	AllowedRecipientDomains []string `json:"allowed_recipient_domains"`
	// OfficeHoursScheduleID is the business-hours schedule (ivr_schedules) reports use for office hours
	// (migration 110). On PUT: absent keeps it, "" clears it (reports then use the company's only schedule,
	// or one named "Business hours"). GET returns it only when set.
	OfficeHoursScheduleID *string   `json:"office_hours_schedule_id,omitempty"`
	UpdatedAt             time.Time `json:"updated_at,omitempty"`
}

// DefaultSettings apply until a tenant saves its own.
func DefaultSettings() Settings {
	return Settings{TimeZone: "UTC", Zone: "UTC", WeekStart: 1, RetentionDays: 400, AllowedRecipientDomains: []string{}}
}

// GetSettings returns the tenant's settings (defaults when none are saved).
func GetSettings(ctx context.Context, tx pgx.Tx) (Settings, error) {
	st := DefaultSettings()
	var zone string
	if err := tx.QueryRow(ctx, `SELECT coalesce(rpt_company_zone(app_current_tenant()), 'UTC')`).Scan(&zone); err != nil {
		return st, err
	}
	if _, err := time.LoadLocation(zone); err == nil && zone != "Local" {
		st.Zone = zone
	}
	err := tx.QueryRow(ctx, `SELECT time_zone, week_start, retention_days, allowed_recipient_domains,
	      office_hours_schedule_id::text, updated_at
	    FROM rpt_settings`).Scan(&st.TimeZone, &st.WeekStart, &st.RetentionDays, &st.AllowedRecipientDomains,
		&st.OfficeHoursScheduleID, &st.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return st, nil // the defaults, with the company's zone
	}
	return st, err
}

// Settings reads the tenant's settings.
func (s *Store) Settings(ctx context.Context, tenantID string) (Settings, error) {
	var st Settings
	err := s.InTenant(ctx, tenantID, func(tx pgx.Tx) error {
		var err error
		st, err = GetSettings(ctx, tx)
		return err
	})
	return st, err
}

// PutSettings saves the tenant's settings.
func (s *Store) PutSettings(ctx context.Context, tenantID string, st Settings) (Settings, error) {
	if st.AllowedRecipientDomains == nil {
		st.AllowedRecipientDomains = []string{}
	}
	err := s.InTenant(ctx, tenantID, func(tx pgx.Tx) error {
		// $6 NULL keeps the saved schedule, '' clears it.
		return tx.QueryRow(ctx, `INSERT INTO rpt_settings (tenant_id, time_zone, week_start, retention_days, allowed_recipient_domains,
		      office_hours_schedule_id)
		    VALUES ($1, $2, $3, $4, $5, nullif($6::text, '')::uuid)
		    ON CONFLICT (tenant_id) DO UPDATE SET time_zone = EXCLUDED.time_zone, week_start = EXCLUDED.week_start,
		      retention_days = EXCLUDED.retention_days, allowed_recipient_domains = EXCLUDED.allowed_recipient_domains,
		      office_hours_schedule_id = CASE WHEN $6::text IS NULL THEN rpt_settings.office_hours_schedule_id
		                                      ELSE EXCLUDED.office_hours_schedule_id END,
		      updated_at = now()
		    RETURNING office_hours_schedule_id::text, updated_at`, tenantID, st.TimeZone, st.WeekStart, st.RetentionDays,
			st.AllowedRecipientDomains, st.OfficeHoursScheduleID).Scan(&st.OfficeHoursScheduleID, &st.UpdatedAt)
	})
	return st, err
}

// ScheduleExists reports whether the tenant has the business-hours schedule id.
func (s *Store) ScheduleExists(ctx context.Context, tenantID, id string) (bool, error) {
	var ok bool
	err := s.InTenant(ctx, tenantID, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM ivr_schedules WHERE id = $1::uuid)`, id).Scan(&ok)
	})
	return ok, err
}
