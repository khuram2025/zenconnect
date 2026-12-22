package engine

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

type fakeClock struct{ t time.Time }

func (c *fakeClock) Now() time.Time      { return c.t }
func (c *fakeClock) Add(d time.Duration) { c.t = c.t.Add(d) }
func newClock() *fakeClock               { return &fakeClock{t: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)} }
func ptr[T any](v T) *T                  { return &v }

type recSink struct {
	mu       sync.Mutex
	events   []Event
	commands []Command
	contacts []ContactRecord
	statuses []AgentStatusRecord
}

func (s *recSink) Event(_ string, e Event) {
	s.mu.Lock()
	s.events = append(s.events, e)
	s.mu.Unlock()
}
func (s *recSink) Command(_ string, c Command) {
	s.mu.Lock()
	s.commands = append(s.commands, c)
	s.mu.Unlock()
}
func (s *recSink) SaveContact(_ string, r ContactRecord) {
	s.mu.Lock()
	s.contacts = append(s.contacts, r)
	s.mu.Unlock()
}
func (s *recSink) SaveAgentStatus(_ string, r AgentStatusRecord) {
	s.mu.Lock()
	s.statuses = append(s.statuses, r)
	s.mu.Unlock()
}

func (s *recSink) takeCommands() []Command {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.commands
	s.commands = nil
	return c
}

func (s *recSink) eventsOf(typ string) []Event {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Event
	for _, e := range s.events {
		if e.Type == typ {
			out = append(out, e)
		}
	}
	return out
}

const tid = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"

func members(ids ...string) map[string]bool {
	m := map[string]bool{}
	for _, id := range ids {
		m[id] = true
	}
	return m
}

func baseQueue(id, name string, agents ...string) QueueConfig {
	return QueueConfig{
		ID: id, Name: name, DisplayName: name, Number: "80" + fmt.Sprintf("%02d", len(name)%100),
		Strategy: LongestIdle, SLASeconds: 20, ShortAbandonSeconds: 5, RingTimeoutSeconds: 15,
		WrapUpSeconds: 10, NoAnswerAway: true, Enabled: true, Members: members(agents...),
	}
}

func agentCfg(id, ext string, skills map[string]int) AgentConfig {
	return AgentConfig{ID: id, Extension: ext, DisplayName: "Agent " + ext, Enabled: true, Skills: skills}
}

func setup(t *testing.T, cfg Config) (*Engine, *fakeClock, *recSink) {
	t.Helper()
	clk, sink := newClock(), &recSink{}
	return New(tid, clk, sink, cfg), clk, sink
}

func login(t *testing.T, e *Engine, clk *fakeClock, ids ...string) {
	t.Helper()
	for _, id := range ids {
		if r := e.SetAgentState(id, Available, ""); !r.OK {
			t.Fatalf("login %s: %+v", id, r)
		}
		clk.Add(time.Second)
	}
}

func enqueue(t *testing.T, e *Engine, call, queue string) EnqueueResult {
	t.Helper()
	r := e.Enqueue(EnqueueRequest{CallID: call, QueueName: queue, CallerNumber: "+97150000" + call})
	if !r.OK {
		t.Fatalf("enqueue %s: %+v", call, r)
	}
	return r
}

func onlyBridge(t *testing.T, s *recSink) Command {
	t.Helper()
	cmds := s.takeCommands()
	if len(cmds) != 1 || cmds[0].Action != "bridge" {
		t.Fatalf("want one bridge command, got %+v", cmds)
	}
	return cmds[0]
}

func state(e *Engine, id string) AgentState {
	v, _ := e.Agent(id)
	return v.State
}

func TestLongestIdleGetsTheCall(t *testing.T) {
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{baseQueue("q1", "sales", "a1", "a2", "a3")},
		Agents: []AgentConfig{agentCfg("a1", "1001", nil), agentCfg("a2", "1002", nil), agentCfg("a3", "1003", nil)},
	})
	login(t, e, clk, "a2", "a1", "a3") // a2 has been available longest
	enqueue(t, e, "c1", "sales")
	cmd := onlyBridge(t, s)
	if cmd.Data.Target.Value != "1002" || cmd.Data.Attempt != 1 || cmd.Data.RingTimeoutSeconds != 15 {
		t.Fatalf("bridge = %+v", cmd.Data)
	}
	if state(e, "a2") != Reserved {
		t.Fatalf("a2 state = %s", state(e, "a2"))
	}
	enqueue(t, e, "c2", "sales")
	if cmd := onlyBridge(t, s); cmd.Data.Target.Value != "1001" {
		t.Fatalf("second call went to %s", cmd.Data.Target.Value)
	}
}

