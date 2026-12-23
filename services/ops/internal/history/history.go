// Package history keeps the appliance's own figures over time (ops_metrics, migration 170) for the
// Capacity page, and works out what the public status page says (ADR 0170).
package history

import (
	"context"
	"encoding/json"
	"math"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/ops/internal/probe"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
)

// The figures kept besides the state of each component ("up." + its id: 100 while it works, 0 while it does not).
const (
	Legs     = "call_legs"
	Waiting  = "queue_waiting"
	Ports    = "audio_ports_pct"
	CPU      = "cpu_pct"
	Memory   = "memory_pct"
	Disk     = "disk_pct"
	DBConns  = "db_connections_pct"
	Sessions = "session_store_pct"
	upPrefix = "up."
)

// Steps, and how long each is kept.
var keep = []struct {
	step, from time.Duration
	keep       time.Duration
}{
	{time.Minute, 0, 48 * time.Hour},
	{10 * time.Minute, time.Minute, 15 * 24 * time.Hour},
	{time.Hour, 10 * time.Minute, 400 * 24 * time.Hour},
}

// Point is a figure over one step: its average and its highest value.
type Point [2]float64

type row struct {
	at   time.Time
	n    int
	data map[string]Point
}

// Figures takes what is kept out of a snapshot. What could not be read is left out, not zero.
func Figures(s *probe.Snapshot) map[string]float64 {
	f := map[string]float64{}
	if l := s.Load; l != nil {
		f[CPU], f[Memory] = l.CPUPct, l.MemPct()
		if l.PortsTotal > 0 {
			f[Legs], f[Ports] = float64(l.Legs), l.PortsPct()
		}
	}
	for _, d := range s.Disks {
		f[Disk] = max(f[Disk], 100-d.FreePct())
	}
	if p := s.Postgres; p.Up && p.MaxConnections > 0 {
		f[DBConns] = float64(p.Connections) * 100 / float64(p.MaxConnections)
	}
	if v := s.Valkey; v.MaxBytes > 0 {
		f[Sessions] = float64(v.UsedBytes) * 100 / float64(v.MaxBytes)
	}
	waiting := 0
	for _, q := range s.Queues {
		if s.At.Sub(q.At) <= 5*time.Minute {
			waiting += q.Waiting
		}
	}
	f[Waiting] = float64(waiting)
	for _, c := range Components {
		switch c.State(s) {
		case probe.Up, probe.Degraded:
			f[upPrefix+c.ID] = 100
		case probe.Down:
			f[upPrefix+c.ID] = 0
		}
	}
	return f
}

// Recorder writes one row a minute and makes the longer steps from them.
type Recorder struct {
	DB *store.DB

	mu      sync.Mutex
	at      time.Time
	n       int
	sum     map[string]float64
	count   map[string]int
	top     map[string]float64
	waiting []row // minutes not written yet: the database did not answer
	rolled  time.Time
}

// maxWaiting minutes are kept in memory while the database is away.
const maxWaiting = 24 * 60

// Add counts one snapshot in; when a minute is over it is written.
func (r *Recorder) Add(ctx context.Context, s *probe.Snapshot) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	at := s.At.UTC().Truncate(time.Minute)
	if r.n > 0 && !at.Equal(r.at) {
		m := row{at: r.at, n: r.n, data: map[string]Point{}}
		for k, v := range r.sum {
			m.data[k] = Point{round(v / float64(r.count[k])), round(r.top[k])}
		}
		if r.waiting = append(r.waiting, m); len(r.waiting) > maxWaiting {
			r.waiting = r.waiting[1:]
		}
		r.n = 0
	}
	if r.n == 0 {
		r.at, r.sum, r.count, r.top = at, map[string]float64{}, map[string]int{}, map[string]float64{}
	}
	r.n++
	for k, v := range Figures(s) {
		if r.count[k]++; r.count[k] == 1 || v > r.top[k] {
			r.top[k] = v
		}
		r.sum[k] += v
	}
	if len(r.waiting) == 0 || !s.Postgres.Up {
		return nil
	}
	return r.write(ctx, s.At.UTC())
}

func round(v float64) float64 { return math.Round(v*100) / 100 }

