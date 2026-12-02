package engine

import (
	"testing"
	"time"
)

func digitalQueue(id, name string, agents ...string) QueueConfig {
	q := baseQueue(id, name, agents...)
	q.Channels = map[string]bool{ChannelVoice: true, ChannelChat: true, ChannelWhatsApp: true, ChannelEmail: true}
	return q
}

func webAgent(id, ext string, capacity map[string]int) AgentConfig {
	a := agentCfg(id, ext, nil)
	a.UserID = "user-" + id
	a.Capacity = capacity
	return a
}

func chat(t *testing.T, e *Engine, conv, queue string) EnqueueResult {
	t.Helper()
	r := e.Enqueue(EnqueueRequest{Channel: ChannelChat, ConversationID: conv, QueueName: queue, CallerName: "Fatima"})
	if !r.OK {
		t.Fatalf("enqueue chat %s: %+v", conv, r)
	}
	return r
}

func offers(cmds []Command) []Command {
	var out []Command
	for _, c := range cmds {
		if c.Domain == "conversation" && c.Action == "offer" {
			out = append(out, c)
		}
	}
	return out
}

func agentLoad(e *Engine, id string) map[string]int {
	v, _ := e.Agent(id)
	return v.Load
}

func TestDigitalOffersUpToCapacityAndAgentStaysAvailable(t *testing.T) {
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{digitalQueue("q1", "support", "a1")},
		Agents: []AgentConfig{webAgent("a1", "1001", map[string]int{ChannelChat: 2})},
	})
	login(t, e, clk, "a1")
	r1 := chat(t, e, "conv-1", "support")
	chat(t, e, "conv-2", "support")
	r3 := chat(t, e, "conv-3", "support")
	got := offers(s.takeCommands())
	if len(got) != 2 {
		t.Fatalf("want 2 offers (capacity 2), got %+v", got)
	}
	d := got[0].Data
	if d.ConversationID != "conv-1" || d.AgentID != "a1" || d.UserID != "user-a1" || d.OfferTimeoutSeconds != 15 ||
		d.CallID != "" || d.Attempt != 1 || d.ContactID != r1.ContactID {
		t.Fatalf("offer = %+v", d)
	}
	if state(e, "a1") != Available {
		t.Fatalf("agent with digital offers must stay available, got %s", state(e, "a1"))
	}
	if l := agentLoad(e, "a1"); l[ChannelChat] != 2 {
		t.Fatalf("load = %v", l)
	}
	if r3.Position != 1 {
		t.Fatalf("third chat waits at position 1, got %d", r3.Position)
	}
	// Events carry the channel and the conversation, never a call id.
	ev := s.eventsOf("queue.contact.offered")[0].Data.(map[string]any)
	if ev["channel"] != ChannelChat || ev["conversation_id"] != "conv-1" || ev["call_id"] != nil {
		t.Fatalf("offered event = %v", ev)
	}
	ag := s.eventsOf("agent.state_changed")
	last := ag[len(ag)-1].Data.(map[string]any)
	if last["load"].(map[string]int)[ChannelChat] != 2 || last["capacity"].(map[string]int)[ChannelChat] != 2 {
		t.Fatalf("agent event = %v", last)
	}

	// Accept one: answered, slot still held. End it: slot frees, conv-3 is offered.
	clk.Add(3 * time.Second)
	if !e.ConversationAccepted("conv-1", r1.ContactID, 1, "a1") {
		t.Fatal("accept refused")
	}
	if n := len(s.eventsOf("queue.contact.answered")); n != 1 {
		t.Fatalf("answered events = %d", n)
	}
	if len(offers(s.takeCommands())) != 0 {
		t.Fatal("no new offer while at capacity")
	}
	clk.Add(time.Minute)
	if !e.ConversationEnded("conv-1", "", "closed_by_agent") {
		t.Fatal("end refused")
	}
	got = offers(s.takeCommands())
	if len(got) != 1 || got[0].Data.ConversationID != "conv-3" {
		t.Fatalf("want conv-3 offered after a slot freed, got %+v", got)
	}
	if state(e, "a1") != Available {
		t.Fatalf("no wrap-up for digital, got %s", state(e, "a1"))
	}
	st, _ := e.Stats("q1")
	if st[0].Today.Answered != 1 || st[0].Today.Completed != 1 || st[0].Today.Offered != 3 {
		t.Fatalf("counters = %+v", st[0].Today)
	}
}

