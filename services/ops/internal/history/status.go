package history

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/ops/internal/probe"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
)

// Component is a part of the product as people know it. The public page names these, never services.
type Component struct {
	ID string
	// Needs: without any of these the component does not work. Uses: without them parts of it do not.
	Needs, Uses []string
}

// Components in the order they are shown. Their names, in both languages, are in the console.
var Components = []Component{
	{"calls", []string{"postgres", "kamailio", "freeswitch", "rtpengine", "pbx-control"}, []string{"nats", "pbx-provisioner", "turn"}},
	{"queues", []string{"postgres", "nats", "acd"}, []string{"ivr-studio", "dialer"}},
	{"console", []string{"postgres", "valkey", "web-admin"}, []string{"integrations"}},
	{"messages", []string{"postgres", "nats", "collab"}, []string{"channels"}},
	{"meetings", []string{"postgres", "livekit"}, nil},
	{"assistants", []string{"postgres", "nats", "ai-gateway", "voice-agent"}, []string{"conv-intel", "media-gateway"}},
	{"reports", []string{"postgres", "reporting", "recordings"}, []string{"conv-intel"}},
}

// State is the component's state; Unknown when something it needs could not be checked, or is not installed.
func (c Component) State(s *probe.Snapshot) string {
	states := map[string]string{"postgres": up(s.Postgres.Up), "nats": up(s.NATS.Up)}
	for _, x := range s.Services {
		if x.Optional && !x.SeenUp && x.State == probe.Down {
			continue
		}
		states[x.Name] = x.State
	}
	for _, n := range c.Needs {
		if _, ok := states[n]; !ok {
			return probe.Unknown // not installed, whatever happens to the rest
		}
	}
	out := probe.Up
	for _, n := range c.Needs {
		switch st := states[n]; st {
		case probe.Down:
			return probe.Down
		case probe.Degraded:
			if out == probe.Up {
				out = st
			}
		case probe.Up:
		default:
			out = probe.Unknown
		}
	}
	if out == probe.Up {
		for _, n := range c.Uses {
			if st := states[n]; st == probe.Down || st == probe.Degraded {
				return probe.Degraded
			}
		}
	}
	return out
}

func up(ok bool) string {
	if ok {
		return probe.Up
	}
	return probe.Down
}

// Days of history on the public page.
const Days = 90

// settle: a state counts for the public page once it has held this long, so a service that is replaced or
// restarted does not show as an outage.
const settle = 45 * time.Second

// staleAfter: without a check for this long the page says that it does not know.
const staleAfter = 2 * time.Minute

// Settings of the public page.
type Settings struct {
	Enabled   bool      `json:"enabled"`
	NameEN    string    `json:"name_en"`
	NameAR    string    `json:"name_ar"`
	UpdatedAt time.Time `json:"updated_at"`
}

// Notice is what an administrator wrote.
type Notice struct {
	ID       string     `json:"id"`
	Kind     string     `json:"kind"` // maintenance, incident, info
	TitleEN  string     `json:"title_en"`
	TitleAR  string     `json:"title_ar"`
	BodyEN   string     `json:"body_en"`
	BodyAR   string     `json:"body_ar"`
	StartsAt time.Time  `json:"starts_at"`
	EndsAt   *time.Time `json:"ends_at"`
}

// PublicComponent is a component on the public page. Days: the share of each day it worked in percent, oldest
// first, today last; null when nothing was measured.
type PublicComponent struct {
	ID     string     `json:"id"`
	State  string     `json:"state"`
	Uptime *float64   `json:"uptime_pct"`
	Days   []*float64 `json:"days"`
}

// Public is everything the public page gets. It has no service names, versions, figures or companies.
type Public struct {
	NameEN     string            `json:"name_en"`
	NameAR     string            `json:"name_ar"`
	At         *time.Time        `json:"checked_at"`
	State      string            `json:"state"` // up, degraded, down, unknown
	Components []PublicComponent `json:"components"`
	Notices    []Notice          `json:"notices"`
}

