package store

import (
	"context"
	"crypto/rand"
	"fmt"
	"sort"
	"sync"
	"time"
)

// Memory is an in-process Store for tests and database-less dev runs.
// It mimics the Postgres store's tenant scoping.
type Memory struct {
	mu     sync.Mutex
	conns  map[string]*Connection // by id
	links  map[string][]UserLink  // by connection id
	logs   []*CallLog
	nextID int64
	// WebUserExt maps "tenant|web_user_id" to an extension (tests).
	WebUserExt map[string]string
	// Audit holds AppendAudit rows (tests), keyed by tenant.
	Audit map[string][]AuditEntry
	Now   func() time.Time
	runs  map[string]*ActionRun // action runs by id (P3-02)
	act   map[ActivityKey]int   // hourly activity (P3-11)
	ca    *memCustom            // custom actions and the egress allow-list (P3-10)
	wq    *memQueue             // write queue (P3-14)
	hooks *memHooks             // webhook subscriptions and deliveries (P3-13)
	rem   *memReminders         // reminders (P4-06)
}

// NewMemory returns an empty store.
func NewMemory() *Memory {
	return &Memory{conns: map[string]*Connection{}, links: map[string][]UserLink{}, WebUserExt: map[string]string{}, Audit: map[string][]AuditEntry{}}
}

func (m *Memory) now() time.Time {
	if m.Now != nil {
		return m.Now().UTC()
	}
	return time.Now().UTC()
}

func uuid4() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func cloneConn(c *Connection) Connection {
	out := *c
	out.Config = map[string]any{}
	for k, v := range c.Config {
		out.Config[k] = v
	}
	out.SecretFields = append([]string(nil), c.SecretFields...)
	out.SecretCipher = append([]byte(nil), c.SecretCipher...)
	return out
}

