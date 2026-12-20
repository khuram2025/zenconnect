package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

// Webhook delivery states (migration 085).
const (
	DeliveryPending   = "pending"
	DeliverySending   = "sending"
	DeliveryDelivered = "delivered"
	DeliveryFailed    = "failed"
)

// WebhookSub is one outbound webhook subscription (P3-13).
type WebhookSub struct {
	ID           string    `json:"id"`
	TenantID     string    `json:"-"`
	Name         string    `json:"name"`
	URL          string    `json:"url"`
	Events       []string  `json:"events"`
	Enabled      bool      `json:"enabled"`
	SecretKeyID  string    `json:"-"`
	SecretCipher []byte    `json:"-"`
	SecretHint   string    `json:"secret_hint"`
	CreatedBy    string    `json:"created_by,omitempty"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
}

// Delivery is one event sent (or to send) to one subscription.
type Delivery struct {
	ID             int64           `json:"id"`
	TenantID       string          `json:"-"`
	SubscriptionID string          `json:"subscription_id"`
	EventID        string          `json:"event_id"`
	EventType      string          `json:"event_type"`
	Status         string          `json:"status"`
	Attempts       int             `json:"attempts"`
	NextAttemptAt  time.Time       `json:"next_attempt_at"`
	ResponseStatus *int            `json:"response_status"`
	LatencyMS      *int            `json:"latency_ms"`
	LastError      string          `json:"last_error,omitempty"`
	Payload        json.RawMessage `json:"-"`
	CreatedAt      time.Time       `json:"created_at"`
	UpdatedAt      time.Time       `json:"updated_at"`
	DeliveredAt    *time.Time      `json:"delivered_at"`
}

// WebhookStats summarise one subscription's deliveries since a time.
type WebhookStats struct {
	Delivered       int        `json:"delivered"`
	Failed          int        `json:"failed"`
	Pending         int        `json:"pending"`
	AvgLatencyMS    int        `json:"avg_latency_ms"`
	P95LatencyMS    int        `json:"p95_latency_ms"`
	LastDeliveredAt *time.Time `json:"last_delivered_at"`
	LastStatus      *int       `json:"last_response_status"`
}

// Webhooks persists subscriptions and deliveries.
type Webhooks interface {
	ListWebhooks(ctx context.Context, tenantID string) ([]WebhookSub, error)
	GetWebhook(ctx context.Context, tenantID, id string) (WebhookSub, error)
	CreateWebhook(ctx context.Context, w WebhookSub) (WebhookSub, error)
	UpdateWebhook(ctx context.Context, w WebhookSub) (WebhookSub, error)
	DeleteWebhook(ctx context.Context, tenantID, id string) error
	// EnqueueDeliveries inserts pending deliveries; a (subscription, event) pair that exists is skipped.
	EnqueueDeliveries(ctx context.Context, tenantID string, ds []Delivery) (int, error)
	// DueDeliveries lists deliveries whose time has come, across tenants.
	DueDeliveries(ctx context.Context, limit int) ([]Ref, error)
	ClaimDelivery(ctx context.Context, tenantID string, id int64, lease time.Duration) (Delivery, bool, error)
	FinishDelivery(ctx context.Context, tenantID string, id int64, status string, respStatus, latencyMS *int, lastErr string, next time.Time) error
	ListDeliveries(ctx context.Context, tenantID, subscriptionID string, limit int) ([]Delivery, error)
	RedeliverDelivery(ctx context.Context, tenantID string, id int64) (Delivery, error)
	WebhookStats(ctx context.Context, tenantID string, since time.Time) (map[string]WebhookStats, error)
	PurgeWebhooks(ctx context.Context, keep time.Duration) (int64, error)
}

// ---- Postgres ---------------------------------------------------------------------------------

const whCols = `id::text, tenant_id::text, name, url, events, enabled, secret_key_id, secret_cipher, secret_hint,
	coalesce(created_by::text, ''), created_at, updated_at`

func scanWH(row pgx.Row) (WebhookSub, error) {
	var w WebhookSub
	err := row.Scan(&w.ID, &w.TenantID, &w.Name, &w.URL, &w.Events, &w.Enabled, &w.SecretKeyID, &w.SecretCipher, &w.SecretHint,
		&w.CreatedBy, &w.CreatedAt, &w.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return w, ErrNotFound
	}
	return w, err
}

const dlCols = `id, tenant_id::text, subscription_id::text, event_id, event_type, status, attempts, next_attempt_at,
	response_status, latency_ms, coalesce(last_error, ''), payload, created_at, updated_at, delivered_at`

func scanDL(row pgx.Row) (Delivery, error) {
	var d Delivery
	var rs, lat *int32
	err := row.Scan(&d.ID, &d.TenantID, &d.SubscriptionID, &d.EventID, &d.EventType, &d.Status, &d.Attempts, &d.NextAttemptAt,
		&rs, &lat, &d.LastError, &d.Payload, &d.CreatedAt, &d.UpdatedAt, &d.DeliveredAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return d, ErrNotFound
	}
	if rs != nil {
		v := int(*rs)
		d.ResponseStatus = &v
	}
	if lat != nil {
		v := int(*lat)
		d.LatencyMS = &v
	}
	return d, err
}

func (p *Postgres) ListWebhooks(ctx context.Context, tid string) ([]WebhookSub, error) {
	var out []WebhookSub
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+whCols+` FROM integration_webhook_subscriptions ORDER BY created_at, id`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			w, err := scanWH(rows)
			if err != nil {
				return err
			}
			out = append(out, w)
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

func (p *Postgres) GetWebhook(ctx context.Context, tid, id string) (w WebhookSub, err error) {
	err = p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		w, err = scanWH(tx.QueryRow(ctx, `SELECT `+whCols+` FROM integration_webhook_subscriptions WHERE id = $1`, id))
		return err
	})
	return w, mapErr(err)
}

func (p *Postgres) CreateWebhook(ctx context.Context, w WebhookSub) (out WebhookSub, err error) {
	if w.ID == "" {
		w.ID = uuid4()
	}
	var by any
	if w.CreatedBy != "" {
		by = w.CreatedBy
	}
	err = p.inTenant(ctx, w.TenantID, func(tx pgx.Tx) error {
		out, err = scanWH(tx.QueryRow(ctx, `INSERT INTO integration_webhook_subscriptions (id, tenant_id, name, url, events, enabled,
			secret_key_id, secret_cipher, secret_hint, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING `+whCols,
			w.ID, w.TenantID, w.Name, w.URL, w.Events, w.Enabled, w.SecretKeyID, w.SecretCipher, w.SecretHint, by))
		return err
	})
	return out, mapErr(err)
}

func (p *Postgres) UpdateWebhook(ctx context.Context, w WebhookSub) (out WebhookSub, err error) {
	err = p.inTenant(ctx, w.TenantID, func(tx pgx.Tx) error {
		out, err = scanWH(tx.QueryRow(ctx, `UPDATE integration_webhook_subscriptions SET name = $2, url = $3, events = $4, enabled = $5,
			secret_key_id = $6, secret_cipher = $7, secret_hint = $8, updated_at = now() WHERE id = $1 RETURNING `+whCols,
			w.ID, w.Name, w.URL, w.Events, w.Enabled, w.SecretKeyID, w.SecretCipher, w.SecretHint))
		return err
	})
	return out, mapErr(err)
}

func (p *Postgres) DeleteWebhook(ctx context.Context, tid, id string) error {
	return mapErr(p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `DELETE FROM integration_webhook_subscriptions WHERE id = $1`, id)
		if err == nil && ct.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	}))
}

func (p *Postgres) EnqueueDeliveries(ctx context.Context, tid string, ds []Delivery) (int, error) {
	n := 0
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		for _, d := range ds {
			ct, err := tx.Exec(ctx, `INSERT INTO integration_webhook_deliveries (tenant_id, subscription_id, event_id, event_type,
				status, payload) VALUES ($1, $2, $3, $4, 'pending', $5) ON CONFLICT (subscription_id, event_id) DO NOTHING`,
				tid, d.SubscriptionID, d.EventID, d.EventType, []byte(d.Payload))
			if err != nil {
				return err
			}
			n += int(ct.RowsAffected())
		}
		return nil
	})
	return n, mapErr(err)
}

func (p *Postgres) DueDeliveries(ctx context.Context, limit int) ([]Ref, error) {
	rows, err := p.pool.Query(ctx, `SELECT tenant_id::text, id FROM integrations_due_webhooks($1)`, limit)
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

func (p *Postgres) ClaimDelivery(ctx context.Context, tid string, id int64, lease time.Duration) (d Delivery, ok bool, err error) {
	err = p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		d, err = scanDL(tx.QueryRow(ctx, `UPDATE integration_webhook_deliveries SET status = 'sending', attempts = attempts + 1,
			next_attempt_at = now() + make_interval(secs => $2), updated_at = now()
			WHERE id = $1 AND status IN ('pending', 'sending') AND next_attempt_at <= now() RETURNING `+dlCols, id, lease.Seconds()))
		if errors.Is(err, ErrNotFound) {
			return nil
		}
		ok = err == nil
		return err
	})
	return d, ok, mapErr(err)
}

func (p *Postgres) FinishDelivery(ctx context.Context, tid string, id int64, status string, rs, lat *int, lastErr string, next time.Time) error {
	return mapErr(p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE integration_webhook_deliveries SET status = $2, response_status = $3, latency_ms = $4,
			last_error = nullif($5, ''), next_attempt_at = $6, updated_at = now(),
			delivered_at = CASE WHEN $2 = 'delivered' THEN now() ELSE delivered_at END WHERE id = $1`,
			id, status, rs, lat, truncateStr(lastErr, 300), next)
		return err
	}))
}