func TestChatBlocksVoiceButEmailDoesNot(t *testing.T) {
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{digitalQueue("q1", "support", "a1")},
		Agents: []AgentConfig{webAgent("a1", "1001", nil)},
	})
	login(t, e, clk, "a1")
	r := e.Enqueue(EnqueueRequest{Channel: ChannelEmail, ConversationID: "mail-1", QueueName: "support"})
	if !r.OK {
		t.Fatalf("email: %+v", r)
	}
	if len(offers(s.takeCommands())) != 1 {
		t.Fatal("email not offered")
	}
	e.ConversationAccepted("mail-1", "", 0, "")
	enqueue(t, e, "call-1", "support")
	if b := onlyBridge(t, s); b.Data.Target.Value != "1001" {
		t.Fatalf("voice must reach an agent who holds only email: %+v", b)
	}
	e.CallBridged("call-1", "", 0, "1001")
	// On a call, no digital offers at all.
	chat(t, e, "conv-1", "support")
	if len(offers(s.takeCommands())) != 0 {
		t.Fatal("chat offered to an agent on a call")
	}
	// Call ends -> wrap-up (10 s) still blocks digital.
	e.CallEnded("call-1", "", "normal_clearing")
	if state(e, "a1") != WrapUp || len(offers(s.takeCommands())) != 0 {
		t.Fatalf("state %s; chat must wait for wrap-up", state(e, "a1"))
	}
	clk.Add(11 * time.Second)
	e.Tick()
	if len(offers(s.takeCommands())) != 1 {
		t.Fatal("chat not offered after wrap-up")
	}
	// Now an open chat offer blocks voice.
	enqueue(t, e, "call-2", "support")
	for _, c := range s.takeCommands() {
		if c.Action == "bridge" {
			t.Fatal("voice offered to an agent holding a chat")
		}
	}
}

