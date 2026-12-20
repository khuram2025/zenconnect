package engine

import (
	"testing"
	"time"
)

// Queue parity (ADR 0005 section 12): ordered round robin, hunt, ring-all,
// 3CX-style timers, SLA off, prompts and recording rules. Synthetic data only.

func orderedQueue(id, name string, strategy Strategy, order ...string) QueueConfig {
	q := baseQueue(id, name, order...)
	q.Strategy = strategy
	q.MemberOrder = order
	q.RingTimeoutSeconds = 30
	q.WrapUpSeconds = 2
	return q
}

func agentsFor(ids ...string) []AgentConfig {
	var out []AgentConfig
	for i, id := range ids {
		out = append(out, agentCfg(id, "10"+string(rune('1'+i))+"0", nil))
	}
	return out
}

// answerAndEnd plays pbx-control: the agent answers, the call ends, wrap-up runs out.
func answerAndEnd(t *testing.T, e *Engine, clk *fakeClock, cmd Command) {
	t.Helper()
	if !e.CallBridged(cmd.Data.CallID, cmd.Data.ContactID, cmd.Data.Attempt, cmd.Data.Target.Value) {
		t.Fatalf("bridged refused for %+v", cmd.Data)
	}
	clk.Add(10 * time.Second)
	e.CallEnded(cmd.Data.CallID, cmd.Data.ContactID, "NORMAL_CLEARING")
	clk.Add(2 * time.Second)
	e.Tick()
}

func TestRoundRobinFollowsMemberOrder(t *testing.T) {
	// Member order a3, a1, a2 (not id order). Every agent stays free, so a
	// longest-idle queue would not rotate like this.
	q := orderedQueue("q1", "sales", RoundRobin, "a3", "a1", "a2")
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1", "a2", "a3")})
	login(t, e, clk, "a1", "a2", "a3")
	ext := map[string]string{"1010": "a1", "1020": "a2", "1030": "a3"}
	var got []string
	for i, call := range []string{"c1", "c2", "c3", "c4", "c5"} {
		enqueue(t, e, call, "sales")
		cmd := onlyBridge(t, s)
		got = append(got, ext[cmd.Data.Target.Value])
		if cmd.Data.RingTimeoutSeconds != 30 {
			t.Fatalf("call %d rings %d s, want 30", i, cmd.Data.RingTimeoutSeconds)
		}
		answerAndEnd(t, e, clk, cmd)
		s.takeCommands()
	}
	want := []string{"a3", "a1", "a2", "a3", "a1"}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("round robin order = %v, want %v", got, want)
		}
	}
}

func TestRoundRobinSkipsBusyAndMissedAgents(t *testing.T) {
	q := orderedQueue("q1", "sales", RoundRobin, "a1", "a2", "a3")
	q.NoAnswerAway = false
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1", "a2", "a3")})
	login(t, e, clk, "a1", "a2", "a3")
	enqueue(t, e, "c1", "sales")
	first := onlyBridge(t, s) // a1, stays on the call
	if first.Data.Target.Value != "1010" {
		t.Fatalf("first = %s", first.Data.Target.Value)
	}
	e.CallBridged("c1", first.Data.ContactID, first.Data.Attempt, "1010")
	enqueue(t, e, "c2", "sales")
	second := onlyBridge(t, s)
	if second.Data.Target.Value != "1020" {
		t.Fatalf("second = %s, want 1020", second.Data.Target.Value)
	}
	// 1020 does not answer: the same caller goes on to the next member, 1030.
	e.BridgeFailed("c2", second.Data.ContactID, second.Data.Attempt, "1020", "no_answer")
	third := onlyBridge(t, s)
	if third.Data.Target.Value != "1030" || third.Data.Attempt != 2 {
		t.Fatalf("after no answer = %+v", third.Data)
	}
	if state(e, "a2") != Available {
		t.Fatalf("a2 = %s (no_answer_away is off)", state(e, "a2"))
	}
}