func TestSkillsAndRequiredSkills(t *testing.T) {
	q := baseQueue("q1", "support", "en1", "ar1", "ar2")
	q.Skills = map[string]int{"support": 3}
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{q},
		Agents: []AgentConfig{
			agentCfg("en1", "1001", map[string]int{"support": 5, "lang_en": 5}),
			agentCfg("ar1", "1002", map[string]int{"support": 2, "lang_ar": 5}),
			agentCfg("ar2", "1003", map[string]int{"support": 4, "lang_ar": 3}),
		},
	})
	login(t, e, clk, "en1", "ar1", "ar2")
	r := e.Enqueue(EnqueueRequest{CallID: "c1", QueueName: "support", RequiredSkills: []string{"lang_ar"}, Language: "ar"})
	if !r.OK {
		t.Fatal(r)
	}
	// en1 lacks lang_ar, ar1's support level 2 < 3: only ar2 qualifies.
	if cmd := onlyBridge(t, s); cmd.Data.Target.Value != "1003" {
		t.Fatalf("went to %s", cmd.Data.Target.Value)
	}
	// Next Arabic call: nobody qualifies (ar1 too junior), so it waits.
	r = e.Enqueue(EnqueueRequest{CallID: "c2", QueueName: "support", RequiredSkills: []string{"lang_ar"}})
	if !r.OK || r.Position != 1 || len(s.takeCommands()) != 0 {
		t.Fatalf("c2 should wait first in line: %+v", r)
	}
	ev := s.eventsOf("queue.contact.enqueued")
	d := ev[0].Data.(map[string]any)
	if d["language"] != "ar" || d["call_id"] != "c1" || ev[0].CorrelationID != r.ContactID && ev[0].CorrelationID == "" {
		t.Fatalf("enqueued event data = %+v", d)
	}
	if _, has := d["caller_number"]; has {
		t.Fatal("caller number must not be in queue events (ADR 0003)")
	}
}

func TestBullseyeRelaxesQueueSkillsButNotRequiredSkills(t *testing.T) {
	q := baseQueue("q1", "tech", "junior")
	q.Skills = map[string]int{"networking": 4}
	q.BullseyeStepSeconds = 30
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{q},
		Agents: []AgentConfig{agentCfg("junior", "1001", map[string]int{"networking": 2})},
	})
	login(t, e, clk, "junior")
	enqueue(t, e, "c1", "tech")
	clk.Add(31 * time.Second) // need 3
	e.Tick()
	if len(s.takeCommands()) != 0 {
		t.Fatal("offered too early")
	}
	clk.Add(30 * time.Second) // need 2
	e.Tick()
	if cmd := onlyBridge(t, s); cmd.Data.Target.Value != "1001" {
		t.Fatal("bullseye did not widen")
	}

	// A required skill (language) is never relaxed.
	r := e.Enqueue(EnqueueRequest{CallID: "c2", QueueName: "tech", RequiredSkills: []string{"lang_ar"}})
	if !r.OK {
		t.Fatal(r)
	}
	e.CallBridged("c1", "", 1, "1001")
	e.CallEnded("c1", "", "NORMAL_CLEARING")
	clk.Add(11 * time.Minute)
	e.Tick()
	for _, c := range s.takeCommands() {
		if c.Action == "bridge" {
			t.Fatal("required skill was relaxed")
		}
	}
}

func TestPriorityThenFIFO(t *testing.T) {
	gq := baseQueue("q1", "general", "a1")
	gq.DefaultPriority = 5
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{gq},
		Agents: []AgentConfig{agentCfg("a1", "1001", nil)},
	})
	e.Enqueue(EnqueueRequest{CallID: "low-old", QueueName: "general", Priority: ptr(1)})
	clk.Add(time.Second)
	e.Enqueue(EnqueueRequest{CallID: "normal", QueueName: "general"})
	clk.Add(time.Second)
	e.Enqueue(EnqueueRequest{CallID: "vip", QueueName: "general", Priority: ptr(9)})
	clk.Add(time.Second)
	r := e.Enqueue(EnqueueRequest{CallID: "low-new", QueueName: "general", Priority: ptr(1)})
	if r.Position != 4 {
		t.Fatalf("low-new position = %d", r.Position)
	}
	var order []string
	login(t, e, clk, "a1")
	for i := 0; i < 4; i++ {
		cmd := onlyBridge(t, s)
		order = append(order, cmd.Data.CallID)
		e.CallBridged(cmd.Data.CallID, cmd.Data.ContactID, cmd.Data.Attempt, "1001")
		e.CallEnded(cmd.Data.CallID, cmd.Data.ContactID, "NORMAL_CLEARING")
		clk.Add(11 * time.Second)
		e.Tick()
	}
	want := []string{"vip", "normal", "low-old", "low-new"}
	if fmt.Sprint(order) != fmt.Sprint(want) {
		t.Fatalf("order = %v, want %v", order, want)
	}
}

