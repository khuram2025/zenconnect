package engine

import (
	"container/heap"
	"fmt"
	"math"
	"math/rand"
	"sort"
	"testing"
	"time"
)

// The plan's acceptance test for task 2.1: "Routing decision < 50 ms p99;
// simulation of 10k contacts/hour meets SLA rules exactly".
//
// One simulated hour: 10,000 calls (Poisson), 30 % needing Arabic, agents
// staffed with Erlang C for 80/20, exponential talk times, 3 s ring, 10 s
// wrap-up, callers who abandon, and agents who sometimes miss a call. A fake
// pbx-control turns bridge commands into call.bridged / bridge_failed events.
// Every offer is checked against the routing rules while the engine decides.

type simEvent struct {
	at  time.Time
	seq int
	fn  func()
}

type simQueue []*simEvent

func (q simQueue) Len() int { return len(q) }
func (q simQueue) Less(i, j int) bool {
	if !q[i].at.Equal(q[j].at) {
		return q[i].at.Before(q[j].at)
	}
	return q[i].seq < q[j].seq
}
func (q simQueue) Swap(i, j int) { q[i], q[j] = q[j], q[i] }
func (q *simQueue) Push(x any)   { *q = append(*q, x.(*simEvent)) }
func (q *simQueue) Pop() any {
	old := *q
	x := old[len(old)-1]
	*q = old[:len(old)-1]
	return x
}

// erlangC returns the probability that a call waits longer than t seconds.
func erlangCWait(agents int, erlangs, aht, t float64) float64 {
	// Erlang B by recursion, then C.
	b := 1.0
	for n := 1; n <= agents; n++ {
		b = erlangs * b / (float64(n) + erlangs*b)
	}
	if float64(agents) <= erlangs {
		return 1
	}
	c := float64(agents) * b / (float64(agents) - erlangs*(1-b))
	return c * math.Exp(-(float64(agents)-erlangs)*t/aht)
}

type simSink struct {
	e        *Engine
	clk      *fakeClock
	t        *testing.T
	pending  []Command
	busy     map[string]string // extension -> contact id
	wrapEnd  map[string]time.Time
	ringing  map[string]string // contact id -> extension
	violated []string
	offers   int
}

func (s *simSink) Event(string, Event)                       {}
func (s *simSink) SaveContact(string, ContactRecord)         {}
func (s *simSink) SaveAgentStatus(string, AgentStatusRecord) {}

// Command runs inside the engine's lock: check the routing rules here, act later.
func (s *simSink) Command(_ string, c Command) {
	s.pending = append(s.pending, c)
	if c.Action != "bridge" {
		return
	}
	s.offers++
	e := s.e
	ct := e.contacts[c.Data.ContactID]
	a := e.byExt[c.Data.Target.Value]
	if ct == nil || a == nil {
		s.violated = append(s.violated, "bridge for unknown contact or agent")
		return
	}
	if id, ok := s.busy[a.cfg.Extension]; ok {
		s.violated = append(s.violated, fmt.Sprintf("agent %s offered %s while busy with %s", a.cfg.Extension, ct.id, id))
	}
	if _, ok := s.ringing[ct.id]; ok {
		s.violated = append(s.violated, "contact offered twice at once")
	}
	now := s.clk.Now()
	if _, ok := e.eligible(ct, a, now); !ok {
		s.violated = append(s.violated, fmt.Sprintf("agent %s not eligible for %s", a.cfg.Extension, ct.id))
	}
	// No contact ahead in line that this agent could also have taken may still be waiting.
	for _, o := range e.contacts {
		if o.status == StatusWaiting && before(o, ct) && !o.notBefore.After(now) {
			if _, ok := e.eligible(o, a, now); ok {
				s.violated = append(s.violated, fmt.Sprintf("agent %s took %s while %s (ahead) waited", a.cfg.Extension, ct.id, o.id))
			}
		}
	}
	if w, ok := s.wrapEnd[a.cfg.Extension]; ok && now.Before(w) {
		s.violated = append(s.violated, fmt.Sprintf("agent %s offered during wrap-up", a.cfg.Extension))
	}
	s.busy[a.cfg.Extension] = ct.id
	s.ringing[ct.id] = a.cfg.Extension
}

