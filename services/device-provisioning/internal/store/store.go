// Package store is the PostgreSQL access layer. Every tenant query runs in a
// transaction that starts with set_config('app.tenant_id', $1, true)
// (ADR 0003 section 6); the role is zen_provision, which has no BYPASSRLS.
package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/models"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/render"
)

// Errors callers map to HTTP status codes.
var (
	ErrNotFound = errors.New("not found")
	ErrConflict = errors.New("conflict")
)

// Store wraps a connection pool.
type Store struct{ Pool *pgxpool.Pool }

// Open connects and checks the connection.
func Open(ctx context.Context, url string) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	cfg.MaxConns = 10
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return &Store{Pool: pool}, nil
}

// Ping checks the database.
func (s *Store) Ping(ctx context.Context) error { return s.Pool.Ping(ctx) }

// Tx is a tenant-scoped transaction.
type Tx struct {
	pgx.Tx
	TenantID string
}

// InTenant runs fn in a transaction scoped to one tenant.
func (s *Store) InTenant(ctx context.Context, tenantID string, fn func(*Tx) error) error {
	tx, err := s.Pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer tx.Rollback(context.WithoutCancel(ctx))
	if _, err := tx.Exec(ctx, "SELECT set_config('app.tenant_id', $1, true)", tenantID); err != nil {
		return err
	}
	if err := fn(&Tx{Tx: tx, TenantID: tenantID}); err != nil {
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
			return fmt.Errorf("%w: %s", ErrConflict, pe.ConstraintName)
		case "23503":
			return fmt.Errorf("%w: %s", ErrNotFound, pe.Message)
		}
	}
	return err
}

// ---- Tokens ----

// TokenInfo is what prov_resolve_token returns.
type TokenInfo struct {
	TenantID  string
	Kind      string
	DeviceID  string
	ExpiresAt *time.Time
	UsedAt    *time.Time
	RevokedAt *time.Time
}

// Usable reports whether a token may be used now.
func (t TokenInfo) Usable(now time.Time) bool {
	if t.RevokedAt != nil {
		return false
	}
	if t.ExpiresAt != nil && now.After(*t.ExpiresAt) {
		return false
	}
	return true
}

// ResolveToken finds the tenant of a token hash (no tenant context needed).
func (s *Store) ResolveToken(ctx context.Context, hash []byte) (TokenInfo, error) {
	var t TokenInfo
	var dev *string
	err := s.Pool.QueryRow(ctx, "SELECT tenant_id::text, kind, device_id::text, expires_at, used_at, revoked_at FROM prov_resolve_token($1)", hash).
		Scan(&t.TenantID, &t.Kind, &dev, &t.ExpiresAt, &t.UsedAt, &t.RevokedAt)
	if err != nil {
		return t, mapErr(err)
	}
	if dev != nil {
		t.DeviceID = *dev
	}
	return t, nil
}

// Token is a token row as the API shows it (never the token itself).
type Token struct {
	ID        string     `json:"id"`
	Kind      string     `json:"kind"`
	DeviceID  string     `json:"device_id,omitempty"`
	Label     string     `json:"label"`
	ExpiresAt *time.Time `json:"expires_at"`
	UsedAt    *time.Time `json:"used_at,omitempty"`
	RevokedAt *time.Time `json:"revoked_at,omitempty"`
	CreatedAt time.Time  `json:"created_at"`
}

// InsertToken stores a token hash.
func (tx *Tx) InsertToken(ctx context.Context, hash []byte, kind, deviceID, label string, expires *time.Time) (Token, error) {
	var t Token
	var dev any
	if deviceID != "" {
		dev = deviceID
	}
	var devOut *string
	err := tx.QueryRow(ctx, `INSERT INTO prov_tokens (token_hash, tenant_id, kind, device_id, label, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6)
		RETURNING id::text, kind, device_id::text, label, expires_at, used_at, revoked_at, created_at`,
		hash, tx.TenantID, kind, dev, label, expires).
		Scan(&t.ID, &t.Kind, &devOut, &t.Label, &t.ExpiresAt, &t.UsedAt, &t.RevokedAt, &t.CreatedAt)
	if devOut != nil {
		t.DeviceID = *devOut
	}
	return t, mapErr(err)
}