func TestStickyAgent(t *testing.T) {
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{baseQueue("q1", "sales", "a1", "a2")},
		Agents: []AgentConfig{agentCfg("a1", "1001", nil), agentCfg("a2", "1002", nil)},
	})
	login(t, e, clk, "a1", "a2")
	// a2 is busy with another call.
	enqueue(t, e, "x", "sales")
	clk.Add(time.Second)
	x := onlyBridge(t, s) // goes to a1 (longest idle)
	if x.Data.Target.Value != "1001" {
		t.Fatal("setup")
	}
	e.CallBridged("x", "", 1, "1001")
	// The returning customer prefers a1, who is on a call: a2 must not take it during the sticky time.
	e.Enqueue(EnqueueRequest{CallID: "c1", QueueName: "sales", PreferredExtension: "1001", StickySeconds: 20})
	if len(s.takeCommands()) != 0 {
		t.Fatal("sticky contact went to someone else")
	}
	clk.Add(21 * time.Second)
	e.Tick()
	if cmd := onlyBridge(t, s); cmd.Data.Target.Value != "1002" {
		t.Fatal("after sticky time any agent may take it")
	}
	// Preferred agent logged out: rule skipped at once.
	e.Enqueue(EnqueueRequest{CallID: "c2", QueueName: "sales", PreferredExtension: "1999", StickySeconds: 60})
	e.CallEnded("x", "", "NORMAL_CLEARING")
	clk.Add(11 * time.Second)
	e.Tick()
	if cmd := onlyBridge(t, s); cmd.Data.CallID != "c2" {
		t.Fatalf("got %+v", cmd)
	}
}

func TestNoAnswerReoffersToNextAgentAndSetsAway(t *testing.T) {
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{baseQueue("q1", "sales", "a1", "a2")},
		Agents: []AgentConfig{agentCfg("a1", "1001", nil), agentCfg("a2", "1002", nil)},
	})
	login(t, e, clk, "a1", "a2")
	enqueue(t, e, "c1", "sales")
	first := onlyBridge(t, s)
	clk.Add(10 * time.Second)
	if !e.BridgeFailed("c1", first.Data.ContactID, 1, "1001", "no_answer") {
		t.Fatal("bridge_failed not applied")
	}
	if v, _ := e.Agent("a1"); v.State != Away || *v.Reason != "no_answer" {
		t.Fatalf("a1 = %+v", v)
	}
	second := onlyBridge(t, s)
	if second.Data.Target.Value != "1002" || second.Data.Attempt != 2 || second.Data.ContactID != first.Data.ContactID {
		t.Fatalf("second offer = %+v", second.Data)
	}
	// A late result of attempt 1 is ignored.
	if e.CallBridged("c1", first.Data.ContactID, 1, "1001") {
		t.Fatal("late bridged of old attempt applied")
	}
	// pbx-control never answers: the ACD's own timer cancels the leg.
	clk.Add(15*time.Second + offerGrace)
	e.Tick()
	cmds := s.takeCommands()
	if len(cmds) != 1 || cmds[0].Action != "cancel_bridge" || cmds[0].Data.Attempt != 2 {
		t.Fatalf("want cancel_bridge for attempt 2, got %+v", cmds)
	}
	if state(e, "a2") != Away {
		t.Fatal("a2 should be away after timeout")
	}
	if len(s.eventsOf("queue.contact.offer_failed")) != 2 {
		t.Fatal("offer_failed events")
	}
	// Unregistered phone: agent away/unregistered even if the queue keeps agents available.
	e.SetAgentState("a1", Available, "")
	cmd := onlyBridge(t, s)
	e.BridgeFailed("c1", cmd.Data.ContactID, cmd.Data.Attempt, "1001", "unregistered")
	if v, _ := e.Agent("a1"); *v.Reason != "unregistered" {
		t.Fatalf("a1 reason = %v", *v.Reason)
	}
}

func TestNoAnswerKeepsAgentAvailableWhenConfigured(t *testing.T) {
	q := baseQueue("q1", "sales", "a1")
	q.NoAnswerAway = false
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}, Agents: []AgentConfig{agentCfg("a1", "1001", nil)}})
	login(t, e, clk, "a1")
	enqueue(t, e, "c1", "sales")
	cmd := onlyBridge(t, s)
	e.BridgeFailed("c1", cmd.Data.ContactID, 1, "1001", "no_answer")
	// Agent stays available and the only agent is offered again.
	if again := onlyBridge(t, s); again.Data.Attempt != 2 {
		t.Fatal("not re-offered")
	}
}

