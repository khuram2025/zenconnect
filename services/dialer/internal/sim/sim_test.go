package sim

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
)

const queueID = "00000000-0000-4000-8000-000000000001"

// start is 10:00 London on a Monday, inside the GB pack's 08:00-21:00.
var start = time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)

func setup(t testing.TB, mode string, records int, p Params, mutate func(*campaign.Campaign)) (*World, *campaign.MemStore, *campaign.Campaign) {
	st := campaign.NewMemStore()
	c := &campaign.Campaign{ID: "c1", Name: "sim", Mode: mode, Status: campaign.StatusRunning, QueueID: queueID, QueueNumber: "8050",
		CallerIDNumber: "+441130000000", DefaultCountry: "GB", AbandonPrompt: "abandon_gb"}
	if mutate != nil {
		mutate(c)
	}
	c.ApplyDefaults()
	if err := c.Validate(); err != nil {
		t.Fatal(err)
	}
	st.Campaigns[c.ID] = c
	ctx := context.Background()
	for i := 0; i < records; i++ {
		r := &campaign.Record{ID: fmt.Sprintf("r%06d", i), CampaignID: c.ID, Phone: fmt.Sprintf("+4477%08d", i),
			Status: campaign.RecPending, NextAttemptAt: start.Add(-time.Hour)}
		_ = st.SaveRecord(ctx, "t", r)
	}
	e := &campaign.Engine{TID: "t", Store: st}
	w := New(p, e, queueID, start)
	if err := e.Load(ctx); err != nil {
		t.Fatal(err)
	}
	return w, st, c
}

type result struct {
	mode                  string
	dials, live, conn, ab int
	rate, maxRate, util   float64
	p95                   time.Duration
	connectsPerAgentHour  float64
}

func runOne(t testing.TB, mode string, p Params, d time.Duration, mutate func(*campaign.Campaign)) (result, *World, *campaign.MemStore) {
	w, st, c := setup(t, mode, 40000, p, mutate)
	w.Run(d, c.ID)
	s, _ := w.Engine.Stats(c.ID)
	r := result{mode: mode, dials: w.Dials, live: s.Abandon.LiveAnswers, conn: w.Connected, ab: s.Abandon.Abandoned,
		rate: s.Abandon.RatePct, maxRate: w.MaxRatePct, util: w.Utilization(d), p95: w.ConnectWaitP(0.95),
		connectsPerAgentHour: float64(w.Connected) / float64(p.Agents) / d.Hours()}
	t.Logf("%-11s dials=%6d live=%5d connected=%5d abandoned=%3d rate=%.2f%% max=%.2f%% util=%.1f%% connects/agent/h=%.1f p95wait=%s",
		r.mode, r.dials, r.live, r.conn, r.ab, r.rate, r.maxRate, 100*r.util, r.connectsPerAgentHour, r.p95)
	return r, w, st
}

// TestPredictiveHoldsAbandonLimit is plan task 5.4's acceptance test: over a
// simulated working day the predictive pacer keeps the abandon rate under the
// configured legal limit (3%, GB pack: 24 hours, 2 seconds) while connecting
// more calls per agent than progressive dialing.
func TestPredictiveHoldsAbandonLimit(t *testing.T) {
	if testing.Short() {
		t.Skip("simulation")
	}
	d := 6 * time.Hour
	p := DefaultParams()
	prog, _, _ := runOne(t, "progressive", p, d, nil)
	for _, seed := range []int64{1, 2, 3} {
		p.Seed = seed
		pred, _, _ := runOne(t, "predictive", p, d, nil)
		if pred.rate > 3.0 || pred.maxRate > 3.0 {
			t.Errorf("seed %d: abandon rate %.2f%% (max %.2f%%) is over the 3%% limit", seed, pred.rate, pred.maxRate)
		}
		if pred.connectsPerAgentHour < 1.10*prog.connectsPerAgentHour {
			t.Errorf("seed %d: predictive %.1f connects/agent/h is not clearly better than progressive %.1f",
				seed, pred.connectsPerAgentHour, prog.connectsPerAgentHour)
		}
	}
	if prog.rate > 0.5 {
		t.Errorf("progressive should almost never abandon, got %.2f%%", prog.rate)
	}
}

