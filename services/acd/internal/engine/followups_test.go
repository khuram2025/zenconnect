package engine

import (
	"testing"
	"time"
)

// Queue follow-ups (ADR 0005 section 13): callbacks, notifications and
// first_responder chat assignment. Synthetic data only.

func cbQueue() QueueConfig {
	q := orderedQueue("q1", "support", LongestIdle, "a1", "a2")
	q.CallbackEnabled, q.CallbackDigit, q.CallbackPrompt = true, "2", "we_will_call_back"
	q.CallbackMaxAttempts, q.CallbackRetrySeconds = 2, 60
	q.NotifyCallbacks = "all"
	q.NotifyEmails = []string{"supervisors@example.test"}
	q.SupervisorExtensions = []string{"1005"}
	q.NotifySupervisors = true
	return q
}

func enqueueNum(t *testing.T, e *Engine, call, queue, number string) EnqueueResult {
	t.Helper()
	r := e.Enqueue(EnqueueRequest{CallID: call, QueueName: queue, CallerNumber: number})
	if !r.OK {
		t.Fatalf("enqueue %s: %+v", call, r)
	}
	return r
}

func cmdsOf(cmds []Command, action string) []Command {
	var out []Command
	for _, c := range cmds {
		if c.Action == action {
			out = append(out, c)
		}
	}
	return out
}

func TestCallbackKeepsPlaceAndCompletes(t *testing.T) {
	e, clk, s := setup(t, Config{Queues: []QueueConfig{cbQueue()}, Agents: agentsFor("a1", "a2")})
	r := enqueueNum(t, e, "c1", "support", "+971500000001") // nobody logged in yet
	if r.Media == nil || r.Media.CallbackDigit != "2" || r.Media.CallbackPrompt != "we_will_call_back" {
		t.Fatalf("media = %+v, want the callback key and prompt", r.Media)
	}
	clk.Add(40 * time.Second)
	res := e.RequestCallback("c1", "")
	if !res.OK || res.ContactID != r.ContactID || res.Prompt != "we_will_call_back" {
		t.Fatalf("callback request = %+v", res)
	}
	if len(s.eventsOf("queue.callback.requested")) != 1 {
		t.Fatal("no queue.callback.requested")
	}
	// The caller hangs up: that is not an abandoned call any more.
	if e.CallEnded("c1", r.ContactID, "NORMAL_CLEARING") {
		t.Fatal("call.ended of the caller's first call must not end the callback")
	}
	if len(s.eventsOf("queue.contact.abandoned")) != 0 {
		t.Fatal("callback counted as abandoned")
	}
	// A second caller who did not ask for a callback stays behind the callback.
	enqueue(t, e, "c2", "support")
	s.takeCommands()
	clk.Add(callbackStartDelay)
	login(t, e, clk, "a1")
	cmds := s.takeCommands()
	cb := cmdsOf(cmds, "callback")
	if len(cb) != 1 || len(cmdsOf(cmds, "bridge")) != 0 {
		t.Fatalf("want the callback first (it kept its place), got %+v", cmds)
	}
	d := cb[0].Data
	if d.Number != "+971500000001" || d.Target.Value != "1010" || d.ContactID != r.ContactID || d.CallID != "" {
		t.Fatalf("callback command = %+v", d)
	}
	if d.CallerIDName != "[support] Callback +971500000001" {
		t.Fatalf("caller id name = %q", d.CallerIDName)
	}
	if !e.CallbackResult(r.ContactID, d.Attempt, CallbackAgentAnswered, "cb-call-1", "") {
		t.Fatal("agent_answered refused")
	}
	if state(e, "a1") != OnCall {
		t.Fatalf("agent dialling the caller should be on_call, is %s", state(e, "a1"))
	}
	if !e.CallbackResult(r.ContactID, d.Attempt, CallbackCustomerAnswered, "cb-call-1", "") {
		t.Fatal("customer_answered refused")
	}
	ans := s.eventsOf("queue.contact.answered")
	if len(ans) != 1 || ans[0].Data.(map[string]any)["within_sla"] != nil {
		t.Fatalf("answered = %+v, want one with within_sla null (callbacks have no SLA)", ans)
	}
	if len(s.eventsOf("queue.callback.completed")) != 1 {
		t.Fatal("no queue.callback.completed")
	}
	notes := cmdsOf(s.takeCommands(), "queue_notify")
	if len(notes) != 1 || notes[0].Data.Notify.Kind != NotifyCallbackCompleted ||
		notes[0].Data.Notify.AgentExtension != "1010" || notes[0].Data.Notify.CallerNumber != "+971500000001" ||
		notes[0].Data.Notify.Emails[0] != "supervisors@example.test" || notes[0].Data.Notify.SupervisorExtensions[0] != "1005" {
		t.Fatalf("notify = %+v", notes)
	}
	ev := s.eventsOf("queue.notification")
	if len(ev) != 1 || ev[0].Data.(map[string]any)["caller_number"] != nil || !ev[0].CoreOnly {
		t.Fatalf("notification event must be core-only and carry no number: %+v", ev)
	}
	// The call back ends: completed, then wrap-up.
	clk.Add(30 * time.Second)
	if !e.CallEnded("cb-call-1", "", "NORMAL_CLEARING") {
		t.Fatal("the callback call's end was not applied")
	}
	if len(s.eventsOf("queue.contact.completed")) != 1 || state(e, "a1") != WrapUp {
		t.Fatalf("completed=%d state=%s", len(s.eventsOf("queue.contact.completed")), state(e, "a1"))
	}
	// Persisted with the callback columns.
	last := s.contacts[len(s.contacts)-1]
	if !last.Callback || last.CallbackRequestedAt == nil || last.CallbackCallID != "cb-call-1" || last.Outcome != OutcomeCompleted {
		t.Fatalf("record = %+v", last)
	}
}

