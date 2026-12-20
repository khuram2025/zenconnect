// Package store is services/ops' access to PostgreSQL as zen_app.
//
// Company work runs in a transaction that sets app.tenant_id (row-level security, ADR 0003 section 6).
// Site work (alerts with no company, backups, the licence) sets app.ops_scope = 'site' instead
// (migrations 092/093). app.actor carries the signed-in user so settings history (094) records who.
package store

import (
	"context"
	"errors"
	"fmt"
	"regexp"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var uuidRE = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// IsUUID reports whether s is a UUID in text form.
func IsUUID(s string) bool { return uuidRE.MatchString(s) }

// DB wraps the pool.
type DB struct {
	Pool *pgxpool.Pool
}

// Open connects with the given URL (application_name ops).
func Open(ctx context.Context, url string) (*DB, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	cfg.ConnConfig.RuntimeParams["application_name"] = "ops"
	if cfg.MaxConns > 8 {
		cfg.MaxConns = 8
	}
	p, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return &DB{Pool: p}, nil
}

// Scope says what a transaction may see.
type Scope struct {
	Tenant string // company id ("" = none)
	Site   bool   // site rows (tenant_id NULL)
	Actor  string // user id for settings history ("" = none)
	Extra  map[string]string
}

// Tx runs fn in one transaction with the scope's settings (transaction-local).
func (d *DB) Tx(ctx context.Context, sc Scope, fn func(pgx.Tx) error) error {
	if sc.Tenant != "" && !IsUUID(sc.Tenant) {
		return errors.New("invalid tenant id")
	}
	if sc.Actor != "" && !IsUUID(sc.Actor) {
		sc.Actor = ""
	}
	return pgx.BeginFunc(ctx, d.Pool, func(tx pgx.Tx) error {
		set := func(k, v string) error {
			_, err := tx.Exec(ctx, "SELECT set_config($1, $2, true)", k, v)
			return err
		}
		if sc.Tenant != "" {
			if err := set("app.tenant_id", sc.Tenant); err != nil {
				return err
			}
		}
		if sc.Site {
			if err := set("app.ops_scope", "site"); err != nil {
				return err
			}
		}
		if sc.Actor != "" {
			if err := set("app.actor", sc.Actor); err != nil {
				return err
			}
		}
		for k, v := range sc.Extra {
			if err := set(k, v); err != nil {
				return fmt.Errorf("%s: %w", k, err)
			}
		}
		return fn(tx)
	})
}

// Company is one company on the appliance.
type Company struct {
	ID, Slug, Name string
}

// Companies lists every company (site_list_companies, 022).
func (d *DB) Companies(ctx context.Context) ([]Company, error) {
	rows, err := d.Pool.Query(ctx, "SELECT id::text, slug, name FROM site_list_companies()")
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Company, error) {
		var c Company
		err := r.Scan(&c.ID, &c.Slug, &c.Name)
		return c, err
	})
}

// Ready pings the database.
func (d *DB) Ready(ctx context.Context) bool { return d.Pool.Ping(ctx) == nil }

// Close closes the pool.
func (d *DB) Close() { d.Pool.Close() }
