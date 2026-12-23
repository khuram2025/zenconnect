package engine

import (
	"fmt"
	"testing"
	"time"
)

// Calls whose end the ACD did not hear about: lost call.ended events and
// restarts with connected calls. Synthetic data only.

// check plays one round of the runtime's call check: alive are the calls
// pbx-control still has.
func check(e *Engine, alive ...string) int {
	return e.CallsChecked(e.CallsToCheck(), alive, true)
}

// connectedCall logs a1 in and connects call c1 from queue sales to it.
func connectedCall(t *testing.T) (*Engine, *fakeClock, *recSink, string) {
	t.Helper()
	e, clk, s := setup(t, Config{Queues: []QueueConfig{baseQueue("q1", "sales", "a1")}, Agents: agentsFor("a1")})
	login(t, e, clk, "a1")
	id := enqueue(t, e, "c1", "sales").ContactID
	cmd := onlyBridge(t, s)
	clk.Add(5 * time.Second)
	if !e.CallBridged("c1", id, cmd.Data.Attempt, "1010") {
		t.Fatal("bridged refused")
	}
	return e, clk, s, id
}

func eventData(t *testing.T, s *recSink, typ string) map[string]any {
	t.Helper()
	evs := s.eventsOf(typ)
	if len(evs) != 1 {
		t.Fatalf("%s events = %+v, want one", typ, evs)
	}
	return evs[0].Data.(map[string]any)
}

func TestLostCallEndedReleasesTheAgent(t *testing.T) {
	e, clk, s, _ := connectedCall(t)
	clk.Add(callCheckAge - time.Second)
	if got := e.CallsToCheck(); len(got) != 0 {
		t.Fatalf("young call checked: %+v", got)
	}
	clk.Add(16 * time.Second) // 30 s into the call
	if n := check(e, "c1"); n != 0 || state(e, "a1") != OnCall {
		t.Fatalf("closed %d, a1 = %s: the call is alive", n, state(e, "a1"))
	}
	clk.Add(CallCheckInterval) // 60 s: call.ended was lost
	if n := check(e); n != 0 || state(e, "a1") != OnCall {
		t.Fatalf("closed %d, a1 = %s after one check", n, state(e, "a1"))
	}
	clk.Add(CallCheckInterval)
	if n := check(e); n != 1 || state(e, "a1") != WrapUp {
		t.Fatalf("closed %d, a1 = %s after two checks", n, state(e, "a1"))
	}
	if d := eventData(t, s, "queue.contact.completed"); d["agent_id"] != "a1" || d["talk_seconds"] != 60.0 {
		t.Fatalf("completed = %+v, want 60 s talk (first check without the call)", d)
	}
	last := s.contacts[len(s.contacts)-1]
	if last.Status != StatusEnded || last.TalkSeconds == nil || *last.TalkSeconds != 60 {
		t.Fatalf("saved = %+v", last)
	}
	clk.Add(10 * time.Second)
	e.Tick()
	if state(e, "a1") != Available {
		t.Fatalf("a1 = %s after wrap-up", state(e, "a1"))
	}
	if e.CallEnded("c1", "", "NORMAL_CLEARING") {
		t.Fatal("the late event ended the call twice")
	}
}

func TestCallCheckNeedsTwoClearAnswersInARow(t *testing.T) {
	e, clk, _, _ := connectedCall(t)
	clk.Add(time.Minute)
	check(e)
	if n := e.CallsChecked(e.CallsToCheck(), nil, false); n != 0 {
		t.Fatal("closed a call without an answer")
	}
	check(e)
	check(e, "c1")
	check(e)
	if state(e, "a1") != OnCall {
		t.Fatalf("a1 = %s, never two checks in a row without the call", state(e, "a1"))
	}
	if check(e) != 1 {
		t.Fatal("not closed after two checks in a row")
	}
}

func TestCallCheckAnswerAboutAnOldCall(t *testing.T) {
	e, clk, _, id := connectedCall(t)
	clk.Add(time.Minute)
	check(e)
	asked := e.CallsToCheck()
	e.CallEnded("c1", id, "NORMAL_CLEARING") // arrives while pbx-control answers
	if n := e.CallsChecked(asked, nil, true); n != 0 {
		t.Fatalf("closed %d calls that had ended", n)
	}
	if state(e, "a1") != WrapUp {
		t.Fatalf("a1 = %s", state(e, "a1"))
	}
}

func TestCallCheckReleasesRingingAgents(t *testing.T) {
	e, clk, s := ringAllSetup(t)
	enqueue(t, e, "c1", "sales")
	onlyBridge(t, s)
	enqueue(t, e, "c2", "sales") // waits: not checked
	clk.Add(callCheckAge)
	if got := e.CallsToCheck(); len(got) != 1 || got[0].CallID != "c1" {
		t.Fatalf("to check = %+v, want the ringing call only", got)
	}
	check(e)
	if check(e) != 1 || len(s.eventsOf("queue.contact.abandoned")) != 1 {
		t.Fatal("ringing call not closed as abandoned")
	}
	if cmd := onlyBridge(t, s); cmd.Data.CallID != "c2" || len(cmd.Data.Targets) != 3 {
		t.Fatalf("freed agents got %+v, want c2", cmd.Data)
	}
}

