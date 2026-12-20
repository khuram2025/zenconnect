package store

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

// Action run states (migration 072).
const (
	RunRunning   = "running"
	RunSucceeded = "succeeded"
	RunFailed    = "failed"
	RunUndone    = "undone"
)

// ActionRun is one write action run, keyed by its idempotency key (P3-02).
type ActionRun struct {
	ID             string          `json:"id"`
	TenantID       string          `json:"-"`
	Tool           string          `json:"tool"`
	IdempotencyKey string          `json:"-"`
	ArgsSHA256     string          `json:"args_sha256"`
	Status         string          `json:"status"`
	ConnectionID   string          `json:"connection_id,omitempty"`
	Connector      string          `json:"connector,omitempty"`
	Result         json.RawMessage `json:"-"`
	Ref            map[string]any  `json:"ref"`
	Undo           json.RawMessage `json:"-"`
	UndoUntil      *time.Time      `json:"undo_until,omitempty"`
	UndoneAt       *time.Time      `json:"undone_at,omitempty"`
	UndoneBy       string          `json:"undone_by,omitempty"`
	Error          string          `json:"error,omitempty"`
	ConversationID string          `json:"conversation_id,omitempty"`
	Source         string          `json:"source,omitempty"`
	// Approved is set when a person approved the run before it went ahead (P3-04 grant approvals).
	Approved  bool      `json:"approved"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// RunFinish is what a finished run records.
type RunFinish struct {
	Status       string
	ConnectionID string
	Connector    string
	Result       json.RawMessage
	Ref          map[string]any
	Undo         json.RawMessage
	UndoUntil    *time.Time
	Error        string
}

// ActionRuns is the run log. Postgres and Memory implement it.
type ActionRuns interface {
	// BeginActionRun claims (tool, key) for a new run. When a run with that key
	// exists it is returned with created=false; a failed run, or one stuck in
	// running for longer than stale, is claimed again (created=true, same id).
	BeginActionRun(ctx context.Context, r ActionRun, stale time.Duration) (run ActionRun, created bool, err error)
	FinishActionRun(ctx context.Context, tenantID, id string, f RunFinish) error
	GetActionRun(ctx context.Context, tenantID, id string) (ActionRun, error)
	ListActionRuns(ctx context.Context, tenantID, cursor string, limit int) ([]ActionRun, string, error)
	// MarkActionRunUndone moves succeeded -> undone; ok=false when it was not succeeded.
	MarkActionRunUndone(ctx context.Context, tenantID, id, by string, at time.Time) (bool, error)
	PurgeActionRuns(ctx context.Context, keep time.Duration) (int64, error)
}

// ---- Postgres ---------------------------------------------------------------------------

const runCols = `id::text, tenant_id::text, tool, idempotency_key, args_sha256, status, coalesce(connection_id::text, ''),
	coalesce(connector, ''), result, ref, undo, undo_until, undone_at, coalesce(undone_by, ''), coalesce(error, ''),
	coalesce(conversation_id, ''), coalesce(source, ''), approved, created_at, updated_at`

func scanRun(row pgx.Row) (ActionRun, error) {
	var r ActionRun
	var ref []byte
	err := row.Scan(&r.ID, &r.TenantID, &r.Tool, &r.IdempotencyKey, &r.ArgsSHA256, &r.Status, &r.ConnectionID, &r.Connector,
		&r.Result, &ref, &r.Undo, &r.UndoUntil, &r.UndoneAt, &r.UndoneBy, &r.Error, &r.ConversationID, &r.Source,
		&r.Approved, &r.CreatedAt, &r.UpdatedAt)
	if err == nil {
		r.Ref = map[string]any{}
		_ = json.Unmarshal(ref, &r.Ref)
	}
	return r, err
}

func jsonOrNil(b json.RawMessage) any {
	if len(b) == 0 {
		return nil
	}
	return []byte(b)
}

func (p *Postgres) BeginActionRun(ctx context.Context, r ActionRun, stale time.Duration) (ActionRun, bool, error) {
	var out ActionRun
	created := false
	err := p.inTenant(ctx, r.TenantID, func(tx pgx.Tx) error {
		var err error
		out, err = scanRun(tx.QueryRow(ctx, `INSERT INTO integration_action_runs
			(tenant_id, tool, idempotency_key, args_sha256, status, conversation_id, source, approved)
			VALUES ($1, $2, $3, $4, 'running', nullif($5, ''), nullif($6, ''), $7)
			ON CONFLICT (tenant_id, tool, idempotency_key) DO NOTHING RETURNING `+runCols,
			r.TenantID, r.Tool, r.IdempotencyKey, r.ArgsSHA256, r.ConversationID, r.Source, r.Approved))
		if err == nil {
			created = true
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		out, err = scanRun(tx.QueryRow(ctx, `SELECT `+runCols+` FROM integration_action_runs
			WHERE tenant_id = $1 AND tool = $2 AND idempotency_key = $3 FOR UPDATE`, r.TenantID, r.Tool, r.IdempotencyKey))
		if err != nil {
			return err
		}
		if out.ArgsSHA256 == r.ArgsSHA256 && (out.Status == RunFailed || (out.Status == RunRunning && time.Since(out.UpdatedAt) > stale)) {
			out, err = scanRun(tx.QueryRow(ctx, `UPDATE integration_action_runs SET status = 'running', error = NULL, approved = $3, updated_at = now()
				WHERE tenant_id = $1 AND id = $2 RETURNING `+runCols, r.TenantID, out.ID, r.Approved))
			created = err == nil
		}
		return err
	})
	return out, created, mapErr(err)
}

func (p *Postgres) FinishActionRun(ctx context.Context, tid, id string, f RunFinish) error {
	ref, _ := json.Marshal(f.Ref)
	if f.Ref == nil {
		ref = []byte("{}")
	}
	return mapErr(p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE integration_action_runs SET status = $3, connection_id = nullif($4, '')::uuid,
			connector = nullif($5, ''), result = $6, ref = $7, undo = $8, undo_until = $9, error = nullif($10, ''), updated_at = now()
			WHERE tenant_id = $1 AND id = $2`, tid, id, f.Status, f.ConnectionID, f.Connector, jsonOrNil(f.Result), ref,
			jsonOrNil(f.Undo), f.UndoUntil, truncateStr(f.Error, 300))
		return err
	}))
}