func (m *Memory) ListConnections(_ context.Context, tid, cursor string, limit int) ([]Connection, string, error) {
	ct, cid, err := parseConnCursor(cursor)
	if err != nil {
		return nil, "", badCursor(err)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	var all []Connection
	for _, c := range m.conns {
		if c.TenantID == tid {
			all = append(all, cloneConn(c))
		}
	}
	sort.Slice(all, func(i, j int) bool {
		if !all[i].CreatedAt.Equal(all[j].CreatedAt) {
			return all[i].CreatedAt.Before(all[j].CreatedAt)
		}
		return all[i].ID < all[j].ID
	})
	var out []Connection
	for _, c := range all {
		if cursor != "" && (c.CreatedAt.Before(ct) || (c.CreatedAt.Equal(ct) && c.ID <= cid)) {
			continue
		}
		out = append(out, c)
	}
	next := ""
	if len(out) > limit {
		out = out[:limit]
		last := out[len(out)-1]
		next = connCursor(last.CreatedAt, last.ID)
	}
	return out, next, nil
}

func (m *Memory) EnabledConnections(_ context.Context, tid string) ([]Connection, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []Connection
	for _, c := range m.conns {
		if c.TenantID == tid && c.Enabled {
			out = append(out, cloneConn(c))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out, nil
}

func (m *Memory) GetConnection(_ context.Context, tid, id string) (Connection, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.conns[id]
	if !ok || c.TenantID != tid {
		return Connection{}, ErrNotFound
	}
	return cloneConn(c), nil
}

func (m *Memory) nameTaken(tid, name, except string) bool {
	for _, c := range m.conns {
		if c.TenantID == tid && c.Name == name && c.ID != except {
			return true
		}
	}
	return false
}

func (m *Memory) CreateConnection(_ context.Context, c Connection) (Connection, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.nameTaken(c.TenantID, c.Name, "") {
		return Connection{}, ErrConflict
	}
	if c.ID == "" {
		c.ID = uuid4()
	}
	now := m.now()
	c.CreatedAt, c.UpdatedAt = now, now
	if c.Status == "" {
		c.Status = StatusUnchecked
	}
	cc := cloneConn(&c)
	m.conns[c.ID] = &cc
	return cloneConn(&cc), nil
}

func (m *Memory) UpdateConnection(_ context.Context, c Connection) (Connection, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	old, ok := m.conns[c.ID]
	if !ok || old.TenantID != c.TenantID {
		return Connection{}, ErrNotFound
	}
	if m.nameTaken(c.TenantID, c.Name, c.ID) {
		return Connection{}, ErrConflict
	}
	n := cloneConn(old)
	n.Name, n.Enabled, n.Config = c.Name, c.Enabled, c.Config
	n.SecretKeyID, n.SecretCipher, n.SecretFields = c.SecretKeyID, c.SecretCipher, c.SecretFields
	n.Status, n.StatusDetail = StatusUnchecked, ""
	n.UpdatedAt = m.now()
	if !n.UpdatedAt.After(old.UpdatedAt) {
		n.UpdatedAt = old.UpdatedAt.Add(time.Microsecond)
	}
	m.conns[c.ID] = &n
	return cloneConn(&n), nil
}

func (m *Memory) DeleteConnection(_ context.Context, tid, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.conns[id]
	if !ok || c.TenantID != tid {
		return ErrNotFound
	}
	delete(m.conns, id)
	delete(m.links, id)
	kept := m.logs[:0]
	for _, l := range m.logs {
		if l.ConnectionID != id {
			kept = append(kept, l)
		}
	}
	m.logs = kept
	return nil
}

func (m *Memory) SetConnectionStatus(_ context.Context, tid, id, status, detail string, at time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.conns[id]
	if !ok || c.TenantID != tid {
		return ErrNotFound
	}
	c.Status, c.StatusDetail = status, detail
	t := at.UTC()
	c.LastCheckedAt = &t
	return nil
}

func (m *Memory) ActiveConnections(context.Context) ([]Ref, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []Ref
	for _, c := range m.conns {
		if c.Enabled {
			out = append(out, Ref{TenantID: c.TenantID, ID: c.ID})
		}
	}
	return out, nil
}

func (m *Memory) ListUserLinks(_ context.Context, tid, cid string) ([]UserLink, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.conns[cid]
	if !ok || c.TenantID != tid {
		return nil, ErrNotFound
	}
	return append([]UserLink(nil), m.links[cid]...), nil
}

func (m *Memory) ReplaceUserLinks(_ context.Context, tid, cid string, links []UserLink) ([]UserLink, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.conns[cid]
	if !ok || c.TenantID != tid {
		return nil, ErrNotFound
	}
	seen := map[string]bool{}
	for _, l := range links {
		if seen[l.Extension] {
			return nil, ErrConflict
		}
		seen[l.Extension] = true
	}
	out := append([]UserLink(nil), links...)
	sort.Slice(out, func(i, j int) bool { return out[i].Extension < out[j].Extension })
	m.links[cid] = out
	return append([]UserLink(nil), out...), nil
}

func (m *Memory) ExtensionOfWebUser(_ context.Context, tid, uid string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.WebUserExt[tid+"|"+uid], nil
}

func (m *Memory) EnqueueCallLog(_ context.Context, tid, cid, callID string, rec []byte) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if c, ok := m.conns[cid]; !ok || c.TenantID != tid {
		return false, ErrNotFound
	}
	for _, l := range m.logs {
		if l.ConnectionID == cid && l.CallID == callID {
			return false, nil
		}
	}
	m.nextID++
	now := m.now()
	m.logs = append(m.logs, &CallLog{ID: m.nextID, TenantID: tid, ConnectionID: cid, CallID: callID,
		Status: LogPending, NextAttemptAt: now, Record: append([]byte(nil), rec...), CreatedAt: now, UpdatedAt: now})
	return true, nil
}

func (m *Memory) DueCallLogs(_ context.Context, limit int) ([]Ref, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	var due []*CallLog
	for _, l := range m.logs {
		if (l.Status == LogPending || l.Status == LogInFlight) && !l.NextAttemptAt.After(now) {
			due = append(due, l)
		}
	}
	sort.Slice(due, func(i, j int) bool { return due[i].NextAttemptAt.Before(due[j].NextAttemptAt) })
	var out []Ref
	for i, l := range due {
		if i >= limit {
			break
		}
		out = append(out, Ref{TenantID: l.TenantID, ID: fmt.Sprint(l.ID)})
	}
	return out, nil
}

func (m *Memory) find(tid string, id int64) *CallLog {
	for _, l := range m.logs {
		if l.ID == id && l.TenantID == tid {
			return l
		}
	}
	return nil
}

func (m *Memory) ClaimCallLog(_ context.Context, tid string, id int64, lease time.Duration) (CallLog, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	l := m.find(tid, id)
	now := m.now()
	if l == nil || (l.Status != LogPending && l.Status != LogInFlight) || l.NextAttemptAt.After(now) {
		return CallLog{}, false, nil
	}
	l.Status, l.Attempts, l.NextAttemptAt, l.UpdatedAt = LogInFlight, l.Attempts+1, now.Add(lease), now
	return *l, true, nil
}

func (m *Memory) FinishCallLog(_ context.Context, tid string, id int64, status, ext, lastErr string, next time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	l := m.find(tid, id)
	if l == nil {
		return ErrNotFound
	}
	l.Status, l.LastError, l.NextAttemptAt, l.UpdatedAt = status, lastErr, next.UTC(), m.now()
	if ext != "" {
		l.ExternalID = ext
	}
	return nil
}

func (m *Memory) ListCallLogs(_ context.Context, tid string, f LogFilter, cursor string, limit int) ([]CallLog, string, error) {
	after, err := parseLogCursor(cursor)
	if err != nil {
		return nil, "", badCursor(err)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []CallLog
	for i := len(m.logs) - 1; i >= 0; i-- {
		l := m.logs[i]
		if l.TenantID != tid || (after != 0 && l.ID >= after) ||
			(f.ConnectionID != "" && l.ConnectionID != f.ConnectionID) ||
			(f.Status != "" && l.Status != f.Status) || (f.CallID != "" && l.CallID != f.CallID) {
			continue
		}
		out = append(out, *l)
	}
	next := ""
	if len(out) > limit {
		out = out[:limit]
		next = logCursor(out[len(out)-1].ID)
	}
	return out, next, nil
}

func (m *Memory) GetCallLog(_ context.Context, tid string, id int64) (CallLog, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if l := m.find(tid, id); l != nil {
		return *l, nil
	}
	return CallLog{}, ErrNotFound
}

func (m *Memory) RetryCallLog(_ context.Context, tid string, id int64) (CallLog, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	l := m.find(tid, id)
	if l == nil {
		return CallLog{}, ErrNotFound
	}
	if l.Status != LogFailed && l.Status != LogSkipped {
		return CallLog{}, ErrConflict
	}
	now := m.now()
	l.Status, l.NextAttemptAt, l.Attempts, l.UpdatedAt = LogPending, now, 0, now
	return *l, nil
}

func (m *Memory) PurgeCallLogs(_ context.Context, keep time.Duration) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cut := m.now().Add(-keep)
	var n int64
	kept := m.logs[:0]
	for _, l := range m.logs {
		if (l.Status == LogDone || l.Status == LogSkipped || l.Status == LogFailed) && l.UpdatedAt.Before(cut) {
			n++
			continue
		}
		kept = append(kept, l)
	}
	m.logs = kept
	return n, nil
}

func (m *Memory) Ping(context.Context) error { return nil }
func (m *Memory) Close()                     {}

// AppendAudit records the row in memory.
func (m *Memory) AppendAudit(_ context.Context, tid string, e AuditEntry) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.Audit == nil {
		m.Audit = map[string][]AuditEntry{}
	}
	m.Audit[tid] = append(m.Audit[tid], e)
	return nil
}

// AuditRows returns a copy of tid's audit rows.
func (m *Memory) AuditRows(tid string) []AuditEntry {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]AuditEntry(nil), m.Audit[tid]...)
}
