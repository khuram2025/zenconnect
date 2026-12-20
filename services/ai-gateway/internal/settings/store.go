// Package settings keeps AI provider keys and per-task model choices that
// admins set in the console (migration 019_ai_settings.sql, ADR 0016), and
// turns them into route targets for the gateway.
package settings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ErrNotFound is returned when a row does not exist or is not visible.
var ErrNotFound = errors.New("not found")

// ErrConflict is a unique-name violation.
var ErrConflict = errors.New("a key with this name already exists")

// Credential is one stored provider key. The key itself is only ever held
// sealed (SecretCipher) or, after decryption, in memory.
type Credential struct {
	ID           string         `json:"id"`
	TenantID     *string        `json:"tenant_id"` // nil = platform key
	Name         string         `json:"name"`
	Provider     string         `json:"provider"`
	BaseURL      *string        `json:"base_url"`
	Options      map[string]any `json:"options"`
	SecretCipher []byte         `json:"-"`
	SecretKeyID  *string        `json:"-"`
	SecretHint   *string        `json:"-"`
	Shared       bool           `json:"shared"`
	Status       string         `json:"status"`
	StatusDetail *string        `json:"status_detail"`
	TestedAt     *time.Time     `json:"tested_at"`
	Models       []string       `json:"-"`
	CreatedBy    *string        `json:"-"`
	CreatedAt    time.Time      `json:"created_at"`
	UpdatedAt    time.Time      `json:"updated_at"`
}

// IsPlatform reports whether the site admin owns this key.
func (c *Credential) IsPlatform() bool { return c.TenantID == nil }

// Choice is one target an admin picked for a task.
type Choice struct {
	CredentialID string         `json:"credential_id"`
	Model        string         `json:"model"`
	Options      map[string]any `json:"options,omitempty"`
}

// TaskChoice is the ordered list of targets for a task (first = primary).
type TaskChoice struct {
	Targets []Choice `json:"targets"`
}

// Tasks maps task id (an AI gateway route name, or stt-live / stt-batch / tts) to choices.
type Tasks map[string]TaskChoice

// TenantSettings is one tenant's row (defaults when there is none).
type TenantSettings struct {
	TenantID           string     `json:"tenant_id"`
	ManagedBy          string     `json:"managed_by"` // tenant | platform
	AllowOwnKeys       bool       `json:"allow_own_keys"`
	GrantedCredentials []string   `json:"granted_credentials"`
	Tasks              Tasks      `json:"tasks"`
	FallbackToPlatform bool       `json:"fallback_to_platform"`
	UpdatedBy          *string    `json:"-"`
	UpdatedAt          *time.Time `json:"updated_at"`
}

// DefaultTenant is what a tenant gets before anyone saves its settings.
func DefaultTenant(tid string) TenantSettings {
	return TenantSettings{TenantID: tid, ManagedBy: "tenant", AllowOwnKeys: true, GrantedCredentials: []string{}, Tasks: Tasks{}, FallbackToPlatform: true}
}

// PlatformSettings holds the site's default per-task choices.
type PlatformSettings struct {
	Tasks     Tasks      `json:"tasks"`
	UpdatedAt *time.Time `json:"updated_at"`
}

// Store wraps a pool connected as zen_app.
type Store struct{ Pool *pgxpool.Pool }

// Open connects.
func Open(ctx context.Context, url string) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	cfg.MaxConns = 8
	p, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return &Store{Pool: p}, nil
}

// Scope says what a transaction may see: one tenant's rows, the platform's
// rows (tenant_id NULL and the site-wide settings), or both.
type Scope struct {
	TenantID string
	Platform bool
}