// Status makes the public page's content.
type Status struct {
	DB *store.DB

	mu       sync.Mutex
	at       time.Time
	shown    map[string]string    // the state that counts
	next     map[string]string    // a state that has not held long enough
	since    map[string]time.Time // of next
	settings *Settings            // last read, for when the database is away
	notices  []Notice
	days     map[string][]*float64
	uptime   map[string]*float64
	read     time.Time
}

// Observe takes a snapshot.
func (p *Status) Observe(s *probe.Snapshot) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.shown == nil {
		p.shown, p.next, p.since = map[string]string{}, map[string]string{}, map[string]time.Time{}
	}
	// After a gap the old state says nothing.
	fresh := s.At.Sub(p.at) > staleAfter
	p.at = s.At
	for _, c := range Components {
		st := c.State(s)
		if st == p.shown[c.ID] || fresh {
			p.shown[c.ID] = st
			delete(p.next, c.ID)
			continue
		}
		if p.next[c.ID] == "" {
			p.since[c.ID] = s.At
		}
		p.next[c.ID] = st
		if s.At.Sub(p.since[c.ID]) >= settle {
			p.shown[c.ID] = st
			delete(p.next, c.ID)
		}
	}
}

// ErrOff: the page is not turned on.
var ErrOff = errors.New("the status page is off")

// Changed makes the next Public read the settings and the notices again.
func (p *Status) Changed() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.read = time.Time{}
}

// Public returns the page's content, or ErrOff.
func (p *Status) Public(ctx context.Context, now time.Time) (Public, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if now.Sub(p.read) >= 30*time.Second {
		// When the database is down the page must still say so: with what was read last.
		if err := p.load(ctx, now); err != nil && p.settings == nil {
			return Public{}, err
		}
		p.read = now
	}
	if !p.settings.Enabled {
		return Public{}, ErrOff
	}
	out := Public{NameEN: p.settings.NameEN, NameAR: p.settings.NameAR, State: probe.Unknown, Components: []PublicComponent{}, Notices: p.notices}
	known := !p.at.IsZero() && now.Sub(p.at) <= staleAfter
	if known {
		at := p.at
		out.At, out.State = &at, probe.Up
	}
	for _, c := range Components {
		st := p.shown[c.ID]
		if !known || st == "" {
			st = probe.Unknown
		}
		if st == probe.Unknown && known && p.uptime[c.ID] == nil {
			continue // not installed here
		}
		if known && rank(st) > rank(out.State) {
			out.State = st
		}
		days := p.days[c.ID]
		if days == nil {
			days = make([]*float64, Days)
		}
		out.Components = append(out.Components, PublicComponent{c.ID, st, p.uptime[c.ID], days})
	}
	return out, nil
}

func rank(st string) int {
	switch st {
	case probe.Down:
		return 3
	case probe.Degraded:
		return 2
	case probe.Unknown:
		return 1
	}
	return 0
}

func (p *Status) load(ctx context.Context, now time.Time) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	set, err := ReadSettings(ctx, p.DB)
	if err != nil {
		return err
	}
	notices, err := Notices(ctx, p.DB, now.Add(-14*24*time.Hour), now.Add(30*24*time.Hour))
	if err != nil {
		return err
	}
	days, uptime := p.days, p.uptime
	if set.Enabled {
		if days, uptime, err = daily(ctx, p.DB, now.UTC()); err != nil {
			return err
		}
	}
	p.settings, p.notices, p.days, p.uptime = &set, notices, days, uptime
	return nil
}

// daily is the share of each of the last days (UTC) every component worked: from the hours, and for the hour
// that is not over from the minutes.
func daily(ctx context.Context, db *store.DB, now time.Time) (map[string][]*float64, map[string]*float64, error) {
	first := now.Truncate(24*time.Hour).AddDate(0, 0, 1-Days)
	rows, err := read(ctx, db, time.Hour, first)
	if err != nil {
		return nil, nil, err
	}
	from := now.Truncate(24 * time.Hour)
	if n := len(rows); n > 0 {
		from = rows[n-1].at.Add(time.Hour)
	}
	minutes, err := read(ctx, db, time.Minute, from)
	if err != nil {
		return nil, nil, err
	}
	rows = append(rows, minutes...)
	days, uptime := map[string][]*float64{}, map[string]*float64{}
	byDay := merge(rows, 24*time.Hour)
	for _, c := range Components {
		k := upPrefix + c.ID
		list := make([]*float64, Days)
		for _, m := range byDay {
			i := int(m.at.Sub(first) / (24 * time.Hour))
			if v, ok := m.data[k]; ok && i >= 0 && i < Days {
				list[i] = &v[0]
			}
		}
		days[c.ID] = list
	}
	for _, c := range Components {
		sum, n := 0.0, 0
		for _, m := range rows {
			if v, ok := m.data[upPrefix+c.ID]; ok {
				sum, n = sum+v[0]*float64(m.n), n+m.n
			}
		}
		if n > 0 {
			v := round(sum / float64(n))
			uptime[c.ID] = &v
		}
	}
	return days, uptime, nil
}