func TestCallbackRetriesThenFails(t *testing.T) {
	q := cbQueue()
	q.NotifyCallbacks = "failed"
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1")})
	login(t, e, clk, "a1")
	r := enqueueNum(t, e, "c1", "support", "+971500000001")
	first := onlyBridge(t, s)
	// The caller presses 2 while the agent's phone rings: the ring stops.
	res := e.RequestCallback("", r.ContactID)
	if !res.OK {
		t.Fatalf("callback = %+v", res)
	}
	cmds := s.takeCommands()
	if c := cmdsOf(cmds, "cancel_bridge"); len(c) != 1 || c[0].Data.CallID != "c1" || c[0].Data.Attempt != first.Data.Attempt {
		t.Fatalf("want the ring cancelled, got %+v", cmds)
	}
	if state(e, "a1") != Available {
		t.Fatalf("agent should be free again, is %s", state(e, "a1"))
	}
	clk.Add(callbackStartDelay)
	e.Tick()
	cb := cmdsOf(s.takeCommands(), "callback")
	if len(cb) != 1 {
		t.Fatal("no callback dialled")
	}
	e.CallbackResult(r.ContactID, cb[0].Data.Attempt, CallbackAgentAnswered, "cb-1", "")
	e.CallbackResult(r.ContactID, cb[0].Data.Attempt, CallbackCustomerMissed, "cb-1", "NO_ANSWER")
	if state(e, "a1") != Available {
		t.Fatalf("after a missed callback the agent is %s", state(e, "a1"))
	}
	if ev := s.eventsOf("queue.callback.attempt_failed"); len(ev) != 1 || ev[0].Data.(map[string]any)["attempts"] != 1 {
		t.Fatalf("attempt_failed = %+v", ev)
	}
	// Not before the retry time.
	clk.Add(59 * time.Second)
	e.Tick()
	if len(cmdsOf(s.takeCommands(), "callback")) != 0 {
		t.Fatal("retried before callback_retry_seconds")
	}
	clk.Add(time.Second)
	e.Tick()
	cb = cmdsOf(s.takeCommands(), "callback")
	if len(cb) != 1 {
		t.Fatal("no second try")
	}
	// The agent misses the second try: no attempt is used up.
	e.CallbackResult(r.ContactID, cb[0].Data.Attempt, CallbackAgentMissed, "cb-2", "no_answer")
	if state(e, "a1") != Away {
		t.Fatalf("an agent who misses a callback ring goes away like for a call, is %s", state(e, "a1"))
	}
	e.SetAgentState("a1", Available, "")
	cb = cmdsOf(s.takeCommands(), "callback")
	if len(cb) != 1 {
		t.Fatal("no third ring after the agent came back")
	}
	e.CallbackResult(r.ContactID, cb[0].Data.Attempt, CallbackAgentAnswered, "cb-3", "")
	e.CallbackResult(r.ContactID, cb[0].Data.Attempt, CallbackCustomerBusy, "cb-3", "USER_BUSY")
	if len(s.eventsOf("queue.callback.failed")) != 1 {
		t.Fatal("no queue.callback.failed after max attempts")
	}
	ab := s.eventsOf("queue.contact.abandoned")
	if len(ab) != 1 || ab[0].Data.(map[string]any)["callback"] != true {
		t.Fatalf("a failed callback ends as an abandoned contact marked callback: %+v", ab)
	}
	notes := cmdsOf(s.takeCommands(), "queue_notify")
	if len(notes) != 1 || notes[0].Data.Notify.Kind != NotifyCallbackFailed || notes[0].Data.Notify.Attempts != 2 ||
		notes[0].Data.Notify.Cause != CallbackCustomerBusy {
		t.Fatalf("failed notify = %+v", notes)
	}
	if len(e.Snapshot().Contacts) != 0 {
		t.Fatal("contact still live")
	}
}

