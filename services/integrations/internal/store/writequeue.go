package store

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

// RunQueued: a write that waits in the write queue for its system (migration 084).
const RunQueued = "queued"

// Write queue states (migration 084).
const (
	WriteQueued  = "queued"
	WriteSending = "sending"
	WriteDone    = "done"
	WriteFailed  = "failed"
	WriteExpired = "expired"
)

// QueuedWrite is one write kept while its system is down (P3-14).
type QueuedWrite struct {
	ID             string     `json:"id"`
	TenantID       string     `json:"-"`
	RunID          string     `json:"run_id"`
	Tool           string     `json:"tool"`
	Target         string     `json:"target"`
	TargetLabel    string     `json:"target_label"`
	IdempotencyKey string     `json:"-"`
	ArgsKeyID      string     `json:"-"`
	ArgsCipher     []byte     `json:"-"`
	Status         string     `json:"status"`
	Attempts       int        `json:"attempts"`
	NextAttemptAt  time.Time  `json:"next_attempt_at"`
	ExpiresAt      time.Time  `json:"expires_at"`
	LastError      string     `json:"last_error,omitempty"`
	ConversationID string     `json:"conversation_id,omitempty"`
	Source         string     `json:"source,omitempty"`
	ResolvedBy     string     `json:"resolved_by,omitempty"`
	CreatedAt      time.Time  `json:"created_at"`
	UpdatedAt      time.Time  `json:"updated_at"`
	DoneAt         *time.Time `json:"done_at,omitempty"`
}

// WriteQueue persists queued writes.
type WriteQueue interface {
	EnqueueWrite(ctx context.Context, w QueuedWrite) (QueuedWrite, error)
	// DueWrites lists writes whose time has come, across tenants (ids only).
	DueWrites(ctx context.Context, limit int) ([]Ref, error)
	// ClaimWrite leases a due write: sending, attempts+1, next_attempt_at pushed out by lease, so a
	// crashed worker's write comes back. ok=false when it is not due any more.
	ClaimWrite(ctx context.Context, tenantID, id string, lease time.Duration) (QueuedWrite, bool, error)
	// FinishWrite records an attempt. status queued reschedules at next; done clears the arguments.
	FinishWrite(ctx context.Context, tenantID, id, status, lastErr, resolvedBy string, next time.Time) error
	GetWrite(ctx context.Context, tenantID, id string) (QueuedWrite, error)
	ListWrites(ctx context.Context, tenantID, status string, limit int) ([]QueuedWrite, error)
	// RetryWrite puts a failed or expired write (arguments still kept) back in the queue now, for
	// another window.
	RetryWrite(ctx context.Context, tenantID, id string, window time.Duration) (QueuedWrite, error)
	PurgeWrites(ctx context.Context, keep time.Duration) (int64, error)
}

// ErrState: the row is not in a state that allows this.
var ErrState = errors.New("not allowed in this state")

// ---- Postgres ---------------------------------------------------------------------------------

const wqCols = `id::text, tenant_id::text, run_id::text, tool, target, target_label, idempotency_key,
	coalesce(args_key_id, ''), args_cipher, status, attempts, next_attempt_at, expires_at, coalesce(last_error, ''),
	coalesce(conversation_id, ''), coalesce(source, ''), coalesce(resolved_by, ''), created_at, updated_at, done_at`

func scanWQ(row pgx.Row) (QueuedWrite, error) {
	var w QueuedWrite
	err := row.Scan(&w.ID, &w.TenantID, &w.RunID, &w.Tool, &w.Target, &w.TargetLabel, &w.IdempotencyKey, &w.ArgsKeyID,
		&w.ArgsCipher, &w.Status, &w.Attempts, &w.NextAttemptAt, &w.ExpiresAt, &w.LastError, &w.ConversationID, &w.Source,
		&w.ResolvedBy, &w.CreatedAt, &w.UpdatedAt, &w.DoneAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return w, ErrNotFound
	}
	return w, err
}

