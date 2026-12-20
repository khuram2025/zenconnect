// Package store keeps profiles, favourites, conversations, messages, reactions
// and files in PostgreSQL under row-level security (ADR 0003 section 6): every
// tenant query runs in a transaction that starts with set_config('app.tenant_id').
// People are read from web_users and sip_subscribers; collab never writes them.
package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/khuram2025/zenconnect/services/collab/internal/presence"
)

// ErrNotFound means the row does not exist in this tenant (or is not visible to the caller).
var ErrNotFound = errors.New("not found")

// ErrConflict means a unique or foreign key constraint was violated.
var ErrConflict = errors.New("conflict")

// Store is the PostgreSQL store.
type Store struct {
	Pool *pgxpool.Pool
}

// Open connects to PostgreSQL.
func Open(ctx context.Context, url string) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	cfg.MaxConns = 16
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return &Store{Pool: pool}, nil
}

// Close closes the pool.
func (s *Store) Close() { s.Pool.Close() }

// Ping checks the database.
func (s *Store) Ping(ctx context.Context) error { return s.Pool.Ping(ctx) }

// Tx is a tenant transaction.
type Tx struct {
	tx       pgx.Tx
	TenantID string
}

// InTenant runs fn in a transaction scoped to tenantID.
func (s *Store) InTenant(ctx context.Context, tenantID string, fn func(*Tx) error) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.WithoutCancel(ctx)) //nolint:errcheck
	if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, tenantID); err != nil {
		return err
	}
	if err := fn(&Tx{tx: tx, TenantID: tenantID}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func mapErr(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		switch pe.Code {
		case "23505", "23503":
			return ErrConflict
		}
	}
	return err
}

// DeleteUnsentFiles removes uploads never sent in a message (all tenants).
func (s *Store) DeleteUnsentFiles(ctx context.Context, olderThan time.Duration) (int, error) {
	var n int
	err := s.Pool.QueryRow(ctx, `SELECT collab_delete_unsent_files(make_interval(secs => $1))`, olderThan.Seconds()).Scan(&n)
	return n, err
}

// ---- people -------------------------------------------------------------------

// Person is a colleague as the people list shows them.
type Person struct {
	UserID      string   `json:"user_id"`
	DisplayName string   `json:"display_name"`
	Email       string   `json:"email"`
	Extension   *string  `json:"extension"`
	Roles       []string `json:"roles"`
	Title       *string  `json:"title"`
	Department  *string  `json:"department"`
	Favorite    bool     `json:"favorite"`
}

// Keep explicit Team labels. Otherwise read the current PBX memberships without
// copying them into editable profiles or multiplying rows before pagination.
const directoryDepartments = `(
    SELECT m.tenant_id, m.user_id, string_agg(dep.name, ', ' ORDER BY lower(dep.name), dep.id) AS names
      FROM department_members m
      JOIN departments dep ON dep.tenant_id = m.tenant_id AND dep.id = m.department_id
     GROUP BY m.tenant_id, m.user_id
) org`

const personCols = `u.id::text, u.display_name, u.email::text, s.username, u.roles, p.title, COALESCE(NULLIF(btrim(p.department), ''), org.names)`

// People lists the tenant's enabled people, favourites of viewer first, then by name.
func (t *Tx) People(ctx context.Context, viewer, q string, limit int) ([]Person, error) {
	rows, err := t.tx.Query(ctx, `
		SELECT `+personCols+`, (f.target_user_id IS NOT NULL) AS fav
		FROM web_users u
		LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id
		LEFT JOIN collab_profiles p ON p.tenant_id = u.tenant_id AND p.user_id = u.id
		LEFT JOIN `+directoryDepartments+` ON org.tenant_id = u.tenant_id AND org.user_id = u.id
		LEFT JOIN collab_favorites f ON f.tenant_id = u.tenant_id AND f.user_id = $1::uuid AND f.target_user_id = u.id
		WHERE NOT u.disabled AND NOT EXISTS (SELECT 1 FROM extension_settings x WHERE x.subscriber_id = s.id AND x.hidden)
		  AND ($2 = '' OR u.display_name ILIKE '%' || $2 || '%' OR u.email::text ILIKE '%' || $2 || '%'
		       OR s.username LIKE $2 || '%' OR COALESCE(NULLIF(btrim(p.department), ''), org.names) ILIKE '%' || $2 || '%' OR p.title ILIKE '%' || $2 || '%')
		ORDER BY fav DESC, lower(u.display_name), u.id
		LIMIT $3`, viewer, q, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Person, error) {
		var p Person
		err := r.Scan(&p.UserID, &p.DisplayName, &p.Email, &p.Extension, &p.Roles, &p.Title, &p.Department, &p.Favorite)
		return p, err
	})
}