func TestDigitalDeclineTimeoutAndOffline(t *testing.T) {
	q := digitalQueue("q1", "support", "a1", "a2", "a3")
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{q},
		Agents: []AgentConfig{webAgent("a1", "1001", nil), webAgent("a2", "1002", nil), webAgent("a3", "1003", nil)},
	})
	login(t, e, clk, "a1", "a2", "a3")
	// a1 keeps an open chat, then declines a second one: away/no_answer, open chat kept.
	r0 := chat(t, e, "conv-0", "support")
	e.ConversationAccepted("conv-0", r0.ContactID, 1, "a1")
	s.takeCommands()
	clk.Add(time.Second)
	// a2 and a3 are idle longer than a1 (who just got an offer), so make the next go to a1 by sticky preference.
	r := e.Enqueue(EnqueueRequest{Channel: ChannelChat, ConversationID: "conv-1", QueueName: "support",
		PreferredAgentID: "a1", StickySeconds: 30})
	got := offers(s.takeCommands())
	if !r.OK || len(got) != 1 || got[0].Data.AgentID != "a1" {
		t.Fatalf("sticky offer: %+v %+v", r, got)
	}
	if !e.ConversationOfferDeclined("conv-1", "", 1, "a1", "declined") {
		t.Fatal("decline refused")
	}
	if v, _ := e.Agent("a1"); v.State != Away || *v.Reason != "no_answer" || v.Load[ChannelChat] != 1 {
		t.Fatalf("a1 after decline = %+v", v)
	}
	// The sticky agent is away but logged in, so the chat waits for the sticky period (ADR 0005 rule 4).
	if len(offers(s.takeCommands())) != 0 {
		t.Fatal("offered to another agent during the sticky period")
	}
	clk.Add(30 * time.Second)
	e.Tick()
	got = offers(s.takeCommands())
	if len(got) != 1 || got[0].Data.AgentID == "a1" || got[0].Data.Attempt != 2 {
		t.Fatalf("re-offer = %+v", got)
	}
	other := got[0].Data.AgentID
	// The ACD's own timer fires (ring timeout + grace) when channels never answers: cancel_offer.
	clk.Add(21 * time.Second)
	e.Tick()
	cmds := s.takeCommands()
	if len(cmds) < 1 || cmds[0].Domain != "conversation" || cmds[0].Action != "cancel_offer" || cmds[0].Data.ConversationID != "conv-1" {
		t.Fatalf("want cancel_offer first, got %+v", cmds)
	}
	if state(e, other) != Away {
		t.Fatalf("%s after timeout = %s", other, state(e, other))
	}
	// Third agent's desktop is offline.
	got = offers(cmds)
	if len(got) != 1 {
		t.Fatalf("third offer = %+v", cmds)
	}
	last := got[0].Data.AgentID
	e.CommandFailed(got[0], "agent_offline")
	if v, _ := e.Agent(last); v.State != Away || *v.Reason != "offline" {
		t.Fatalf("%s after agent_offline = %+v", last, v)
	}
	if v, _ := e.Agent(last); v.Load[ChannelChat] != 0 {
		t.Fatalf("offline agent still holds the offer: %v", v.Load)
	}
	// conversation_gone on a fresh offer ends the contact as abandoned.
	login(t, e, clk, last)
	got = offers(s.takeCommands())
	if len(got) != 1 {
		t.Fatalf("offer after login = %+v", got)
	}
	e.CommandFailed(got[0], "conversation_gone")
	if n := len(s.eventsOf("queue.contact.abandoned")); n != 1 {
		t.Fatalf("abandoned events = %d", n)
	}
}

func TestDigitalNoAnswerAwayOffKeepsAgentAvailable(t *testing.T) {
	q := digitalQueue("q1", "support", "a1")
	q.NoAnswerAway = false
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}, Agents: []AgentConfig{webAgent("a1", "1001", nil)}})
	login(t, e, clk, "a1")
	chat(t, e, "conv-1", "support")
	s.takeCommands()
	e.ConversationOfferDeclined("conv-1", "", 1, "a1", "timeout")
	if state(e, "a1") != Available {
		t.Fatalf("state = %s", state(e, "a1"))
	}
}

func TestDigitalEnqueueValidation(t *testing.T) {
	voiceOnly := baseQueue("q1", "sales", "a1")
	e, _, _ := setup(t, Config{Queues: []QueueConfig{voiceOnly, digitalQueue("q2", "support")}, Agents: []AgentConfig{agentCfg("a1", "1001", nil)}})
	cases := []struct {
		req  EnqueueRequest
		code string
	}{
		{EnqueueRequest{Channel: ChannelChat, ConversationID: "c", QueueName: "sales"}, "channel_not_allowed"},
		{EnqueueRequest{Channel: ChannelChat, CallID: "x", QueueName: "support"}, "invalid"},
		{EnqueueRequest{Channel: ChannelChat, QueueName: "support"}, "invalid"},
		{EnqueueRequest{ConversationID: "c", QueueName: "support"}, "invalid"},
		{EnqueueRequest{Channel: "fax", ConversationID: "c", QueueName: "support"}, "invalid"},
		{EnqueueRequest{Channel: ChannelChat, ConversationID: "c", QueueName: "support", PreferredAgentID: "a1", PreferredExtension: "1001"}, "invalid"},
	}
	for i, c := range cases {
		if r := e.Enqueue(c.req); r.OK || r.Code != c.code {
			t.Errorf("case %d: got %+v, want %s", i, r, c.code)
		}
	}
	// Same conversation twice is idempotent; a call with the same id is a different contact.
	r1 := e.Enqueue(EnqueueRequest{Channel: ChannelChat, ConversationID: "same", QueueName: "support"})
	r2 := e.Enqueue(EnqueueRequest{Channel: ChannelWhatsApp, ConversationID: "same", QueueName: "support"})
	r3 := e.Enqueue(EnqueueRequest{CallID: "same", QueueName: "support"})
	if !r1.OK || r2.ContactID != r1.ContactID || !r3.OK || r3.ContactID == r1.ContactID {
		t.Fatalf("idempotency: %+v %+v %+v", r1, r2, r3)
	}
}

