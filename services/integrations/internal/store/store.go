// Package store persists connections, user links and the call-log outbox.
// The Postgres implementation follows ADR 0003: every tenant query runs in a
// transaction that first sets app.tenant_id, and row-level security does
// the isolation. Memory is for tests and a no-database dev run.
package store

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

var (
	ErrNotFound = errors.New("not found")
	ErrConflict = errors.New("already exists")
)

// Connection statuses.
const (
	StatusUnchecked   = "unchecked"
	StatusOK          = "ok"
	StatusUnreachable = "unreachable"
	StatusAuthFailed  = "auth_failed"
	StatusError       = "error"
)

// Connection is a tenant's configured instance of a connector.
type Connection struct {
	ID           string
	TenantID     string
	Connector    string
	Name         string
	Enabled      bool
	Config       map[string]any
	SecretKeyID  string
	SecretCipher []byte
	// SecretFields lists which secrets are set (never their values).
	SecretFields  []string
	Status        string
	StatusDetail  string
	LastCheckedAt *time.Time
	CreatedAt     time.Time
	UpdatedAt     time.Time
}

// UserLink maps a ZenConnect extension to a user in the remote system.
type UserLink struct {
	Extension      string `json:"extension"`
	WebUserID      string `json:"web_user_id,omitempty"`
	ExternalUserID string `json:"external_user_id"`
	DisplayName    string `json:"display_name,omitempty"`
}

// Call-log statuses.
const (
	LogPending  = "pending"
	LogInFlight = "in_flight"
	LogDone     = "done"
	LogFailed   = "failed"
	LogSkipped  = "skipped"
)

// CallLog is one outbox row: "write call X to connection Y".
type CallLog struct {
	ID            int64
	TenantID      string
	ConnectionID  string
	CallID        string
	Status        string
	Attempts      int
	NextAttemptAt time.Time
	LastError     string
	ExternalID    string
	Record        json.RawMessage
	CreatedAt     time.Time
	UpdatedAt     time.Time
}

// Ref names a row in some tenant (used by cross-tenant background scans).
type Ref struct {
	TenantID string
	ID       string
}

// LogFilter narrows ListCallLogs.
type LogFilter struct {
	ConnectionID string
	Status       string
	CallID       string
}

// Store is the persistence API.
type Store interface {
	ListConnections(ctx context.Context, tenantID, cursor string, limit int) ([]Connection, string, error)
	EnabledConnections(ctx context.Context, tenantID string) ([]Connection, error)
	GetConnection(ctx context.Context, tenantID, id string) (Connection, error)
	CreateConnection(ctx context.Context, c Connection) (Connection, error)
	// UpdateConnection replaces mutable fields (name, enabled, config, secrets).
	UpdateConnection(ctx context.Context, c Connection) (Connection, error)
	DeleteConnection(ctx context.Context, tenantID, id string) error
	SetConnectionStatus(ctx context.Context, tenantID, id, status, detail string, at time.Time) error
	// ActiveConnections lists enabled connections of every tenant (ids only).
	ActiveConnections(ctx context.Context) ([]Ref, error)

	ListUserLinks(ctx context.Context, tenantID, connectionID string) ([]UserLink, error)
	ReplaceUserLinks(ctx context.Context, tenantID, connectionID string, links []UserLink) ([]UserLink, error)
	// ExtensionOfWebUser returns the extension linked to a web_users row, or "".
	ExtensionOfWebUser(ctx context.Context, tenantID, webUserID string) (string, error)

	// EnqueueCallLog inserts a pending job; it is a no-op when the
	// (connection, call) pair already exists.
	EnqueueCallLog(ctx context.Context, tenantID, connectionID, callID string, record []byte) (bool, error)
	// DueCallLogs lists jobs whose time has come, across tenants.
	DueCallLogs(ctx context.Context, limit int) ([]Ref, error)
	// ClaimCallLog leases a due job: it sets in_flight, counts the attempt
	// and pushes next_attempt_at out by lease, so a crashed worker's job
	// comes back. ok=false when another worker got it first.
	ClaimCallLog(ctx context.Context, tenantID string, id int64, lease time.Duration) (CallLog, bool, error)
	FinishCallLog(ctx context.Context, tenantID string, id int64, status, externalID, lastErr string, next time.Time) error
	ListCallLogs(ctx context.Context, tenantID string, f LogFilter, cursor string, limit int) ([]CallLog, string, error)
	GetCallLog(ctx context.Context, tenantID string, id int64) (CallLog, error)
	// RetryCallLog puts a failed or skipped job back to pending now.
	RetryCallLog(ctx context.Context, tenantID string, id int64) (CallLog, error)
	// PurgeCallLogs deletes finished jobs older than keep, across tenants.
	PurgeCallLogs(ctx context.Context, keep time.Duration) (int64, error)

	// AppendAudit writes one row to the shared audit_log (migration 003,
	// append-only): actor_user_id is empty for service actions.
	AppendAudit(ctx context.Context, tenantID string, e AuditEntry) error

	// ActionRuns: write actions keyed by idempotency key, with what undo needs (migration 072).
	ActionRuns
	Activity
	// CustomActions: no-code REST actions and the egress allow-list (migration 083).
	CustomActions
	// WriteQueue: writes kept while a system is down (migration 084).
	WriteQueue
	// Webhooks: outbound webhook subscriptions and deliveries (migration 085).
	Webhooks
	// Reminders: scheduled messages channels sends (migration 105).
	Reminders

	Ping(ctx context.Context) error
	Close()
}

// AuditEntry is one audit_log row.
type AuditEntry struct {
	ActorUserID string // web user id, or "" for a service
	Action      string
	Target      string
	Detail      map[string]any
}

// connCursor encodes (created_at, id) for connection paging.
func connCursor(t time.Time, id string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(strconv.FormatInt(t.UnixNano(), 10) + "|" + id))
}

func parseConnCursor(c string) (time.Time, string, error) {
	if c == "" {
		return time.Time{}, "", nil
	}
	b, err := base64.RawURLEncoding.DecodeString(c)
	if err != nil {
		return time.Time{}, "", fmt.Errorf("bad cursor")
	}
	ns, id, ok := strings.Cut(string(b), "|")
	n, err := strconv.ParseInt(ns, 10, 64)
	if !ok || err != nil {
		return time.Time{}, "", fmt.Errorf("bad cursor")
	}
	return time.Unix(0, n).UTC(), id, nil
}

// logCursor encodes the last id (logs page newest first).
func logCursor(id int64) string {
	return base64.RawURLEncoding.EncodeToString([]byte(strconv.FormatInt(id, 10)))
}

func parseLogCursor(c string) (int64, error) {
	if c == "" {
		return 0, nil
	}
	b, err := base64.RawURLEncoding.DecodeString(c)
	if err != nil {
		return 0, fmt.Errorf("bad cursor")
	}
	return strconv.ParseInt(string(b), 10, 64)
}

// ErrBadCursor wraps cursor parse errors so the API can return 400.
type ErrBadCursor struct{ error }

func badCursor(err error) error { return ErrBadCursor{err} }
