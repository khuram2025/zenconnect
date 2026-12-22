package history

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/ops/internal/probe"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
	"github.com/khuram2025/zenconnect/services/ops/internal/testpg"
)

var t0 = time.Date(2026, 12, 20, 8, 0, 0, 0, time.UTC)

func snap(at time.Time, calls int, down ...string) *probe.Snapshot {
	s := &probe.Snapshot{At: at, Postgres: probe.Postgres{Up: true, Connections: 50, MaxConnections: 200}, NATS: probe.NATS{Up: true},
		Load: &probe.Load{CPUPct: 10, MemTotal: 100, MemFree: 50, Calls: calls, PortsUsed: 4 * calls, PortsTotal: 1000}}
	state := map[string]string{}
	for _, n := range down {
		state[n] = probe.Down
	}
	for _, n := range []string{"kamailio", "freeswitch", "rtpengine", "pbx-control", "acd", "valkey", "web-admin", "collab"} {
		st := state[n]
		if st == "" {
			st = probe.Up
		}
		s.Services = append(s.Services, probe.ServiceStatus{Name: n, State: st})
	}
	if state["postgres"] != "" {
		s.Postgres = probe.Postgres{}
	}
	return s
}

func TestComponents(t *testing.T) {
	get := func(id string, s *probe.Snapshot) string {
		for _, c := range Components {
			if c.ID == id {
				return c.State(s)
			}
		}
		return "?"
	}
	for _, c := range []struct {
		id, down, want string
	}{
		{"calls", "", probe.Up}, {"calls", "kamailio", probe.Down}, {"calls", "acd", probe.Up}, {"calls", "postgres", probe.Down},
		{"queues", "acd", probe.Down}, {"console", "valkey", probe.Down}, {"meetings", "", probe.Unknown}, // not installed
	} {
		if got := get(c.id, snap(t0, 0, c.down)); got != c.want {
			t.Errorf("%s without %q: %s, want %s", c.id, c.down, got, c.want)
		}
	}
	s := snap(t0, 0)
	s.NATS.Up = false
	if got := get("calls", s); got != probe.Degraded {
		t.Errorf("calls without the event bus: %s", got)
	}
}

func TestMerge(t *testing.T) {
	out := merge([]row{
		{at: t0, n: 4, data: map[string]Point{"calls": {10, 12}}},
		{at: t0.Add(time.Minute), n: 1, data: map[string]Point{"calls": {20, 20}, "cpu_pct": {5, 6}}},
		{at: t0.Add(10 * time.Minute), n: 4, data: map[string]Point{"calls": {1, 1}}},
	}, 10*time.Minute)
	if len(out) != 2 || out[0].data["calls"] != (Point{12, 20}) || out[0].data["cpu_pct"] != (Point{5, 6}) || out[0].n != 5 || out[1].data["calls"] != (Point{1, 1}) {
		t.Errorf("%+v", out)
	}
}