func TestReplacesContactOnTransfer(t *testing.T) {
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{digitalQueue("q1", "support", "a1"), digitalQueue("q2", "billing", "a2")},
		Agents: []AgentConfig{webAgent("a1", "1001", nil), webAgent("a2", "1002", nil)},
	})
	login(t, e, clk, "a1", "a2")
	r1 := chat(t, e, "conv-1", "support")
	e.ConversationAccepted("conv-1", r1.ContactID, 1, "a1")
	s.takeCommands()
	// Agent transfers to billing: channels sends a new enqueue before conversation.ended arrives.
	r2 := e.Enqueue(EnqueueRequest{Channel: ChannelChat, ConversationID: "conv-1", QueueName: "billing",
		ReplacesContactID: r1.ContactID})
	if !r2.OK || r2.ContactID == r1.ContactID || r2.QueueID != "q2" {
		t.Fatalf("replace = %+v", r2)
	}
	if l := agentLoad(e, "a1"); l[ChannelChat] != 0 {
		t.Fatalf("a1 still holds the transferred chat: %v", l)
	}
	if n := len(s.eventsOf("queue.contact.completed")); n != 1 {
		t.Fatalf("completed events = %d", n)
	}
	got := offers(s.takeCommands())
	if len(got) != 1 || got[0].Data.AgentID != "a2" {
		t.Fatalf("offer to billing = %+v", got)
	}
	// The late ended event names the old contact and is a no-op.
	if e.ConversationEnded("conv-1", r1.ContactID, "transferred") {
		t.Fatal("late ended event must not touch the new contact")
	}
	// Without replaces_contact_id the enqueue stays idempotent.
	if r := e.Enqueue(EnqueueRequest{Channel: ChannelChat, ConversationID: "conv-1", QueueName: "support"}); r.ContactID != r2.ContactID {
		t.Fatalf("idempotent enqueue = %+v", r)
	}
}

func TestDigitalOverflowAndPlayTarget(t *testing.T) {
	q := digitalQueue("q1", "support")
	q.MaxWaitSeconds = 30
	q.Overflow = &Target{Type: "hangup"}
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}})
	chat(t, e, "conv-1", "support")
	e.Enqueue(EnqueueRequest{CallID: "call-1", QueueName: "support", MaxWaitSeconds: 10,
		OnTimeout: &Target{Type: "play", Value: "prompt-closed"}})
	clk.Add(11 * time.Second)
	e.Tick()
	cmds := s.takeCommands()
	if len(cmds) != 1 || cmds[0].Domain != "call" || cmds[0].Action != "transfer" ||
		*cmds[0].Data.Target != (Target{Type: "play", Value: "prompt-closed"}) {
		t.Fatalf("play transfer = %+v", cmds)
	}
	clk.Add(20 * time.Second)
	e.Tick()
	cmds = s.takeCommands()
	if len(cmds) != 1 || cmds[0].Domain != "conversation" || cmds[0].Action != "transfer" ||
		cmds[0].Data.ConversationID != "conv-1" || cmds[0].Data.Target.Type != "hangup" {
		t.Fatalf("digital overflow = %+v", cmds)
	}
}