func TestHuntAlwaysStartsAtTheTop(t *testing.T) {
	q := orderedQueue("q1", "sales", Hunt, "a2", "a1")
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1", "a2")})
	login(t, e, clk, "a1", "a2")
	for _, call := range []string{"c1", "c2", "c3"} {
		enqueue(t, e, call, "sales")
		cmd := onlyBridge(t, s)
		if cmd.Data.Target.Value != "1020" {
			t.Fatalf("%s went to %s, want the first member 1020", call, cmd.Data.Target.Value)
		}
		answerAndEnd(t, e, clk, cmd)
		s.takeCommands()
	}
	// While the first member is busy the second one gets the call.
	enqueue(t, e, "c4", "sales")
	busy := onlyBridge(t, s)
	e.CallBridged("c4", busy.Data.ContactID, busy.Data.Attempt, "1020")
	enqueue(t, e, "c5", "sales")
	if cmd := onlyBridge(t, s); cmd.Data.Target.Value != "1010" {
		t.Fatalf("c5 went to %s, want 1010", cmd.Data.Target.Value)
	}
}

func ringAllSetup(t *testing.T) (*Engine, *fakeClock, *recSink) {
	q := orderedQueue("q1", "sales", RingAll, "a2", "a1", "a3")
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1", "a2", "a3")})
	login(t, e, clk, "a1", "a2", "a3")
	return e, clk, s
}

func TestRingAllOneWinnerOthersReleased(t *testing.T) {
	e, clk, s := ringAllSetup(t)
	enqueue(t, e, "c1", "sales")
	cmd := onlyBridge(t, s)
	d := cmd.Data
	if len(d.Targets) != 3 || d.Targets[0].Value != "1020" || d.Targets[1].Value != "1010" || d.Targets[2].Value != "1030" {
		t.Fatalf("targets = %+v (member order a2, a1, a3)", d.Targets)
	}
	if d.Attempt != 1 || d.Targets[0].Attempt != 1 || d.Targets[1].Attempt != 2 || d.Targets[2].Attempt != 3 {
		t.Fatalf("attempts = %d %+v", d.Attempt, d.Targets)
	}
	if d.Target == nil || d.Target.Value != "1020" || d.RingTimeoutSeconds != 30 {
		t.Fatalf("target/ring = %+v %d", d.Target, d.RingTimeoutSeconds)
	}
	for _, id := range []string{"a1", "a2", "a3"} {
		if state(e, id) != Reserved {
			t.Fatalf("%s = %s, want reserved", id, state(e, id))
		}
	}
	if n := len(s.eventsOf("queue.contact.offered")); n != 3 {
		t.Fatalf("offered events = %d, want one per agent", n)
	}
	snap := e.Snapshot()
	if len(snap.Contacts[0].RingingAgents) != 3 || snap.Contacts[0].AgentID != nil {
		t.Fatalf("snapshot contact = %+v", snap.Contacts[0])
	}
	// A late result for a stale attempt is ignored.
	if e.CallBridged("c1", d.ContactID, 9, "1010") {
		t.Fatal("unknown attempt accepted")
	}
	clk.Add(4 * time.Second)
	// 1010 (attempt 2) answers first.
	if !e.CallBridged("c1", d.ContactID, 2, "1010") {
		t.Fatal("winner refused")
	}
	if state(e, "a1") != OnCall || state(e, "a2") != Available || state(e, "a3") != Available {
		t.Fatalf("states a1=%s a2=%s a3=%s", state(e, "a1"), state(e, "a2"), state(e, "a3"))
	}
	ans := s.eventsOf("queue.contact.answered")
	if len(ans) != 1 || ans[0].Data.(map[string]any)["agent_id"] != "a1" || ans[0].Data.(map[string]any)["within_sla"] != true {
		t.Fatalf("answered = %+v", ans)
	}
	fails := s.eventsOf("queue.contact.offer_failed")
	if len(fails) != 2 {
		t.Fatalf("offer_failed = %+v", fails)
	}
	for _, f := range fails {
		if f.Data.(map[string]any)["cause"] != "answered_elsewhere" {
			t.Fatalf("loser cause = %+v", f.Data)
		}
	}
	// The second answer of the same round is too late.
	if e.CallBridged("c1", d.ContactID, 3, "1030") {
		t.Fatal("second winner accepted")
	}
	// The losers are free for the next caller; ring-all rings both.
	enqueue(t, e, "c2", "sales")
	next := onlyBridge(t, s)
	if len(next.Data.Targets) != 2 || next.Data.Targets[0].Value != "1020" || next.Data.Targets[1].Value != "1030" {
		t.Fatalf("next round = %+v", next.Data.Targets)
	}
	// Wrap-up of 2 s after the first call.
	e.CallEnded("c1", d.ContactID, "NORMAL_CLEARING")
	if state(e, "a1") != WrapUp {
		t.Fatalf("a1 = %s, want wrap_up", state(e, "a1"))
	}
	clk.Add(1900 * time.Millisecond)
	e.Tick()
	if state(e, "a1") != WrapUp {
		t.Fatal("wrap-up ended early")
	}
	clk.Add(100 * time.Millisecond)
	e.Tick()
	if state(e, "a1") != Available {
		t.Fatalf("a1 = %s after 2 s wrap-up", state(e, "a1"))
	}
}