func TestBusyPhoneKeepsAgentAvailableAndPausesOffers(t *testing.T) {
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{baseQueue("q1", "sales", "a1", "a2")}, // no_answer_away is on
		Agents: []AgentConfig{agentCfg("a1", "1001", nil), agentCfg("a2", "1002", nil)},
	})
	login(t, e, clk, "a1")
	enqueue(t, e, "c1", "sales")
	cmd := onlyBridge(t, s)
	e.BridgeFailed("c1", cmd.Data.ContactID, 1, "1001", "busy")
	if state(e, "a1") != Available {
		t.Fatalf("a1 = %s, want available: a busy phone is not a missed call", state(e, "a1"))
	}
	// The command's own error reply says the same again: no effect.
	e.CommandFailed(cmd, "busy")
	clk.Add(phoneBusyPause - time.Second)
	e.Tick()
	if got := s.takeCommands(); len(got) != 0 {
		t.Fatalf("offered to a busy phone: %+v", got)
	}
	// Someone else who logs in gets the caller at once.
	login(t, e, clk, "a2")
	if second := onlyBridge(t, s); second.Data.Target.Value != "1002" {
		t.Fatalf("second offer = %+v", second.Data)
	}
}

func TestBusyPhoneIsOfferedAgainAfterThePause(t *testing.T) {
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{baseQueue("q1", "sales", "a1")},
		Agents: []AgentConfig{agentCfg("a1", "1001", nil)},
	})
	login(t, e, clk, "a1")
	enqueue(t, e, "c1", "sales")
	cmd := onlyBridge(t, s)
	// The error reply can come before the event.
	e.CommandFailed(cmd, "busy")
	if state(e, "a1") != Available {
		t.Fatalf("a1 = %s", state(e, "a1"))
	}
	clk.Add(phoneBusyPause)
	e.Tick()
	if again := onlyBridge(t, s); again.Data.Attempt != 2 {
		t.Fatalf("again = %+v", again.Data)
	}
}

func TestRingAllSkipsABusyPhone(t *testing.T) {
	q := baseQueue("q1", "sales", "a1", "a2")
	q.Strategy = RingAll
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q},
		Agents: []AgentConfig{agentCfg("a1", "1001", nil), agentCfg("a2", "1002", nil)}})
	login(t, e, clk, "a1", "a2")
	enqueue(t, e, "c1", "sales")
	d := onlyBridge(t, s).Data
	e.BridgeFailed("c1", d.ContactID, d.Targets[0].Attempt, d.Targets[0].Value, "busy")
	e.BridgeFailed("c1", d.ContactID, d.Targets[1].Attempt, d.Targets[1].Value, "no_answer")
	clk.Add(ringAllPause)
	e.Tick()
	next := onlyBridge(t, s).Data
	if len(next.Targets) != 1 || next.Targets[0].Value != d.Targets[1].Value {
		t.Fatalf("second round = %+v", next.Targets)
	}
}

func TestAnswerWrapUpAndStats(t *testing.T) {
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{baseQueue("q1", "sales", "a1")},
		Agents: []AgentConfig{agentCfg("a1", "1001", nil)},
	})
	login(t, e, clk, "a1")
	enqueue(t, e, "c1", "sales")
	cmd := onlyBridge(t, s)
	clk.Add(8 * time.Second)
	e.CallBridged("c1", cmd.Data.ContactID, 1, "1001")
	if state(e, "a1") != OnCall {
		t.Fatal("not on call")
	}
	clk.Add(120 * time.Second)
	e.CallEnded("c1", "", "NORMAL_CLEARING")
	if state(e, "a1") != WrapUp {
		t.Fatal("not in wrap-up")
	}
	clk.Add(9 * time.Second)
	e.Tick()
	if state(e, "a1") != WrapUp {
		t.Fatal("wrap-up ended early")
	}
	clk.Add(time.Second)
	e.Tick()
	if state(e, "a1") != Available {
		t.Fatal("wrap-up did not end")
	}
	// Caller 2 waits 30 s (outside SLA) and is answered; caller 3 abandons after 3 s (short); caller 4 abandons after 40 s.
	enqueue(t, e, "c2", "sales")
	cmd = onlyBridge(t, s)
	e.BridgeFailed("c2", cmd.Data.ContactID, 1, "1001", "no_answer")
	clk.Add(30 * time.Second)
	e.SetAgentState("a1", Available, "")
	cmd = onlyBridge(t, s)
	e.CallBridged("c2", cmd.Data.ContactID, cmd.Data.Attempt, "1001")
	enqueue(t, e, "c3", "sales")
	clk.Add(3 * time.Second)
	e.CallEnded("c3", "", "ORIGINATOR_CANCEL")
	enqueue(t, e, "c4", "sales")
	clk.Add(40 * time.Second)
	e.CallEnded("c4", "", "ORIGINATOR_CANCEL")

	snap := e.Snapshot()
	st := snap.Queues[0]
	d := st.Today
	if d.Offered != 4 || d.Answered != 2 || d.AnsweredWithinSLA != 1 || d.Abandoned != 2 || d.ShortAbandoned != 1 {
		t.Fatalf("counters = %+v", d)
	}
	// SL = 1 / (2 + 2 - 1) = 33.3 %
	if st.ServiceLevelPct == nil || *st.ServiceLevelPct != 33.3 {
		t.Fatalf("service level = %v", st.ServiceLevelPct)
	}
	if *st.AvgWaitSeconds != 19 { // (8 + 30) / 2
		t.Fatalf("avg wait = %v", *st.AvgWaitSeconds)
	}
	if st.Agents.OnCall != 1 || st.Agents.LoggedIn != 1 {
		t.Fatalf("agents = %+v", st.Agents)
	}
	ab := s.eventsOf("queue.contact.abandoned")
	if len(ab) != 2 || ab[0].Data.(map[string]any)["short_abandon"] != true {
		t.Fatalf("abandoned events = %+v", ab)
	}
}

