package licence

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
)

// Manager keeps the appliance's licence in ops_licences (093) and works out its status.
type Manager struct {
	DB          *store.DB
	Keys        Keyring
	ApplianceID string
	Now         func() time.Time

	mu     sync.Mutex
	cached *Status
	at     time.Time
}

func (m *Manager) now() time.Time {
	if m.Now != nil {
		return m.Now()
	}
	return time.Now()
}

// ApplianceIDFrom derives a stable id from the host's machine id file ("" when unreadable).
func ApplianceIDFrom(path string) string {
	b, err := os.ReadFile(path)
	id := strings.TrimSpace(string(b))
	if err != nil || len(id) < 8 {
		return ""
	}
	sum := sha256.Sum256([]byte("zenconnect-appliance:" + id))
	return "zc-" + hex.EncodeToString(sum[:8])
}

var site = store.Scope{Site: true}

// Installed is a licence row.
type Installed struct {
	ID          string     `json:"id"`
	LicenceID   string     `json:"licence_id"`
	Customer    string     `json:"customer"`
	KeyID       string     `json:"key_id"`
	NotBefore   time.Time  `json:"not_before"`
	ExpiresAt   time.Time  `json:"expires_at"`
	ApplianceID string     `json:"appliance_id,omitempty"`
	InstalledAt time.Time  `json:"installed_at"`
	InstalledBy string     `json:"installed_by,omitempty"`
	RemovedAt   *time.Time `json:"removed_at,omitempty"`
	file        *File
	rowID       string
}

// Install verifies and stores a licence file; it becomes the active licence.
func (m *Manager) Install(ctx context.Context, raw []byte, actor string) (*Installed, error) {
	f, err := Parse(raw, m.Keys)
	if err != nil {
		return nil, err
	}
	if f.Licence.ApplianceID != "" && m.ApplianceID != "" && f.Licence.ApplianceID != m.ApplianceID {
		return nil, errors.New("this licence was issued for another appliance (" + f.Licence.ApplianceID + "); this one is " + m.ApplianceID)
	}
	doc, _ := json.Marshal(f)
	lim, _ := json.Marshal(f.Licence.Limits)
	feats := f.Licence.Features
	if feats == nil {
		feats = []string{}
	}
	var in Installed
	err = m.DB.Tx(ctx, site, func(tx pgx.Tx) error {
		var by any
		if store.IsUUID(actor) {
			by = actor
		}
		var app any
		if f.Licence.ApplianceID != "" {
			app = f.Licence.ApplianceID
		}
		return tx.QueryRow(ctx, `INSERT INTO ops_licences (licence_id, customer, key_id, not_before, expires_at, appliance_id, limits, features, document, installed_by)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id::text, installed_at`,
			f.Licence.ID, f.Licence.Customer, f.KeyID, f.Licence.NotBefore, f.Licence.ExpiresAt, app, lim, feats, doc, by).Scan(&in.ID, &in.InstalledAt)
	})
	if err != nil {
		return nil, err
	}
	m.invalidate()
	in.LicenceID, in.Customer, in.KeyID, in.NotBefore, in.ExpiresAt, in.ApplianceID = f.Licence.ID, f.Licence.Customer, f.KeyID, f.Licence.NotBefore, f.Licence.ExpiresAt, f.Licence.ApplianceID
	return &in, nil
}

// Remove marks a licence removed (the appliance falls back to the previous one, or none).
func (m *Manager) Remove(ctx context.Context, id, actor string) (bool, error) {
	if !store.IsUUID(id) {
		return false, nil
	}
	ok := false
	err := m.DB.Tx(ctx, site, func(tx pgx.Tx) error {
		var by any
		if store.IsUUID(actor) {
			by = actor
		}
		ct, err := tx.Exec(ctx, "UPDATE ops_licences SET removed_at = now(), removed_by = $2 WHERE id = $1 AND removed_at IS NULL", id, by)
		ok = err == nil && ct.RowsAffected() == 1
		return err
	})
	m.invalidate()
	return ok, err
}