func truncateStr(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

func (p *Postgres) GetActionRun(ctx context.Context, tid, id string) (ActionRun, error) {
	var out ActionRun
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		out, err = scanRun(tx.QueryRow(ctx, `SELECT `+runCols+` FROM integration_action_runs WHERE tenant_id = $1 AND id = $2`, tid, id))
		return err
	})
	return out, mapErr(err)
}

func (p *Postgres) ListActionRuns(ctx context.Context, tid, cursor string, limit int) ([]ActionRun, string, error) {
	var before *time.Time
	if cursor != "" {
		ns, err := strconv.ParseInt(cursor, 10, 64)
		if err != nil {
			return nil, "", ErrBadCursor{err}
		}
		t := time.Unix(0, ns).UTC()
		before = &t
	}
	var out []ActionRun
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+runCols+` FROM integration_action_runs
			WHERE tenant_id = $1 AND ($2::timestamptz IS NULL OR created_at < $2) ORDER BY created_at DESC LIMIT $3`, tid, before, limit+1)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			r, err := scanRun(rows)
			if err != nil {
				return err
			}
			out = append(out, r)
		}
		return rows.Err()
	})
	if err != nil {
		return nil, "", mapErr(err)
	}
	next := ""
	if len(out) > limit {
		out = out[:limit]
		next = strconv.FormatInt(out[limit-1].CreatedAt.UnixNano(), 10)
	}
	return out, next, nil
}