func TestPendingAwayAfterCall(t *testing.T) {
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{baseQueue("q1", "sales", "a1")},
		Agents: []AgentConfig{agentCfg("a1", "1001", nil)},
	})
	login(t, e, clk, "a1")
	enqueue(t, e, "c1", "sales")
	cmd := onlyBridge(t, s)
	e.CallBridged("c1", cmd.Data.ContactID, 1, "1001")
	r := e.SetAgentState("a1", Away, "lunch")
	if !r.OK || !r.Pending || r.State != OnCall {
		t.Fatalf("pending result = %+v", r)
	}
	if r := e.SetAgentState("a1", Away, "nap"); r.OK {
		t.Fatal("unknown reason accepted")
	}
	if r := e.SetAgentState("a1", OnCall, ""); r.OK {
		t.Fatal("people must not set on_call")
	}
	e.CallEnded("c1", "", "NORMAL_CLEARING")
	clk.Add(10 * time.Second)
	e.Tick()
	if v, _ := e.Agent("a1"); v.State != Away || *v.Reason != "lunch" || v.PendingState != nil {
		t.Fatalf("after wrap-up = %+v", v)
	}
	// Pending logout while reserved, applied when the caller hangs up during ringing.
	e.SetAgentState("a1", Available, "")
	enqueue(t, e, "c2", "sales")
	onlyBridge(t, s)
	e.SetAgentState("a1", LoggedOut, "")
	e.CallEnded("c2", "", "ORIGINATOR_CANCEL")
	if state(e, "a1") != LoggedOut {
		t.Fatal("pending logout not applied")
	}
}

func TestOverflowToQueueAndTransfer(t *testing.T) {
	sales := baseQueue("q1", "sales")
	sales.MaxWaitSeconds = 60
	sales.Overflow = &Target{Type: "queue", Value: "q2"}
	backup := baseQueue("q2", "backup", "b1")
	backup.MaxWaitSeconds = 30
	backup.Overflow = &Target{Type: "voicemail", Value: "1005"}
	e, clk, s := setup(t, Config{Queues: []QueueConfig{sales, backup}, Agents: []AgentConfig{agentCfg("b1", "1009", nil)}})

	enqueue(t, e, "c1", "sales")
	clk.Add(59 * time.Second)
	e.Tick()
	if len(s.eventsOf("queue.contact.overflowed")) != 0 {
		t.Fatal("overflowed early")
	}
	clk.Add(time.Second)
	e.Tick()
	ov := s.eventsOf("queue.contact.overflowed")
	if len(ov) != 1 || ov[0].Data.(map[string]any)["reason"] != "max_wait" {
		t.Fatalf("overflow events = %+v", ov)
	}
	snap := e.Snapshot()
	if len(snap.Contacts) != 1 || snap.Contacts[0].QueueID != "q2" {
		t.Fatalf("contact not in backup: %+v", snap.Contacts)
	}
	// pbx-control learns the new queue's prompts and recording rule.
	if cmds := s.takeCommands(); len(cmds) != 1 || cmds[0].Action != "queue_media" || cmds[0].Data.QueueID != "q2" ||
		cmds[0].Data.Media == nil || cmds[0].Data.Media.Recording != RecordingPolicy {
		t.Fatalf("queue_media = %+v", cmds)
	}
	// Nobody in backup either: after 30 s more the caller goes to voicemail.
	clk.Add(30 * time.Second)
	e.Tick()
	cmds := s.takeCommands()
	if len(cmds) != 1 || cmds[0].Action != "transfer" || cmds[0].Data.Target.Type != "voicemail" || cmds[0].Data.Target.Value != "1005" {
		t.Fatalf("transfer = %+v", cmds)
	}
	if len(e.Snapshot().Contacts) != 0 {
		t.Fatal("contact still queued after transfer")
	}
	last := s.contacts[len(s.contacts)-1]
	if last.Outcome != OutcomeOverflowed || last.OverflowTarget.Value != "1005" {
		t.Fatalf("contact record = %+v", last)
	}
	// IVR timeout override: the flow's own limit and target win.
	e.Enqueue(EnqueueRequest{CallID: "c2", QueueName: "sales", MaxWaitSeconds: 20, OnTimeout: &Target{Type: "ivr", Value: "flow1:menu"}})
	clk.Add(20 * time.Second)
	e.Tick()
	cmds = s.takeCommands()
	if len(cmds) != 1 || cmds[0].Data.Target.Type != "ivr" {
		t.Fatalf("ivr timeout = %+v", cmds)
	}
}

