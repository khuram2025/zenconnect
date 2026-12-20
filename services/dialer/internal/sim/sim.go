// Package sim is a discrete-event simulator of the telephone network,
// pbx-control and the ACD, so campaigns can be run against the real engine
// and pacer without trunks. Time is simulated; a day runs in seconds.
//
// It stands in for exactly the contract in ADR 0004 (call.cmd.dial,
// call.cmd.originate, call.* events) and ADR 0005 (enqueue with max wait,
// queue.contact.* events, queue.stats_updated). It does not model SIP,
// media, carriers or a real answering-machine detector.
package sim

import (
	"container/heap"
	"context"
	"math"
	"math/rand"
	"sort"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
	"github.com/khuram2025/zenconnect/services/dialer/internal/pacing"
)

// Params describe the simulated world.
type Params struct {
	Seed           int64
	Agents         int
	HumanRate      float64       // share of dials answered by a person
	MachineRate    float64       // share answered by a machine
	BusyRate       float64       // share that are busy
	RingMin        time.Duration // ring time before a person or machine answers
	RingMax        time.Duration
	AMDDelay       time.Duration // time AMD needs after answer (0 = AMD off)
	AMDFalseHuman  float64       // machines AMD calls human
	MeanTalk       time.Duration
	Wrap           time.Duration
	CallerPatience time.Duration // mean time a live callee waits in silence before hanging up
	AgentShiftLoss float64       // chance an agent goes away after a call (breaks)
	StatsLag       time.Duration // ACD stats publish interval (at most once per interval)
	TickEvery      time.Duration

	// AI agent campaigns (on_answer type ai_agent): the voice agent's capacity, the time it needs to take a
	// call, the mean AI call length and the share of calls it hands to a person (the fallback queue).
	AISessions    int
	AIStartDelay  time.Duration
	AIMeanTalk    time.Duration
	AIHandoffRate float64
}

// DefaultParams is a typical B2C list: 30% people, 15% machines, 5% busy.
func DefaultParams() Params {
	return Params{
		Seed: 1, Agents: 50, HumanRate: 0.30, MachineRate: 0.15, BusyRate: 0.05,
		RingMin: 4 * time.Second, RingMax: 22 * time.Second, AMDDelay: 0,
		MeanTalk: 150 * time.Second, Wrap: 10 * time.Second, CallerPatience: 8 * time.Second,
		StatsLag: time.Second, TickEvery: 500 * time.Millisecond,
	}
}

type event struct {
	at  time.Time
	seq int
	fn  func()
}

type evq []*event

func (q evq) Len() int { return len(q) }
func (q evq) Less(i, j int) bool {
	if q[i].at.Equal(q[j].at) {
		return q[i].seq < q[j].seq
	}
	return q[i].at.Before(q[j].at)
}
func (q evq) Swap(i, j int) { q[i], q[j] = q[j], q[i] }
func (q *evq) Push(x any)   { *q = append(*q, x.(*event)) }
func (q *evq) Pop() any {
	old := *q
	e := old[len(old)-1]
	*q = old[:len(old)-1]
	return e
}

type agent struct {
	ext       string
	state     string // available | on_call | wrap_up | away
	idleSince time.Time
	talkTotal time.Duration
}

type contact struct {
	callID   string
	enqueued time.Time
	maxWait  time.Duration
	gone     bool
	pref     string
	stickyTo time.Time
}

// World is the simulation.
type World struct {
	P       Params
	Engine  *campaign.Engine
	QueueID string
	Now     time.Time

	rng     *rand.Rand
	q       evq
	seq     int
	agents  []*agent
	waiting []*contact
	byCall  map[string]*contact
	statsAt time.Time
	pending bool

	// Results
	Dials, Live, Connected, Abandoned, Machines int
	MaxRatePct                                  float64 // highest window rate seen after 100 live answers
	TalkTotal                                   time.Duration
	ConnectWaits                                []time.Duration

	// AI agent results
	AIStarted, AIUnavailable, AIContained, AIHandoffs, AIMaxBusy int
	AIDisclosed                                                  int // AI sessions whose node asked for the disclosure
	aiBusy                                                       int
}