// Tx runs fn in a transaction scoped by row-level security.
func (s *Store) Tx(ctx context.Context, sc Scope, fn func(pgx.Tx) error) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if sc.TenantID != "" {
		if _, err := tx.Exec(ctx, "SELECT set_config('app.tenant_id', $1, true)", sc.TenantID); err != nil {
			return err
		}
	}
	if sc.Platform {
		if _, err := tx.Exec(ctx, "SELECT set_config('app.ai_scope', 'platform', true)"); err != nil {
			return err
		}
	}
	if err := fn(tx); err != nil {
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
		case "23505":
			return ErrConflict
		case "22P02", "23503":
			return ErrNotFound
		case "42501":
			// RLS WITH CHECK failure: the row belongs to another scope.
			return ErrNotFound
		}
	}
	return err
}

const credCols = `id, tenant_id, name, provider, base_url, options, secret_ciphertext, secret_key_id, secret_hint,
  shared, status, status_detail, tested_at, models, created_by, created_at, updated_at`

func scanCred(row pgx.Row) (*Credential, error) {
	var c Credential
	var tid, createdBy *string
	var opts, models []byte
	if err := row.Scan(&c.ID, &tid, &c.Name, &c.Provider, &c.BaseURL, &opts, &c.SecretCipher, &c.SecretKeyID, &c.SecretHint,
		&c.Shared, &c.Status, &c.StatusDetail, &c.TestedAt, &models, &createdBy, &c.CreatedAt, &c.UpdatedAt); err != nil {
		return nil, mapErr(err)
	}
	c.TenantID, c.CreatedBy = tid, createdBy
	if err := json.Unmarshal(opts, &c.Options); err != nil || c.Options == nil {
		c.Options = map[string]any{}
	}
	if err := json.Unmarshal(models, &c.Models); err != nil || c.Models == nil {
		c.Models = []string{}
	}
	return &c, nil
}

