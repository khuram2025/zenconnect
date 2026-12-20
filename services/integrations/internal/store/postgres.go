package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Postgres is the production store. It connects as zen_app and relies on
// row-level security for tenant isolation (ADR 0003 section 6).
type Postgres struct {
	pool *pgxpool.Pool
}

// OpenPostgres connects with a DSN such as postgres://zen_app:...@127.0.0.1:5432/zenconnect.
func OpenPostgres(ctx context.Context, dsn string) (*Postgres, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("database url: %w", err)
	}
	cfg.MaxConns = 10
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return &Postgres{pool: pool}, nil
}

func (p *Postgres) Close()                         { p.pool.Close() }
func (p *Postgres) Ping(ctx context.Context) error { return p.pool.Ping(ctx) }

// AppendAudit inserts into audit_log under the tenant's RLS policy.
func (p *Postgres) AppendAudit(ctx context.Context, tid string, e AuditEntry) error {
	detail, err := json.Marshal(e.Detail)
	if err != nil {
		return err
	}
	var actor *string
	if e.ActorUserID != "" {
		actor = &e.ActorUserID
	}
	return p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail)
			VALUES ($1, $2, $3, $4, $5)`, tid, actor, e.Action, e.Target, detail)
		return err
	})
}

// inTenant runs fn in a transaction scoped to tenantID with a
// transaction-local app.tenant_id, so pooled connections never leak it.
func (p *Postgres) inTenant(ctx context.Context, tenantID string, fn func(pgx.Tx) error) error {
	tx, err := p.pool.Begin(ctx)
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

const connCols = `id::text, tenant_id::text, connector, name, enabled, config, coalesce(secret_key_id, ''),
	secret_ciphertext, secret_fields, status, coalesce(status_detail, ''), last_checked_at, created_at, updated_at`

func scanConn(row pgx.Row) (Connection, error) {
	var c Connection
	var cfg []byte
	err := row.Scan(&c.ID, &c.TenantID, &c.Connector, &c.Name, &c.Enabled, &cfg, &c.SecretKeyID,
		&c.SecretCipher, &c.SecretFields, &c.Status, &c.StatusDetail, &c.LastCheckedAt, &c.CreatedAt, &c.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return c, ErrNotFound
	}
	if err != nil {
		return c, err
	}
	c.Config = map[string]any{}
	if len(cfg) > 0 {
		if err := json.Unmarshal(cfg, &c.Config); err != nil {
			return c, err
		}
	}
	return c, nil
}

func mapErr(err error) error {
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		switch pe.Code {
		case "23505":
			return ErrConflict
		case "22P02": // invalid uuid text, e.g. a malformed id in the path
			return ErrNotFound
		case "23503":
			return ErrNotFound
		}
	}
	return err
}

func (p *Postgres) ListConnections(ctx context.Context, tid, cursor string, limit int) ([]Connection, string, error) {
	ct, cid, err := parseConnCursor(cursor)
	if err != nil {
		return nil, "", badCursor(err)
	}
	var out []Connection
	err = p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		var rows pgx.Rows
		var err error
		if cursor == "" {
			rows, err = tx.Query(ctx, `SELECT `+connCols+` FROM integration_connections
				ORDER BY created_at, id LIMIT $1`, limit+1)
		} else {
			rows, err = tx.Query(ctx, `SELECT `+connCols+` FROM integration_connections
				WHERE (created_at, id) > ($1, $2::uuid) ORDER BY created_at, id LIMIT $3`, ct, cid, limit+1)
		}
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			c, err := scanConn(rows)
			if err != nil {
				return err
			}
			out = append(out, c)
		}
		return rows.Err()
	})
	if err != nil {
		return nil, "", mapErr(err)
	}
	next := ""
	if len(out) > limit {
		out = out[:limit]
		last := out[len(out)-1]
		next = connCursor(last.CreatedAt, last.ID)
	}
	return out, next, nil
}

func (p *Postgres) EnabledConnections(ctx context.Context, tid string) ([]Connection, error) {
	var out []Connection
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+connCols+` FROM integration_connections WHERE enabled ORDER BY created_at, id`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			c, err := scanConn(rows)
			if err != nil {
				return err
			}
			out = append(out, c)
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

func (p *Postgres) GetConnection(ctx context.Context, tid, id string) (Connection, error) {
	var c Connection
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		c, err = scanConn(tx.QueryRow(ctx, `SELECT `+connCols+` FROM integration_connections WHERE id = $1::uuid`, id))
		return err
	})
	return c, mapErr(err)
}

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func nilBytes(b []byte) any {
	if len(b) == 0 {
		return nil
	}
	return b
}

func (p *Postgres) CreateConnection(ctx context.Context, c Connection) (Connection, error) {
	if c.Config == nil {
		c.Config = map[string]any{}
	}
	cfg, err := json.Marshal(c.Config)
	if err != nil {
		return Connection{}, err
	}
	if c.SecretFields == nil {
		c.SecretFields = []string{}
	}
	var out Connection
	err = p.inTenant(ctx, c.TenantID, func(tx pgx.Tx) error {
		var err error
		out, err = scanConn(tx.QueryRow(ctx, `INSERT INTO integration_connections
			(id, tenant_id, connector, name, enabled, config, secret_key_id, secret_ciphertext, secret_fields)
			VALUES (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9)
			RETURNING `+connCols, nilIfEmpty(c.ID), c.TenantID, c.Connector, c.Name, c.Enabled, cfg,
			nilIfEmpty(c.SecretKeyID), nilBytes(c.SecretCipher), c.SecretFields))
		return err
	})
	return out, mapErr(err)
}

func (p *Postgres) UpdateConnection(ctx context.Context, c Connection) (Connection, error) {
	if c.Config == nil {
		c.Config = map[string]any{}
	}
	cfg, err := json.Marshal(c.Config)
	if err != nil {
		return Connection{}, err
	}
	if c.SecretFields == nil {
		c.SecretFields = []string{}
	}
	var out Connection
	err = p.inTenant(ctx, c.TenantID, func(tx pgx.Tx) error {
		var err error
		out, err = scanConn(tx.QueryRow(ctx, `UPDATE integration_connections SET
			name = $2, enabled = $3, config = $4, secret_key_id = $5, secret_ciphertext = $6, secret_fields = $7,
			status = 'unchecked', status_detail = NULL,
			updated_at = greatest(clock_timestamp(), updated_at + interval '1 microsecond')
			WHERE id = $1::uuid RETURNING `+connCols, c.ID, c.Name, c.Enabled, cfg,
			nilIfEmpty(c.SecretKeyID), nilBytes(c.SecretCipher), c.SecretFields))
		return err
	})
	return out, mapErr(err)
}

func (p *Postgres) DeleteConnection(ctx context.Context, tid, id string) error {
	return mapErr(p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `DELETE FROM integration_connections WHERE id = $1::uuid`, id)
		if err == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	}))
}

func (p *Postgres) SetConnectionStatus(ctx context.Context, tid, id, status, detail string, at time.Time) error {
	return mapErr(p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE integration_connections SET status = $2, status_detail = $3, last_checked_at = $4
			WHERE id = $1::uuid`, id, status, nilIfEmpty(detail), at)
		if err == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	}))
}