// New builds a world around an engine. Call Run to advance it.
func New(p Params, e *campaign.Engine, queueID string, start time.Time) *World {
	w := &World{P: p, Engine: e, QueueID: queueID, Now: start, rng: rand.New(rand.NewSource(p.Seed)), byCall: map[string]*contact{}}
	for i := 0; i < p.Agents; i++ {
		w.agents = append(w.agents, &agent{ext: itoa(1000 + i), state: "available", idleSince: start})
	}
	e.Now = func() time.Time { return w.Now }
	e.Go = func(f func()) { f() }
	e.Placer = w
	w.publishStats()
	return w
}

func itoa(i int) string {
	b := []byte{}
	for i > 0 {
		b = append([]byte{byte('0' + i%10)}, b...)
		i /= 10
	}
	return string(b)
}

func (w *World) at(d time.Duration, fn func()) {
	w.seq++
	heap.Push(&w.q, &event{at: w.Now.Add(d), seq: w.seq, fn: fn})
}

func (w *World) call(kind, callID string, f func(*campaign.CallEvent)) {
	ev := campaign.CallEvent{Kind: kind, CallID: callID, At: w.Now}
	if f != nil {
		f(&ev)
	}
	w.Engine.OnCall(context.Background(), ev)
}

func (w *World) uniform(a, b time.Duration) time.Duration {
	return a + time.Duration(w.rng.Float64()*float64(b-a))
}

func (w *World) exp(mean time.Duration) time.Duration {
	return time.Duration(-math.Log(1-w.rng.Float64()) * float64(mean))
}

// Dial implements campaign.Placer (customer first).
func (w *World) Dial(_ context.Context, _ string, r campaign.DialRequest) campaign.Reply {
	w.Dials++
	id := r.CallID
	ringTimeout := time.Duration(r.RingTimeoutSeconds) * time.Second
	x := w.rng.Float64()
	ring := w.uniform(w.P.RingMin, w.P.RingMax)
	maxWait := time.Duration(r.OnAnswer.MaxWaitSeconds) * time.Second
	switch {
	case x < w.P.HumanRate && ring < ringTimeout:
		w.at(ring, func() {
			w.Live++
			w.call("answered", id, nil)
			after := time.Duration(0)
			if r.AMD.Enabled {
				after = w.P.AMDDelay
			}
			w.at(after, func() {
				if r.AMD.Enabled {
					w.call("amd", id, func(e *campaign.CallEvent) { e.AMD = "human" })
				}
				if r.OnAnswer.Type == "ai_agent" {
					w.aiAnswer(id, r.OnAnswer, maxWait)
					return
				}
				w.enqueue(id, maxWait, r.OnAnswer.PreferredExtension, time.Duration(r.OnAnswer.StickySeconds)*time.Second)
			})
		})
	case x < w.P.HumanRate+w.P.MachineRate && ring < ringTimeout:
		w.at(ring, func() {
			w.call("answered", id, nil)
			if r.AMD.Enabled {
				w.at(w.P.AMDDelay, func() {
					if w.rng.Float64() < w.P.AMDFalseHuman {
						w.call("amd", id, func(e *campaign.CallEvent) { e.AMD = "human" })
						if r.OnAnswer.Type == "ai_agent" {
							w.aiAnswer(id, r.OnAnswer, maxWait)
							return
						}
						w.enqueue(id, maxWait, "", 0)
						return
					}
					w.Machines++
					w.call("amd", id, func(e *campaign.CallEvent) { e.AMD = "machine" })
					w.at(time.Second, func() { w.call("ended", id, func(e *campaign.CallEvent) { e.HangupCause = "NORMAL_CLEARING" }) })
				})
				return
			}
			// Without AMD a machine goes to an agent like a person.
			w.enqueue(id, maxWait, "", 0)
		})
	case x < w.P.HumanRate+w.P.MachineRate+w.P.BusyRate:
		w.at(2*time.Second, func() { w.call("ended", id, func(e *campaign.CallEvent) { e.HangupCause = "USER_BUSY" }) })
	default:
		w.at(ringTimeout, func() { w.call("ended", id, func(e *campaign.CallEvent) { e.HangupCause = "NO_ANSWER" }) })
	}
	return campaign.Reply{OK: true, CallID: id}
}

