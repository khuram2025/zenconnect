// Package store keeps recording policies, the recording index and the
// recording audit trail in PostgreSQL (migration 021_recordings.sql). Every
// tenant query runs in a transaction that starts with
// set_config('app.tenant_id', ..., true) (ADR 0003 section 6), so row-level
// security scopes it.
package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/khuram2025/zenconnect/services/recordings/internal/policy"
)

// ErrNotFound is returned when a row does not exist (or is another tenant's).
var ErrNotFound = errors.New("not found")

// Store wraps a pool connected as zen_app.
type Store struct{ Pool *pgxpool.Pool }

// Open connects.
func Open(ctx context.Context, url string) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	cfg.MaxConns = 6
	p, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return &Store{Pool: p}, nil
}

// Ping checks the database.
func (s *Store) Ping(ctx context.Context) error { return s.Pool.Ping(ctx) }

// Tx runs fn in a tenant-scoped transaction.
func (s *Store) Tx(ctx context.Context, tid string, fn func(pgx.Tx) error) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, "SELECT set_config('app.tenant_id', $1, true)", tid); err != nil {
		return err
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
	if errors.As(err, &pe) && (pe.Code == "22P02" || pe.Code == "23503") {
		return ErrNotFound
	}
	return err
}

// UserAccess only reduces the privileges supplied by the token and policy.
type UserAccess struct {
	Playback bool
	Delete   bool
	Controls bool
}

func (s *Store) RecordingAccess(ctx context.Context, tid, user string) (UserAccess, error) {
	var a UserAccess
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT recording_playback_allowed, recording_delete_allowed, recording_controls_allowed
			FROM web_users WHERE id=$1 AND tenant_id=$2 AND NOT disabled`, user, tid).Scan(&a.Playback, &a.Delete, &a.Controls)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return UserAccess{}, ErrNotFound
	}
	return a, err
}

// SupervisorScope reads what a supervisor limited to their own queues may see (migration 115, ADR 0035 s15):
// the queues they supervise and the extensions of those queues' agents plus their own. No row (the subject is not
// a person of this company) means not limited.
func (s *Store) SupervisorScope(ctx context.Context, tid, user string) (limited bool, queues, exts []string, err error) {
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT scoped, coalesce(queue_ids::text[], '{}'), coalesce(extensions, '{}')
			FROM access_supervisor_scope($1::uuid)`, user).Scan(&limited, &queues, &exts)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil, nil, nil
	}
	return limited, queues, exts, mapErr(err)
}

// ---------- policy ----------

// PolicyRow is a stored policy.
type PolicyRow struct {
	Policy    policy.Policy `json:"policy"`
	UpdatedAt *time.Time    `json:"updated_at"`
	UpdatedBy string        `json:"updated_by,omitempty"`
	IsDefault bool          `json:"is_default"`
}

// Policy returns the tenant's policy, or the default.
func (s *Store) Policy(ctx context.Context, tid string) (PolicyRow, error) {
	out := PolicyRow{Policy: policy.Default(), IsDefault: true}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var raw []byte
		var at time.Time
		var by *string
		err := tx.QueryRow(ctx, "SELECT policy, updated_at, updated_by FROM rec_policies WHERE tenant_id = $1", tid).Scan(&raw, &at, &by)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		p := policy.Default()
		if err := json.Unmarshal(raw, &p); err != nil {
			return fmt.Errorf("stored policy: %w", err)
		}
		out = PolicyRow{Policy: p, UpdatedAt: &at, IsDefault: false}
		if by != nil {
			out.UpdatedBy = *by
		}
		return nil
	})
	return out, mapErr(err)
}

// PutPolicy saves the tenant's policy.
func (s *Store) PutPolicy(ctx context.Context, tid string, p policy.Policy, by string) (PolicyRow, error) {
	raw, err := json.Marshal(p)
	if err != nil {
		return PolicyRow{}, err
	}
	var at time.Time
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `INSERT INTO rec_policies (tenant_id, policy, updated_at, updated_by) VALUES ($1, $2, now(), $3)
			ON CONFLICT (tenant_id) DO UPDATE SET policy = EXCLUDED.policy, updated_at = now(), updated_by = EXCLUDED.updated_by
			RETURNING updated_at`, tid, raw, trunc(by, 200)).Scan(&at)
	})
	return PolicyRow{Policy: p, UpdatedAt: &at, UpdatedBy: by}, mapErr(err)
}