func (p *Postgres) ActiveConnections(ctx context.Context) ([]Ref, error) {
	rows, err := p.pool.Query(ctx, `SELECT tenant_id::text, id::text FROM integrations_active_connections()`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Ref
	for rows.Next() {
		var r Ref
		if err := rows.Scan(&r.TenantID, &r.ID); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (p *Postgres) ListUserLinks(ctx context.Context, tid, cid string) ([]UserLink, error) {
	var out []UserLink
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		var one int
		if err := tx.QueryRow(ctx, `SELECT 1 FROM integration_connections WHERE id = $1::uuid`, cid).Scan(&one); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrNotFound
			}
			return err
		}
		rows, err := tx.Query(ctx, `SELECT extension, coalesce(web_user_id::text, ''), external_user_id, coalesce(display_name, '')
			FROM integration_user_links WHERE connection_id = $1::uuid ORDER BY extension`, cid)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var l UserLink
			if err := rows.Scan(&l.Extension, &l.WebUserID, &l.ExternalUserID, &l.DisplayName); err != nil {
				return err
			}
			out = append(out, l)
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

func (p *Postgres) ReplaceUserLinks(ctx context.Context, tid, cid string, links []UserLink) ([]UserLink, error) {
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		var one int
		if err := tx.QueryRow(ctx, `SELECT 1 FROM integration_connections WHERE id = $1::uuid FOR UPDATE`, cid).Scan(&one); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrNotFound
			}
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM integration_user_links WHERE connection_id = $1::uuid`, cid); err != nil {
			return err
		}
		for _, l := range links {
			if _, err := tx.Exec(ctx, `INSERT INTO integration_user_links
				(tenant_id, connection_id, extension, web_user_id, external_user_id, display_name)
				VALUES ($1, $2::uuid, $3, $4::uuid, $5, $6)`,
				tid, cid, l.Extension, nilIfEmpty(l.WebUserID), l.ExternalUserID, nilIfEmpty(l.DisplayName)); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, mapErr(err)
	}
	return p.ListUserLinks(ctx, tid, cid)
}

// ExtensionOfWebUser reads web-admin's web_users -> sip_subscribers link
// (migration 003) under the tenant's RLS.
func (p *Postgres) ExtensionOfWebUser(ctx context.Context, tid, uid string) (string, error) {
	var ext string
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `SELECT s.username FROM web_users u
			JOIN sip_subscribers s ON s.id = u.sip_subscriber_id
			WHERE u.id = $1::uuid AND NOT u.disabled`, uid).Scan(&ext)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		return err
	})
	if errors.Is(mapErr(err), ErrNotFound) {
		return "", nil
	}
	return ext, err
}

func (p *Postgres) EnqueueCallLog(ctx context.Context, tid, cid, callID string, rec []byte) (bool, error) {
	var created bool
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `INSERT INTO integration_call_logs (tenant_id, connection_id, call_id, record)
			VALUES ($1, $2::uuid, $3, $4) ON CONFLICT (connection_id, call_id) DO NOTHING`, tid, cid, callID, rec)
		created = err == nil && tag.RowsAffected() == 1
		return err
	})
	return created, mapErr(err)
}

func (p *Postgres) DueCallLogs(ctx context.Context, limit int) ([]Ref, error) {
	rows, err := p.pool.Query(ctx, `SELECT tenant_id::text, id FROM integrations_due_call_logs($1)`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Ref
	for rows.Next() {
		var r Ref
		var id int64
		if err := rows.Scan(&r.TenantID, &id); err != nil {
			return nil, err
		}
		r.ID = strconv.FormatInt(id, 10)
		out = append(out, r)
	}
	return out, rows.Err()
}

const logCols = `id, tenant_id::text, connection_id::text, call_id, status, attempts, next_attempt_at,
	coalesce(last_error, ''), coalesce(external_id, ''), record, created_at, updated_at`

func scanLog(row pgx.Row) (CallLog, error) {
	var l CallLog
	var rec []byte
	err := row.Scan(&l.ID, &l.TenantID, &l.ConnectionID, &l.CallID, &l.Status, &l.Attempts, &l.NextAttemptAt,
		&l.LastError, &l.ExternalID, &rec, &l.CreatedAt, &l.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return l, ErrNotFound
	}
	l.Record = rec
	return l, err
}

func (p *Postgres) ClaimCallLog(ctx context.Context, tid string, id int64, lease time.Duration) (CallLog, bool, error) {
	var l CallLog
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		l, err = scanLog(tx.QueryRow(ctx, `UPDATE integration_call_logs
			SET status = 'in_flight', attempts = attempts + 1, next_attempt_at = now() + make_interval(secs => $2), updated_at = now()
			WHERE id = $1 AND status IN ('pending', 'in_flight') AND next_attempt_at <= now()
			RETURNING `+logCols, id, lease.Seconds()))
		return err
	})
	if errors.Is(err, ErrNotFound) {
		return CallLog{}, false, nil
	}
	return l, err == nil, err
}

func (p *Postgres) FinishCallLog(ctx context.Context, tid string, id int64, status, ext, lastErr string, next time.Time) error {
	return mapErr(p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE integration_call_logs SET status = $2, external_id = coalesce($3, external_id),
			last_error = $4, next_attempt_at = $5, updated_at = now() WHERE id = $1`,
			id, status, nilIfEmpty(ext), nilIfEmpty(lastErr), next)
		if err == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	}))
}

