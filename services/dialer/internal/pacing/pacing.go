// Package pacing decides how many numbers a campaign dials now.
//
//   - preview: none (agents pull records one at a time);
//   - progressive: one dial per free agent not already covered by a dial in
//     flight, so a live answer always finds an agent (abandons only if that
//     agent is taken by something else meanwhile);
//   - power: a fixed number of lines per free agent;
//   - predictive: dials enough numbers that the expected live answers match
//     the agents expected to be free when those answers arrive. An
//     additive-increase / multiplicative-style controller ("aggressiveness")
//     settles the abandon rate at a target below the legal limit.
//
// A hard guard sits on top of power and predictive: when one more abandon
// would push the campaign's abandon rate over the guard level in the
// compliance window (24 hours or 30 days), the campaign dials
// progressively until the rate has room again. Early in a window (few live
// answers) this means it starts progressive.
package pacing

import (
	"math"
	"time"
)

// Agents is the campaign queue's agent picture (from the ACD's queue stats).
type Agents struct {
	Available int `json:"available"`
	OnCall    int `json:"on_call"`
	WrapUp    int `json:"wrap_up"`
	LoggedIn  int `json:"logged_in"`
	// AvgTalkSeconds is the queue's average talk time today (0 = unknown).
	AvgTalkSeconds float64 `json:"avg_talk_seconds"`
}

// Config is the campaign's pacing configuration.
type Config struct {
	Mode          string  // preview | progressive | predictive | power
	LinesPerAgent float64 // power mode, e.g. 2.0
	MaxLines      int     // cap on dials in flight (0 = 10 per logged-in agent)
	// LimitPct is the legal abandon limit (from the country pack and campaign).
	LimitPct float64
	// TargetPct is the controller's set point; default 75% of LimitPct.
	TargetPct float64
	// GuardPct is the hard guard level; default 90% of LimitPct.
	GuardPct float64
	// WrapSeconds estimates after-call work (the queue's wrap-up time).
	WrapSeconds float64
}

// Plan is a pacing decision.
type Plan struct {
	Dials int    `json:"dials"`
	Mode  string `json:"effective_mode"` // the mode actually used (predictive can fall back to progressive)
	Why   string `json:"why,omitempty"`
}

// Pacer holds what a campaign has learned. It is not safe for concurrent use.
type Pacer struct {
	Cfg Config

	// Answer probability: live (human) answers per completed dial, over the
	// last outcomes (ring buffer) with a Beta prior.
	outcomes []bool
	next     int
	filled   int
	// Seconds from dial to live answer, exponentially smoothed.
	answerDelay float64
	// Aggressiveness, adjusted on every live answer.
	Aggr float64
	// Compliance window counts.
	Window *Window
}

// New returns a pacer for cfg with the compliance window length.
func New(cfg Config, window time.Duration) *Pacer {
	return &Pacer{Cfg: cfg, outcomes: make([]bool, 300), answerDelay: 12, Aggr: 1.0, Window: NewWindow(window)}
}

// SetConfig changes the configuration, keeping what was learned.
func (p *Pacer) SetConfig(cfg Config) { p.Cfg = cfg }

func (p *Pacer) target() float64 {
	if p.Cfg.TargetPct > 0 && p.Cfg.TargetPct < p.Cfg.LimitPct {
		return p.Cfg.TargetPct / 100
	}
	return 0.75 * p.Cfg.LimitPct / 100
}

func (p *Pacer) guard() float64 {
	if p.Cfg.GuardPct > 0 && p.Cfg.GuardPct <= p.Cfg.LimitPct {
		return p.Cfg.GuardPct / 100
	}
	return 0.9 * p.Cfg.LimitPct / 100
}

// AnswerRate is the estimated probability that a dial becomes a live answer.
func (p *Pacer) AnswerRate() float64 {
	const priorRate, priorWeight = 0.3, 20.0
	live := 0
	for i := 0; i < p.filled; i++ {
		if p.outcomes[i] {
			live++
		}
	}
	r := (float64(live) + priorRate*priorWeight) / (float64(p.filled) + priorWeight)
	return math.Max(0.02, math.Min(1, r))
}

// ObserveDial records a finished dial: whether it became a live answer and,
// if so, how long after the dial it was answered.
func (p *Pacer) ObserveDial(live bool, answerDelay time.Duration) {
	p.outcomes[p.next] = live
	p.next = (p.next + 1) % len(p.outcomes)
	if p.filled < len(p.outcomes) {
		p.filled++
	}
	if live && answerDelay > 0 {
		p.answerDelay = 0.9*p.answerDelay + 0.1*answerDelay.Seconds()
	}
}

// ObserveLive records a live answer and whether it was abandoned, for the
// controller and the compliance window. Call it once per live answer.
func (p *Pacer) ObserveLive(at time.Time, abandoned bool) {
	p.Window.Add(at, abandoned)
	t := p.target()
	const down = 0.05
	if abandoned {
		p.Aggr -= down
	} else {
		// Equilibrium: abandon share * down == (1 - share) * up  =>  share == t.
		p.Aggr += down * t / (1 - t)
	}
	p.Aggr = math.Max(0.3, math.Min(3, p.Aggr))
}