// SipDomain returns the tenant's SIP domain (the first directory of its recordings).
func (s *Store) SipDomain(ctx context.Context, tid string) (string, error) {
	var d string
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, "SELECT sip_domain FROM tenants WHERE id = $1", tid).Scan(&d)
	})
	return d, mapErr(err)
}

// ---------- recordings ----------

// Recording is one recording file.
type Recording struct {
	ID              string     `json:"id"`
	CallID          string     `json:"call_id"`
	Path            string     `json:"-"`
	Status          string     `json:"status"`
	Reason          string     `json:"reason"`
	Direction       *string    `json:"direction"`
	ChannelRoles    []string   `json:"channel_roles"`
	Channels        *int16     `json:"channels"`
	DurationSec     *float64   `json:"duration_sec"`
	SizeBytes       *int64     `json:"size_bytes"`
	SHA256          *string    `json:"sha256"`
	QueueID         *string    `json:"queue_id"`
	AgentExtension  *string    `json:"agent_extension"`
	Extensions      []string   `json:"extensions"`
	StartedBy       *string    `json:"started_by"`
	StartedAt       time.Time  `json:"started_at"`
	ReadyAt         *time.Time `json:"ready_at"`
	LegalHold       bool       `json:"legal_hold"`
	LegalHoldReason *string    `json:"legal_hold_reason"`
	LegalHoldBy     *string    `json:"legal_hold_by"`
	LegalHoldAt     *time.Time `json:"legal_hold_at"`
	DeletedAt       *time.Time `json:"deleted_at"`
	DeletedReason   *string    `json:"deleted_reason"`
	// EncKeyID names the key of an encrypted file (167); nil for plain audio.
	EncKeyID  *string `json:"-"`
	Encrypted bool    `json:"encrypted"`
	// EncryptedAt without EncKeyID: it was encrypted, and then a plain file was found in its place.
	EncryptedAt *time.Time `json:"-"`
	AudioStart  *time.Time `json:"audio_started_at"`
	// DeleteAfter is when retention will delete it (computed, not stored).
	DeleteAfter *time.Time `json:"delete_after"`
}

const recCols = `id, call_id, path, status, reason, direction, channel_roles, channels, duration_sec::float8, size_bytes, sha256,
	queue_id, agent_extension, extensions, started_by, started_at, ready_at, legal_hold, legal_hold_reason, legal_hold_by,
	legal_hold_at, deleted_at, deleted_reason, enc_key_id, encrypted_at, audio_started_at`

func scanRec(row pgx.Row) (Recording, error) {
	var r Recording
	err := row.Scan(&r.ID, &r.CallID, &r.Path, &r.Status, &r.Reason, &r.Direction, &r.ChannelRoles, &r.Channels, &r.DurationSec,
		&r.SizeBytes, &r.SHA256, &r.QueueID, &r.AgentExtension, &r.Extensions, &r.StartedBy, &r.StartedAt, &r.ReadyAt,
		&r.LegalHold, &r.LegalHoldReason, &r.LegalHoldBy, &r.LegalHoldAt, &r.DeletedAt, &r.DeletedReason, &r.EncKeyID, &r.EncryptedAt, &r.AudioStart)
	r.Encrypted = r.EncKeyID != nil
	if r.Extensions == nil {
		r.Extensions = []string{}
	}
	return r, err
}

// NewRecording is a recording that has just started.
type NewRecording struct {
	CallID         string
	Path           string
	Reason         string // policy, on_demand, extension_setting
	Direction      string
	ChannelRoles   []string
	QueueID        string
	AgentExtension string
	Extensions     []string
	StartedBy      string // "policy" or the person's subject
	Running        bool   // it was already being recorded: when it began is known only when the file is ready
}

// Started records a recording that pbx-control has started (or reports it
// already had). Returns the row; an existing row for the same file is kept.
func (s *Store) Started(ctx context.Context, tid string, n NewRecording, actor string) (Recording, bool, error) {
	var r Recording
	created := false
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		r, err = scanRec(tx.QueryRow(ctx, "SELECT "+recCols+" FROM rec_recordings WHERE tenant_id = $1 AND path = $2", tid, n.Path))
		if err == nil {
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		exts := n.Extensions
		if exts == nil {
			exts = []string{}
		}
		r, err = scanRec(tx.QueryRow(ctx, `INSERT INTO rec_recordings (tenant_id, call_id, path, reason, direction, channel_roles,
			queue_id, agent_extension, extensions, started_by, audio_started_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $11 THEN NULL ELSE now() END) RETURNING `+recCols,
			tid, n.CallID, n.Path, n.Reason, nullStr(n.Direction), nullRoles(n.ChannelRoles), nullStr(n.QueueID),
			nullStr(n.AgentExtension), exts, nullStr(trunc(n.StartedBy, 200)), n.Running))
		if err != nil {
			return err
		}
		created = true
		return addEvent(ctx, tx, tid, r.ID, n.CallID, "started", actor, map[string]any{"reason": n.Reason})
	})
	return r, created, mapErr(err)
}