// ListTokens lists tokens of one kind (and device, if given).
func (tx *Tx) ListTokens(ctx context.Context, kind, deviceID string) ([]Token, error) {
	q := `SELECT id::text, kind, device_id::text, label, expires_at, used_at, revoked_at, created_at
	      FROM prov_tokens WHERE kind = $1 AND ($2 = '' OR device_id::text = $2) ORDER BY created_at`
	rows, err := tx.Query(ctx, q, kind, deviceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Token
	for rows.Next() {
		var t Token
		var dev *string
		if err := rows.Scan(&t.ID, &t.Kind, &dev, &t.Label, &t.ExpiresAt, &t.UsedAt, &t.RevokedAt, &t.CreatedAt); err != nil {
			return nil, err
		}
		if dev != nil {
			t.DeviceID = *dev
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// RevokeToken revokes a token by id and kind.
func (tx *Tx) RevokeToken(ctx context.Context, id, kind string) error {
	ct, err := tx.Exec(ctx, `UPDATE prov_tokens SET revoked_at = now() WHERE id::text = $1 AND kind = $2 AND revoked_at IS NULL`, id, kind)
	if err != nil {
		return mapErr(err)
	}
	if ct.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// RevokeDeviceTokens revokes a device's tokens of the given kinds (all kinds
// if none are given).
func (tx *Tx) RevokeDeviceTokens(ctx context.Context, deviceID string, kinds ...string) error {
	_, err := tx.Exec(ctx, `UPDATE prov_tokens SET revoked_at = now()
		WHERE device_id = $1 AND revoked_at IS NULL AND (cardinality($2::text[]) = 0 OR kind = ANY($2))`, deviceID, kinds)
	return err
}

// UseActivation marks an activation token used. It returns false if another
// request used it first.
func (tx *Tx) UseActivation(ctx context.Context, hash []byte) (bool, error) {
	ct, err := tx.Exec(ctx, `UPDATE prov_tokens SET used_at = now()
		WHERE token_hash = $1 AND kind = 'activation' AND used_at IS NULL AND revoked_at IS NULL
		  AND (expires_at IS NULL OR expires_at > now())`, hash)
	if err != nil {
		return false, err
	}
	return ct.RowsAffected() == 1, nil
}

// ---- Tenants and subscribers ----

// SIPDomain returns the tenant's SIP domain.
func (tx *Tx) SIPDomain(ctx context.Context) (string, error) {
	var d *string
	err := tx.QueryRow(ctx, "SELECT sip_domain FROM tenants WHERE id = $1", tx.TenantID).Scan(&d)
	if err != nil {
		return "", mapErr(err)
	}
	if d == nil || *d == "" {
		return "", fmt.Errorf("%w: tenant has no SIP domain", ErrNotFound)
	}
	return *d, nil
}

// Subscriber is an extension from the telephony-owned sip_subscribers table.
type Subscriber struct {
	ID          int64
	Username    string
	Domain      string
	DisplayName string
}

// Subscriber looks up an extension of this tenant by number.
func (tx *Tx) Subscriber(ctx context.Context, ext string) (Subscriber, error) {
	var s Subscriber
	var dn *string
	err := tx.QueryRow(ctx, "SELECT id, username, domain, display_name FROM sip_subscribers WHERE username = $1", ext).
		Scan(&s.ID, &s.Username, &s.Domain, &dn)
	if dn != nil {
		s.DisplayName = *dn
	}
	return s, mapErr(err)
}

// SealedSecret is a row of sip_device_secrets.
type SealedSecret struct {
	Ciphertext, Nonce []byte
	KeyID             string
	RotatedAt         time.Time
}

// SIPSecret returns the sealed password of a subscriber.
func (tx *Tx) SIPSecret(ctx context.Context, subscriberID int64) (SealedSecret, error) {
	var s SealedSecret
	err := tx.QueryRow(ctx, "SELECT secret_ciphertext, nonce, key_id, rotated_at FROM sip_device_secrets WHERE subscriber_id = $1", subscriberID).
		Scan(&s.Ciphertext, &s.Nonce, &s.KeyID, &s.RotatedAt)
	return s, mapErr(err)
}

// SetSIPSecret writes the new HA1 values and the sealed password together.
func (tx *Tx) SetSIPSecret(ctx context.Context, subscriberID int64, ha1, ha1b string, sec SealedSecret) error {
	ct, err := tx.Exec(ctx, "UPDATE sip_subscribers SET ha1 = $2, ha1b = $3 WHERE id = $1", subscriberID, ha1, ha1b)
	if err != nil {
		return mapErr(err)
	}
	if ct.RowsAffected() != 1 {
		return ErrNotFound
	}
	_, err = tx.Exec(ctx, `INSERT INTO sip_device_secrets (subscriber_id, tenant_id, secret_ciphertext, nonce, key_id, rotated_at)
		VALUES ($1, $2, $3, $4, $5, now())
		ON CONFLICT (subscriber_id) DO UPDATE SET secret_ciphertext = EXCLUDED.secret_ciphertext,
		  nonce = EXCLUDED.nonce, key_id = EXCLUDED.key_id, rotated_at = now()`,
		subscriberID, tx.TenantID, sec.Ciphertext, sec.Nonce, sec.KeyID)
	return mapErr(err)
}

// TouchDevicesForExtension marks phones that carry ext as changed (their
// config now holds a different password) and returns their ids.
func (tx *Tx) TouchDevicesForExtension(ctx context.Context, ext string) ([]string, error) {
	rows, err := tx.Query(ctx, `UPDATE prov_devices SET config_changed_at = now()
		WHERE lines @> jsonb_build_array(jsonb_build_object('extension', $1::text)) RETURNING id::text`, ext)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// ---- Profiles ----

// Profile is a provisioning profile.
type Profile struct {
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	IsDefault bool            `json:"is_default"`
	Settings  render.Settings `json:"settings"`
	CreatedAt time.Time       `json:"created_at"`
	UpdatedAt time.Time       `json:"updated_at"`
}

const profileCols = "id::text, name, is_default, settings, created_at, updated_at"

func scanProfile(row pgx.Row) (Profile, error) {
	var p Profile
	var raw []byte
	if err := row.Scan(&p.ID, &p.Name, &p.IsDefault, &raw, &p.CreatedAt, &p.UpdatedAt); err != nil {
		return p, mapErr(err)
	}
	return p, json.Unmarshal(raw, &p.Settings)
}

// CreateProfile inserts a profile. A new default replaces the old default.
func (tx *Tx) CreateProfile(ctx context.Context, p Profile) (Profile, error) {
	if p.IsDefault {
		if _, err := tx.Exec(ctx, "UPDATE prov_profiles SET is_default = false WHERE is_default"); err != nil {
			return p, err
		}
	}
	raw, _ := json.Marshal(p.Settings)
	out, err := scanProfile(tx.QueryRow(ctx, `INSERT INTO prov_profiles (tenant_id, name, is_default, settings)
		VALUES ($1, $2, $3, $4) RETURNING `+profileCols, tx.TenantID, p.Name, p.IsDefault, raw))
	if err == nil && p.IsDefault {
		// Phones without a profile now get the new default's settings.
		_, err = tx.Exec(ctx, "UPDATE prov_devices SET config_changed_at = now() WHERE profile_id IS NULL")
	}
	return out, err
}

// UpdateProfile replaces name/default/settings and marks its phones changed.
func (tx *Tx) UpdateProfile(ctx context.Context, p Profile) (Profile, error) {
	if p.IsDefault {
		if _, err := tx.Exec(ctx, "UPDATE prov_profiles SET is_default = false WHERE is_default AND id::text <> $1", p.ID); err != nil {
			return p, err
		}
	}
	raw, _ := json.Marshal(p.Settings)
	out, err := scanProfile(tx.QueryRow(ctx, `UPDATE prov_profiles SET name = $2, is_default = $3, settings = $4, updated_at = now()
		WHERE id::text = $1 RETURNING `+profileCols, p.ID, p.Name, p.IsDefault, raw))
	if err != nil {
		return out, err
	}
	_, err = tx.Exec(ctx, `UPDATE prov_devices SET config_changed_at = now()
		WHERE profile_id::text = $1 OR (profile_id IS NULL AND $2)`, p.ID, p.IsDefault)
	return out, err
}

// Profile reads one profile.
func (tx *Tx) Profile(ctx context.Context, id string) (Profile, error) {
	return scanProfile(tx.QueryRow(ctx, "SELECT "+profileCols+" FROM prov_profiles WHERE id::text = $1", id))
}

// DefaultProfile reads the tenant default, or a zero profile if none.
func (tx *Tx) DefaultProfile(ctx context.Context) (Profile, error) {
	p, err := scanProfile(tx.QueryRow(ctx, "SELECT "+profileCols+" FROM prov_profiles WHERE is_default"))
	if errors.Is(err, ErrNotFound) {
		return Profile{}, nil
	}
	return p, err
}

// ListProfiles lists all profiles.
func (tx *Tx) ListProfiles(ctx context.Context) ([]Profile, error) {
	rows, err := tx.Query(ctx, "SELECT "+profileCols+" FROM prov_profiles ORDER BY name")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Profile
	for rows.Next() {
		p, err := scanProfile(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// DeleteProfile deletes a profile; its phones fall back to the default.
func (tx *Tx) DeleteProfile(ctx context.Context, id string) error {
	if _, err := tx.Exec(ctx, "UPDATE prov_devices SET config_changed_at = now() WHERE profile_id::text = $1", id); err != nil {
		return err
	}
	ct, err := tx.Exec(ctx, "DELETE FROM prov_profiles WHERE id::text = $1", id)
	if err != nil {
		return mapErr(err)
	}
	if ct.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// ---- Devices ----

// Device is a phone.
type Device struct {
	ID               string        `json:"id"`
	MAC              string        `json:"mac"`
	ModelID          string        `json:"model"`
	Label            string        `json:"label"`
	ProfileID        string        `json:"profile_id,omitempty"`
	Lines            []models.Line `json:"lines"`
	Keys             []models.Key  `json:"keys"`
	State            string        `json:"state"`
	AutoBindUntil    *time.Time    `json:"auto_bind_until,omitempty"`
	BoundAt          *time.Time    `json:"bound_at,omitempty"`
	BindMethod       string        `json:"bind_method,omitempty"`
	CertSerial       string        `json:"cert_serial,omitempty"`
	CertNotAfter     *time.Time    `json:"cert_not_after,omitempty"`
	ConfigChangedAt  time.Time     `json:"config_changed_at"`
	LastSeenAt       *time.Time    `json:"last_seen_at,omitempty"`
	LastSeenIP       string        `json:"last_seen_ip,omitempty"`
	LastSeenUA       string        `json:"last_seen_user_agent,omitempty"`
	LastSeenFirmware string        `json:"last_seen_firmware,omitempty"`
	LastConfigHash   string        `json:"last_config_hash,omitempty"`
	CreatedAt        time.Time     `json:"created_at"`
	UpdatedAt        time.Time     `json:"updated_at"`

	// Sealed credential bundle and certificate; never serialised.
	Bundle  *SealedSecret `json:"-"`
	CertPEM string        `json:"-"`
}

const deviceCols = `id::text, mac, model_id, label, profile_id::text, lines, keys, state, auto_bind_until,
	bound_at, bind_method, cert_serial, cert_not_after, config_changed_at, last_seen_at, host(last_seen_ip),
	last_seen_ua, last_seen_firmware, last_config_hash, created_at, updated_at,
	bundle_ciphertext, bundle_nonce, bundle_key_id, cert_pem`

func scanDevice(row pgx.Row) (Device, error) {
	var d Device
	var prof, bm, serial, ip, ua, fw, hash, keyID, certPEM *string
	var lines, keys, ct, nonce []byte
	err := row.Scan(&d.ID, &d.MAC, &d.ModelID, &d.Label, &prof, &lines, &keys, &d.State, &d.AutoBindUntil,
		&d.BoundAt, &bm, &serial, &d.CertNotAfter, &d.ConfigChangedAt, &d.LastSeenAt, &ip,
		&ua, &fw, &hash, &d.CreatedAt, &d.UpdatedAt, &ct, &nonce, &keyID, &certPEM)
	if err != nil {
		return d, mapErr(err)
	}
	str := func(p *string) string {
		if p == nil {
			return ""
		}
		return *p
	}
	d.ProfileID, d.BindMethod, d.CertSerial = str(prof), str(bm), str(serial)
	d.LastSeenIP, d.LastSeenUA, d.LastSeenFirmware, d.LastConfigHash = str(ip), str(ua), str(fw), str(hash)
	d.CertPEM = str(certPEM)
	if ct != nil {
		d.Bundle = &SealedSecret{Ciphertext: ct, Nonce: nonce, KeyID: str(keyID)}
	}
	if err := json.Unmarshal(lines, &d.Lines); err != nil {
		return d, err
	}
	if err := json.Unmarshal(keys, &d.Keys); err != nil {
		return d, err
	}
	if d.Keys == nil {
		d.Keys = []models.Key{}
	}
	return d, nil
}

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// CreateDevice inserts a phone in state pending.
func (tx *Tx) CreateDevice(ctx context.Context, d Device) (Device, error) {
	lines, _ := json.Marshal(d.Lines)
	keys, _ := json.Marshal(d.Keys)
	return scanDevice(tx.QueryRow(ctx, `INSERT INTO prov_devices (tenant_id, mac, model_id, label, profile_id, lines, keys, auto_bind_until)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING `+deviceCols,
		tx.TenantID, d.MAC, d.ModelID, d.Label, nullable(d.ProfileID), lines, keys, d.AutoBindUntil))
}

// UpdateDevice writes the editable fields and marks the config changed.
func (tx *Tx) UpdateDevice(ctx context.Context, d Device) (Device, error) {
	lines, _ := json.Marshal(d.Lines)
	keys, _ := json.Marshal(d.Keys)
	return scanDevice(tx.QueryRow(ctx, `UPDATE prov_devices SET model_id = $2, label = $3, profile_id = $4, lines = $5, keys = $6,
		auto_bind_until = $7, state = $8, config_changed_at = now(), updated_at = now()
		WHERE id::text = $1 RETURNING `+deviceCols,
		d.ID, d.ModelID, d.Label, nullable(d.ProfileID), lines, keys, d.AutoBindUntil, d.State))
}

// Device reads a phone by id.
func (tx *Tx) Device(ctx context.Context, id string) (Device, error) {
	return scanDevice(tx.QueryRow(ctx, "SELECT "+deviceCols+" FROM prov_devices WHERE id::text = $1", id))
}

// DeviceByMAC reads a phone by MAC (within the tenant).
func (tx *Tx) DeviceByMAC(ctx context.Context, mac string) (Device, error) {
	return scanDevice(tx.QueryRow(ctx, "SELECT "+deviceCols+" FROM prov_devices WHERE mac = $1", mac))
}

// DeviceForUpdate locks a phone row.
func (tx *Tx) DeviceForUpdate(ctx context.Context, id string) (Device, error) {
	return scanDevice(tx.QueryRow(ctx, "SELECT "+deviceCols+" FROM prov_devices WHERE id::text = $1 FOR UPDATE", id))
}

// ListDevices pages through phones ordered by creation, filtered by q
// (MAC, label or extension).
func (tx *Tx) ListDevices(ctx context.Context, limit int, after time.Time, afterID, q string) ([]Device, error) {
	rows, err := tx.Query(ctx, `SELECT `+deviceCols+` FROM prov_devices
		WHERE (created_at, id::text) > ($1, $2)
		  AND ($3 = '' OR mac LIKE '%' || lower($3) || '%' OR label ILIKE '%' || $3 || '%'
		       OR lines @> jsonb_build_array(jsonb_build_object('extension', $3::text)))
		ORDER BY created_at, id LIMIT $4`, after, afterID, q, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Device
	for rows.Next() {
		d, err := scanDevice(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// DeleteDevice deletes a phone (its tokens go with it).
func (tx *Tx) DeleteDevice(ctx context.Context, id string) error {
	ct, err := tx.Exec(ctx, "DELETE FROM prov_devices WHERE id::text = $1", id)
	if err != nil {
		return mapErr(err)
	}
	if ct.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// Bind moves a pending phone to bound with its sealed bundle and certificate.
// It returns false if the phone was no longer pending (another request won).
func (tx *Tx) Bind(ctx context.Context, id, method string, bundle SealedSecret, certSerial, certPEM string, certNotAfter *time.Time) (bool, error) {
	ct, err := tx.Exec(ctx, `UPDATE prov_devices SET state = 'bound', bound_at = now(), bind_method = $2,
		bundle_ciphertext = $3, bundle_nonce = $4, bundle_key_id = $5, cert_serial = $6, cert_pem = $7, cert_not_after = $8,
		auto_bind_until = NULL, config_changed_at = now(), updated_at = now()
		WHERE id::text = $1 AND state = 'pending'`,
		id, method, bundle.Ciphertext, bundle.Nonce, bundle.KeyID, nullable(certSerial), nullable(certPEM), certNotAfter)
	if err != nil {
		return false, err
	}
	return ct.RowsAffected() == 1, nil
}

// Reset returns a phone to pending, dropping its credentials and certificate.
func (tx *Tx) Reset(ctx context.Context, id string, autoBindUntil *time.Time) error {
	ct, err := tx.Exec(ctx, `UPDATE prov_devices SET state = 'pending', bound_at = NULL, bind_method = NULL,
		bundle_ciphertext = NULL, bundle_nonce = NULL, bundle_key_id = NULL, cert_serial = NULL, cert_pem = NULL,
		cert_not_after = NULL, auto_bind_until = $2, config_changed_at = now(), updated_at = now()
		WHERE id::text = $1`, id, autoBindUntil)
	if err != nil {
		return err
	}
	if ct.RowsAffected() == 0 {
		return ErrNotFound
	}
	return tx.RevokeDeviceTokens(ctx, id)
}

// Seen records a phone's latest request.
func (tx *Tx) Seen(ctx context.Context, id string, ip netip.Addr, ua, firmware, configHash string) error {
	var ipv any
	if ip.IsValid() {
		ipv = ip.String()
	}
	_, err := tx.Exec(ctx, `UPDATE prov_devices SET last_seen_at = now(), last_seen_ip = $2, last_seen_ua = left($3, 256),
		last_seen_firmware = left($4, 64), last_config_hash = COALESCE(NULLIF($5, ''), last_config_hash) WHERE id::text = $1`,
		id, ipv, ua, firmware, configHash)
	return err
}

// ---- Discovered phones ----

// Discovered is a phone that asked for a config but is not assigned.
type Discovered struct {
	MAC       string    `json:"mac"`
	Vendor    string    `json:"vendor"`
	ModelID   string    `json:"model,omitempty"`
	UserAgent string    `json:"user_agent"`
	IP        string    `json:"ip,omitempty"`
	FirstSeen time.Time `json:"first_seen"`
	LastSeen  time.Time `json:"last_seen"`
}

// Discover upserts a discovered phone.
func (tx *Tx) Discover(ctx context.Context, d Discovered) error {
	var ip any
	if d.IP != "" {
		ip = d.IP
	}
	_, err := tx.Exec(ctx, `INSERT INTO prov_discovered (tenant_id, mac, vendor, model_id, user_agent, ip)
		VALUES ($1, $2, $3, $4, left($5, 256), $6)
		ON CONFLICT (tenant_id, mac) DO UPDATE SET vendor = EXCLUDED.vendor, model_id = EXCLUDED.model_id,
		  user_agent = EXCLUDED.user_agent, ip = EXCLUDED.ip, last_seen = now()`,
		tx.TenantID, d.MAC, d.Vendor, nullable(d.ModelID), d.UserAgent, ip)
	return err
}

// ListDiscovered lists discovered phones not yet assigned, newest first.
func (tx *Tx) ListDiscovered(ctx context.Context) ([]Discovered, error) {
	rows, err := tx.Query(ctx, `SELECT x.mac, x.vendor, COALESCE(x.model_id, ''), x.user_agent, COALESCE(host(x.ip), ''), x.first_seen, x.last_seen
		FROM prov_discovered x WHERE NOT EXISTS (SELECT 1 FROM prov_devices d WHERE d.mac = x.mac)
		ORDER BY x.last_seen DESC LIMIT 200`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Discovered{}
	for rows.Next() {
		var d Discovered
		if err := rows.Scan(&d.MAC, &d.Vendor, &d.ModelID, &d.UserAgent, &d.IP, &d.FirstSeen, &d.LastSeen); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// ---- CA ----

// CARow is the stored appliance CA.
type CARow struct {
	CertPEM string
	Key     SealedSecret
}

// LoadCA reads the CA row, if any.
func (s *Store) LoadCA(ctx context.Context) (CARow, error) {
	var r CARow
	err := s.Pool.QueryRow(ctx, "SELECT cert_pem, key_ciphertext, key_nonce, key_id FROM prov_ca WHERE id = 1").
		Scan(&r.CertPEM, &r.Key.Ciphertext, &r.Key.Nonce, &r.Key.KeyID)
	return r, mapErr(err)
}

// InsertCA stores a new CA unless one exists (several replicas may race).
func (s *Store) InsertCA(ctx context.Context, r CARow) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO prov_ca (id, cert_pem, key_ciphertext, key_nonce, key_id)
		VALUES (1, $1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`, r.CertPEM, r.Key.Ciphertext, r.Key.Nonce, r.Key.KeyID)
	return err
}

// PhoneCodes resolves the same catalogue as the dial plan. A missing code means
// disabled. A failed query must never give a phone another profile's defaults.
func (tx *Tx) PhoneCodes(ctx context.Context) (map[string]string, error) {
	rows, err := tx.Query(ctx, `SELECT r.key, coalesce(r.code,'')
		FROM tenants t LEFT JOIN pbx_feature_settings s ON s.tenant_id=t.id
		CROSS JOIN LATERAL pbx_feature_codes_resolve(coalesce(s.profile,'zenconnect'), s.codes) r
		WHERE t.id=$1 AND r.key IN ('voicemail_access','pickup_directed','pickup_group','park_auto','park_slot','unpark_slot')`, tx.TenantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	codes := make(map[string]string)
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		codes[k] = v
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(codes) != 6 {
		return nil, fmt.Errorf("incomplete phone feature catalogue")
	}
	return codes, nil
}