// History lists installed licences, newest first.
func (m *Manager) History(ctx context.Context) ([]Installed, error) {
	var out []Installed
	err := m.DB.Tx(ctx, site, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id::text, licence_id, customer, key_id, not_before, expires_at, coalesce(appliance_id, ''), installed_at,
			coalesce(installed_by::text, ''), removed_at FROM ops_licences ORDER BY installed_at DESC LIMIT 50`)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Installed, error) {
			var x Installed
			err := r.Scan(&x.ID, &x.LicenceID, &x.Customer, &x.KeyID, &x.NotBefore, &x.ExpiresAt, &x.ApplianceID, &x.InstalledAt, &x.InstalledBy, &x.RemovedAt)
			return x, err
		})
		return err
	})
	return out, err
}

func (m *Manager) invalidate() {
	m.mu.Lock()
	m.cached = nil
	m.mu.Unlock()
}

// active returns the newest licence that is not removed and still verifies with today's keys.
func (m *Manager) active(ctx context.Context, tx pgx.Tx) (*File, string, error) {
	rows, err := tx.Query(ctx, "SELECT id::text, document FROM ops_licences WHERE removed_at IS NULL ORDER BY installed_at DESC LIMIT 10")
	if err != nil {
		return nil, "", err
	}
	type row struct {
		id  string
		doc []byte
	}
	rs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var x row
		err := r.Scan(&x.id, &x.doc)
		return x, err
	})
	if err != nil {
		return nil, "", err
	}
	for _, r := range rs {
		if f, err := Parse(r.doc, m.Keys); err == nil {
			return f, r.id, nil
		}
	}
	return nil, "", nil
}

// Status evaluates the licence against today's usage, keeps ops_licence_breaches up to date, and caches
// the answer for 30 seconds.
func (m *Manager) Status(ctx context.Context) (Status, error) {
	m.mu.Lock()
	if m.cached != nil && m.now().Sub(m.at) < 30*time.Second {
		s := *m.cached
		m.mu.Unlock()
		return s, nil
	}
	m.mu.Unlock()
	var st Status
	err := m.DB.Tx(ctx, site, func(tx pgx.Tx) error {
		f, rowID, err := m.active(ctx, tx)
		if err != nil {
			return err
		}
		usage := map[string]int{}
		var a, ai, ch int
		if err := tx.QueryRow(ctx, "SELECT agents, ai_agents, channels FROM ops_licence_usage()").Scan(&a, &ai, &ch); err != nil {
			return err
		}
		usage["agents"], usage["ai_agents"], usage["channels"] = a, ai, ch
		var lid any
		if rowID != "" {
			lid = rowID
		}
		known := map[string]time.Time{}
		rows, err := tx.Query(ctx, `SELECT resource, first_seen_at FROM ops_licence_breaches
			WHERE cleared_at IS NULL AND licence_id IS NOT DISTINCT FROM $1::uuid`, lid)
		if err != nil {
			return err
		}
		for rows.Next() {
			var r string
			var t time.Time
			if err := rows.Scan(&r, &t); err != nil {
				return err
			}
			known[r] = t
		}
		rows.Close()
		now := m.now()
		var breaches []Breach
		st, breaches = Evaluate(f, usage, m.ApplianceID, known, now)
		open := map[string]bool{}
		for _, b := range breaches {
			open[b.Resource] = true
			if _, ok := known[b.Resource]; ok {
				if _, err := tx.Exec(ctx, `UPDATE ops_licence_breaches SET last_seen_at = $3, used_value = $4, limit_value = $5
					WHERE cleared_at IS NULL AND licence_id IS NOT DISTINCT FROM $1::uuid AND resource = $2`, lid, b.Resource, now, b.Used, b.Limit); err != nil {
					return err
				}
				continue
			}
			if _, err := tx.Exec(ctx, `INSERT INTO ops_licence_breaches (licence_id, resource, first_seen_at, last_seen_at, limit_value, used_value)
				VALUES ($1, $2, $3, $3, $4, $5) ON CONFLICT DO NOTHING`, lid, b.Resource, now, b.Limit, b.Used); err != nil {
				return err
			}
		}
		for r := range known {
			if !open[r] {
				if _, err := tx.Exec(ctx, `UPDATE ops_licence_breaches SET cleared_at = $3
					WHERE cleared_at IS NULL AND licence_id IS NOT DISTINCT FROM $1::uuid AND resource = $2`, lid, r, now); err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil {
		return Status{}, err
	}
	m.mu.Lock()
	m.cached, m.at = &st, m.now()
	m.mu.Unlock()
	return st, nil
}