// Ready is what call.recording_ready tells about a finished file.
type Ready struct {
	CallID       string
	Path         string
	Direction    string
	ChannelRoles []string
	Channels     int
	DurationSec  *float64
	SizeBytes    int64
	SHA256       string
	Missing      bool       // the file was not found on the volume
	StartedAt    *time.Time // when the first sample was recorded, if the phone system said so
}

// MarkReady stores a finished recording. A file nobody started through this
// service (the dialplan's per-extension recording) gets a row with reason
// extension_setting.
func (s *Store) MarkReady(ctx context.Context, tid string, rd Ready) (Recording, error) {
	var r Recording
	status, action := "ready", "ready"
	if rd.Missing {
		status, action = "missing", "missing"
	}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var ch *int16
		if rd.Channels == 1 || rd.Channels == 2 {
			v := int16(rd.Channels)
			ch = &v
		}
		var size *int64
		var sha *string
		if !rd.Missing {
			size, sha = &rd.SizeBytes, &rd.SHA256
		}
		var err error
		r, err = scanRec(tx.QueryRow(ctx, `INSERT INTO rec_recordings (tenant_id, call_id, path, status, reason, direction, channel_roles,
				channels, duration_sec, size_bytes, sha256, started_by, ready_at, audio_started_at)
			VALUES ($1, $2, $3, $4, 'extension_setting', $5, $6, $7, $8, $9, $10, 'dialplan', now(), $11)
			ON CONFLICT (tenant_id, path) DO UPDATE SET status = CASE WHEN rec_recordings.status = 'deleted' THEN 'deleted' ELSE EXCLUDED.status END,
				direction = coalesce(rec_recordings.direction, EXCLUDED.direction),
				channel_roles = coalesce(EXCLUDED.channel_roles, rec_recordings.channel_roles),
				channels = EXCLUDED.channels, duration_sec = EXCLUDED.duration_sec, size_bytes = EXCLUDED.size_bytes,
				sha256 = EXCLUDED.sha256, ready_at = now(), updated_at = now(),
				audio_started_at = coalesce(EXCLUDED.audio_started_at, rec_recordings.audio_started_at)
			RETURNING `+recCols,
			tid, rd.CallID, rd.Path, status, nullStr(rd.Direction), nullRoles(rd.ChannelRoles), ch, rd.DurationSec, size, sha, rd.StartedAt))
		if err != nil {
			return err
		}
		d := map[string]any{"channels": rd.Channels}
		if rd.DurationSec != nil {
			d["duration_sec"] = *rd.DurationSec
		}
		return addEvent(ctx, tx, tid, r.ID, rd.CallID, action, "pbx-control", d)
	})
	return r, mapErr(err)
}

// SetLiveStatus moves a recording between recording and paused (or records a
// stop) and appends the audit event.
func (s *Store) SetLiveStatus(ctx context.Context, tid, id, action, actor string, detail map[string]any) (Recording, error) {
	var r Recording
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		set := ""
		switch action {
		case "paused":
			set = ", status = 'paused'"
		case "resumed":
			set = ", status = 'recording'"
		}
		var err error
		r, err = scanRec(tx.QueryRow(ctx, "UPDATE rec_recordings SET updated_at = now()"+set+
			" WHERE tenant_id = $1 AND id = $2 AND status IN ('recording', 'paused') RETURNING "+recCols, tid, id))
		if err != nil {
			return err
		}
		return addEvent(ctx, tx, tid, r.ID, r.CallID, action, actor, detail)
	})
	return r, mapErr(err)
}

// AddEvent appends an audit event outside another change (e.g. a failed start).
func (s *Store) AddEvent(ctx context.Context, tid, recID, callID, action, actor string, detail map[string]any) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error { return addEvent(ctx, tx, tid, recID, callID, action, actor, detail) }))
}