// Originate implements campaign.Placer (agent first, preview).
func (w *World) Originate(_ context.Context, _ string, r campaign.OriginateRequest) campaign.Reply {
	id := campaign.NewID()
	w.Dials++
	w.at(2*time.Second, func() {
		w.call("answered", id, func(e *campaign.CallEvent) { e.AttemptID = r.Origin.RecordID })
		talk := w.exp(w.P.MeanTalk)
		w.at(talk, func() { w.call("ended", id, func(e *campaign.CallEvent) { e.HangupCause = "NORMAL_CLEARING" }) })
	})
	return campaign.Reply{OK: true, CallID: id}
}

// aiAnswer is pbx-control opening a voice agent session for a live answer (ADR 0012 section 10). Without a free
// session the caller goes to the fallback queue (call.ai_unavailable); the AI hands a share of its calls to a
// person through the same queue.
func (w *World) aiAnswer(callID string, oa campaign.OnAnswer, maxWait time.Duration) {
	fallback := oa.Fallback != nil && oa.Fallback.Type == "queue"
	if w.P.AISessions > 0 && w.aiBusy >= w.P.AISessions {
		w.AIUnavailable++
		w.call("ai_unavailable", callID, func(e *campaign.CallEvent) { e.AgentID = oa.Value; e.Reason = "at_capacity" })
		if fallback {
			w.enqueue(callID, maxWait, "", 0)
			return
		}
		w.at(time.Second, func() { w.call("ended", callID, func(e *campaign.CallEvent) { e.HangupCause = "NORMAL_CLEARING" }) })
		return
	}
	w.aiBusy++
	if w.aiBusy > w.AIMaxBusy {
		w.AIMaxBusy = w.aiBusy
	}
	if v, _ := oa.Node["disclosure_required"].(bool); v {
		w.AIDisclosed++
	}
	sid := "s-" + callID
	w.at(w.P.AIStartDelay, func() {
		w.AIStarted++
		w.call("ai_started", callID, func(e *campaign.CallEvent) { e.AgentID = oa.Value; e.SessionID = sid })
		talk := w.exp(w.P.AIMeanTalk)
		w.at(talk, func() {
			w.aiBusy--
			handoff := fallback && w.rng.Float64() < w.P.AIHandoffRate
			res := campaign.AIResult{CallID: callID, AgentID: oa.Value, SessionID: sid, EndedAt: w.Now, Summary: "Simulated AI call."}
			if handoff {
				w.AIHandoffs++
				res.Outcome, res.HandoffReason = "handoff", "customer_asked"
				w.call("ai_ended", callID, nil)
				w.enqueue(callID, maxWait, "", 0)
			} else {
				w.AIContained++
				res.Outcome, res.FlowOutcome = "contained", []string{"promised", "not_interested", "wrong_person"}[w.rng.Intn(3)]
				w.call("ai_ended", callID, nil)
				w.call("ended", callID, func(e *campaign.CallEvent) { e.HangupCause = "NORMAL_CLEARING" })
			}
			w.Engine.OnAIResult(context.Background(), res)
		})
	})
}

func (w *World) enqueue(callID string, maxWait time.Duration, pref string, sticky time.Duration) {
	c := &contact{callID: callID, enqueued: w.Now, maxWait: maxWait, pref: pref}
	if pref != "" {
		c.stickyTo = w.Now.Add(sticky)
	}
	w.byCall[callID] = c
	w.call("enqueued", callID, nil)
	w.waiting = append(w.waiting, c)
	if maxWait > 0 {
		w.at(maxWait, func() {
			if c.gone {
				return
			}
			w.drop(c)
			w.call("queue_gave_up", callID, func(e *campaign.CallEvent) { e.Reason = "max_wait" })
			w.at(3*time.Second, func() { w.call("ended", callID, func(e *campaign.CallEvent) { e.HangupCause = "NORMAL_CLEARING" }) })
		})
	}
	if w.P.CallerPatience > 0 {
		w.at(w.exp(w.P.CallerPatience), func() {
			if c.gone {
				return
			}
			w.drop(c)
			w.call("queue_gave_up", callID, func(e *campaign.CallEvent) { e.Reason = "caller_hangup" })
			w.call("ended", callID, func(e *campaign.CallEvent) { e.HangupCause = "ORIGINATOR_CANCEL" })
		})
	}
	w.route()
}