func TestCallbackRefusals(t *testing.T) {
	q := cbQueue()
	off := orderedQueue("q2", "sales", LongestIdle, "a1")
	e, _, _ := setup(t, Config{Queues: []QueueConfig{q, off}, Agents: agentsFor("a1")})
	enqueue(t, e, "c1", "sales")
	if r := e.RequestCallback("c1", ""); r.Code != "callback_disabled" {
		t.Fatalf("disabled queue: %+v", r)
	}
	if r := e.Enqueue(EnqueueRequest{CallID: "anon", QueueName: "support", CallerNumber: "anonymous"}); !r.OK {
		t.Fatal(r)
	}
	if r := e.RequestCallback("anon", ""); r.Code != "no_number" {
		t.Fatalf("anonymous caller: %+v", r)
	}
	if r := e.RequestCallback("nope", ""); r.Code != "not_found" {
		t.Fatalf("unknown call: %+v", r)
	}
	// Same key as the opt-out key: media leaves the callback key out.
	q.Recording, q.OptOutDigit = RecordingOptOut, "2"
	e2, _, _ := setup(t, Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1")})
	r := enqueue(t, e2, "c9", "support")
	if r.Media.CallbackDigit != "" || r.Media.OptOutDigit != "2" {
		t.Fatalf("clashing keys: media = %+v", r.Media)
	}
}

func TestCallbackUndiallableGivesUp(t *testing.T) {
	e, clk, s := setup(t, Config{Queues: []QueueConfig{cbQueue()}, Agents: agentsFor("a1")})
	r := enqueueNum(t, e, "c1", "support", "0501234567")
	e.RequestCallback("c1", "")
	clk.Add(callbackStartDelay)
	login(t, e, clk, "a1")
	cb := cmdsOf(s.takeCommands(), "callback")
	if len(cb) != 1 {
		t.Fatal("no callback")
	}
	e.CommandFailed(cb[0], "no_route")
	if len(s.eventsOf("queue.callback.failed")) != 1 || state(e, "a1") != Available {
		t.Fatalf("failed=%d state=%s", len(s.eventsOf("queue.callback.failed")), state(e, "a1"))
	}
	_ = r
}

func TestLostCallAndSLANotifications(t *testing.T) {
	q := orderedQueue("q1", "support", LongestIdle, "a1")
	q.SLASeconds, q.ShortAbandonSeconds = 20, 5
	q.NotifyLostCalls, q.NotifySLABreach = true, true
	q.NotifyEmails = []string{"lead@example.test"}
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1")})
	r1 := enqueue(t, e, "c1", "support")
	clk.Add(3 * time.Second)
	e.CallEnded("c1", r1.ContactID, "NORMAL_CLEARING") // short abandon: not a lost call
	if len(cmdsOf(s.takeCommands(), "queue_notify")) != 0 {
		t.Fatal("short abandon notified")
	}
	r2 := enqueue(t, e, "c2", "support")
	clk.Add(20 * time.Second)
	e.Tick()
	if len(cmdsOf(s.takeCommands(), "queue_notify")) != 0 {
		t.Fatal("SLA breach notified at exactly the SLA")
	}
	clk.Add(time.Second)
	e.Tick()
	e.Tick()
	n := cmdsOf(s.takeCommands(), "queue_notify")
	if len(n) != 1 || n[0].Data.Notify.Kind != NotifySLABreach || n[0].Data.Notify.SLASeconds != 20 {
		t.Fatalf("want one sla_breach, got %+v", n)
	}
	clk.Add(10 * time.Second)
	e.CallEnded("c2", r2.ContactID, "NORMAL_CLEARING")
	n = cmdsOf(s.takeCommands(), "queue_notify")
	if len(n) != 1 || n[0].Data.Notify.Kind != NotifyLostCall || n[0].Data.Notify.CallerNumber != "+97150000c2" ||
		n[0].Data.Notify.WaitSeconds != 31 {
		t.Fatalf("want one lost_call, got %+v", n)
	}
	// SLA 0 never notifies breaches; nothing configured means no command at all.
	q.SLASeconds, q.NotifyEmails = 0, nil
	e2, clk2, s2 := setup(t, Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1")})
	r3 := enqueue(t, e2, "c3", "support")
	clk2.Add(500 * time.Second)
	e2.Tick()
	e2.CallEnded("c3", r3.ContactID, "NORMAL_CLEARING")
	if len(cmdsOf(s2.takeCommands(), "queue_notify")) != 0 {
		t.Fatal("no recipients: no e-mail command")
	}
	if ev := s2.eventsOf("queue.notification"); len(ev) != 1 || ev[0].Data.(map[string]any)["kind"] != NotifyLostCall {
		t.Fatalf("the console event is still sent: %+v", ev)
	}
}

func frQueue() QueueConfig {
	q := digitalQueue("q1", "support", "a1", "a2", "a3")
	q.ChatAssignment = ChatAssignFirstResponder
	return q
}

func TestFirstResponderOffersAllAndFirstAcceptWins(t *testing.T) {
	e, clk, s := setup(t, Config{Queues: []QueueConfig{frQueue()}, Agents: []AgentConfig{
		webAgent("a1", "1001", nil), webAgent("a2", "1002", nil), webAgent("a3", "", nil)}})
	login(t, e, clk, "a1", "a2", "a3")
	r := chat(t, e, "conv-1", "support")
	of := offers(s.takeCommands())
	if len(of) != 1 || len(of[0].Data.Offers) != 3 {
		t.Fatalf("want one offer to 3 agents, got %+v", of)
	}
	d := of[0].Data
	if d.Attempt != d.Offers[0].Attempt || d.AgentID != d.Offers[0].AgentID || d.Offers[0].AgentID != "a1" {
		t.Fatalf("offer = %+v (longest idle first)", d)
	}
	for _, id := range []string{"a1", "a2", "a3"} {
		if agentLoad(e, id)[ChannelChat] != 1 {
			t.Fatalf("%s holds no slot for the offer", id)
		}
	}
	if len(s.eventsOf("queue.contact.offered")) != 3 {
		t.Fatal("want an offered event per agent")
	}
	// a3 declines: no penalty, the others still have it.
	if !e.ConversationOfferDeclined("conv-1", r.ContactID, d.Offers[2].Attempt, "a3", "declined") {
		t.Fatal("decline refused")
	}
	if state(e, "a3") != Available || agentLoad(e, "a3")[ChannelChat] != 0 {
		t.Fatalf("a3 state=%s load=%v", state(e, "a3"), agentLoad(e, "a3"))
	}
	// a2 accepts first.
	if !e.ConversationAccepted("conv-1", r.ContactID, d.Offers[1].Attempt, "a2") {
		t.Fatal("accept refused")
	}
	if agentLoad(e, "a1")[ChannelChat] != 0 || agentLoad(e, "a2")[ChannelChat] != 1 {
		t.Fatalf("loads a1=%v a2=%v", agentLoad(e, "a1"), agentLoad(e, "a2"))
	}
	lost := 0
	for _, ev := range s.eventsOf("queue.contact.offer_failed") {
		if ev.Data.(map[string]any)["cause"] == "answered_elsewhere" {
			lost++
		}
	}
	if lost != 1 {
		t.Fatalf("answered_elsewhere events = %d, want 1 (a1)", lost)
	}
	ans := s.eventsOf("queue.contact.answered")
	if len(ans) != 1 || ans[0].Data.(map[string]any)["agent_id"] != "a2" {
		t.Fatalf("answered = %+v", ans)
	}
	// A late accept from a1 is ignored.
	if e.ConversationAccepted("conv-1", r.ContactID, d.Offers[0].Attempt, "a1") {
		t.Fatal("second accept applied")
	}
}

func TestFirstResponderTimeoutAndOneAgent(t *testing.T) {
	e, clk, s := setup(t, Config{Queues: []QueueConfig{frQueue()}, Agents: []AgentConfig{
		webAgent("a1", "1001", nil), webAgent("a2", "1002", nil)}})
	login(t, e, clk, "a1", "a2")
	r := chat(t, e, "conv-1", "support")
	of := offers(s.takeCommands())
	if len(of) != 1 || len(of[0].Data.Offers) != 2 {
		t.Fatalf("offer = %+v", of)
	}
	// The channels service reports the whole offer ran out (no agent id).
	if !e.ConversationOfferDeclined("conv-1", r.ContactID, of[0].Data.Attempt, "", "timeout") {
		t.Fatal("group timeout refused")
	}
	if state(e, "a1") != Available || state(e, "a2") != Available {
		t.Fatal("nobody is punished when a shared offer runs out")
	}
	if agentLoad(e, "a1")[ChannelChat] != 0 {
		t.Fatal("slot kept")
	}
	clk.Add(ringAllPause)
	e.Tick()
	of = offers(s.takeCommands())
	if len(of) != 1 || len(of[0].Data.Offers) != 2 || of[0].Data.Attempt != 3 {
		t.Fatalf("re-offer = %+v", of)
	}
	// The ACD's own timer withdraws the offer with the round's first attempt.
	clk.Add(time.Duration(frQueue().RingTimeoutSeconds)*time.Second + offerGrace)
	e.Tick()
	cmds := s.takeCommands()
	cancel := cmdsOf(cmds, "cancel_offer")
	if len(cancel) != 1 || cancel[0].Data.Attempt != 3 {
		t.Fatalf("cancel = %+v", cmds)
	}
	// With one free agent the offer is an ordinary one.
	e.SetAgentState("a2", Away, "break")
	clk.Add(ringAllPause)
	e.Tick()
	of = offers(s.takeCommands())
	if len(of) != 1 || len(of[0].Data.Offers) != 0 || of[0].Data.AgentID != "a1" {
		t.Fatalf("single offer = %+v", of)
	}
}