func TestQueueFullNoAgentsDisabledUnknown(t *testing.T) {
	q := baseQueue("q1", "sales", "a1")
	q.MaxWaiting = 1
	q.Overflow = &Target{Type: "voicemail", Value: "1005"}
	q2 := baseQueue("q2", "night", "a2")
	q2.OverflowWhenNoAgents = true
	q2.Overflow = &Target{Type: "voicemail", Value: "1006"}
	q3 := baseQueue("q3", "closed")
	q3.Enabled = false
	e, clk, _ := setup(t, Config{Queues: []QueueConfig{q, q2, q3}, Agents: []AgentConfig{agentCfg("a1", "1001", nil), agentCfg("a2", "1002", nil)}})
	enqueue(t, e, "c1", "sales")
	r := e.Enqueue(EnqueueRequest{CallID: "c2", QueueName: "sales"})
	if r.OK || r.Code != "queue_full" || r.Fallback.Value != "1005" {
		t.Fatalf("full = %+v", r)
	}
	r = e.Enqueue(EnqueueRequest{CallID: "c3", QueueName: "night"})
	if r.OK || r.Code != "no_agents" || r.Fallback.Value != "1006" {
		t.Fatalf("no agents = %+v", r)
	}
	if r := e.Enqueue(EnqueueRequest{CallID: "c4", QueueName: "closed"}); r.Code != "queue_disabled" {
		t.Fatalf("disabled = %+v", r)
	}
	if r := e.Enqueue(EnqueueRequest{CallID: "c5", QueueName: "nope"}); r.Code != "unknown_queue" {
		t.Fatalf("unknown = %+v", r)
	}
	if r := e.Enqueue(EnqueueRequest{CallID: "c6", QueueName: "sales", QueueNumber: "8000"}); r.Code != "invalid" {
		t.Fatalf("two selectors = %+v", r)
	}
	if r := e.Enqueue(EnqueueRequest{CallID: "c7", QueueName: "sales", Priority: ptr(10)}); r.Code != "invalid" {
		t.Fatalf("priority 10 = %+v", r)
	}
	// Idempotent: same call id returns the same contact.
	a := e.Enqueue(EnqueueRequest{CallID: "c1", QueueName: "sales"})
	if !a.OK || a.Position != 1 {
		t.Fatalf("re-enqueue = %+v", a)
	}
	// Last agent logs out of a no-agents queue: waiting callers overflow.
	login(t, e, clk, "a2")
	e.SetAgentState("a2", Away, "break")
	r = e.Enqueue(EnqueueRequest{CallID: "c8", QueueName: "night"})
	if !r.OK {
		t.Fatal(r)
	}
	e.SetAgentState("a2", LoggedOut, "")
	e.Tick()
	if len(e.Snapshot().Contacts) != 1 { // only c1 remains
		t.Fatalf("contacts = %+v", e.Snapshot().Contacts)
	}
}