func TestRingAllLegFailuresAndRetry(t *testing.T) {
	e, clk, s := ringAllSetup(t)
	enqueue(t, e, "c1", "sales")
	d := onlyBridge(t, s).Data
	// 1020 rejects: it alone drops out (back to available, not away); the others keep ringing.
	if !e.BridgeFailed("c1", d.ContactID, 1, "1020", "rejected") {
		t.Fatal("leg failure refused")
	}
	if state(e, "a2") != Available || state(e, "a1") != Reserved || state(e, "a3") != Reserved {
		t.Fatalf("after one leg failed: a1=%s a2=%s a3=%s", state(e, "a1"), state(e, "a2"), state(e, "a3"))
	}
	if len(s.takeCommands()) != 0 {
		t.Fatal("no new bridge while the round still rings")
	}
	// 1030's phone is not registered: away. 1010 does not answer.
	e.BridgeFailed("c1", d.ContactID, 3, "1030", "unregistered")
	e.BridgeFailed("c1", d.ContactID, 2, "1010", "no_answer")
	if state(e, "a3") != Away || state(e, "a1") != Available {
		t.Fatalf("a1=%s a3=%s", state(e, "a1"), state(e, "a3"))
	}
	if len(s.takeCommands()) != 0 {
		t.Fatal("re-rang at once; want a pause after a failed round")
	}
	clk.Add(ringAllPause)
	e.Tick()
	again := onlyBridge(t, s).Data
	if len(again.Targets) != 2 || again.Attempt != 4 || again.Targets[1].Attempt != 5 {
		t.Fatalf("second round = %+v", again)
	}
	// Nobody answers within the ring time (+5 s grace): the ACD cancels the whole round.
	clk.Add(35 * time.Second)
	e.Tick()
	cmds := s.takeCommands()
	if len(cmds) != 1 || cmds[0].Action != "cancel_bridge" || cmds[0].Data.Attempt != 4 {
		t.Fatalf("timeout commands = %+v", cmds)
	}
	if state(e, "a1") != Available || state(e, "a2") != Available {
		t.Fatalf("after timeout a1=%s a2=%s", state(e, "a1"), state(e, "a2"))
	}
	// The caller hangs up during the next round: everybody is freed, the contact is abandoned.
	clk.Add(ringAllPause)
	e.Tick()
	third := onlyBridge(t, s).Data
	e.CallEnded("c1", third.ContactID, "ORIGINATOR_CANCEL")
	if state(e, "a1") != Available || state(e, "a2") != Available || len(e.Snapshot().Contacts) != 0 {
		t.Fatal("hang-up during ring-all did not free the agents")
	}
	if len(s.eventsOf("queue.contact.abandoned")) != 1 {
		t.Fatal("no abandoned event")
	}
}

func TestRingAllCommandFailure(t *testing.T) {
	e, clk, s := ringAllSetup(t)
	enqueue(t, e, "c1", "sales")
	cmd := onlyBridge(t, s)
	e.CommandFailed(cmd, "timeout")
	for _, id := range []string{"a1", "a2", "a3"} {
		if state(e, id) != Available {
			t.Fatalf("%s = %s", id, state(e, id))
		}
	}
	if len(s.takeCommands()) != 0 {
		t.Fatal("retried at once")
	}
	clk.Add(ringAllPause)
	e.Tick()
	if c := onlyBridge(t, s); len(c.Data.Targets) != 3 {
		t.Fatalf("retry = %+v", c.Data)
	}
}