func (p *Postgres) EnqueueWrite(ctx context.Context, w QueuedWrite) (out QueuedWrite, err error) {
	if w.ID == "" {
		w.ID = uuid4()
	}
	err = p.inTenant(ctx, w.TenantID, func(tx pgx.Tx) error {
		out, err = scanWQ(tx.QueryRow(ctx, `INSERT INTO integration_write_queue (id, tenant_id, run_id, tool, target, target_label,
			idempotency_key, args_key_id, args_cipher, status, next_attempt_at, expires_at, conversation_id, source, last_error)
			VALUES ($1, $2, $3, $4, $5, $6, $7, nullif($8, ''), $9, 'queued', $10, $11, nullif($12, ''), nullif($13, ''), nullif($14, ''))
			ON CONFLICT (run_id) DO UPDATE SET id = EXCLUDED.id, status = 'queued', target = EXCLUDED.target, target_label = EXCLUDED.target_label,
			  idempotency_key = EXCLUDED.idempotency_key, args_key_id = EXCLUDED.args_key_id, args_cipher = EXCLUDED.args_cipher,
			  attempts = 0, next_attempt_at = EXCLUDED.next_attempt_at, expires_at = EXCLUDED.expires_at, last_error = EXCLUDED.last_error,
			  resolved_by = NULL, done_at = NULL, updated_at = now()
			  WHERE integration_write_queue.status IN ('done', 'failed', 'expired')
			RETURNING `+wqCols, w.ID, w.TenantID, w.RunID, w.Tool, w.Target, truncateStr(w.TargetLabel, 120), w.IdempotencyKey,
			w.ArgsKeyID, w.ArgsCipher, w.NextAttemptAt, w.ExpiresAt, w.ConversationID, w.Source, truncateStr(w.LastError, 300)))
		return err
	})
	return out, mapErr(err)
}

func (p *Postgres) DueWrites(ctx context.Context, limit int) ([]Ref, error) {
	rows, err := p.pool.Query(ctx, `SELECT tenant_id::text, id::text FROM integrations_due_writes($1)`, limit)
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

func (p *Postgres) ClaimWrite(ctx context.Context, tid, id string, lease time.Duration) (w QueuedWrite, ok bool, err error) {
	err = p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		w, err = scanWQ(tx.QueryRow(ctx, `UPDATE integration_write_queue SET status = 'sending', attempts = attempts + 1,
			next_attempt_at = now() + make_interval(secs => $2), updated_at = now()
			WHERE id = $1 AND status IN ('queued', 'sending') AND next_attempt_at <= now() RETURNING `+wqCols,
			id, lease.Seconds()))
		if errors.Is(err, ErrNotFound) {
			return nil
		}
		ok = err == nil
		return err
	})
	return w, ok, mapErr(err)
}

func (p *Postgres) FinishWrite(ctx context.Context, tid, id, status, lastErr, by string, next time.Time) error {
	return mapErr(p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `UPDATE integration_write_queue SET status = $2, last_error = nullif($3, ''),
			resolved_by = coalesce(nullif($4, ''), resolved_by), next_attempt_at = $5, updated_at = now(),
			done_at = CASE WHEN $2 IN ('done', 'failed', 'expired') THEN now() ELSE NULL END,
			args_cipher = CASE WHEN $2 = 'done' THEN NULL ELSE args_cipher END,
			args_key_id = CASE WHEN $2 = 'done' THEN NULL ELSE args_key_id END
			WHERE id = $1`, id, status, truncateStr(lastErr, 300), truncateStr(by, 200), next)
		if err == nil && ct.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	}))
}

func (p *Postgres) GetWrite(ctx context.Context, tid, id string) (w QueuedWrite, err error) {
	err = p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		w, err = scanWQ(tx.QueryRow(ctx, `SELECT `+wqCols+` FROM integration_write_queue WHERE id = $1`, id))
		return err
	})
	return w, mapErr(err)
}

func (p *Postgres) ListWrites(ctx context.Context, tid, status string, limit int) ([]QueuedWrite, error) {
	var out []QueuedWrite
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+wqCols+` FROM integration_write_queue
			WHERE ($1 = '' OR status = $1) ORDER BY created_at DESC LIMIT $2`, status, limit)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			w, err := scanWQ(rows)
			if err != nil {
				return err
			}
			out = append(out, w)
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

func (p *Postgres) RetryWrite(ctx context.Context, tid, id string, window time.Duration) (w QueuedWrite, err error) {
	err = p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		w, err = scanWQ(tx.QueryRow(ctx, `UPDATE integration_write_queue SET status = 'queued', next_attempt_at = now(),
			expires_at = now() + make_interval(secs => $2), done_at = NULL, updated_at = now()
			WHERE id = $1 AND status IN ('failed', 'expired') AND args_cipher IS NOT NULL RETURNING `+wqCols, id, window.Seconds()))
		if errors.Is(err, ErrNotFound) {
			var n int
			if e2 := tx.QueryRow(ctx, `SELECT count(*) FROM integration_write_queue WHERE id = $1`, id).Scan(&n); e2 == nil && n > 0 {
				return ErrState
			}
		}
		return err
	})
	return w, mapErr(err)
}

func (p *Postgres) PurgeWrites(ctx context.Context, keep time.Duration) (int64, error) {
	var n int64
	err := p.pool.QueryRow(ctx, `SELECT integrations_purge_writes(make_interval(secs => $1))`, keep.Seconds()).Scan(&n)
	return n, err
}