func TestStrategies(t *testing.T) {
	fq := baseQueue("q1", "fewest", "a1", "a2")
	fq.Strategy = FewestAnswered
	fq.WrapUpSeconds = 0
	e, clk, s := setup(t, Config{Queues: []QueueConfig{fq}, Agents: []AgentConfig{agentCfg("a1", "1001", nil), agentCfg("a2", "1002", nil)}})
	e.RestoreAnswered(map[string]int{"a1": 5, "a2": 2})
	login(t, e, clk, "a1", "a2") // a1 longest idle but answered more
	enqueue(t, e, "c1", "fewest")
	if cmd := onlyBridge(t, s); cmd.Data.Target.Value != "1002" {
		t.Fatal("fewest_answered picked the busier agent")
	}

	mq := baseQueue("q1", "skilled", "a1", "a2")
	mq.Strategy = MostSkilled
	mq.Skills = map[string]int{"billing": 1}
	e, clk, s = setup(t, Config{Queues: []QueueConfig{mq}, Agents: []AgentConfig{
		agentCfg("a1", "1001", map[string]int{"billing": 2}),
		agentCfg("a2", "1002", map[string]int{"billing": 5}),
	}})
	login(t, e, clk, "a1", "a2")
	enqueue(t, e, "c1", "skilled")
	if cmd := onlyBridge(t, s); cmd.Data.Target.Value != "1002" {
		t.Fatal("most_skilled picked the junior agent")
	}
}

func TestCommandFailureRetriesWithoutPunishingAgent(t *testing.T) {
	e, clk, s := setup(t, Config{Queues: []QueueConfig{baseQueue("q1", "sales", "a1")}, Agents: []AgentConfig{agentCfg("a1", "1001", nil)}})
	login(t, e, clk, "a1")
	enqueue(t, e, "c1", "sales")
	cmd := onlyBridge(t, s)
	e.CommandFailed(cmd, "timeout")
	if state(e, "a1") != Available || len(s.takeCommands()) != 0 {
		t.Fatal("should wait before retrying")
	}
	clk.Add(commandRetryDelay)
	e.Tick()
	cmd = onlyBridge(t, s)
	if cmd.Data.Attempt != 2 {
		t.Fatal("retry attempt")
	}
	e.CommandFailed(cmd, "call_gone")
	if len(e.Snapshot().Contacts) != 0 || state(e, "a1") != Available {
		t.Fatal("call_gone should abandon the contact and free the agent")
	}
}

func TestConfigChangeKeepsLiveStateAndDropsDeletedAgentAfterCall(t *testing.T) {
	cfg := Config{Queues: []QueueConfig{baseQueue("q1", "sales", "a1", "a2")}, Agents: []AgentConfig{agentCfg("a1", "1001", nil), agentCfg("a2", "1002", nil)}}
	e, clk, s := setup(t, cfg)
	login(t, e, clk, "a1", "a2")
	enqueue(t, e, "c1", "sales")
	cmd := onlyBridge(t, s)
	e.CallBridged("c1", cmd.Data.ContactID, 1, "1001")
	// Delete a1 while on a call, rename the queue.
	q := baseQueue("q1", "sales_team", "a2")
	e.ApplyConfig(Config{Queues: []QueueConfig{q}, Agents: []AgentConfig{agentCfg("a2", "1002", nil)}})
	if state(e, "a1") != OnCall || state(e, "a2") != Available {
		t.Fatal("live state lost")
	}
	e.CallEnded("c1", "", "NORMAL_CLEARING")
	clk.Add(10 * time.Second)
	e.Tick()
	if _, ok := e.Agent("a1"); ok {
		t.Fatal("deleted agent kept after its call")
	}
	if r := e.Enqueue(EnqueueRequest{CallID: "c2", QueueName: "sales_team"}); !r.OK {
		t.Fatal("renamed queue not found")
	}
}

func TestRestoreAfterRestart(t *testing.T) {
	cfg := Config{Queues: []QueueConfig{baseQueue("q1", "sales", "a1", "a2")}, Agents: []AgentConfig{agentCfg("a1", "1001", nil), agentCfg("a2", "1002", nil)}}
	e, clk, s := setup(t, cfg)
	e.RestoreAgent(AgentStatusRecord{AgentID: "a1", State: OnCall, Since: clk.Now()})
	e.RestoreAgent(AgentStatusRecord{AgentID: "a2", State: Available, Since: clk.Now()})
	if v, _ := e.Agent("a1"); v.State != Away || *v.Reason != "recovering" {
		t.Fatalf("a1 = %+v", v)
	}
	ok := e.RestoreContact(ContactRecord{ID: "k1", QueueID: "q1", CallID: "c1", Status: StatusOffered, Attempts: 1, EnqueuedAt: clk.Now(), QueueEnteredAt: clk.Now()})
	if !ok {
		t.Fatal("restore contact")
	}
	e.Kick()
	cmds := s.takeCommands()
	if len(cmds) != 2 || cmds[0].Action != "cancel_bridge" || cmds[1].Action != "bridge" || cmds[1].Data.Attempt != 2 || cmds[1].Data.Target.Value != "1002" {
		t.Fatalf("commands after restore = %+v", cmds)
	}
}