func TestCallCheckLeavesConversationsAndDemoAlone(t *testing.T) {
	cfg := Config{
		Queues: []QueueConfig{digitalQueue("q1", "support", "a1")},
		Agents: []AgentConfig{webAgent("a1", "1001", map[string]int{ChannelChat: 1})},
	}
	e, clk, s := setup(t, cfg)
	login(t, e, clk, "a1")
	r := chat(t, e, "conv-1", "support")
	if d := offers(s.takeCommands())[0].Data; !e.ConversationAccepted("conv-1", r.ContactID, d.Attempt, "a1") {
		t.Fatal("accept refused")
	}
	clk.Add(time.Hour)
	if got := e.CallsToCheck(); len(got) != 0 {
		t.Fatalf("conversation checked: %+v", got)
	}

	e, clk, _, _ = connectedCall(t)
	e.ApplyConfig(Config{Queues: []QueueConfig{baseQueue("q1", "sales", "a1")}, Agents: agentsFor("a1"), Demo: true})
	clk.Add(time.Hour)
	if got := e.CallsToCheck(); len(got) != 0 {
		t.Fatalf("demo call checked: %+v", got)
	}
}

func TestCallCheckFollowsTheCallbackCall(t *testing.T) {
	e, clk, s := setup(t, Config{Queues: []QueueConfig{cbQueue()}, Agents: agentsFor("a1", "a2")})
	r := enqueueNum(t, e, "c1", "support", "+971500000001")
	e.RequestCallback("c1", "")
	clk.Add(callbackStartDelay)
	login(t, e, clk, "a1")
	d := cmdsOf(s.takeCommands(), "callback")[0].Data
	e.CallbackResult(r.ContactID, d.Attempt, CallbackAgentAnswered, "cb-call-1", "")
	clk.Add(time.Minute)
	if got := e.CallsToCheck(); len(got) != 0 {
		t.Fatalf("callback checked while it is dialled: %+v", got)
	}
	e.CallbackResult(r.ContactID, d.Attempt, CallbackCustomerAnswered, "cb-call-1", "")
	clk.Add(time.Minute)
	if got := e.CallsToCheck(); len(got) != 1 || got[0].CallID != "cb-call-1" {
		t.Fatalf("to check = %+v, want the call back", got)
	}
}

// restartedWith returns a fresh engine with the saved rows of a connected call
// c1 of a1, answered two minutes ago.
func restartedWith(t *testing.T) (*Engine, *fakeClock, *recSink, ContactRecord, AgentStatusRecord) {
	t.Helper()
	e, clk, s := setup(t, Config{Queues: []QueueConfig{baseQueue("q1", "sales", "a1")}, Agents: agentsFor("a1")})
	answered := clk.Now().Add(-2 * time.Minute)
	r := ContactRecord{ID: "k1", QueueID: "q1", CallID: "c1", Status: StatusConnected, AgentID: "a1", Attempts: 1,
		AnsweredAt: &answered, EnqueuedAt: answered.Add(-5 * time.Second), QueueEnteredAt: answered.Add(-5 * time.Second)}
	return e, clk, s, r, AgentStatusRecord{AgentID: "a1", State: OnCall, ContactID: "k1", Since: answered}
}

func TestRestoreConnectedCall(t *testing.T) {
	e, clk, s, r, st := restartedWith(t)
	st.PendingState, st.PendingReason = Away, "lunch" // asked for during the call
	if !e.RestoreCall(r, st) {
		t.Fatal("restore refused")
	}
	e.RestoreAgent(st)
	e.Kick()
	if v, _ := e.Agent("a1"); v.State != OnCall || !v.Since.Equal(st.Since) {
		t.Fatalf("a1 = %+v, want on_call since the answer", v)
	}
	enqueue(t, e, "c2", "sales")
	if cmds := s.takeCommands(); len(cmds) != 0 {
		t.Fatalf("agent on a call got %+v", cmds)
	}
	clk.Add(time.Minute)
	if !e.CallEnded("c1", "k1", "NORMAL_CLEARING") {
		t.Fatal("end of the restored call refused")
	}
	if d := eventData(t, s, "queue.contact.completed"); d["agent_id"] != "a1" || d["talk_seconds"] != 180.0 || d["wait_seconds"] != 5.0 {
		t.Fatalf("completed = %+v", d)
	}
	if state(e, "a1") != WrapUp {
		t.Fatalf("a1 = %s, want wrap_up", state(e, "a1"))
	}
	clk.Add(10 * time.Second)
	e.Tick()
	if v, _ := e.Agent("a1"); v.State != Away || *v.Reason != "lunch" {
		t.Fatalf("a1 = %+v, want the pending away", v)
	}
}