// ---- Memory -----------------------------------------------------------------------------------

type memQueue struct{ rows map[string]*QueuedWrite }

func (m *Memory) queue() *memQueue {
	if m.wq == nil {
		m.wq = &memQueue{rows: map[string]*QueuedWrite{}}
	}
	return m.wq
}

func (m *Memory) EnqueueWrite(_ context.Context, w QueuedWrite) (QueuedWrite, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, x := range m.queue().rows {
		if x.RunID == w.RunID {
			if x.Status == WriteQueued || x.Status == WriteSending {
				return QueuedWrite{}, ErrConflict
			}
			delete(m.queue().rows, x.ID)
		}
	}
	if w.ID == "" {
		w.ID = uuid4()
	}
	w.Status, w.CreatedAt, w.UpdatedAt = WriteQueued, m.now(), m.now()
	w.ArgsCipher = slices.Clone(w.ArgsCipher)
	c := w
	m.queue().rows[w.ID] = &c
	return w, nil
}

func (m *Memory) DueWrites(_ context.Context, limit int) ([]Ref, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var due []*QueuedWrite
	for _, w := range m.queue().rows {
		if (w.Status == WriteQueued || w.Status == WriteSending) && !w.NextAttemptAt.After(m.now()) {
			due = append(due, w)
		}
	}
	slices.SortFunc(due, func(a, b *QueuedWrite) int { return a.NextAttemptAt.Compare(b.NextAttemptAt) })
	out := []Ref{}
	for i, w := range due {
		if i >= limit {
			break
		}
		out = append(out, Ref{TenantID: w.TenantID, ID: w.ID})
	}
	return out, nil
}

func (m *Memory) ClaimWrite(_ context.Context, tid, id string, lease time.Duration) (QueuedWrite, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	w, ok := m.queue().rows[id]
	if !ok || w.TenantID != tid || (w.Status != WriteQueued && w.Status != WriteSending) || w.NextAttemptAt.After(m.now()) {
		return QueuedWrite{}, false, nil
	}
	w.Status, w.Attempts, w.NextAttemptAt, w.UpdatedAt = WriteSending, w.Attempts+1, m.now().Add(lease), m.now()
	return *w, true, nil
}

func (m *Memory) FinishWrite(_ context.Context, tid, id, status, lastErr, by string, next time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	w, ok := m.queue().rows[id]
	if !ok || w.TenantID != tid {
		return ErrNotFound
	}
	w.Status, w.LastError, w.NextAttemptAt, w.UpdatedAt = status, truncateStr(lastErr, 300), next, m.now()
	if by != "" {
		w.ResolvedBy = by
	}
	w.DoneAt = nil
	if status == WriteDone || status == WriteFailed || status == WriteExpired {
		t := m.now()
		w.DoneAt = &t
	}
	if status == WriteDone {
		w.ArgsCipher, w.ArgsKeyID = nil, ""
	}
	return nil
}

func (m *Memory) GetWrite(_ context.Context, tid, id string) (QueuedWrite, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	w, ok := m.queue().rows[id]
	if !ok || w.TenantID != tid {
		return QueuedWrite{}, ErrNotFound
	}
	return *w, nil
}

func (m *Memory) ListWrites(_ context.Context, tid, status string, limit int) ([]QueuedWrite, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []QueuedWrite{}
	for _, w := range m.queue().rows {
		if w.TenantID == tid && (status == "" || w.Status == status) {
			out = append(out, *w)
		}
	}
	slices.SortFunc(out, func(a, b QueuedWrite) int { return b.CreatedAt.Compare(a.CreatedAt) })
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *Memory) RetryWrite(_ context.Context, tid, id string, window time.Duration) (QueuedWrite, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	w, ok := m.queue().rows[id]
	if !ok || w.TenantID != tid {
		return QueuedWrite{}, ErrNotFound
	}
	if (w.Status != WriteFailed && w.Status != WriteExpired) || len(w.ArgsCipher) == 0 {
		return QueuedWrite{}, ErrState
	}
	w.Status, w.NextAttemptAt, w.ExpiresAt, w.DoneAt, w.UpdatedAt = WriteQueued, m.now(), m.now().Add(window), nil, m.now()
	return *w, nil
}

func (m *Memory) PurgeWrites(_ context.Context, keep time.Duration) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var n int64
	for id, w := range m.queue().rows {
		if (w.Status == WriteDone || w.Status == WriteFailed || w.Status == WriteExpired) && m.now().Sub(w.UpdatedAt) > max(keep, 7*24*time.Hour) {
			delete(m.queue().rows, id)
			n++
		}
	}
	return n, nil
}