func TestHistoryAndPublicPage(t *testing.T) {
	ctx := context.Background()
	pg := testpg.Start(t)
	db, err := store.Open(ctx, pg.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	r, p := &Recorder{DB: db}, &Status{DB: db}

	// Three hours, a check every 15 seconds. The phone system is down for 18 minutes, the database for 5.
	end := t0.Add(3 * time.Hour)
	for at := t0; !at.After(end); at = at.Add(15 * time.Second) {
		m := at.Sub(t0)
		s := snap(at, 10)
		switch {
		case m >= 60*time.Minute && m < 78*time.Minute:
			s = snap(at, 0, "freeswitch")
		case m >= 90*time.Minute && m < 95*time.Minute:
			s = snap(at, 10, "postgres")
		case m == 30*time.Minute:
			s = snap(at, 90)
		}
		if err := r.Add(ctx, s); err != nil {
			t.Fatal(err)
		}
		p.Observe(s)
	}
	count := map[int]int{}
	db.Tx(ctx, store.Scope{Site: true}, func(tx pgx.Tx) error {
		rows, _ := tx.Query(ctx, "SELECT step, count(*)::int FROM ops_metrics GROUP BY step")
		var step, n int
		_, err := pgx.ForEachRow(rows, []any{&step, &n}, func() error { count[step] = n; return nil })
		return err
	})
	if count[60] != 180 || count[600] != 18 || count[3600] != 3 {
		t.Errorf("rows by step: %v", count)
	}
	// Nobody sees them without the site's scope.
	var n int
	db.Tx(ctx, store.Scope{Tenant: "11111111-1111-1111-1111-111111111111"}, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, "SELECT (SELECT count(*) FROM ops_metrics) + (SELECT count(*) FROM ops_status_page)").Scan(&n)
	})
	if n != 0 {
		t.Errorf("a company sees %d rows of the site", n)
	}

	h, err := Read(ctx, db, Ranges["24h"], end)
	if err != nil {
		t.Fatal(err)
	}
	if len(h.At) != 144 || h.Step != 600 {
		t.Fatalf("%d points of %d s", len(h.At), h.Step)
	}
	last := len(h.At) - 1 // the step that has just begun
	at := func(k string, back int) float64 {
		if v := h.Avg[k][last-back]; v != nil {
			return *v
		}
		return -1
	}
	if at(Calls, 1) != 10 || at("up.calls", 1) != 100 || at("up.calls", 12) != 0 || at("up.queues", 12) != 100 || at("up.calls", 11) != 20 || h.Avg[Calls][0] != nil {
		t.Errorf("calls %v, up %v", at(Calls, 1), at("up.calls", 12))
	}
	if v := h.Max[Calls][last-15]; v == nil || *v != 90 {
		t.Error("the highest value is lost")
	}

	// The page is off until somebody turns it on.
	if _, err := p.Public(ctx, end); !errors.Is(err, ErrOff) {
		t.Fatalf("not off: %v", err)
	}
	if err := SaveSettings(ctx, db, Settings{Enabled: true, NameEN: "Acme"}, ""); err != nil {
		t.Fatal(err)
	}
	note := Notice{Kind: "maintenance", TitleEN: "New lines", StartsAt: end.Add(24 * time.Hour)}
	if _, err := SaveNotice(ctx, db, &note, ""); err != nil {
		t.Fatal(err)
	}
	p.Changed()
	out, err := p.Public(ctx, end)
	if err != nil {
		t.Fatal(err)
	}
	if out.State != probe.Up || len(out.Components) != 4 || out.Components[0].ID != "calls" || len(out.Notices) != 1 {
		t.Fatalf("%+v", out)
	}
	c := out.Components[0]
	if len(c.Days) != Days || c.Days[0] != nil || c.Days[Days-1] == nil || *c.Uptime < 87 || *c.Uptime > 87.5 { // 23 of 180 minutes
		t.Errorf("uptime %v", *c.Uptime)
	}

	// A restart is not an outage; what lasts is.
	p.Observe(snap(end.Add(15*time.Second), 0, "kamailio"))
	if out, _ = p.Public(ctx, end.Add(15*time.Second)); out.State != probe.Up {
		t.Error("one failed check shows as an outage")
	}
	for i := 2; i <= 5; i++ {
		p.Observe(snap(end.Add(time.Duration(i)*15*time.Second), 0, "kamailio"))
	}
	if out, _ = p.Public(ctx, end.Add(75*time.Second)); out.State != probe.Down || out.Components[0].State != probe.Down || out.Components[2].State != probe.Up {
		t.Errorf("%+v", out)
	}
	// Without checks it does not claim anything; without the database it still answers.
	if out, _ = p.Public(ctx, end.Add(time.Hour)); out.State != probe.Unknown || out.At != nil {
		t.Errorf("%+v", out)
	}
	db.Close()
	if out, err = p.Public(ctx, end.Add(2*time.Hour)); err != nil || out.NameEN != "Acme" {
		t.Errorf("without the database: %+v %v", out, err)
	}
}