func (p *Postgres) ListDeliveries(ctx context.Context, tid, sub string, limit int) ([]Delivery, error) {
	var out []Delivery
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+dlCols+` FROM integration_webhook_deliveries WHERE subscription_id = $1
			ORDER BY created_at DESC, id DESC LIMIT $2`, sub, limit)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			d, err := scanDL(rows)
			if err != nil {
				return err
			}
			out = append(out, d)
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

func (p *Postgres) RedeliverDelivery(ctx context.Context, tid string, id int64) (d Delivery, err error) {
	err = p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		d, err = scanDL(tx.QueryRow(ctx, `UPDATE integration_webhook_deliveries SET status = 'pending', next_attempt_at = now(),
			attempts = 0, updated_at = now() WHERE id = $1 AND status IN ('delivered', 'failed') AND payload IS NOT NULL RETURNING `+dlCols, id))
		if errors.Is(err, ErrNotFound) {
			var n int
			if e2 := tx.QueryRow(ctx, `SELECT count(*) FROM integration_webhook_deliveries WHERE id = $1`, id).Scan(&n); e2 == nil && n > 0 {
				return ErrState
			}
		}
		return err
	})
	return d, mapErr(err)
}

func (p *Postgres) WebhookStats(ctx context.Context, tid string, since time.Time) (map[string]WebhookStats, error) {
	out := map[string]WebhookStats{}
	err := p.inTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT subscription_id::text,
			count(*) FILTER (WHERE status = 'delivered'), count(*) FILTER (WHERE status = 'failed'),
			count(*) FILTER (WHERE status IN ('pending', 'sending')),
			coalesce(avg(latency_ms) FILTER (WHERE status = 'delivered'), 0)::int,
			coalesce(percentile_disc(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE status = 'delivered'), 0)::int,
			max(delivered_at),
			(array_agg(response_status ORDER BY updated_at DESC) FILTER (WHERE response_status IS NOT NULL))[1]
			FROM integration_webhook_deliveries WHERE created_at >= $1 GROUP BY subscription_id`, since)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			var s WebhookStats
			var last *int32
			if err := rows.Scan(&id, &s.Delivered, &s.Failed, &s.Pending, &s.AvgLatencyMS, &s.P95LatencyMS, &s.LastDeliveredAt, &last); err != nil {
				return err
			}
			if last != nil {
				v := int(*last)
				s.LastStatus = &v
			}
			out[id] = s
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

func (p *Postgres) PurgeWebhooks(ctx context.Context, keep time.Duration) (int64, error) {
	var n int64
	err := p.pool.QueryRow(ctx, `SELECT integrations_purge_webhooks(make_interval(secs => $1))`, keep.Seconds()).Scan(&n)
	return n, err
}

// ---- Memory -----------------------------------------------------------------------------------

type memHooks struct {
	subs   map[string]*WebhookSub
	dels   map[int64]*Delivery
	nextID int64
}

func (m *Memory) hookStore() *memHooks {
	if m.hooks == nil {
		m.hooks = &memHooks{subs: map[string]*WebhookSub{}, dels: map[int64]*Delivery{}}
	}
	return m.hooks
}

func (m *Memory) ListWebhooks(_ context.Context, tid string) ([]WebhookSub, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []WebhookSub{}
	for _, w := range m.hookStore().subs {
		if w.TenantID == tid {
			c := *w
			c.Events = slices.Clone(w.Events)
			out = append(out, c)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].CreatedAt.Before(out[j].CreatedAt) || (out[i].CreatedAt.Equal(out[j].CreatedAt) && out[i].ID < out[j].ID)
	})
	return out, nil
}

func (m *Memory) GetWebhook(_ context.Context, tid, id string) (WebhookSub, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	w, ok := m.hookStore().subs[id]
	if !ok || w.TenantID != tid {
		return WebhookSub{}, ErrNotFound
	}
	return *w, nil
}

func (m *Memory) CreateWebhook(_ context.Context, w WebhookSub) (WebhookSub, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if w.ID == "" {
		w.ID = uuid4()
	}
	w.CreatedAt, w.UpdatedAt = m.now(), m.now()
	c := w
	m.hookStore().subs[w.ID] = &c
	return w, nil
}

func (m *Memory) UpdateWebhook(_ context.Context, w WebhookSub) (WebhookSub, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cur, ok := m.hookStore().subs[w.ID]
	if !ok || cur.TenantID != w.TenantID {
		return WebhookSub{}, ErrNotFound
	}
	w.CreatedAt, w.CreatedBy, w.UpdatedAt = cur.CreatedAt, cur.CreatedBy, m.now()
	c := w
	m.hookStore().subs[w.ID] = &c
	return w, nil
}

func (m *Memory) DeleteWebhook(_ context.Context, tid, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	w, ok := m.hookStore().subs[id]
	if !ok || w.TenantID != tid {
		return ErrNotFound
	}
	delete(m.hookStore().subs, id)
	for k, d := range m.hookStore().dels {
		if d.SubscriptionID == id {
			delete(m.hookStore().dels, k)
		}
	}
	return nil
}

func (m *Memory) EnqueueDeliveries(_ context.Context, tid string, ds []Delivery) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	h := m.hookStore()
	n := 0
outer:
	for _, d := range ds {
		for _, x := range h.dels {
			if x.SubscriptionID == d.SubscriptionID && x.EventID == d.EventID {
				continue outer
			}
		}
		h.nextID++
		d.ID, d.TenantID, d.Status, d.NextAttemptAt, d.CreatedAt, d.UpdatedAt = h.nextID, tid, DeliveryPending, m.now(), m.now(), m.now()
		c := d
		h.dels[d.ID] = &c
		n++
	}
	return n, nil
}

func (m *Memory) DueDeliveries(_ context.Context, limit int) ([]Ref, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var due []*Delivery
	for _, d := range m.hookStore().dels {
		if (d.Status == DeliveryPending || d.Status == DeliverySending) && !d.NextAttemptAt.After(m.now()) {
			due = append(due, d)
		}
	}
	sort.Slice(due, func(i, j int) bool { return due[i].ID < due[j].ID })
	out := []Ref{}
	for i, d := range due {
		if i >= limit {
			break
		}
		out = append(out, Ref{TenantID: d.TenantID, ID: strconv.FormatInt(d.ID, 10)})
	}
	return out, nil
}

func (m *Memory) ClaimDelivery(_ context.Context, tid string, id int64, lease time.Duration) (Delivery, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	d, ok := m.hookStore().dels[id]
	if !ok || d.TenantID != tid || (d.Status != DeliveryPending && d.Status != DeliverySending) || d.NextAttemptAt.After(m.now()) {
		return Delivery{}, false, nil
	}
	d.Status, d.Attempts, d.NextAttemptAt, d.UpdatedAt = DeliverySending, d.Attempts+1, m.now().Add(lease), m.now()
	return *d, true, nil
}

func (m *Memory) FinishDelivery(_ context.Context, tid string, id int64, status string, rs, lat *int, lastErr string, next time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	d, ok := m.hookStore().dels[id]
	if !ok || d.TenantID != tid {
		return ErrNotFound
	}
	d.Status, d.ResponseStatus, d.LatencyMS, d.LastError, d.NextAttemptAt, d.UpdatedAt = status, rs, lat, truncateStr(lastErr, 300), next, m.now()
	if status == DeliveryDelivered {
		t := m.now()
		d.DeliveredAt = &t
	}
	return nil
}

func (m *Memory) ListDeliveries(_ context.Context, tid, sub string, limit int) ([]Delivery, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []Delivery{}
	for _, d := range m.hookStore().dels {
		if d.TenantID == tid && d.SubscriptionID == sub {
			out = append(out, *d)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID > out[j].ID })
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *Memory) RedeliverDelivery(_ context.Context, tid string, id int64) (Delivery, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	d, ok := m.hookStore().dels[id]
	if !ok || d.TenantID != tid {
		return Delivery{}, ErrNotFound
	}
	if (d.Status != DeliveryDelivered && d.Status != DeliveryFailed) || len(d.Payload) == 0 {
		return Delivery{}, ErrState
	}
	d.Status, d.NextAttemptAt, d.Attempts, d.UpdatedAt = DeliveryPending, m.now(), 0, m.now()
	return *d, nil
}

func (m *Memory) WebhookStats(_ context.Context, tid string, since time.Time) (map[string]WebhookStats, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := map[string]WebhookStats{}
	lats := map[string][]int{}
	lastAt := map[string]time.Time{}
	for _, d := range m.hookStore().dels {
		if d.TenantID != tid || d.CreatedAt.Before(since) {
			continue
		}
		s := out[d.SubscriptionID]
		switch d.Status {
		case DeliveryDelivered:
			s.Delivered++
			if d.LatencyMS != nil {
				lats[d.SubscriptionID] = append(lats[d.SubscriptionID], *d.LatencyMS)
			}
			if d.DeliveredAt != nil && (s.LastDeliveredAt == nil || d.DeliveredAt.After(*s.LastDeliveredAt)) {
				t := *d.DeliveredAt
				s.LastDeliveredAt = &t
			}
		case DeliveryFailed:
			s.Failed++
		default:
			s.Pending++
		}
		if d.ResponseStatus != nil && d.UpdatedAt.After(lastAt[d.SubscriptionID]) {
			v := *d.ResponseStatus
			s.LastStatus, lastAt[d.SubscriptionID] = &v, d.UpdatedAt
		}
		out[d.SubscriptionID] = s
	}
	for id, l := range lats {
		s := out[id]
		sort.Ints(l)
		sum := 0
		for _, x := range l {
			sum += x
		}
		s.AvgLatencyMS = sum / len(l)
		s.P95LatencyMS = l[min(len(l)-1, (len(l)*95+99)/100-1)]
		out[id] = s
	}
	return out, nil
}

func (m *Memory) PurgeWebhooks(_ context.Context, keep time.Duration) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var n int64
	for id, d := range m.hookStore().dels {
		if (d.Status == DeliveryDelivered || d.Status == DeliveryFailed) && m.now().Sub(d.UpdatedAt) > max(keep, 24*time.Hour) {
			delete(m.hookStore().dels, id)
			n++
		}
	}
	return n, nil
}