func (p *Postgres) ListCallLogs(ctx context.Context, tid string, f LogFilter, cursor string, limit int) ([]CallLog, string, error) {
	after, err := parseLogCursor(cursor)
	if err != nil {
		return nil, "", badCursor(err)
	}
	var out []CallLog
	err = p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+logCols+` FROM integration_call_logs
			WHERE ($1 = 0 OR id < $1)
			  AND ($2 = '' OR connection_id = nullif($2, '')::uuid)
			  AND ($3 = '' OR status = $3)
			  AND ($4 = '' OR call_id = $4)
			ORDER BY id DESC LIMIT $5`, after, f.ConnectionID, f.Status, f.CallID, limit+1)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			l, err := scanLog(rows)
			if err != nil {
				return err
			}
			out = append(out, l)
		}
		return rows.Err()
	})
	if err != nil {
		return nil, "", mapErr(err)
	}
	next := ""
	if len(out) > limit {
		out = out[:limit]
		next = logCursor(out[len(out)-1].ID)
	}
	return out, next, nil
}

func (p *Postgres) GetCallLog(ctx context.Context, tid string, id int64) (CallLog, error) {
	var l CallLog
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		l, err = scanLog(tx.QueryRow(ctx, `SELECT `+logCols+` FROM integration_call_logs WHERE id = $1`, id))
		return err
	})
	return l, mapErr(err)
}

func (p *Postgres) RetryCallLog(ctx context.Context, tid string, id int64) (CallLog, error) {
	var l CallLog
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		l, err = scanLog(tx.QueryRow(ctx, `UPDATE integration_call_logs
			SET status = 'pending', attempts = 0, next_attempt_at = now(), updated_at = now()
			WHERE id = $1 AND status IN ('failed', 'skipped') RETURNING `+logCols, id))
		if errors.Is(err, ErrNotFound) {
			var st string
			if e := tx.QueryRow(ctx, `SELECT status FROM integration_call_logs WHERE id = $1`, id).Scan(&st); e == nil {
				return ErrConflict
			}
		}
		return err
	})
	return l, mapErr(err)
}

func (p *Postgres) PurgeCallLogs(ctx context.Context, keep time.Duration) (int64, error) {
	var n int64
	err := p.pool.QueryRow(ctx, `SELECT integrations_purge_call_logs(make_interval(secs => $1))`, keep.Seconds()).Scan(&n)
	return n, err
}