// Credentials lists every key visible in the transaction's scope.
func Credentials(ctx context.Context, tx pgx.Tx) ([]*Credential, error) {
	rows, err := tx.Query(ctx, "SELECT "+credCols+" FROM ai_credentials ORDER BY tenant_id NULLS FIRST, lower(name)")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*Credential
	for rows.Next() {
		c, err := scanCred(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// GetCredential returns one visible key.
func GetCredential(ctx context.Context, tx pgx.Tx, id string) (*Credential, error) {
	return scanCred(tx.QueryRow(ctx, "SELECT "+credCols+" FROM ai_credentials WHERE id = $1", id))
}

// InsertCredential stores a new key (c.ID is chosen by the caller, because
// the sealed key is bound to it).
func InsertCredential(ctx context.Context, tx pgx.Tx, c *Credential) error {
	opts, _ := json.Marshal(c.Options)
	err := tx.QueryRow(ctx, `INSERT INTO ai_credentials (id, tenant_id, name, provider, base_url, options, secret_ciphertext, secret_key_id,
	    secret_hint, shared, created_by)
	  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING created_at, updated_at, status`,
		c.ID, c.TenantID, c.Name, c.Provider, c.BaseURL, opts, c.SecretCipher, c.SecretKeyID, c.SecretHint, c.Shared, c.CreatedBy,
	).Scan(&c.CreatedAt, &c.UpdatedAt, &c.Status)
	return mapErr(err)
}

// UpdateCredential saves name, base URL, options, sharing and (when changed)
// the sealed key. A changed key or address resets the test status.
func UpdateCredential(ctx context.Context, tx pgx.Tx, c *Credential, resetStatus bool) error {
	opts, _ := json.Marshal(c.Options)
	tag, err := tx.Exec(ctx, `UPDATE ai_credentials SET name = $2, base_url = $3, options = $4, secret_ciphertext = $5, secret_key_id = $6,
	    secret_hint = $7, shared = $8, updated_at = now(),
	    status = CASE WHEN $9 THEN 'untested' ELSE status END,
	    status_detail = CASE WHEN $9 THEN NULL ELSE status_detail END,
	    models = CASE WHEN $9 THEN '[]'::jsonb ELSE models END
	  WHERE id = $1`,
		c.ID, c.Name, c.BaseURL, opts, c.SecretCipher, c.SecretKeyID, c.SecretHint, c.Shared, resetStatus)
	if err != nil {
		return mapErr(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// DeleteCredential removes a key.
func DeleteCredential(ctx context.Context, tx pgx.Tx, id string) error {
	tag, err := tx.Exec(ctx, "DELETE FROM ai_credentials WHERE id = $1", id)
	if err != nil {
		return mapErr(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// SetTestResult records a connection test.
func SetTestResult(ctx context.Context, tx pgx.Tx, id string, ok bool, detail string, models []string) error {
	status := "failed"
	if ok {
		status = "ok"
	}
	if models == nil {
		models = []string{}
	}
	m, _ := json.Marshal(models)
	_, err := tx.Exec(ctx, `UPDATE ai_credentials SET status = $2, status_detail = $3, tested_at = now(),
	    models = CASE WHEN $5 THEN $4::jsonb ELSE models END WHERE id = $1`, id, status, detail, m, ok)
	return mapErr(err)
}

// GetTenant returns a tenant's settings, or the defaults.
func GetTenant(ctx context.Context, tx pgx.Tx, tid string) (TenantSettings, error) {
	ts := DefaultTenant(tid)
	var tasks []byte
	err := tx.QueryRow(ctx, `SELECT managed_by, allow_own_keys, granted_credentials::text[], tasks, fallback_to_platform, updated_by, updated_at
	  FROM ai_tenant_settings WHERE tenant_id = $1`, tid).
		Scan(&ts.ManagedBy, &ts.AllowOwnKeys, &ts.GrantedCredentials, &tasks, &ts.FallbackToPlatform, &ts.UpdatedBy, &ts.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return ts, nil
	}
	if err != nil {
		return ts, mapErr(err)
	}
	if err := json.Unmarshal(tasks, &ts.Tasks); err != nil || ts.Tasks == nil {
		ts.Tasks = Tasks{}
	}
	if ts.GrantedCredentials == nil {
		ts.GrantedCredentials = []string{}
	}
	return ts, nil
}

// ListTenants returns every tenant's saved settings (platform scope only).
func ListTenants(ctx context.Context, tx pgx.Tx) ([]TenantSettings, error) {
	rows, err := tx.Query(ctx, `SELECT tenant_id, managed_by, allow_own_keys, granted_credentials::text[], tasks, fallback_to_platform, updated_at
	  FROM ai_tenant_settings ORDER BY tenant_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []TenantSettings
	for rows.Next() {
		var ts TenantSettings
		var tasks []byte
		if err := rows.Scan(&ts.TenantID, &ts.ManagedBy, &ts.AllowOwnKeys, &ts.GrantedCredentials, &tasks, &ts.FallbackToPlatform, &ts.UpdatedAt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(tasks, &ts.Tasks); err != nil || ts.Tasks == nil {
			ts.Tasks = Tasks{}
		}
		out = append(out, ts)
	}
	return out, rows.Err()
}

// PutTenant saves a tenant's settings.
func PutTenant(ctx context.Context, tx pgx.Tx, ts TenantSettings) error {
	tasks, _ := json.Marshal(ts.Tasks)
	if ts.GrantedCredentials == nil {
		ts.GrantedCredentials = []string{}
	}
	_, err := tx.Exec(ctx, `INSERT INTO ai_tenant_settings (tenant_id, managed_by, allow_own_keys, granted_credentials, tasks, fallback_to_platform, updated_by, updated_at)
	  VALUES ($1, $2, $3, $4::uuid[], $5, $6, $7, now())
	  ON CONFLICT (tenant_id) DO UPDATE SET managed_by = EXCLUDED.managed_by, allow_own_keys = EXCLUDED.allow_own_keys,
	    granted_credentials = EXCLUDED.granted_credentials, tasks = EXCLUDED.tasks,
	    fallback_to_platform = EXCLUDED.fallback_to_platform, updated_by = EXCLUDED.updated_by, updated_at = now()`,
		ts.TenantID, ts.ManagedBy, ts.AllowOwnKeys, ts.GrantedCredentials, tasks, ts.FallbackToPlatform, ts.UpdatedBy)
	return mapErr(err)
}

// GetPlatform returns the platform defaults (platform scope only).
func GetPlatform(ctx context.Context, tx pgx.Tx) (PlatformSettings, error) {
	ps := PlatformSettings{Tasks: Tasks{}}
	var tasks []byte
	err := tx.QueryRow(ctx, "SELECT tasks, updated_at FROM ai_platform_settings WHERE id").Scan(&tasks, &ps.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return ps, nil
	}
	if err != nil {
		return ps, err
	}
	if err := json.Unmarshal(tasks, &ps.Tasks); err != nil || ps.Tasks == nil {
		ps.Tasks = Tasks{}
	}
	return ps, nil
}

// PutPlatform saves the platform defaults.
func PutPlatform(ctx context.Context, tx pgx.Tx, tasks Tasks, by *string) error {
	b, _ := json.Marshal(tasks)
	_, err := tx.Exec(ctx, `INSERT INTO ai_platform_settings (id, tasks, updated_by, updated_at) VALUES (true, $1, $2, now())
	  ON CONFLICT (id) DO UPDATE SET tasks = EXCLUDED.tasks, updated_by = EXCLUDED.updated_by, updated_at = now()`, b, by)
	if err != nil {
		return fmt.Errorf("save platform settings: %w", err)
	}
	return nil
}

// FeaturesOff returns the AI features turned off for the whole site and for
// one company (migration 065). Needs a transaction in the tenant and platform
// scope.
func FeaturesOff(ctx context.Context, tx pgx.Tx, tid string) (site, company []string, err error) {
	site, company = []string{}, []string{}
	if err := tx.QueryRow(ctx, "SELECT features_off FROM ai_platform_settings WHERE id").Scan(&site); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, err
	}
	if tid != "" {
		if err := tx.QueryRow(ctx, "SELECT features_off FROM ai_tenant_settings WHERE tenant_id = $1", tid).Scan(&company); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, nil, err
		}
	}
	return site, company, nil
}

// SetTenantFeaturesOff saves a company's switches (other settings unchanged).
func SetTenantFeaturesOff(ctx context.Context, tx pgx.Tx, tid string, off []string, by *string) error {
	_, err := tx.Exec(ctx, `INSERT INTO ai_tenant_settings (tenant_id, features_off, updated_by, updated_at) VALUES ($1, $2, $3, now())
	  ON CONFLICT (tenant_id) DO UPDATE SET features_off = EXCLUDED.features_off, updated_by = EXCLUDED.updated_by, updated_at = now()`,
		tid, off, by)
	return mapErr(err)
}

// SetPlatformFeaturesOff saves the site's switches (other settings unchanged).
func SetPlatformFeaturesOff(ctx context.Context, tx pgx.Tx, off []string, by *string) error {
	_, err := tx.Exec(ctx, `INSERT INTO ai_platform_settings (id, features_off, updated_by, updated_at) VALUES (true, $1, $2, now())
	  ON CONFLICT (id) DO UPDATE SET features_off = EXCLUDED.features_off, updated_by = EXCLUDED.updated_by, updated_at = now()`, off, by)
	return mapErr(err)
}

// FeatureSource reads the switches for internal/features.
type FeatureSource struct{ Store *Store }

// FeaturesOff implements features.Source.
func (f FeatureSource) FeaturesOff(ctx context.Context, tid string) (site, company []string, err error) {
	err = f.Store.Tx(ctx, Scope{TenantID: tid, Platform: true}, func(tx pgx.Tx) error {
		site, company, err = FeaturesOff(ctx, tx, tid)
		return err
	})
	return site, company, err
}