func (r *Recorder) write(ctx context.Context, now time.Time) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	roll := now.Sub(r.rolled) >= 10*time.Minute || now.Truncate(10*time.Minute).After(r.rolled)
	err := r.DB.Tx(ctx, store.Scope{Site: true}, func(tx pgx.Tx) error {
		for _, m := range r.waiting {
			if err := put(ctx, tx, time.Minute, m); err != nil {
				return err
			}
		}
		if !roll {
			return nil
		}
		for _, k := range keep {
			if k.from > 0 {
				if err := rollUp(ctx, tx, k.from, k.step, now); err != nil {
					return err
				}
			}
			if _, err := tx.Exec(ctx, "DELETE FROM ops_metrics WHERE step = $1 AND at < $2", int(k.step.Seconds()), now.Add(-k.keep)); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	r.waiting = nil
	if roll {
		r.rolled = now
	}
	return nil
}

// put writes one step. A step that exists is kept as it is: after a restart within a minute the longer part counts.
func put(ctx context.Context, tx pgx.Tx, step time.Duration, m row) error {
	b, err := json.Marshal(m.data)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO ops_metrics (step, at, n, data) VALUES ($1, $2, $3, $4)
		ON CONFLICT (step, at) DO UPDATE SET n = excluded.n, data = excluded.data WHERE excluded.n > ops_metrics.n`,
		int(step.Seconds()), m.at, m.n, b)
	return err
}

// rollUp makes every finished step that is missing out of the shorter ones.
func rollUp(ctx context.Context, tx pgx.Tx, from, to time.Duration, now time.Time) error {
	rows, err := tx.Query(ctx, `SELECT m.at, m.n, m.data FROM ops_metrics m
		WHERE m.step = $1 AND m.at < $3 AND m.at >= $3 - interval '15 days'
		  AND NOT EXISTS (SELECT 1 FROM ops_metrics x WHERE x.step = $2
		    AND x.at = to_timestamp(floor(extract(epoch FROM m.at) / $2) * $2))
		ORDER BY m.at`, int(from.Seconds()), int(to.Seconds()), now.Truncate(to))
	if err != nil {
		return err
	}
	parts, err := pgx.CollectRows(rows, scanRow)
	if err != nil {
		return err
	}
	for _, m := range merge(parts, to) {
		if err := put(ctx, tx, to, m); err != nil {
			return err
		}
	}
	return nil
}

func scanRow(c pgx.CollectableRow) (row, error) {
	var m row
	err := c.Scan(&m.at, &m.n, &m.data)
	return m, err
}

// merge joins rows (in order of time) into steps of the given length.
func merge(rows []row, step time.Duration) []row {
	var out []row
	weight := map[string]int{}
	for _, m := range rows {
		at := m.at.UTC().Truncate(step)
		if len(out) == 0 || !out[len(out)-1].at.Equal(at) {
			out = append(out, row{at: at, data: map[string]Point{}})
			clear(weight)
		}
		o := &out[len(out)-1]
		o.n += m.n
		for k, p := range m.data {
			old, w := o.data[k], weight[k]
			avg := (old[0]*float64(w) + p[0]*float64(m.n)) / float64(w+m.n)
			if w > 0 {
				p[1] = max(p[1], old[1])
			}
			o.data[k], weight[k] = Point{avg, p[1]}, w+m.n
		}
	}
	for _, m := range out {
		for k, p := range m.data {
			m.data[k] = Point{round(p[0]), round(p[1])}
		}
	}
	return out
}

// Range is a span the Capacity page can show.
type Range struct {
	Span, Step, Show time.Duration
}

// Ranges by name. Show is the length of one point (a multiple of Step, which is how it is kept).
var Ranges = map[string]Range{
	"1h":  {time.Hour, time.Minute, time.Minute},
	"24h": {24 * time.Hour, time.Minute, 10 * time.Minute},
	"7d":  {7 * 24 * time.Hour, 10 * time.Minute, time.Hour},
	"30d": {30 * 24 * time.Hour, time.Hour, 6 * time.Hour},
	"1y":  {365 * 24 * time.Hour, time.Hour, 3 * 24 * time.Hour},
}

// Series is a span of figures. A point without data is null: nothing was measured then.
type Series struct {
	Step int                   `json:"step_seconds"`
	At   []time.Time           `json:"at"`
	Avg  map[string][]*float64 `json:"avg"`
	Max  map[string][]*float64 `json:"max"`
}

// Read returns the figures of a range up to now.
func Read(ctx context.Context, db *store.DB, g Range, now time.Time) (Series, error) {
	now = now.UTC()
	first := now.Add(-g.Span).Truncate(g.Show).Add(g.Show)
	rows, err := read(ctx, db, g.Step, first)
	if err != nil {
		return Series{}, err
	}
	out := Series{Step: int(g.Show.Seconds()), At: []time.Time{}, Avg: map[string][]*float64{}, Max: map[string][]*float64{}}
	index := map[time.Time]int{}
	for t := first; !t.After(now); t = t.Add(g.Show) {
		index[t] = len(out.At)
		out.At = append(out.At, t)
	}
	for _, m := range merge(rows, g.Show) {
		i, ok := index[m.at]
		if !ok {
			continue
		}
		for k, p := range m.data {
			if out.Avg[k] == nil {
				out.Avg[k], out.Max[k] = make([]*float64, len(out.At)), make([]*float64, len(out.At))
			}
			out.Avg[k][i], out.Max[k][i] = &p[0], &p[1]
		}
	}
	return out, nil
}

func read(ctx context.Context, db *store.DB, step time.Duration, from time.Time) ([]row, error) {
	var out []row
	err := db.Tx(ctx, store.Scope{Site: true}, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, "SELECT at, n, data FROM ops_metrics WHERE step = $1 AND at >= $2 ORDER BY at", int(step.Seconds()), from)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, scanRow)
		return err
	})
	return out, err
}