func addEvent(ctx context.Context, tx pgx.Tx, tid, recID, callID, action, actor string, detail map[string]any) error {
	if detail == nil {
		detail = map[string]any{}
	}
	raw, _ := json.Marshal(detail)
	_, err := tx.Exec(ctx, "INSERT INTO rec_events (tenant_id, recording_id, call_id, action, actor, detail) VALUES ($1, $2, $3, $4, $5, $6)",
		tid, nullStr(recID), callID, action, trunc(actor, 200), raw)
	return err
}

// Get returns one recording.
func (s *Store) Get(ctx context.Context, tid, id string) (Recording, error) {
	var r Recording
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		r, err = scanRec(tx.QueryRow(ctx, "SELECT "+recCols+" FROM rec_recordings WHERE tenant_id = $1 AND id = $2", tid, id))
		return err
	})
	return r, mapErr(err)
}

// ByCall returns a call's recordings, oldest first.
func (s *Store) ByCall(ctx context.Context, tid, callID string) ([]Recording, error) {
	var out []Recording
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, "SELECT "+recCols+" FROM rec_recordings WHERE tenant_id = $1 AND call_id = $2 ORDER BY started_at, id", tid, callID)
		if err != nil {
			return err
		}
		out, err = collect(rows)
		return err
	})
	return out, mapErr(err)
}

func collect(rows pgx.Rows) ([]Recording, error) {
	defer rows.Close()
	out := []Recording{}
	for rows.Next() {
		r, err := scanRec(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// Filter narrows a recording list.
type Filter struct {
	From, To  *time.Time
	Direction string
	Extension string // agent_extension or any extension on the call
	QueueID   string
	Status    string
	LegalHold *bool
	CallID    string
	OnlyExt   string // agents: only calls with this extension
	// Supervisors limited to their own queues: only calls through these queues or with these extensions.
	Scoped      bool
	ScopeQueues []string
	ScopeExts   []string
	Limit       int
	CursorTime  *time.Time
	CursorID    string
}

// List returns recordings newest first, with keyset pagination.
func (s *Store) List(ctx context.Context, tid string, f Filter) ([]Recording, error) {
	where := []string{"tenant_id = $1"}
	args := []any{tid}
	add := func(cond string, v any) {
		args = append(args, v)
		where = append(where, strings.ReplaceAll(cond, "?", fmt.Sprintf("$%d", len(args))))
	}
	if f.From != nil {
		add("started_at >= ?", *f.From)
	}
	if f.To != nil {
		add("started_at < ?", *f.To)
	}
	if f.Direction != "" {
		add("direction = ?", f.Direction)
	}
	if f.Extension != "" {
		add("(agent_extension = ? OR ? = ANY(extensions))", f.Extension)
	}
	if f.OnlyExt != "" {
		add("(agent_extension = ? OR ? = ANY(extensions))", f.OnlyExt)
	}
	if f.QueueID != "" {
		add("queue_id = ?", f.QueueID)
	}
	if f.Scoped {
		args = append(args, f.ScopeQueues, f.ScopeExts)
		q, e := len(args)-1, len(args)
		where = append(where, fmt.Sprintf("(queue_id = ANY($%d::text[]) OR agent_extension = ANY($%d::text[]) OR extensions && $%d::text[])", q, e, e))
	}
	if f.Status != "" {
		add("status = ?", f.Status)
	}
	if f.LegalHold != nil {
		add("legal_hold = ?", *f.LegalHold)
	}
	if f.CallID != "" {
		add("call_id = ?", f.CallID)
	}
	if f.CursorTime != nil {
		args = append(args, *f.CursorTime, f.CursorID)
		where = append(where, fmt.Sprintf("(started_at, id) < ($%d, $%d::uuid)", len(args)-1, len(args)))
	}
	limit := f.Limit
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var out []Recording
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, "SELECT "+recCols+" FROM rec_recordings WHERE "+strings.Join(where, " AND ")+
			fmt.Sprintf(" ORDER BY started_at DESC, id DESC LIMIT %d", limit), args...)
		if err != nil {
			return err
		}
		out, err = collect(rows)
		return err
	})
	return out, mapErr(err)
}