func (p *Postgres) MarkActionRunUndone(ctx context.Context, tid, id, by string, at time.Time) (bool, error) {
	ok := false
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE integration_action_runs SET status = 'undone', undone_at = $3, undone_by = $4, updated_at = now()
			WHERE tenant_id = $1 AND id = $2 AND status = 'succeeded'`, tid, id, at, truncateStr(by, 200))
		ok = err == nil && tag.RowsAffected() == 1
		return err
	})
	return ok, mapErr(err)
}

func (p *Postgres) PurgeActionRuns(ctx context.Context, keep time.Duration) (int64, error) {
	var n int64
	err := p.pool.QueryRow(ctx, `SELECT integrations_purge_action_runs(make_interval(secs => $1))`, keep.Seconds()).Scan(&n)
	return n, err
}

// ---- Memory -----------------------------------------------------------------------------

func (m *Memory) BeginActionRun(_ context.Context, r ActionRun, stale time.Duration) (ActionRun, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.runs == nil {
		m.runs = map[string]*ActionRun{}
	}
	for _, x := range m.runs {
		if x.TenantID == r.TenantID && x.Tool == r.Tool && x.IdempotencyKey == r.IdempotencyKey {
			if x.ArgsSHA256 == r.ArgsSHA256 && (x.Status == RunFailed || (x.Status == RunRunning && m.now().Sub(x.UpdatedAt) > stale)) {
				x.Status, x.Error, x.Approved, x.UpdatedAt = RunRunning, "", r.Approved, m.now()
				return *x, true, nil
			}
			return *x, false, nil
		}
	}
	n := r
	n.ID, n.Status, n.Ref = uuid4(), RunRunning, map[string]any{}
	n.CreatedAt, n.UpdatedAt = m.now(), m.now()
	m.runs[n.ID] = &n
	return n, true, nil
}

func (m *Memory) FinishActionRun(_ context.Context, tid, id string, f RunFinish) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	x, ok := m.runs[id]
	if !ok || x.TenantID != tid {
		return ErrNotFound
	}
	x.Status, x.ConnectionID, x.Connector, x.Result, x.Undo, x.UndoUntil, x.Error =
		f.Status, f.ConnectionID, f.Connector, f.Result, f.Undo, f.UndoUntil, truncateStr(f.Error, 300)
	x.Ref = f.Ref
	if x.Ref == nil {
		x.Ref = map[string]any{}
	}
	x.UpdatedAt = m.now()
	return nil
}

func (m *Memory) GetActionRun(_ context.Context, tid, id string) (ActionRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	x, ok := m.runs[id]
	if !ok || x.TenantID != tid {
		return ActionRun{}, ErrNotFound
	}
	return *x, nil
}

func (m *Memory) ListActionRuns(_ context.Context, tid, cursor string, limit int) ([]ActionRun, string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var all []ActionRun
	for _, x := range m.runs {
		if x.TenantID == tid {
			all = append(all, *x)
		}
	}
	sort.Slice(all, func(i, j int) bool { return all[i].CreatedAt.After(all[j].CreatedAt) })
	if cursor != "" {
		ns, err := strconv.ParseInt(cursor, 10, 64)
		if err != nil {
			return nil, "", ErrBadCursor{err}
		}
		cut := 0
		for cut < len(all) && all[cut].CreatedAt.UnixNano() >= ns {
			cut++
		}
		all = all[cut:]
	}
	next := ""
	if len(all) > limit {
		all = all[:limit]
		next = strconv.FormatInt(all[limit-1].CreatedAt.UnixNano(), 10)
	}
	return all, next, nil
}

func (m *Memory) MarkActionRunUndone(_ context.Context, tid, id, by string, at time.Time) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	x, ok := m.runs[id]
	if !ok || x.TenantID != tid {
		return false, ErrNotFound
	}
	if x.Status != RunSucceeded {
		return false, nil
	}
	t := at.UTC()
	x.Status, x.UndoneAt, x.UndoneBy, x.UpdatedAt = RunUndone, &t, by, m.now()
	return true, nil
}

func (m *Memory) PurgeActionRuns(context.Context, time.Duration) (int64, error) { return 0, nil }
