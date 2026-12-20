package store

import (
	"context"
	"encoding/json"
	"errors"
	"net/netip"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/integrations/internal/customaction"
)

// ErrVersion: the row changed since the caller read it (optimistic locking).
var ErrVersion = errors.New("changed by someone else")

// AllowEntry is one internal range a company's custom actions and webhooks may call (migration 083).
type AllowEntry struct {
	ID        string       `json:"id"`
	CIDR      netip.Prefix `json:"cidr"`
	Note      string       `json:"note"`
	CreatedBy string       `json:"created_by,omitempty"`
	CreatedAt time.Time    `json:"created_at"`
}

// CustomActions stores no-code REST actions and the egress allow-list (P3-10, migration 083).
type CustomActions interface {
	ListCustomActions(ctx context.Context, tenantID string) ([]customaction.Definition, error)
	GetCustomAction(ctx context.Context, tenantID, id string) (customaction.Definition, error)
	CustomActionByName(ctx context.Context, tenantID, name string) (customaction.Definition, error)
	CreateCustomAction(ctx context.Context, d customaction.Definition) (customaction.Definition, error)
	// UpdateCustomAction replaces the definition when its version is still d.Version - 1... the
	// caller passes the version it read; the stored version becomes that + 1.
	UpdateCustomAction(ctx context.Context, d customaction.Definition, ifVersion int) (customaction.Definition, error)
	DeleteCustomAction(ctx context.Context, tenantID, id string) error
	SetCustomActionTest(ctx context.Context, tenantID, id, status, detail string, at time.Time) error

	ListEgressAllow(ctx context.Context, tenantID string) ([]AllowEntry, error)
	AddEgressAllow(ctx context.Context, tenantID string, e AllowEntry) (AllowEntry, error)
	DeleteEgressAllow(ctx context.Context, tenantID, id string) error
}

// ---- Postgres ---------------------------------------------------------------------------------

const caCols = `id::text, tenant_id::text, name, label, description, kind, risk, method, url, query, headers, body, auth,
	input_fields, output_fields, not_found_status, timeout_ms, queue_when_down, coalesce(unavailable_message, ''), enabled,
	coalesce(secret_key_id, ''), secret_cipher, secret_fields, version, last_test_at, coalesce(last_test_status, ''),
	coalesce(last_test_detail, ''), coalesce(created_by::text, ''), coalesce(updated_by::text, ''), created_at, updated_at`

func scanCA(row pgx.Row) (customaction.Definition, error) {
	var d customaction.Definition
	var q, h, body, auth, in, out []byte
	var nf []int32
	err := row.Scan(&d.ID, &d.TenantID, &d.Name, &d.Label, &d.Description, &d.Kind, &d.Risk, &d.Method, &d.URL, &q, &h, &body,
		&auth, &in, &out, &nf, &d.TimeoutMS, &d.QueueWhenDown, &d.UnavailableMessage, &d.Enabled, &d.SecretKeyID,
		&d.SecretCipher, &d.SecretFields, &d.Version, &d.LastTestAt, &d.LastTestStatus, &d.LastTestDetail, &d.CreatedBy,
		&d.UpdatedBy, &d.CreatedAt, &d.UpdatedAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return d, ErrNotFound
		}
		return d, err
	}
	for _, x := range []struct {
		b []byte
		v any
	}{{q, &d.Query}, {h, &d.Headers}, {auth, &d.Auth}, {in, &d.InputFields}, {out, &d.OutputFields}} {
		if len(x.b) > 0 {
			if err := json.Unmarshal(x.b, x.v); err != nil {
				return d, err
			}
		}
	}
	if len(body) > 0 && string(body) != "null" {
		d.Body = body
	}
	for _, s := range nf {
		d.NotFoundStatus = append(d.NotFoundStatus, int(s))
	}
	if d.SecretFields == nil {
		d.SecretFields = []string{}
	}
	return d, nil
}

func caArgs(d customaction.Definition) []any {
	q, _ := json.Marshal(d.Query)
	h, _ := json.Marshal(d.Headers)
	auth, _ := json.Marshal(d.Auth)
	in, _ := json.Marshal(d.InputFields)
	out, _ := json.Marshal(d.OutputFields)
	var body any
	if len(d.Body) > 0 {
		body = []byte(d.Body)
	}
	var msg, key, by any
	if d.UnavailableMessage != "" {
		msg = d.UnavailableMessage
	}
	if d.SecretKeyID != "" {
		key = d.SecretKeyID
	}
	if d.UpdatedBy != "" {
		by = d.UpdatedBy
	}
	sf := d.SecretFields
	if sf == nil {
		sf = []string{}
	}
	return []any{d.Name, d.Label, d.Description, d.Kind, d.Risk, d.Method, d.URL, q, h, body, auth, in, out,
		d.NotFoundStatus, d.TimeoutMS, d.QueueWhenDown, msg, d.Enabled, key, d.SecretCipher, sf, by}
}