func TestRestoredCallThatIsOver(t *testing.T) {
	e, clk, s, r, st := restartedWith(t)
	e.RestoreCall(r, st)
	e.RestoreAgent(st)
	check(e)
	clk.Add(CallCheckInterval)
	if check(e) != 1 || state(e, "a1") != WrapUp {
		t.Fatalf("a1 = %s, want wrap_up after two checks", state(e, "a1"))
	}
	// Nobody knows when it ended: no talk time, and the average is not spoiled.
	if d := eventData(t, s, "queue.contact.completed"); d["talk_seconds"] != nil {
		t.Fatalf("completed = %+v, want talk_seconds null", d)
	}
	last := s.contacts[len(s.contacts)-1]
	if last.Status != StatusEnded || last.Outcome != OutcomeCompleted || last.TalkSeconds != nil {
		t.Fatalf("saved = %+v", last)
	}
	if n := len(e.Snapshot().Contacts); n != 0 {
		t.Fatalf("%d contacts left", n)
	}
}

func TestRestoredCallLeftBehindDoesNotTouchTheAgent(t *testing.T) {
	// A row of an earlier restart: the agent has moved on since.
	e, clk, s, r, st := restartedWith(t)
	st.State, st.ContactID = Available, ""
	e.RestoreCall(r, st)
	e.RestoreAgent(st)
	if state(e, "a1") != Available {
		t.Fatalf("a1 = %s, want available", state(e, "a1"))
	}
	enqueue(t, e, "c2", "sales")
	onlyBridge(t, s)
	check(e)
	clk.Add(time.Second)
	if check(e) != 1 || state(e, "a1") != Reserved {
		t.Fatalf("a1 = %s, closing the old call must not change it", state(e, "a1"))
	}
}

func TestRestoreCallDuplicateAndUnknownQueue(t *testing.T) {
	e, _, s, r, st := restartedWith(t)
	e.RestoreCall(r, st)
	old := r
	old.ID = "k0"
	gone := r
	gone.ID, gone.CallID, gone.QueueID = "k2", "c9", "q9"
	for _, x := range []ContactRecord{old, gone} {
		s.contacts = nil
		if e.RestoreCall(x, st) {
			t.Fatalf("%s restored", x.ID)
		}
		if len(s.contacts) != 1 || s.contacts[0].ID != x.ID || s.contacts[0].Status != StatusEnded || s.contacts[0].EndedAt == nil {
			t.Fatalf("%s saved = %+v, want it closed", x.ID, s.contacts)
		}
	}
	if state(e, "a1") != OnCall {
		t.Fatalf("a1 = %s", state(e, "a1"))
	}
}

func TestRestoreConnectedCallback(t *testing.T) {
	e, clk, s, r, st := restartedWith(t)
	at := r.EnqueuedAt
	r.Callback, r.CallbackRequestedAt, r.CallbackCallID, r.CallbackAttempts = true, &at, "cb-call-1", 1
	e.RestoreCall(r, st)
	e.RestoreAgent(st)
	e.Kick()
	clk.Add(time.Minute)
	e.Tick()
	if cmds := s.takeCommands(); len(cmds) != 0 {
		t.Fatalf("connected callback dialled again: %+v", cmds)
	}
	if !e.CallEnded("cb-call-1", "", "NORMAL_CLEARING") || state(e, "a1") != WrapUp {
		t.Fatalf("a1 = %s after the call back ended", state(e, "a1"))
	}
}

func TestRingAllMoreMembersThanOneBridgeTakes(t *testing.T) {
	const n = 120
	var ids []string
	var agents []AgentConfig
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("a%03d", i)
		ids = append(ids, id)
		agents = append(agents, agentCfg(id, fmt.Sprint(2000+i), nil))
	}
	q := orderedQueue("q1", "sales", RingAll, ids...)
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}, Agents: agents})
	login(t, e, clk, ids...)
	enqueue(t, e, "c1", "sales")
	offered := map[string]bool{}
	var d CommandData
	for round := 0; round < 3; round++ {
		d = onlyBridge(t, s).Data
		if len(d.Targets) != ringAllMax || d.RingTimeoutSeconds != 30 {
			t.Fatalf("round %d rings %d agents for %d s", round, len(d.Targets), d.RingTimeoutSeconds)
		}
		for _, x := range d.Targets {
			offered[x.Value] = true
		}
		if round == 2 {
			break
		}
		clk.Add(35 * time.Second) // nobody answers
		e.Tick()
		s.takeCommands() // cancel_bridge
		clk.Add(ringAllPause)
		e.Tick()
	}
	if len(offered) != n {
		t.Fatalf("%d of %d agents offered in 3 rounds", len(offered), n)
	}
	// The third round goes on after the second one and wraps round to the top.
	if d.Targets[0].Value != "2100" || d.Targets[20].Value != "2000" {
		t.Fatalf("third round starts %+v, then %+v", d.Targets[0], d.Targets[20])
	}
	if !e.CallBridged("c1", d.ContactID, d.Targets[20].Attempt, "2000") || state(e, "a000") != OnCall {
		t.Fatal("answer in the third round refused")
	}
	// The next caller rings free agents while others are busy.
	enqueue(t, e, "c2", "sales")
	if d := onlyBridge(t, s).Data; len(d.Targets) != ringAllMax || d.Targets[0].Value != "2001" {
		t.Fatalf("c2 = %d targets from %+v", len(d.Targets), d.Targets[0])
	}
}