func (w *World) drop(c *contact) {
	c.gone = true
	for i, x := range w.waiting {
		if x == c {
			w.waiting = append(w.waiting[:i], w.waiting[i+1:]...)
			break
		}
	}
}

// route connects waiting contacts to the longest-idle available agents.
func (w *World) route() {
	for len(w.waiting) > 0 {
		var best *agent
		c := w.waiting[0]
		for _, a := range w.agents {
			if a.state != "available" {
				continue
			}
			if c.pref != "" && w.Now.Before(c.stickyTo) && a.ext != c.pref {
				continue
			}
			if best == nil || a.idleSince.Before(best.idleSince) {
				best = a
			}
		}
		if best == nil {
			break
		}
		w.waiting = w.waiting[1:]
		c.gone = true
		w.connect(c, best)
	}
	w.statsChanged()
}

func (w *World) connect(c *contact, a *agent) {
	a.state = "on_call"
	w.Connected++
	w.ConnectWaits = append(w.ConnectWaits, w.Now.Sub(c.enqueued))
	ext, id := a.ext, c.callID
	w.call("connected", id, func(e *campaign.CallEvent) { e.Extension = ext })
	talk := w.exp(w.P.MeanTalk)
	a.talkTotal += talk
	w.TalkTotal += talk
	w.at(talk, func() {
		w.call("ended", id, func(e *campaign.CallEvent) { e.HangupCause = "NORMAL_CLEARING" })
		a.state = "wrap_up"
		w.statsChanged()
		w.at(w.P.Wrap, func() {
			a.state, a.idleSince = "available", w.Now
			w.route()
		})
	})
}

func (w *World) statsChanged() {
	if w.pending {
		return
	}
	w.pending = true
	lag := w.P.StatsLag
	if d := w.statsAt.Add(lag).Sub(w.Now); d > 0 {
		lag = d
	} else {
		lag = 0
	}
	w.at(lag, func() {
		w.pending = false
		w.publishStats()
	})
}

func (w *World) publishStats() {
	w.statsAt = w.Now
	var ag pacing.Agents
	for _, a := range w.agents {
		switch a.state {
		case "available":
			ag.Available++
		case "on_call":
			ag.OnCall++
		case "wrap_up":
			ag.WrapUp++
		}
		if a.state != "away" {
			ag.LoggedIn++
		}
	}
	ag.AvgTalkSeconds = w.P.MeanTalk.Seconds()
	w.Engine.OnQueueStats(campaign.QueueStats{QueueID: w.QueueID, Agents: ag, At: w.Now})
}

// Run advances the simulation by d, ticking the engine.
func (w *World) Run(d time.Duration, campaignID string) {
	end := w.Now.Add(d)
	nextTick := w.Now
	ctx := context.Background()
	for {
		var nextEv time.Time
		if len(w.q) > 0 {
			nextEv = w.q[0].at
		}
		if !nextTick.After(end) && (len(w.q) == 0 || !nextTick.After(nextEv)) {
			w.Now = nextTick
			w.Engine.Tick(ctx)
			if st, ok := w.Engine.Stats(campaignID); ok && st.Abandon.LiveAnswers >= 100 && st.Abandon.RatePct > w.MaxRatePct {
				w.MaxRatePct = st.Abandon.RatePct
			}
			nextTick = nextTick.Add(w.P.TickEvery)
			continue
		}
		if len(w.q) == 0 || nextEv.After(end) {
			break
		}
		ev := heap.Pop(&w.q).(*event)
		w.Now = ev.at
		ev.fn()
	}
	w.Now = end
}

// Utilization is talk time over agent time.
func (w *World) Utilization(d time.Duration) float64 {
	return w.TalkTotal.Seconds() / (float64(len(w.agents)) * d.Seconds())
}

// ConnectWaitP returns the p-th percentile wait from enqueue to agent.
func (w *World) ConnectWaitP(p float64) time.Duration {
	if len(w.ConnectWaits) == 0 {
		return 0
	}
	s := append([]time.Duration(nil), w.ConnectWaits...)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	return s[int(p*float64(len(s)-1))]
}