// RoomForAbandon reports whether one more abandon keeps the window's rate at
// or under the guard level.
func (p *Pacer) RoomForAbandon(now time.Time) bool {
	live, ab := p.Window.Counts(now)
	return float64(ab+1)/float64(live+1) <= p.guard()
}

// Decide returns how many numbers to dial now. inFlight are dials not yet
// answered or finished; waitingLive are live answers waiting for an agent.
func (p *Pacer) Decide(a Agents, inFlight, waitingLive int, now time.Time) Plan {
	if a.LoggedIn == 0 {
		return Plan{Mode: p.Cfg.Mode, Why: "no_agents"}
	}
	maxLines := p.Cfg.MaxLines
	if maxLines <= 0 {
		maxLines = 10 * a.LoggedIn
	}
	room := maxLines - inFlight
	mode := p.Cfg.Mode
	why := ""
	prog := a.Available - inFlight - waitingLive // what progressive would dial
	// Abandon budget: abandons the window can still absorb at the guard level.
	live, ab := p.Window.Counts(now)
	budget := p.guard()*float64(live+1) - float64(ab+1)
	if (mode == "predictive" || mode == "power") && budget < 0 {
		mode, why = "progressive", "abandon_guard"
	}
	var n int
	switch mode {
	case "preview":
		return Plan{Mode: mode}
	case "progressive":
		n = prog
	case "power":
		lines := p.Cfg.LinesPerAgent
		if lines < 1 {
			lines = 1
		}
		n = int(math.Floor(float64(a.Available)*lines)) - inFlight - waitingLive
	case "predictive":
		pr := p.AnswerRate()
		h := p.answerDelay
		free := float64(a.Available)
		if a.AvgTalkSeconds > 0 {
			free += float64(a.OnCall) * (1 - math.Exp(-h/a.AvgTalkSeconds))
		}
		if p.Cfg.WrapSeconds > 0 {
			free += float64(a.WrapUp) * (1 - math.Exp(-h/p.Cfg.WrapSeconds))
		} else {
			free += float64(a.WrapUp)
		}
		need := free*p.Aggr - float64(waitingLive) - float64(inFlight)*p.AnswerRate()
		n = int(math.Floor(need / pr))
	}
	if mode == "predictive" || mode == "power" {
		// Over-dial cap: dials beyond the agents free right now could all be
		// answered before anyone frees up. Their expected live answers must
		// fit in the abandon budget, so even that worst case stays legal.
		over := int(math.Floor(budget / p.AnswerRate()))
		if n > prog+over {
			n, why = prog+over, "abandon_budget"
		}
		if n < prog {
			n = prog
		}
	}
	if n > room {
		n = room
	}
	if n < 0 {
		n = 0
	}
	return Plan{Dials: n, Mode: mode, Why: why}
}

// Window counts live answers and abandons over a sliding period in
// one-minute buckets kept in time order (24 hours = at most 1,440 buckets;
// 30 days = 43,200).
type Window struct {
	span    time.Duration
	buckets []bucket
	live    int
	ab      int
}

type bucket struct {
	minute   int64
	live, ab int
}

// NewWindow returns an empty window of the given length.
func NewWindow(span time.Duration) *Window { return &Window{span: span} }

// Span is the window length.
func (w *Window) Span() time.Duration { return w.span }

// Add records one live answer.
func (w *Window) Add(at time.Time, abandoned bool) {
	k := at.Unix() / 60
	i := len(w.buckets)
	for i > 0 && w.buckets[i-1].minute > k {
		i--
	}
	if i == 0 || w.buckets[i-1].minute != k {
		w.buckets = append(w.buckets, bucket{})
		copy(w.buckets[i+1:], w.buckets[i:])
		w.buckets[i] = bucket{minute: k}
		i++
	}
	b := &w.buckets[i-1]
	b.live++
	w.live++
	if abandoned {
		b.ab++
		w.ab++
	}
}

// Counts returns live answers and abandons within the window ending at now.
func (w *Window) Counts(now time.Time) (live, abandoned int) {
	cut := now.Add(-w.span).Unix() / 60
	n := 0
	for n < len(w.buckets) && w.buckets[n].minute <= cut {
		w.live -= w.buckets[n].live
		w.ab -= w.buckets[n].ab
		n++
	}
	if n > 0 {
		w.buckets = append(w.buckets[:0], w.buckets[n:]...)
	}
	return w.live, w.ab
}

// RatePct is the abandon rate in percent (0 when there are no live answers).
func (w *Window) RatePct(now time.Time) float64 {
	l, a := w.Counts(now)
	if l == 0 {
		return 0
	}
	return 100 * float64(a) / float64(l)
}