func TestRingAllDigitalContactGetsOneAgent(t *testing.T) {
	q := orderedQueue("q1", "sales", RingAll, "a1", "a2")
	q.Channels = map[string]bool{ChannelVoice: true, ChannelChat: true}
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1", "a2")})
	login(t, e, clk, "a1", "a2")
	r := e.Enqueue(EnqueueRequest{Channel: ChannelChat, ConversationID: "conv1", QueueName: "sales"})
	if !r.OK || r.Media != nil {
		t.Fatalf("enqueue = %+v", r)
	}
	cmds := s.takeCommands()
	if len(cmds) != 1 || cmds[0].Action != "offer" || len(cmds[0].Data.Targets) != 0 {
		t.Fatalf("chat offer = %+v", cmds)
	}
}

// The values of a queue moved over from 3CX: ring 30 s, wrap-up 2 s, wait at
// most 300 s then the caller goes to an extension, no service level.
func migratedQueue() QueueConfig {
	q := orderedQueue("q1", "support", RingAll, "a1", "a2")
	q.MaxWaitSeconds = 300
	q.Overflow = &Target{Type: "extension", Value: "1005"}
	q.SLASeconds = 0
	return q
}

func TestMaxWaitOverflowToExtension(t *testing.T) {
	e, clk, s := setup(t, Config{Queues: []QueueConfig{migratedQueue()}, Agents: agentsFor("a1", "a2")})
	enqueue(t, e, "c1", "support") // nobody logged in: the caller waits
	clk.Add(299 * time.Second)
	e.Tick()
	if len(s.takeCommands()) != 0 {
		t.Fatal("left before 300 s")
	}
	clk.Add(time.Second)
	e.Tick()
	cmds := s.takeCommands()
	if len(cmds) != 1 || cmds[0].Action != "transfer" || cmds[0].Data.Target.Type != "extension" || cmds[0].Data.Target.Value != "1005" {
		t.Fatalf("overflow = %+v", cmds)
	}
	ov := s.eventsOf("queue.contact.overflowed")
	if len(ov) != 1 || ov[0].Data.(map[string]any)["reason"] != "max_wait" {
		t.Fatalf("overflowed = %+v", ov)
	}
}

func TestRingIsCutToTheWaitLimit(t *testing.T) {
	e, clk, s := setup(t, Config{Queues: []QueueConfig{migratedQueue()}, Agents: agentsFor("a1", "a2")})
	enqueue(t, e, "c1", "support")
	clk.Add(290 * time.Second)
	login(t, e, clk, "a1") // offered at 290 s (login moves the clock on by 1 s afterwards)
	d := onlyBridge(t, s).Data
	if d.RingTimeoutSeconds != 10 {
		t.Fatalf("ring = %d s, want 10 (300 - 290)", d.RingTimeoutSeconds)
	}
	// pbx-control reports the ring timeout at 300 s; the next tick sends the caller on.
	clk.Add(9 * time.Second)
	e.BridgeFailed("c1", d.ContactID, d.Attempt, "1010", "no_answer")
	e.Tick()
	cmds := s.takeCommands()
	if len(cmds) != 1 || cmds[0].Action != "transfer" || cmds[0].Data.Target.Value != "1005" {
		t.Fatalf("after the cut ring = %+v", cmds)
	}
	// Never shorter than 5 s.
	enqueue(t, e, "c2", "support")
	s.takeCommands()
	e2, clk2, s2 := setup(t, Config{Queues: []QueueConfig{migratedQueue()}, Agents: agentsFor("a1")})
	enqueue(t, e2, "c3", "support")
	clk2.Add(298 * time.Second)
	login(t, e2, clk2, "a1")
	if d := onlyBridge(t, s2).Data; d.RingTimeoutSeconds != 5 {
		t.Fatalf("ring = %d, want the 5 s minimum", d.RingTimeoutSeconds)
	}
}