func (p *Postgres) ListCustomActions(ctx context.Context, tid string) ([]customaction.Definition, error) {
	var out []customaction.Definition
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+caCols+` FROM integration_custom_actions ORDER BY name`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			d, err := scanCA(rows)
			if err != nil {
				return err
			}
			out = append(out, d)
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

func (p *Postgres) GetCustomAction(ctx context.Context, tid, id string) (d customaction.Definition, err error) {
	err = p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		d, err = scanCA(tx.QueryRow(ctx, `SELECT `+caCols+` FROM integration_custom_actions WHERE id = $1`, id))
		return err
	})
	return d, mapErr(err)
}

func (p *Postgres) CustomActionByName(ctx context.Context, tid, name string) (d customaction.Definition, err error) {
	err = p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		d, err = scanCA(tx.QueryRow(ctx, `SELECT `+caCols+` FROM integration_custom_actions WHERE name = $1`, name))
		return err
	})
	return d, mapErr(err)
}

func (p *Postgres) CreateCustomAction(ctx context.Context, d customaction.Definition) (out customaction.Definition, err error) {
	if d.ID == "" {
		d.ID = uuid4()
	}
	err = p.inTenant(ctx, d.TenantID, func(tx pgx.Tx) error {
		args := append([]any{d.ID, d.TenantID}, caArgs(d)...)
		out, err = scanCA(tx.QueryRow(ctx, `INSERT INTO integration_custom_actions (id, tenant_id, name, label, description,
			kind, risk, method, url, query, headers, body, auth, input_fields, output_fields, not_found_status, timeout_ms,
			queue_when_down, unavailable_message, enabled, secret_key_id, secret_cipher, secret_fields, updated_by, created_by)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $24)
			RETURNING `+caCols, args...))
		return err
	})
	return out, mapErr(err)
}

func (p *Postgres) UpdateCustomAction(ctx context.Context, d customaction.Definition, ifVersion int) (out customaction.Definition, err error) {
	err = p.inTenant(ctx, d.TenantID, func(tx pgx.Tx) error {
		args := append(caArgs(d), d.ID, ifVersion)
		out, err = scanCA(tx.QueryRow(ctx, `UPDATE integration_custom_actions SET name = $1, label = $2, description = $3,
			kind = $4, risk = $5, method = $6, url = $7, query = $8, headers = $9, body = $10, auth = $11, input_fields = $12,
			output_fields = $13, not_found_status = $14, timeout_ms = $15, queue_when_down = $16, unavailable_message = $17,
			enabled = $18, secret_key_id = $19, secret_cipher = $20, secret_fields = $21, updated_by = $22,
			version = version + 1, updated_at = now()
			WHERE id = $23 AND version = $24 RETURNING `+caCols, args...))
		if errors.Is(err, ErrNotFound) {
			var n int
			if e2 := tx.QueryRow(ctx, `SELECT count(*) FROM integration_custom_actions WHERE id = $1`, d.ID).Scan(&n); e2 == nil && n > 0 {
				return ErrVersion
			}
		}
		return err
	})
	return out, mapErr(err)
}

func (p *Postgres) DeleteCustomAction(ctx context.Context, tid, id string) error {
	return mapErr(p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `DELETE FROM integration_custom_actions WHERE id = $1`, id)
		if err == nil && ct.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	}))
}

func (p *Postgres) SetCustomActionTest(ctx context.Context, tid, id, status, detail string, at time.Time) error {
	if len(detail) > 300 {
		detail = detail[:300]
	}
	return mapErr(p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE integration_custom_actions SET last_test_at = $2, last_test_status = $3,
			last_test_detail = nullif($4, '') WHERE id = $1`, id, at, status, detail)
		return err
	}))
}

func (p *Postgres) ListEgressAllow(ctx context.Context, tid string) ([]AllowEntry, error) {
	var out []AllowEntry
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id::text, cidr::text, note, coalesce(created_by::text, ''), created_at
			FROM integration_egress_allow ORDER BY cidr`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var e AllowEntry
			var c string
			if err := rows.Scan(&e.ID, &c, &e.Note, &e.CreatedBy, &e.CreatedAt); err != nil {
				return err
			}
			if e.CIDR, err = netip.ParsePrefix(c); err != nil {
				return err
			}
			out = append(out, e)
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

func (p *Postgres) AddEgressAllow(ctx context.Context, tid string, e AllowEntry) (AllowEntry, error) {
	var by any
	if e.CreatedBy != "" {
		by = e.CreatedBy
	}
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `INSERT INTO integration_egress_allow (tenant_id, cidr, note, created_by) VALUES ($1, $2::cidr, $3, $4)
			RETURNING id::text, created_at`, tid, e.CIDR.String(), e.Note, by).Scan(&e.ID, &e.CreatedAt)
	})
	return e, mapErr(err)
}

func (p *Postgres) DeleteEgressAllow(ctx context.Context, tid, id string) error {
	return mapErr(p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `DELETE FROM integration_egress_allow WHERE id = $1`, id)
		if err == nil && ct.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	}))
}