func TestSimulation10kContactsPerHour(t *testing.T) {
	if testing.Short() {
		t.Skip("simulation")
	}
	const (
		callsPerHour = 10000
		aht          = 180.0 // talk seconds
		ring         = 3.0
		wrap         = 10.0
		arabicShare  = 0.30
		missRate     = 0.02
		patience     = 180.0 // mean seconds before a caller gives up
	)
	rng := rand.New(rand.NewSource(42))
	effAHT := aht + ring + wrap
	erl := callsPerHour / 3600.0 * effAHT
	n := int(erl)
	for erlangCWait(n, erl, effAHT, 20-ring) > 0.20 {
		n++
	}
	agents := n // no margin: the skills split and missed calls must not break the 80/20 target
	t.Logf("load %.0f erlangs; Erlang C staffing %d, simulated %d agents", erl, n, agents)

	q := QueueConfig{
		ID: "q-support", Name: "support", Number: "8000", Strategy: LongestIdle, Enabled: true,
		SLASeconds: 20, ShortAbandonSeconds: 5, RingTimeoutSeconds: 15, WrapUpSeconds: int(wrap),
		NoAnswerAway: true, Members: map[string]bool{}, Skills: map[string]int{"support": 1},
	}
	var acs []AgentConfig
	for i := 0; i < agents; i++ {
		id := fmt.Sprintf("a%04d", i)
		sk := map[string]int{"support": 1 + i%5, "lang_en": 5}
		if i%2 == 0 {
			sk["lang_ar"] = 5
		}
		acs = append(acs, AgentConfig{ID: id, Extension: fmt.Sprintf("%d", 10000+i), Enabled: true, Skills: sk})
		q.Members[id] = true
	}
	clk := newClock()
	sink := &simSink{clk: clk, t: t, busy: map[string]string{}, wrapEnd: map[string]time.Time{}, ringing: map[string]string{}}
	e := New(tid, clk, sink, Config{Queues: []QueueConfig{q}, Agents: acs})
	sink.e = e
	var decisions []time.Duration
	e.DecisionTime = func(d time.Duration) { decisions = append(decisions, d) }

	var evq simQueue
	seq := 0
	at := func(when time.Time, fn func()) {
		seq++
		heap.Push(&evq, &simEvent{at: when, seq: seq, fn: fn})
	}
	start := clk.Now()
	end := start.Add(time.Hour)
	expo := func(mean float64) time.Duration { return time.Duration(rng.ExpFloat64() * mean * float64(time.Second)) }

	var enqueueTimes []time.Duration
	var waits []float64
	defer func() {
		sort.Float64s(waits)
		t.Logf("waits p50 %.1f p90 %.1f p99 %.1f max %.1f", waits[len(waits)/2], waits[len(waits)*9/10], waits[len(waits)*99/100], waits[len(waits)-1])
	}()
	for _, a := range acs {
		e.SetAgentState(a.ID, Available, "")
	}
	// Arrivals.
	ts := start
	calls := 0
	for {
		ts = ts.Add(expo(3600.0 / callsPerHour))
		if !ts.Before(end) {
			break
		}
		calls++
		callID := fmt.Sprintf("call-%05d", calls)
		arabic := rng.Float64() < arabicShare
		giveUp := expo(patience)
		at(ts, func() {
			req := EnqueueRequest{CallID: callID, QueueNumber: "8000"}
			if arabic {
				req.RequiredSkills = []string{"lang_ar"}
			}
			t0 := time.Now()
			r := e.Enqueue(req)
			enqueueTimes = append(enqueueTimes, time.Since(t0))
			if !r.OK {
				sink.violated = append(sink.violated, "enqueue refused: "+r.Code)
				return
			}
			if patience > 1e6 {
				return // patient caller (cross-check runs)
			}
			at(clk.Now().Add(giveUp), func() {
				// Caller hangs up if still waiting (not yet talking).
				if c := e.byCall[callID]; c != nil && c.status != StatusConnected {
					if c.agent != nil {
						delete(sink.busy, c.agent.cfg.Extension)
					}
					delete(sink.ringing, c.id)
					e.CallEnded(callID, "", "ORIGINATOR_CANCEL")
				}
			})
		})
	}
	// Ticks every 250 ms, plus a drain period for calls still in progress.
	for tk := start; tk.Before(end.Add(30 * time.Minute)); tk = tk.Add(250 * time.Millisecond) {
		at(tk, e.Tick)
	}

	// Fake pbx-control reacting to commands.
	handle := func(c Command) {
		switch c.Action {
		case "bridge":
			ext, contactID, attempt := c.Data.Target.Value, c.Data.ContactID, c.Data.Attempt
			callID := c.Data.CallID
			if rng.Float64() < missRate {
				at(clk.Now().Add(15*time.Second), func() {
					if _, ok := sink.ringing[contactID]; ok {
						delete(sink.ringing, contactID)
						delete(sink.busy, ext)
						e.BridgeFailed(callID, contactID, attempt, ext, "no_answer")
						// The agent notices and comes back after a while.
						at(clk.Now().Add(30*time.Second), func() {
							if id := e.byExt[ext]; id != nil {
								e.SetAgentState(id.cfg.ID, Available, "")
							}
						})
					}
				})
				return
			}
			talk := expo(aht)
			at(clk.Now().Add(time.Duration(ring*float64(time.Second))), func() {
				if _, ok := sink.ringing[contactID]; !ok {
					return // caller left while ringing
				}
				delete(sink.ringing, contactID)
				if c := e.contacts[contactID]; c != nil {
					waits = append(waits, clk.Now().Sub(c.enqueuedAt).Seconds())
				}
				e.CallBridged(callID, contactID, attempt, ext)
				at(clk.Now().Add(talk), func() {
					delete(sink.busy, ext)
					sink.wrapEnd[ext] = clk.Now().Add(time.Duration(wrap) * time.Second)
					e.CallEnded(callID, contactID, "NORMAL_CLEARING")
				})
			})
		case "cancel_bridge":
			if ext, ok := sink.ringing[c.Data.ContactID]; ok {
				delete(sink.busy, ext)
				delete(sink.ringing, c.Data.ContactID)
			}
		}
	}

	for evq.Len() > 0 {
		ev := heap.Pop(&evq).(*simEvent)
		clk.t = ev.at
		ev.fn()
		for len(sink.pending) > 0 {
			cmds := sink.pending
			sink.pending = nil
			for _, c := range cmds {
				handle(c)
			}
		}
	}

	if len(sink.violated) > 0 {
		n := len(sink.violated)
		if n > 10 {
			sink.violated = sink.violated[:10]
		}
		t.Fatalf("%d routing rule violations, first: %v", n, sink.violated)
	}
	st := e.Snapshot()
	qs := st.Queues[0]
	d := qs.Today
	t.Logf("calls %d offered %d answered %d abandoned %d (short %d) within SLA %d, SL %.1f%%, avg wait %.1fs, offers %d",
		calls, d.Offered, d.Answered, d.Abandoned, d.ShortAbandoned, d.AnsweredWithinSLA, *qs.ServiceLevelPct, *qs.AvgWaitSeconds, sink.offers)
	if d.Offered != calls || d.Answered+d.Abandoned != calls || qs.Waiting != 0 || len(st.Contacts) != 0 {
		t.Fatalf("calls not accounted for: %+v waiting %d live %d", d, qs.Waiting, len(st.Contacts))
	}
	if *qs.ServiceLevelPct < 80 {
		t.Fatalf("service level %.1f%% below the 80/20 target", *qs.ServiceLevelPct)
	}
	for _, a := range st.Agents {
		if a.State == Reserved || a.State == OnCall {
			t.Fatalf("agent %s left in %s", a.Extension, a.State)
		}
	}

	p99 := func(ds []time.Duration) time.Duration {
		s := append([]time.Duration(nil), ds...)
		sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
		return s[len(s)*99/100]
	}
	t.Logf("routing passes %d, p99 %s; enqueue p99 %s", len(decisions), p99(decisions), p99(enqueueTimes))
	if p := p99(enqueueTimes); p > 50*time.Millisecond {
		t.Fatalf("enqueue + routing decision p99 %s > 50 ms", p)
	}
	if p := p99(decisions); p > 50*time.Millisecond {
		t.Fatalf("routing pass p99 %s > 50 ms", p)
	}
}
