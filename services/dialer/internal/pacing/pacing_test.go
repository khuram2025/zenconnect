package pacing

import (
	"testing"
	"time"
)

var t0 = time.Date(2026, 12, 7, 9, 0, 0, 0, time.UTC)

func TestWindowSlides(t *testing.T) {
	w := NewWindow(24 * time.Hour)
	w.Add(t0, true)
	w.Add(t0.Add(time.Hour), false)
	w.Add(t0.Add(30*time.Second), false) // same minute as the first
	if l, a := w.Counts(t0.Add(2 * time.Hour)); l != 3 || a != 1 {
		t.Fatalf("got %d %d", l, a)
	}
	if l, a := w.Counts(t0.Add(24*time.Hour + 2*time.Minute)); l != 1 || a != 0 {
		t.Fatalf("after 24h: %d %d", l, a)
	}
	w.Add(t0.Add(30*time.Minute), true) // late (out of order) event
	if l, a := w.Counts(t0.Add(24*time.Hour + 2*time.Minute)); l != 2 || a != 1 {
		t.Fatalf("out of order add: %d %d", l, a)
	}
}

func TestProgressiveNeverOverdials(t *testing.T) {
	p := New(Config{Mode: "progressive", LimitPct: 3}, 24*time.Hour)
	a := Agents{Available: 5, OnCall: 10, LoggedIn: 15, AvgTalkSeconds: 120}
	if got := p.Decide(a, 0, 0, t0).Dials; got != 5 {
		t.Fatalf("want 5, got %d", got)
	}
	if got := p.Decide(a, 3, 1, t0).Dials; got != 1 {
		t.Fatalf("want 1, got %d", got)
	}
	if got := p.Decide(a, 9, 0, t0).Dials; got != 0 {
		t.Fatalf("want 0, got %d", got)
	}
	if got := p.Decide(Agents{}, 0, 0, t0); got.Dials != 0 || got.Why != "no_agents" {
		t.Fatalf("no agents: %+v", got)
	}
}

func TestPredictiveStartsProgressiveUntilWindowHasRoom(t *testing.T) {
	p := New(Config{Mode: "predictive", LimitPct: 3}, 24*time.Hour)
	a := Agents{Available: 2, OnCall: 18, LoggedIn: 20, AvgTalkSeconds: 60}
	plan := p.Decide(a, 0, 0, t0)
	if plan.Mode != "progressive" || plan.Why != "abandon_guard" || plan.Dials != 2 {
		t.Fatalf("cold start: %+v", plan)
	}
	for i := 0; i < 100; i++ {
		p.ObserveLive(t0, false)
	}
	plan = p.Decide(a, 0, 0, t0)
	if plan.Mode != "predictive" || plan.Dials <= 2 {
		t.Fatalf("after 100 clean live answers predictive should over-dial: %+v", plan)
	}
	// Three abandons in 100 is over the 2.7% guard: back to progressive.
	for i := 0; i < 3; i++ {
		p.ObserveLive(t0, true)
	}
	if plan = p.Decide(a, 0, 0, t0); plan.Mode != "progressive" {
		t.Fatalf("guard must trip: %+v", plan)
	}
	// A day later the window is empty again.
	if plan = p.Decide(a, 0, 0, t0.Add(25*time.Hour)); plan.Why != "abandon_guard" {
		t.Fatalf("new window starts guarded: %+v", plan)
	}
}

func TestPredictiveScalesWithAnswerRate(t *testing.T) {
	low := New(Config{Mode: "predictive", LimitPct: 3}, 24*time.Hour)
	high := New(Config{Mode: "predictive", LimitPct: 3}, 24*time.Hour)
	for i := 0; i < 300; i++ {
		low.ObserveDial(i%10 == 0, 10*time.Second) // 10% answer
		high.ObserveDial(i%2 == 0, 10*time.Second) // 50% answer
	}
	for i := 0; i < 200; i++ {
		low.ObserveLive(t0, false)
		high.ObserveLive(t0, false)
	}
	a := Agents{Available: 3, OnCall: 7, LoggedIn: 10, AvgTalkSeconds: 90}
	l, h := low.Decide(a, 0, 0, t0).Dials, high.Decide(a, 0, 0, t0).Dials
	if l <= h || h < 3 {
		t.Fatalf("lower answer rate must dial more lines: low=%d high=%d", l, h)
	}
	if capped := low.Decide(a, 95, 0, t0).Dials; capped > 5 {
		t.Fatalf("max lines (10 per agent) must cap dials, got %d", capped)
	}
}

func TestControllerSettlesAtTarget(t *testing.T) {
	p := New(Config{Mode: "predictive", LimitPct: 3}, 24*time.Hour)
	start := p.Aggr
	for i := 0; i < 40; i++ { // 40 clean answers raise aggressiveness slowly
		p.ObserveLive(t0, false)
	}
	if p.Aggr <= start {
		t.Fatal("clean answers must raise aggressiveness")
	}
	before := p.Aggr
	p.ObserveLive(t0, true)
	if before-p.Aggr < 0.049 {
		t.Fatal("an abandon must cut aggressiveness by a full step")
	}
}
