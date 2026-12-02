// Package sim generates realistic contact center event streams (the ACD's
// queue and agent events, pbx-control call events, AI sessions and QA
// evaluations) together with the ground truth they imply. Tests use it to check
// that reports match raw event counts; cmd/seed uses it for demo data and
// benchmarks.
package sim

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"math/rand/v2"
	"sort"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/ingest"
)

// Queue is a simulated queue.
type Queue struct {
	ID, Name, Display, Number string
	SLASeconds                int
	ShortAbandonSeconds       int
	MaxWaitSeconds            int    // overflow after this wait (0 = never)
	OverflowTo                string // queue id
}

// Agent is a simulated agent.
type Agent struct {
	ID, Extension, Name string
}

// Config sizes a simulation.
type Config struct {
	TenantID      string
	Start         time.Time // first shift starts at Start + ShiftStart
	Days          int
	ShiftStart    time.Duration // offset from midnight UTC of each day
	ShiftLength   time.Duration
	Queues        []Queue
	Agents        []Agent
	Seed          uint64
	AbandonPerAg  float64 // abandoned contacts per handled contact
	MissRate      float64 // share of offers not answered
	AIShare       float64 // AI sessions per handled contact
	QAShare       float64 // share of handled contacts evaluated
	CallsWithCDRs bool    // also emit call.* events
}

// Contact is the ground truth of one queue visit.
type Contact struct {
	ContactID, CallID, QueueID, AgentID string
	LegStart, Enqueued                  time.Time
	Answered                            bool
	Outcome                             string // completed, abandoned, overflowed
	Short                               bool
	WithinSLA                           bool
	Wait, Talk, ACW                     float64
	Language                            string
}

// Truth is what the events imply.
type Truth struct {
	Legs      []Contact
	Offers    map[string][3]int // agent id -> offers, answered, missed
	OnCall    map[string]float64
	WrapUp    map[string]float64
	Available map[string]float64
	Away      map[string]float64
	Reserved  map[string]float64
	AI        map[string]int // outcome -> count
	QA        []float64      // scores
	Calls     int
}

// Result is the events (in time order) and the truth.
type Result struct {
	Events []Event
	Truth  Truth
}

// Event is one envelope ready to publish.
type Event struct {
	Subject string
	Env     ingest.Envelope
}

// Body returns the JSON envelope.
func (e Event) Body() []byte {
	b, _ := json.Marshal(e.Env)
	return b
}

type gen struct {
	cfg    Config
	rnd    *rand.Rand
	events []Event
	truth  Truth
}