func TestDigitalOverflowSkipsQueueWithoutTheChannel(t *testing.T) {
	q := digitalQueue("q1", "support")
	q.MaxWaitSeconds = 5
	q.Overflow = &Target{Type: "queue", Value: "q2"}
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q, baseQueue("q2", "voiceonly")}})
	chat(t, e, "conv-1", "support")
	clk.Add(6 * time.Second)
	e.Tick()
	if n := len(s.eventsOf("queue.contact.overflowed")); n != 0 {
		t.Fatalf("chat moved to a voice-only queue (%d overflows)", n)
	}
}

func TestAutoAnswer(t *testing.T) {
	q := digitalQueue("q1", "campaign", "a1", "a2")
	q.AutoAnswer = true
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q}, Agents: []AgentConfig{webAgent("a1", "1001", nil), webAgent("a2", "1002", nil)}})
	login(t, e, clk, "a1", "a2")
	enqueue(t, e, "call-1", "campaign")
	if b := onlyBridge(t, s); !b.Data.AutoAnswer {
		t.Fatalf("bridge without auto_answer: %+v", b.Data)
	}
	chat(t, e, "conv-1", "campaign")
	if got := offers(s.takeCommands()); len(got) != 1 || !got[0].Data.AutoAccept {
		t.Fatalf("offer without auto_accept: %+v", got)
	}
}

func TestRestoreConnectedConversation(t *testing.T) {
	e, clk, s := setup(t, Config{
		Queues: []QueueConfig{digitalQueue("q1", "support", "a1")},
		Agents: []AgentConfig{webAgent("a1", "1001", map[string]int{ChannelWhatsApp: 1})},
	})
	answered := clk.Now().Add(-time.Minute)
	ok := e.RestoreContact(ContactRecord{
		ID: "11111111-1111-7111-8111-111111111111", Channel: ChannelWhatsApp, ConversationID: "wa-1", QueueID: "q1",
		Status: StatusConnected, AgentID: "a1", AnsweredAt: &answered, Attempts: 1,
		EnqueuedAt: answered.Add(-10 * time.Second), QueueEnteredAt: answered.Add(-10 * time.Second),
	})
	if !ok {
		t.Fatal("restore refused")
	}
	e.RestoreAgent(AgentStatusRecord{AgentID: "a1", State: Available, Since: answered})
	e.Kick()
	if l := agentLoad(e, "a1"); l[ChannelWhatsApp] != 1 {
		t.Fatalf("load after restore = %v", l)
	}
	chat(t, e, "wa-2", "support") // a chat, but the open WhatsApp blocks only WhatsApp and voice
	if len(offers(s.takeCommands())) != 1 {
		t.Fatal("chat not offered")
	}
	e.Enqueue(EnqueueRequest{Channel: ChannelWhatsApp, ConversationID: "wa-3", QueueName: "support"})
	if len(offers(s.takeCommands())) != 0 {
		t.Fatal("WhatsApp offered beyond capacity 1")
	}
	clk.Add(time.Second)
	if !e.ConversationEnded("wa-1", "", "closed_by_customer") {
		t.Fatal("end of restored conversation refused")
	}
	if got := offers(s.takeCommands()); len(got) != 1 || got[0].Data.ConversationID != "wa-3" {
		t.Fatalf("wa-3 offer = %+v", got)
	}
}

func TestAgentWithoutPhoneGetsNoVoice(t *testing.T) {
	a := webAgent("a1", "", nil)
	e, clk, s := setup(t, Config{Queues: []QueueConfig{digitalQueue("q1", "support", "a1")}, Agents: []AgentConfig{a}})
	login(t, e, clk, "a1")
	enqueue(t, e, "call-1", "support")
	if cmds := s.takeCommands(); len(cmds) != 0 {
		t.Fatalf("voice offered to an agent without a phone: %+v", cmds)
	}
	chat(t, e, "conv-1", "support")
	if len(offers(s.takeCommands())) != 1 {
		t.Fatal("chat not offered")
	}
}