func TestSLAZeroMeansNoServiceLevel(t *testing.T) {
	q := migratedQueue()
	q.Strategy = Hunt
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1")})
	login(t, e, clk, "a1")
	enqueue(t, e, "c1", "support")
	cmd := onlyBridge(t, s)
	e.CallBridged("c1", cmd.Data.ContactID, cmd.Data.Attempt, "1010")
	ans := s.eventsOf("queue.contact.answered")
	if v, ok := ans[0].Data.(map[string]any)["within_sla"]; !ok || v != nil {
		t.Fatalf("within_sla = %v (want null)", v)
	}
	st, _ := e.Stats("q1")
	if st[0].SLASeconds != 0 || st[0].ServiceLevelPct != nil || st[0].Today.Answered != 1 || st[0].Today.AnsweredWithinSLA != 0 {
		t.Fatalf("stats = %+v", st[0])
	}
	last := s.contacts[len(s.contacts)-1]
	if last.WithinSLA != nil {
		t.Fatalf("stored within_sla = %v", *last.WithinSLA)
	}
}

func TestEnqueueReplyCarriesQueueMedia(t *testing.T) {
	q := orderedQueue("q1", "support", RoundRobin, "a1")
	q.IntroPrompt, q.ComfortPrompt, q.ComfortIntervalSeconds = "support-intro", "support-comfort", 45
	q.Recording, q.OptOutDigit = RecordingOptOut, "3"
	off := orderedQueue("q2", "billing", RoundRobin)
	off.Recording = RecordingOff
	e, _, _ := setup(t, Config{Queues: []QueueConfig{q, off}, Agents: agentsFor("a1")})

	r := e.Enqueue(EnqueueRequest{CallID: "c1", QueueName: "support", Language: "ar"})
	m := r.Media
	if m == nil || m.IntroPrompt != "support-intro" || m.ComfortPrompt != "support-comfort" || m.ComfortIntervalSeconds != 45 ||
		m.Recording != "opt_out" || m.OptOutDigit != "3" || len(m.Languages) != 2 || m.Languages[0] != "ar" || m.Languages[1] != "en" {
		t.Fatalf("media = %+v", m)
	}
	// A repeated enqueue (retry) answers the same.
	if again := e.Enqueue(EnqueueRequest{CallID: "c1", QueueName: "support"}); again.Media == nil || again.Media.IntroPrompt != "support-intro" {
		t.Fatalf("repeat = %+v", again)
	}
	r = e.Enqueue(EnqueueRequest{CallID: "c2", QueueName: "billing"})
	if r.Media == nil || r.Media.Recording != "off" || r.Media.OptOutDigit != "" || r.Media.IntroPrompt != "" || len(r.Media.Languages) != 0 {
		t.Fatalf("billing media = %+v", r.Media)
	}
}

func TestMemberOrderChangeTakesEffect(t *testing.T) {
	q := orderedQueue("q1", "sales", Hunt, "a1", "a2")
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1", "a2")})
	login(t, e, clk, "a1", "a2")
	q.MemberOrder = []string{"a2", "a1"}
	e.ApplyConfig(Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1", "a2")})
	enqueue(t, e, "c1", "sales")
	if cmd := onlyBridge(t, s); cmd.Data.Target.Value != "1020" {
		t.Fatalf("went to %s after reordering, want 1020", cmd.Data.Target.Value)
	}
}

func TestTransferReleasesOnlyTheAnsweredAgent(t *testing.T) {
	q := orderedQueue("q1", "sales", RoundRobin, "a1")
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1")})
	login(t, e, clk, "a1")
	enqueue(t, e, "c1", "sales")
	d := onlyBridge(t, s).Data
	id := d.ContactID
	if e.AgentReleased("c1", id, "1010") || !e.CallBridged("c1", id, d.Attempt, "1010") {
		t.Fatal("release during ringing or answer rejected")
	}
	clk.Add(3 * time.Second)
	if e.AgentReleased("c1", id, "1020") || e.AgentReleased("other", id, "1010") || e.AgentReleased("c1", "", "1010") {
		t.Fatal("mismatched release")
	}
	if !e.AgentReleased("c1", id, "1010") || e.AgentReleased("c1", id, "1010") || e.CallEnded("c1", id, "NORMAL_CLEARING") {
		t.Fatal("contact must end exactly once")
	}
	clk.Add(3 * time.Second)
	e.Tick()
	s.takeCommands()
	enqueue(t, e, "c2", "sales")
	if onlyBridge(t, s).Data.Target.Value != "1010" {
		t.Fatal("agent did not return to service")
	}
}