// Entry is one line of the tenant directory: each visible extension (with the person who has it, if any)
// and every person without an extension.
type Entry struct {
	UserID     *string  `json:"user_id"`
	Extension  *string  `json:"extension"`
	Name       string   `json:"name"`
	Label      *string  `json:"label"` // the extension's own name when a person with another name has it
	Email      *string  `json:"email"`
	Roles      []string `json:"roles"`
	Title      *string  `json:"title"`
	Department *string  `json:"department"`
	Favorite   bool     `json:"favorite"`
}

// Directory lists the tenant's extensions and people: favourites of viewer first, then by name.
// It returns up to limit+1 rows so the caller can tell the list was cut.
func (t *Tx) Directory(ctx context.Context, viewer, q string, limit int) ([]Entry, error) {
	rows, err := t.tx.Query(ctx, `
		WITH d AS (
		  SELECT s.username AS extension, s.display_name AS ext_name, u.id AS uid, u.display_name, u.email::text AS email, u.roles
		    FROM sip_subscribers s
		    LEFT JOIN web_users u ON u.sip_subscriber_id = s.id AND NOT u.disabled
		   WHERE NOT EXISTS (SELECT 1 FROM extension_settings x WHERE x.subscriber_id = s.id AND x.hidden)
		  UNION ALL
		  SELECT NULL, NULL, u.id, u.display_name, u.email::text, u.roles
		    FROM web_users u
		   WHERE NOT u.disabled AND u.sip_subscriber_id IS NULL
		)
		SELECT d.uid::text, d.extension, COALESCE(d.display_name, d.ext_name, 'Extension ' || d.extension),
		       CASE WHEN d.display_name IS NOT NULL AND d.ext_name IS NOT NULL AND d.ext_name <> d.display_name THEN d.ext_name END,
		       d.email, COALESCE(d.roles, '{}'), p.title, COALESCE(NULLIF(btrim(p.department), ''), org.names), (f.target_user_id IS NOT NULL) AS fav
		  FROM d
		  LEFT JOIN collab_profiles p ON p.user_id = d.uid
		  LEFT JOIN `+directoryDepartments+` ON org.user_id = d.uid
		  LEFT JOIN collab_favorites f ON f.user_id = $1::uuid AND f.target_user_id = d.uid
		 WHERE $2 = '' OR d.extension LIKE $2 || '%' OR d.display_name ILIKE '%' || $2 || '%' OR d.ext_name ILIKE '%' || $2 || '%'
		    OR d.email ILIKE '%' || $2 || '%' OR COALESCE(NULLIF(btrim(p.department), ''), org.names) ILIKE '%' || $2 || '%' OR p.title ILIKE '%' || $2 || '%'
		 ORDER BY fav DESC, lower(COALESCE(d.display_name, d.ext_name, d.extension)), d.extension NULLS LAST, d.uid
		 LIMIT $3`, viewer, likeSafe(q), limit+1)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Entry, error) {
		var e Entry
		err := r.Scan(&e.UserID, &e.Extension, &e.Name, &e.Label, &e.Email, &e.Roles, &e.Title, &e.Department, &e.Favorite)
		return e, err
	})
}

// likeSafe drops LIKE wildcards from a search string.
func likeSafe(q string) string {
	return strings.NewReplacer("%", "", "_", "", "\\", "").Replace(q)
}

// PersonByID returns one enabled person.
func (t *Tx) PersonByID(ctx context.Context, viewer, id string) (Person, error) {
	var p Person
	err := t.tx.QueryRow(ctx, `
		SELECT `+personCols+`, EXISTS (SELECT 1 FROM collab_favorites f WHERE f.user_id = $1::uuid AND f.target_user_id = u.id)
		FROM web_users u
		LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id
		LEFT JOIN collab_profiles p ON p.tenant_id = u.tenant_id AND p.user_id = u.id
		LEFT JOIN `+directoryDepartments+` ON org.tenant_id = u.tenant_id AND org.user_id = u.id
		WHERE u.id = $2::uuid AND NOT u.disabled`, viewer, id).
		Scan(&p.UserID, &p.DisplayName, &p.Email, &p.Extension, &p.Roles, &p.Title, &p.Department, &p.Favorite)
	return p, mapErr(err)
}

// ActiveUsers returns which of ids are enabled people of the tenant.
func (t *Tx) ActiveUsers(ctx context.Context, ids []string) (map[string]bool, error) {
	rows, err := t.tx.Query(ctx, `SELECT id::text FROM web_users WHERE id = ANY($1::uuid[]) AND NOT disabled`, ids)
	if err != nil {
		return nil, err
	}
	got, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	out := map[string]bool{}
	for _, id := range got {
		out[id] = true
	}
	return out, nil
}

// SetFavorite adds or removes a favourite.
func (t *Tx) SetFavorite(ctx context.Context, user, target string, on bool) error {
	var err error
	if on {
		_, err = t.tx.Exec(ctx, `INSERT INTO collab_favorites (tenant_id, user_id, target_user_id) VALUES ($1, $2, $3)
			ON CONFLICT DO NOTHING`, t.TenantID, user, target)
	} else {
		_, err = t.tx.Exec(ctx, `DELETE FROM collab_favorites WHERE user_id = $1 AND target_user_id = $2`, user, target)
	}
	return mapErr(err)
}