func TestDayRollover(t *testing.T) {
	e, clk, s := setup(t, Config{Queues: []QueueConfig{baseQueue("q1", "sales")}})
	enqueue(t, e, "c1", "sales")
	e.CallEnded("c1", "", "x")
	clk.t = time.Date(2026, 12, 3, 0, 0, 1, 0, time.UTC)
	e.Tick()
	if d := e.Snapshot().Queues[0].Today; d.Offered != 0 || d.Abandoned != 0 {
		t.Fatalf("counters not reset: %+v", d)
	}
	if len(s.eventsOf("queue.stats_updated")) == 0 {
		t.Fatal("no stats published")
	}
}

func TestStatsThrottle(t *testing.T) {
	e, clk, s := setup(t, Config{Queues: []QueueConfig{baseQueue("q1", "sales")}})
	e.Tick()
	n := len(s.eventsOf("queue.stats_updated"))
	for i := 0; i < 3; i++ {
		enqueue(t, e, fmt.Sprintf("c%d", i), "sales")
		clk.Add(100 * time.Millisecond)
		e.Tick()
	}
	if got := len(s.eventsOf("queue.stats_updated")) - n; got != 0 {
		t.Fatalf("published %d stats within a second", got)
	}
	clk.Add(time.Second)
	e.Tick()
	ev := s.eventsOf("queue.stats_updated")
	if len(ev)-n != 1 || !ev[len(ev)-1].CoreOnly {
		t.Fatal("stats not published once after a second, core NATS only")
	}
	if st := ev[len(ev)-1].Data.(QueueStats); st.Waiting != 3 || st.LongestWaitSeconds != 1 {
		t.Fatalf("stats = %+v", st)
	}
}

func TestStatsQueryAndOutboundReason(t *testing.T) {
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{baseQueue("q1", "sales", "a1"), baseQueue("q2", "campaign", "a1")},
		Agents: []AgentConfig{agentCfg("a1", "1001", nil)},
	})
	login(t, e, clk, "a1")
	if r := e.SetAgentState("a1", Away, "outbound"); !r.OK {
		t.Fatalf("outbound reason refused: %+v", r)
	}
	enqueue(t, e, "c1", "sales")
	if len(s.takeCommands()) != 0 {
		t.Fatal("agent away/outbound was offered a call")
	}
	all, ok := e.Stats("")
	if !ok || len(all) != 2 || all[0].Name != "campaign" || all[1].Waiting != 1 || all[1].Agents.Away != 1 {
		t.Fatalf("stats = %+v", all)
	}
	if one, ok := e.Stats("q1"); !ok || len(one) != 1 || one[0].QueueID != "q1" {
		t.Fatalf("one = %+v", one)
	}
	if _, ok := e.Stats("nope"); ok {
		t.Fatal("unknown queue")
	}
}

func TestShortMaxWaitFiresWithinOneTick(t *testing.T) {
	e, clk, s := setup(t, Config{Queues: []QueueConfig{baseQueue("q1", "campaign")}})
	e.Enqueue(EnqueueRequest{CallID: "c1", QueueName: "campaign", MaxWaitSeconds: 2, OnTimeout: &Target{Type: "hangup"}})
	fired := time.Duration(0)
	for el := time.Duration(0); el < 3*time.Second; el += 250 * time.Millisecond {
		clk.Add(250 * time.Millisecond)
		e.Tick()
		if cmds := s.takeCommands(); len(cmds) == 1 && cmds[0].Action == "transfer" {
			fired = el + 250*time.Millisecond
			break
		}
	}
	if fired < 2*time.Second || fired > 2250*time.Millisecond {
		t.Fatalf("2 s limit fired at %s", fired)
	}
}

func TestOnTimeoutPlayIsSentAsTransfer(t *testing.T) {
	e, clk, s := setup(t, Config{Queues: []QueueConfig{baseQueue("q1", "campaign")}})
	r := e.Enqueue(EnqueueRequest{CallID: "c1", QueueName: "campaign", MaxWaitSeconds: 2, OnTimeout: &Target{Type: "play", Value: "abandon_gb"}})
	if !r.OK {
		t.Fatalf("enqueue with on_timeout play refused: %+v", r)
	}
	for i := 0; i < 12; i++ {
		clk.Add(250 * time.Millisecond)
		e.Tick()
		if cmds := s.takeCommands(); len(cmds) == 1 {
			if cmds[0].Action != "transfer" || cmds[0].Data.Target == nil || cmds[0].Data.Target.Type != "play" || cmds[0].Data.Target.Value != "abandon_gb" {
				t.Fatalf("command = %+v", cmds[0])
			}
			return
		}
	}
	t.Fatal("on_timeout play never fired")
}