// ---- Memory -----------------------------------------------------------------------------------

type memCustom struct {
	actions map[string]*customaction.Definition // by id
	allow   map[string][]AllowEntry             // by tenant
}

func (m *Memory) custom() *memCustom {
	if m.ca == nil {
		m.ca = &memCustom{actions: map[string]*customaction.Definition{}, allow: map[string][]AllowEntry{}}
	}
	return m.ca
}

func cloneCA(d customaction.Definition) customaction.Definition {
	b, _ := json.Marshal(d)
	var c customaction.Definition
	_ = json.Unmarshal(b, &c)
	c.TenantID, c.SecretKeyID, c.SecretCipher = d.TenantID, d.SecretKeyID, slices.Clone(d.SecretCipher)
	return c
}

func (m *Memory) ListCustomActions(_ context.Context, tid string) ([]customaction.Definition, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []customaction.Definition{}
	for _, d := range m.custom().actions {
		if d.TenantID == tid {
			out = append(out, cloneCA(*d))
		}
	}
	slices.SortFunc(out, func(a, b customaction.Definition) int { return strings.Compare(a.Name, b.Name) })
	return out, nil
}

func (m *Memory) GetCustomAction(_ context.Context, tid, id string) (customaction.Definition, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	d, ok := m.custom().actions[id]
	if !ok || d.TenantID != tid {
		return customaction.Definition{}, ErrNotFound
	}
	return cloneCA(*d), nil
}

func (m *Memory) CustomActionByName(_ context.Context, tid, name string) (customaction.Definition, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, d := range m.custom().actions {
		if d.TenantID == tid && d.Name == name {
			return cloneCA(*d), nil
		}
	}
	return customaction.Definition{}, ErrNotFound
}

func (m *Memory) CreateCustomAction(_ context.Context, d customaction.Definition) (customaction.Definition, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, x := range m.custom().actions {
		if x.TenantID == d.TenantID && x.Name == d.Name {
			return customaction.Definition{}, ErrConflict
		}
	}
	if d.ID == "" {
		d.ID = uuid4()
	}
	now := m.now()
	d.Version, d.CreatedAt, d.UpdatedAt, d.CreatedBy = 1, now, now, d.UpdatedBy
	if d.SecretFields == nil {
		d.SecretFields = []string{}
	}
	c := cloneCA(d)
	m.custom().actions[d.ID] = &c
	return cloneCA(c), nil
}

func (m *Memory) UpdateCustomAction(_ context.Context, d customaction.Definition, ifVersion int) (customaction.Definition, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cur, ok := m.custom().actions[d.ID]
	if !ok || cur.TenantID != d.TenantID {
		return customaction.Definition{}, ErrNotFound
	}
	if cur.Version != ifVersion {
		return customaction.Definition{}, ErrVersion
	}
	for _, x := range m.custom().actions {
		if x.TenantID == d.TenantID && x.Name == d.Name && x.ID != d.ID {
			return customaction.Definition{}, ErrConflict
		}
	}
	d.Version, d.CreatedAt, d.CreatedBy, d.UpdatedAt = cur.Version+1, cur.CreatedAt, cur.CreatedBy, m.now()
	d.LastTestAt, d.LastTestStatus, d.LastTestDetail = cur.LastTestAt, cur.LastTestStatus, cur.LastTestDetail
	c := cloneCA(d)
	m.custom().actions[d.ID] = &c
	return cloneCA(c), nil
}

func (m *Memory) DeleteCustomAction(_ context.Context, tid, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	d, ok := m.custom().actions[id]
	if !ok || d.TenantID != tid {
		return ErrNotFound
	}
	delete(m.custom().actions, id)
	return nil
}

func (m *Memory) SetCustomActionTest(_ context.Context, tid, id, status, detail string, at time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	d, ok := m.custom().actions[id]
	if !ok || d.TenantID != tid {
		return ErrNotFound
	}
	d.LastTestAt, d.LastTestStatus, d.LastTestDetail = &at, status, detail
	return nil
}

func (m *Memory) ListEgressAllow(_ context.Context, tid string) ([]AllowEntry, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Clone(m.custom().allow[tid]), nil
}

func (m *Memory) AddEgressAllow(_ context.Context, tid string, e AllowEntry) (AllowEntry, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, x := range m.custom().allow[tid] {
		if x.CIDR == e.CIDR {
			return AllowEntry{}, ErrConflict
		}
	}
	e.ID, e.CreatedAt = uuid4(), m.now()
	m.custom().allow[tid] = append(m.custom().allow[tid], e)
	return e, nil
}

func (m *Memory) DeleteEgressAllow(_ context.Context, tid, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	l := m.custom().allow[tid]
	for i, x := range l {
		if x.ID == id {
			m.custom().allow[tid] = slices.Delete(l, i, i+1)
			return nil
		}
	}
	return ErrNotFound
}