// A stricter campaign limit (1%) is respected too.
func TestPredictiveStricterCampaignLimit(t *testing.T) {
	if testing.Short() {
		t.Skip("simulation")
	}
	p := DefaultParams()
	r, _, _ := runOne(t, "predictive", p, 4*time.Hour, func(c *campaign.Campaign) { c.Restrictions.MaxAbandonRatePct = 1 })
	if r.rate > 1.0 || r.maxRate > 1.0 {
		t.Fatalf("abandon rate %.2f%% (max %.2f%%) over the campaign's 1%% limit", r.rate, r.maxRate)
	}
}

// Power mode at 3 lines per agent with a low answer rate still stays legal:
// the guard drops it to progressive when the window has no room.
func TestPowerModeGuard(t *testing.T) {
	if testing.Short() {
		t.Skip("simulation")
	}
	p := DefaultParams()
	p.HumanRate = 0.5
	r, _, _ := runOne(t, "power", p, 4*time.Hour, func(c *campaign.Campaign) { c.Pacing.LinesPerAgent = 3 })
	if r.rate > 3.0 || r.maxRate > 3.0 {
		t.Fatalf("power mode abandon rate %.2f%% (max %.2f%%)", r.rate, r.maxRate)
	}
}

// With AMD on (1.2 s detection) machines do not reach agents and the
// detection delay is counted in the 2 second connect limit.
func TestPredictiveWithAMD(t *testing.T) {
	if testing.Short() {
		t.Skip("simulation")
	}
	p := DefaultParams()
	p.AMDDelay = 1200 * time.Millisecond
	p.AMDFalseHuman = 0.1
	r, w, _ := runOne(t, "predictive", p, 4*time.Hour, func(c *campaign.Campaign) { c.AMD.Enabled = true })
	if r.rate > 3.0 || r.maxRate > 3.0 {
		t.Fatalf("abandon rate %.2f%% (max %.2f%%)", r.rate, r.maxRate)
	}
	if w.Machines == 0 {
		t.Fatal("expected machines to be detected")
	}
}

// Every dial in every simulation is inside the callee's calling hours and
// never to a DNC number.
func TestNoDialsOutsideHoursOrToDNC(t *testing.T) {
	p := DefaultParams()
	p.Agents = 10
	// Start at 20:30 London: half an hour of calling, then closed until 08:00.
	w, st, c := setup(t, "predictive", 3000, p, nil)
	w.Now = time.Date(2026, 12, 7, 20, 30, 0, 0, time.UTC)
	ctx := context.Background()
	for i := 0; i < 3000; i += 3 {
		_ = st.AddDNC(ctx, "t", campaign.DNCEntry{List: campaign.InternalDNC, Phone: fmt.Sprintf("+4477%08d", i)})
	}
	w.Run(14*time.Hour, c.ID)
	london, _ := time.LoadLocation("Europe/London")
	dials := 0
	for _, a := range st.Attempts {
		if a.DialedAt == nil {
			continue
		}
		dials++
		lt := a.DialedAt.In(london)
		if m := lt.Hour()*60 + lt.Minute(); m < 8*60 || m >= 21*60 {
			t.Fatalf("dial at %s London is outside 08:00-21:00", lt.Format(time.RFC3339))
		}
		var n int
		fmt.Sscanf(a.Phone[5:], "%d", &n)
		if n%3 == 0 {
			t.Fatalf("dialled DNC number %s", a.Phone)
		}
	}
	if dials == 0 {
		t.Fatal("no dials at all")
	}
	blocked := 0
	for _, r := range st.Records {
		if r.Status == campaign.RecBlocked && r.BlockReason == "dnc" {
			blocked++
		}
	}
	if blocked == 0 {
		t.Fatal("DNC records should be marked blocked")
	}
	t.Logf("%d dials, %d DNC records blocked", dials, blocked)
}