func (g *gen) uuid() string {
	var b [16]byte
	binary.BigEndian.PutUint64(b[:8], g.rnd.Uint64())
	binary.BigEndian.PutUint64(b[8:], g.rnd.Uint64())
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func (g *gen) emit(t time.Time, typ string, data map[string]any) {
	b, _ := json.Marshal(data)
	g.events = append(g.events, Event{
		Subject: "zc." + g.cfg.TenantID + "." + typ,
		Env: ingest.Envelope{
			SpecVersion: "1.0", ID: g.uuid(), Type: "zc." + typ, Source: "sim", Time: t.UTC(),
			TenantID: g.cfg.TenantID, Data: b,
		},
	})
}

func (g *gen) exp(mean float64) float64 { return -mean * math.Log(1-g.rnd.Float64()) }

func secs(d float64) time.Duration { return time.Duration(d * float64(time.Second)) }

func round3(f float64) float64 { return math.Round(f*1000) / 1000 }

// Run generates the simulation.
func Run(cfg Config) *Result {
	g := &gen{cfg: cfg, rnd: rand.New(rand.NewPCG(cfg.Seed, cfg.Seed^0x9e3779b97f4a7c15))}
	g.truth = Truth{Offers: map[string][3]int{}, OnCall: map[string]float64{}, WrapUp: map[string]float64{},
		Available: map[string]float64{}, Away: map[string]float64{}, Reserved: map[string]float64{}, AI: map[string]int{}}
	langs := []string{"en", "en", "en", "ar", "ar"}
	for day := 0; day < cfg.Days; day++ {
		dayStart := cfg.Start.AddDate(0, 0, day).Add(cfg.ShiftStart)
		end := dayStart.Add(cfg.ShiftLength)
		for _, a := range cfg.Agents {
			t := dayStart.Add(secs(g.exp(120)))
			state := func(at time.Time, st, reason string, contact, queue any) {
				g.emit(at, "agent.state_changed", map[string]any{
					"agent_id": a.ID, "extension": a.Extension, "display_name": a.Name, "state": st,
					"previous_state": nil, "reason": nilIfEmpty(reason), "pending_state": nil, "since": at.UTC(),
					"contact_id": contact, "queue_id": queue,
				})
			}
			state(t, "available", "", nil, nil)
			for t.Before(end) {
				idle := g.exp(40)
				t = t.Add(secs(idle))
				g.truth.Available[a.ID] += idle
				if !t.Before(end) {
					break
				}
				if g.rnd.Float64() < 0.04 { // a break
					state(t, "away", "break", nil, nil)
					d := 300 + g.exp(300)
					g.truth.Away[a.ID] += d
					t = t.Add(secs(d))
					state(t, "available", "", nil, nil)
					continue
				}
				q := cfg.Queues[g.rnd.IntN(len(cfg.Queues))]
				cid, call := g.uuid(), g.uuid()
				wait := g.exp(25)
				enq := t.Add(-secs(wait))
				lang := langs[g.rnd.IntN(len(langs))]
				g.emit(enq, "queue.contact.enqueued", map[string]any{
					"contact_id": cid, "queue_id": q.ID, "queue_name": q.Name, "call_id": call, "priority": 0,
					"language": lang, "intent": nil, "required_skills": []string{}, "position": 1, "enqueued_at": enq.UTC(),
				})
				if cfg.CallsWithCDRs {
					g.emit(enq, "call.started", map[string]any{"call_id": call, "direction": "inbound",
						"caller_id_number": "+97150" + fmt.Sprint(1000000+g.rnd.IntN(8999999)), "destination_number": q.Number,
						"extensions": []string{}, "started_at": enq.UTC()})
				}
				g.truth.Offers[a.ID] = add(g.truth.Offers[a.ID], 1, 0, 0)
				ring := 2 + g.rnd.Float64()*6
				state(t, "reserved", "", cid, q.ID)
				g.emit(t, "queue.contact.offered", map[string]any{"contact_id": cid, "queue_id": q.ID, "call_id": call,
					"agent_id": a.ID, "extension": a.Extension, "attempt": 1, "wait_seconds": round3(wait)})
				if g.rnd.Float64() < cfg.MissRate {
					// Ring no answer: agent goes away, caller then abandons.
					ring = 25
					t = t.Add(secs(ring))
					g.truth.Reserved[a.ID] += ring
					g.truth.Offers[a.ID] = add(g.truth.Offers[a.ID], 0, 0, 1)
					g.emit(t, "queue.contact.offer_failed", map[string]any{"contact_id": cid, "queue_id": q.ID, "call_id": call,
						"agent_id": a.ID, "extension": a.Extension, "cause": "no_answer", "wait_seconds": round3(wait + ring)})
					state(t, "away", "no_answer", nil, nil)
					aw := 30 + g.exp(30)
					g.truth.Away[a.ID] += aw
					ab := t.Add(secs(5 + g.exp(10)))
					w := ab.Sub(enq).Seconds()
					g.emit(ab, "queue.contact.abandoned", map[string]any{"contact_id": cid, "queue_id": q.ID, "call_id": call,
						"wait_seconds": round3(w), "short_abandon": false})
					g.truth.Legs = append(g.truth.Legs, Contact{ContactID: cid, CallID: call, QueueID: q.ID, LegStart: enq, Enqueued: enq,
						Outcome: "abandoned", Wait: round3(w), Language: lang})
					t = t.Add(secs(aw))
					state(t, "available", "", nil, nil)
					continue
				}
				t = t.Add(secs(ring))
				g.truth.Reserved[a.ID] += ring
				g.truth.Offers[a.ID] = add(g.truth.Offers[a.ID], 0, 1, 0)
				w := round3(t.Sub(enq).Seconds())
				within := w <= float64(q.SLASeconds)
				g.emit(t, "queue.contact.answered", map[string]any{"contact_id": cid, "queue_id": q.ID, "call_id": call,
					"agent_id": a.ID, "extension": a.Extension, "wait_seconds": w, "within_sla": within})
				state(t, "on_call", "", cid, q.ID)
				talk := 30 + g.exp(150)
				g.truth.OnCall[a.ID] += talk
				t = t.Add(secs(talk))
				g.emit(t, "queue.contact.completed", map[string]any{"contact_id": cid, "queue_id": q.ID, "call_id": call,
					"agent_id": a.ID, "extension": a.Extension, "wait_seconds": w, "talk_seconds": round3(talk)})
				if cfg.CallsWithCDRs {
					g.emit(t, "call.ended", map[string]any{"call_id": call, "direction": "inbound", "extensions": []string{a.Extension},
						"ended_at": t.UTC(), "duration_sec": math.Round(t.Sub(enq).Seconds()), "billsec": math.Round(t.Sub(enq).Seconds()),
						"hangup_cause": "NORMAL_CLEARING", "recording": false})
					g.truth.Calls++
				}
				wrap := 10.0
				state(t, "wrap_up", "", cid, q.ID)
				g.truth.WrapUp[a.ID] += wrap
				g.truth.Legs = append(g.truth.Legs, Contact{ContactID: cid, CallID: call, QueueID: q.ID, AgentID: a.ID, LegStart: enq,
					Enqueued: enq, Answered: true, Outcome: "completed", WithinSLA: within, Wait: w, Talk: round3(talk), ACW: wrap, Language: lang})
				t = t.Add(secs(wrap))
				state(t, "available", "", nil, nil)

				// Extra traffic around this contact: abandons, overflows, AI sessions, QA.
				if g.rnd.Float64() < cfg.AbandonPerAg {
					g.abandon(t, cfg.Queues[g.rnd.IntN(len(cfg.Queues))], langs)
				}
				if g.rnd.Float64() < cfg.AIShare {
					g.aiSession(t)
				}
				if g.rnd.Float64() < cfg.QAShare {
					score := math.Round((50+g.rnd.Float64()*50)*10) / 10
					g.truth.QA = append(g.truth.QA, score)
					g.emit(t.Add(time.Minute), "insight.evaluation_completed", map[string]any{"evaluation_id": g.uuid(), "call_id": call,
						"contact_id": cid, "agent_id": a.ID, "extension": a.Extension, "queue_id": q.ID, "scorecard_id": "sc1",
						"scorecard_name": "Standard", "scorecard_version": 1, "score_pct": score, "passed": score >= 70, "auto_fail": false,
						"evaluator": "ai", "status": "auto", "evaluated_at": t.Add(time.Minute).UTC(), "sections": []any{},
						"customer_sentiment": []string{"positive", "neutral", "negative"}[g.rnd.IntN(3)]})
				}
			}
			state(end.Add(secs(g.rnd.Float64()*60)), "logged_out", "", nil, nil)
		}
	}
	sort.SliceStable(g.events, func(i, j int) bool { return g.events[i].Env.Time.Before(g.events[j].Env.Time) })
	return &Result{Events: g.events, Truth: g.truth}
}

func (g *gen) abandon(t time.Time, q Queue, langs []string) {
	cid, call := g.uuid(), g.uuid()
	lang := langs[g.rnd.IntN(len(langs))]
	g.emit(t, "queue.contact.enqueued", map[string]any{"contact_id": cid, "queue_id": q.ID, "queue_name": q.Name, "call_id": call,
		"priority": 0, "language": lang, "enqueued_at": t.UTC()})
	if q.MaxWaitSeconds > 0 && q.OverflowTo != "" && g.rnd.Float64() < 0.5 {
		// Waits past max wait, overflows to another queue, then abandons there.
		ov := t.Add(time.Duration(q.MaxWaitSeconds) * time.Second)
		g.emit(ov, "queue.contact.overflowed", map[string]any{"contact_id": cid, "from_queue_id": q.ID, "call_id": call,
			"target": map[string]any{"type": "queue", "value": q.OverflowTo}, "reason": "max_wait", "wait_seconds": float64(q.MaxWaitSeconds)})
		g.truth.Legs = append(g.truth.Legs, Contact{ContactID: cid, CallID: call, QueueID: q.ID, LegStart: t, Enqueued: t,
			Outcome: "overflowed", Wait: float64(q.MaxWaitSeconds), Language: lang})
		ov2 := ov.Add(time.Millisecond)
		g.emit(ov2, "queue.contact.enqueued", map[string]any{"contact_id": cid, "queue_id": q.OverflowTo, "call_id": call,
			"priority": 0, "language": lang, "enqueued_at": t.UTC()})
		ab := ov2.Add(secs(1 + g.exp(20)))
		w := round3(ab.Sub(t).Seconds())
		g.emit(ab, "queue.contact.abandoned", map[string]any{"contact_id": cid, "queue_id": q.OverflowTo, "call_id": call,
			"wait_seconds": w, "short_abandon": false})
		g.truth.Legs = append(g.truth.Legs, Contact{ContactID: cid, CallID: call, QueueID: q.OverflowTo, LegStart: ov2, Enqueued: t,
			Outcome: "abandoned", Wait: w, Language: lang})
		return
	}
	w := round3(1 + g.exp(30))
	short := w < float64(q.ShortAbandonSeconds)
	g.emit(t.Add(secs(w)), "queue.contact.abandoned", map[string]any{"contact_id": cid, "queue_id": q.ID, "call_id": call,
		"wait_seconds": w, "short_abandon": short})
	g.truth.Legs = append(g.truth.Legs, Contact{ContactID: cid, CallID: call, QueueID: q.ID, LegStart: t, Enqueued: t,
		Outcome: "abandoned", Short: short, Wait: w, Language: lang})
}

func (g *gen) aiSession(t time.Time) {
	outcomes := []string{"contained", "contained", "contained", "handoff", "handoff", "abandoned", "error"}
	o := outcomes[g.rnd.IntN(len(outcomes))]
	g.truth.AI[o]++
	d := 20 + g.exp(90)
	var reason any
	if o == "handoff" {
		reason = []string{"caller_request", "low_confidence", "policy"}[g.rnd.IntN(3)]
	}
	// The shape the voice agent publishes (ADR 0011): no session_id (one event
	// per session), call_id in the envelope's correlationid, tools_called a list.
	call := g.uuid()
	g.emit(t.Add(secs(d)), "voice.ended", map[string]any{"channel": "voice", "agent_id": "support", "tools_called": []string{"lookup_order"},
		"agent_name": []string{"billing_bot", "card_services_bot"}[g.rnd.IntN(2)], "language": []string{"en", "ar"}[g.rnd.IntN(2)],
		"intent": []string{"balance", "lost_card", "payment"}[g.rnd.IntN(3)], "started_at": t.UTC(), "ended_at": t.Add(secs(d)).UTC(),
		"duration_sec": round3(d), "turns": 2 + g.rnd.IntN(10), "outcome": o, "handoff_reason": reason, "ai_profile": "cascade_local"})
	g.events[len(g.events)-1].Env.Correlation = call
}

func add(a [3]int, x, y, z int) [3]int { return [3]int{a[0] + x, a[1] + y, a[2] + z} }

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}