// SetHold places or lifts a legal hold.
func (s *Store) SetHold(ctx context.Context, tid, id string, hold bool, reason, actor string) (Recording, error) {
	var r Recording
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		if hold {
			r, err = scanRec(tx.QueryRow(ctx, `UPDATE rec_recordings SET legal_hold = true, legal_hold_reason = $3, legal_hold_by = $4,
				legal_hold_at = now(), updated_at = now() WHERE tenant_id = $1 AND id = $2 AND status <> 'deleted' RETURNING `+recCols,
				tid, id, trunc(reason, 500), trunc(actor, 200)))
		} else {
			r, err = scanRec(tx.QueryRow(ctx, `UPDATE rec_recordings SET legal_hold = false, legal_hold_reason = NULL, legal_hold_by = NULL,
				legal_hold_at = NULL, updated_at = now() WHERE tenant_id = $1 AND id = $2 RETURNING `+recCols, tid, id))
		}
		if err != nil {
			return err
		}
		action := "hold_cleared"
		if hold {
			action = "hold_set"
		}
		return addEvent(ctx, tx, tid, r.ID, r.CallID, action, actor, map[string]any{"reason": trunc(reason, 500)})
	})
	return r, mapErr(err)
}

// ErrHeld is returned when deleting a recording on legal hold.
var ErrHeld = errors.New("recording is on legal hold")

// MarkDeleted marks a recording deleted (after its file was removed).
func (s *Store) MarkDeleted(ctx context.Context, tid, id, reason, actor string, detail map[string]any) (Recording, error) {
	var r Recording
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		r, err = scanRec(tx.QueryRow(ctx, `UPDATE rec_recordings SET status = 'deleted', deleted_at = now(), deleted_reason = $3, updated_at = now()
			WHERE tenant_id = $1 AND id = $2 AND status <> 'deleted' AND NOT legal_hold RETURNING `+recCols, tid, id, reason))
		if errors.Is(err, pgx.ErrNoRows) {
			var held bool
			if e2 := tx.QueryRow(ctx, "SELECT legal_hold FROM rec_recordings WHERE tenant_id = $1 AND id = $2", tid, id).Scan(&held); e2 == nil && held {
				return ErrHeld
			}
		}
		if err != nil {
			return err
		}
		if detail == nil {
			detail = map[string]any{}
		}
		detail["reason"] = reason
		return addEvent(ctx, tx, tid, r.ID, r.CallID, "deleted", actor, detail)
	})
	if errors.Is(err, ErrHeld) {
		return r, err
	}
	return r, mapErr(err)
}

// DueForRetention returns finished recordings older than days, not on hold.
func (s *Store) DueForRetention(ctx context.Context, tid string, days, limit int) ([]Recording, error) {
	var out []Recording
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, "SELECT "+recCols+` FROM rec_recordings WHERE tenant_id = $1 AND status IN ('ready', 'missing')
			AND NOT legal_hold AND coalesce(ready_at, started_at) < now() - make_interval(days => $2) ORDER BY ready_at LIMIT $3`, tid, days, limit)
		if err != nil {
			return err
		}
		out, err = collect(rows)
		return err
	})
	return out, mapErr(err)
}

// StaleLive returns recordings still marked recording or paused after maxAge
// (call.recording_ready was missed).
func (s *Store) StaleLive(ctx context.Context, tid string, maxAge time.Duration) ([]Recording, error) {
	var out []Recording
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, "SELECT "+recCols+` FROM rec_recordings WHERE tenant_id = $1 AND status IN ('recording', 'paused')
			AND updated_at < now() - make_interval(secs => $2) LIMIT 200`, tid, maxAge.Seconds())
		if err != nil {
			return err
		}
		out, err = collect(rows)
		return err
	})
	return out, mapErr(err)
}

// Tenants returns tenants that have recordings.
func (s *Store) Tenants(ctx context.Context) ([]string, error) {
	rows, err := s.Pool.Query(ctx, "SELECT t::text FROM rec_tenants() t")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var t string
		if err := rows.Scan(&t); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// Event is one audit entry.
type Event struct {
	ID          int64          `json:"id"`
	RecordingID *string        `json:"recording_id"`
	CallID      string         `json:"call_id"`
	Action      string         `json:"action"`
	Actor       string         `json:"actor"`
	Detail      map[string]any `json:"detail"`
	At          time.Time      `json:"at"`
}

// Events returns the audit trail of a recording.
func (s *Store) Events(ctx context.Context, tid, recID string) ([]Event, error) {
	out := []Event{}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, "SELECT id, recording_id, call_id, action, actor, detail, at FROM rec_events WHERE tenant_id = $1 AND recording_id = $2 ORDER BY id", tid, recID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var e Event
			if err := rows.Scan(&e.ID, &e.RecordingID, &e.CallID, &e.Action, &e.Actor, &e.Detail, &e.At); err != nil {
				return err
			}
			out = append(out, e)
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

func nullStr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func nullRoles(r []string) []string {
	if len(r) == 0 {
		return nil
	}
	return r
}

func trunc(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}