// ---- profiles -----------------------------------------------------------------

// Profile is what a person set for themselves.
type Profile struct {
	presence.Manual
	Title      *string        `json:"title"`
	Department *string        `json:"department"`
	Prefs      map[string]any `json:"prefs"`
}

// Profile returns the caller's profile (defaults when none is stored).
func (t *Tx) Profile(ctx context.Context, user string) (Profile, error) {
	p := Profile{Manual: presence.Manual{Status: "auto"}, Prefs: map[string]any{}}
	var msg, emoji *string
	err := t.tx.QueryRow(ctx, `SELECT status, status_until, message, message_emoji, message_until, title, department, prefs
		FROM collab_profiles WHERE user_id = $1`, user).
		Scan(&p.Status, &p.StatusUntil, &msg, &emoji, &p.MessageUntil, &p.Title, &p.Department, &p.Prefs)
	if errors.Is(err, pgx.ErrNoRows) {
		return p, nil
	}
	if msg != nil {
		p.Message = *msg
	}
	if emoji != nil {
		p.MessageEmoji = *emoji
	}
	return p, err
}

// SaveProfile writes the caller's profile.
func (t *Tx) SaveProfile(ctx context.Context, user string, p Profile) error {
	nul := func(s string) *string {
		if s == "" {
			return nil
		}
		return &s
	}
	if p.Prefs == nil {
		p.Prefs = map[string]any{}
	}
	_, err := t.tx.Exec(ctx, `
		INSERT INTO collab_profiles (tenant_id, user_id, status, status_until, message, message_emoji, message_until, title, department, prefs, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
		ON CONFLICT (tenant_id, user_id) DO UPDATE SET status = EXCLUDED.status, status_until = EXCLUDED.status_until,
		  message = EXCLUDED.message, message_emoji = EXCLUDED.message_emoji, message_until = EXCLUDED.message_until,
		  title = EXCLUDED.title, department = EXCLUDED.department, prefs = EXCLUDED.prefs, updated_at = now()`,
		t.TenantID, user, p.Status, p.StatusUntil, nul(p.Message), nul(p.MessageEmoji), p.MessageUntil, p.Title, p.Department, p.Prefs)
	return mapErr(err)
}

// LoadExtensions implements presence.ExtensionLoader: every extension of the tenant.
func (s *Store) LoadExtensions(ctx context.Context, tid string) ([]string, error) {
	var out []string
	err := s.InTenant(ctx, tid, func(t *Tx) error {
		rows, err := t.tx.Query(ctx, `SELECT username FROM sip_subscribers ORDER BY username`)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, pgx.RowTo[string])
		return err
	})
	return out, err
}

// LoadPresenceTenant implements presence.Loader.
func (s *Store) LoadPresenceTenant(ctx context.Context, tid string) ([]presence.Person, []presence.AgentStatus, error) {
	var people []presence.Person
	var agents []presence.AgentStatus
	err := s.InTenant(ctx, tid, func(t *Tx) error {
		rows, err := t.tx.Query(ctx, `
			SELECT u.id::text, u.display_name, COALESCE(s.username, ''),
			       COALESCE(p.status, 'auto'), p.status_until, COALESCE(p.message, ''), COALESCE(p.message_emoji, ''), p.message_until
			FROM web_users u
			LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id
			LEFT JOIN collab_profiles p ON p.tenant_id = u.tenant_id AND p.user_id = u.id
			WHERE NOT u.disabled`)
		if err != nil {
			return err
		}
		people, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (presence.Person, error) {
			var p presence.Person
			err := r.Scan(&p.UserID, &p.Name, &p.Extension, &p.Manual.Status, &p.Manual.StatusUntil, &p.Manual.Message, &p.Manual.MessageEmoji, &p.Manual.MessageUntil)
			return p, err
		})
		if err != nil {
			return err
		}
		// Current ACD states (read-only; the ACD owns these tables, ADR 0005). Later changes come as events.
		rows, err = t.tx.Query(ctx, `
			SELECT a.user_id::text, COALESCE(s.username, ''), st.state, COALESCE(st.reason, ''), st.since
			FROM acd_agents a
			JOIN acd_agent_status st ON st.agent_id = a.id
			LEFT JOIN sip_subscribers s ON s.id = a.sip_subscriber_id
			WHERE a.user_id IS NOT NULL AND a.enabled`)
		if err != nil {
			return err
		}
		agents, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (presence.AgentStatus, error) {
			var a presence.AgentStatus
			err := r.Scan(&a.UserID, &a.Extension, &a.State, &a.Reason, &a.Since)
			return a, err
		})
		return err
	})
	return people, agents, err
}