// ReadSettings returns the page's settings.
func ReadSettings(ctx context.Context, db *store.DB) (Settings, error) {
	var s Settings
	err := db.Tx(ctx, store.Scope{Site: true}, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, "SELECT enabled, name_en, name_ar, updated_at FROM ops_status_page").Scan(&s.Enabled, &s.NameEN, &s.NameAR, &s.UpdatedAt)
	})
	return s, err
}

// SaveSettings changes them.
func SaveSettings(ctx context.Context, db *store.DB, s Settings, actor string) error {
	return db.Tx(ctx, store.Scope{Site: true, Actor: actor}, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, "UPDATE ops_status_page SET enabled = $1, name_en = $2, name_ar = $3, updated_by = nullif($4, '')::uuid, updated_at = now()", s.Enabled, s.NameEN, s.NameAR, actor)
		return err
	})
}

// Notices that are open or ended after from, and start before to; newest first.
func Notices(ctx context.Context, db *store.DB, from, to time.Time) ([]Notice, error) {
	var out []Notice
	err := db.Tx(ctx, store.Scope{Site: true}, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id::text, kind, title_en, title_ar, body_en, body_ar, starts_at, ends_at FROM ops_status_notices
			WHERE (ends_at IS NULL OR ends_at >= $1) AND starts_at <= $2 ORDER BY starts_at DESC LIMIT 50`, from, to)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Notice, error) {
			var n Notice
			err := r.Scan(&n.ID, &n.Kind, &n.TitleEN, &n.TitleAR, &n.BodyEN, &n.BodyAR, &n.StartsAt, &n.EndsAt)
			return n, err
		})
		return err
	})
	if out == nil {
		out = []Notice{}
	}
	return out, err
}

// SaveNotice adds a notice, or changes the one with its id. It reports false when there is none with that id.
func SaveNotice(ctx context.Context, db *store.DB, n *Notice, actor string) (bool, error) {
	found := true
	err := db.Tx(ctx, store.Scope{Site: true, Actor: actor}, func(tx pgx.Tx) error {
		if n.ID == "" {
			return tx.QueryRow(ctx, `INSERT INTO ops_status_notices (kind, title_en, title_ar, body_en, body_ar, starts_at, ends_at, created_by)
				VALUES ($1, $2, $3, $4, $5, $6, $7, nullif($8, '')::uuid) RETURNING id::text`,
				n.Kind, n.TitleEN, n.TitleAR, n.BodyEN, n.BodyAR, n.StartsAt, n.EndsAt, actor).Scan(&n.ID)
		}
		t, err := tx.Exec(ctx, `UPDATE ops_status_notices SET kind = $2, title_en = $3, title_ar = $4, body_en = $5, body_ar = $6, starts_at = $7, ends_at = $8, updated_at = now() WHERE id = $1`,
			n.ID, n.Kind, n.TitleEN, n.TitleAR, n.BodyEN, n.BodyAR, n.StartsAt, n.EndsAt)
		found = t.RowsAffected() > 0
		return err
	})
	return found, err
}

// DeleteNotice removes one; false when there is none with that id.
func DeleteNotice(ctx context.Context, db *store.DB, id, actor string) (bool, error) {
	var found bool
	err := db.Tx(ctx, store.Scope{Site: true, Actor: actor}, func(tx pgx.Tx) error {
		t, err := tx.Exec(ctx, "DELETE FROM ops_status_notices WHERE id = $1", id)
		found = t.RowsAffected() > 0
		return err
	})
	return found, err
}
