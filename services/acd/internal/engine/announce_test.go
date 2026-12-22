package engine

import (
	"fmt"
	"testing"
	"time"
)

// Queue announcements (ADR 0005 section 14). Synthetic data only.

// serve runs one call of the given length through agent ext and lets the wrap-up end.
func serve(t *testing.T, e *Engine, clk *fakeClock, s *recSink, call, ext string, talk time.Duration) {
	t.Helper()
	r := enqueue(t, e, call, "support")
	cmd := onlyBridge(t, s)
	if !e.CallBridged(call, r.ContactID, cmd.Data.Attempt, ext) {
		t.Fatalf("%s not bridged", call)
	}
	clk.Add(talk)
	e.CallEnded(call, r.ContactID, "NORMAL_CLEARING")
	clk.Add(11 * time.Second)
	e.Tick()
	s.takeCommands()
}

func TestExpectedWait(t *testing.T) {
	q := orderedQueue("q1", "support", LongestIdle, "a1", "a2")
	q.WrapUpSeconds = 10
	other := orderedQueue("q2", "billing", LongestIdle, "a2")
	e, clk, s := setup(t, Config{Queues: []QueueConfig{q, other}, Agents: agentsFor("a1", "a2")})

	if r := e.CallerPosition("nobody"); r.OK || r.Code != "not_waiting" {
		t.Fatalf("unknown call = %+v", r)
	}
	enqueue(t, e, "w0", "support")
	if r := e.CallerPosition("w0"); !r.OK || r.Status != StatusWaiting || r.Position != 1 || r.ExpectedWaitSeconds != nil {
		t.Fatalf("no history and nobody working: %+v", r)
	}
	e.CallEnded("w0", "", "NORMAL_CLEARING")

	login(t, e, clk, "a1")
	for i := range 3 {
		serve(t, e, clk, s, fmt.Sprintf("h%d", i), "1010", 110*time.Second) // 110 s + 10 s wrap-up = 120 s each
	}
	first := enqueue(t, e, "busy", "support")
	cmd := onlyBridge(t, s)
	if r := e.CallerPosition("busy"); !r.OK || r.Status != StatusOffered || r.ExpectedWaitSeconds != nil {
		t.Fatalf("ringing at an agent: %+v", r)
	}
	e.CallBridged("busy", first.ContactID, cmd.Data.Attempt, "1010")
	if r := e.CallerPosition("busy"); r.OK {
		t.Fatalf("a connected caller has no place in line: %+v", r)
	}
	enqueue(t, e, "w1", "support")
	enqueue(t, e, "w2", "support")
	want := func(call string, pos, wait int) {
		t.Helper()
		r := e.CallerPosition(call)
		if !r.OK || r.Position != pos || r.ExpectedWaitSeconds == nil || *r.ExpectedWaitSeconds != wait {
			t.Fatalf("%s = %+v (wait %v), want place %d, %d s", call, r, r.ExpectedWaitSeconds, pos, wait)
		}
	}
	want("w1", 1, 120)
	want("w2", 2, 240)

	// The second agent takes w1. With a billing caller waiting too, that agent counts as half.
	enqueue(t, e, "b1", "billing")
	login(t, e, clk, "a2")
	cmd = onlyBridge(t, s)
	if cmd.Data.CallID != "w1" || !e.CallBridged("w1", cmd.Data.ContactID, cmd.Data.Attempt, "1020") {
		t.Fatalf("a2 should take w1: %+v", cmd.Data)
	}
	want("w2", 1, 80) // 120 s / 1.5 agents
	e.CallEnded("b1", "", "NORMAL_CLEARING")
	want("w2", 1, 60) // 120 s / 2 agents
}

func TestAnnounceInMedia(t *testing.T) {
	q := orderedQueue("q1", "support", LongestIdle, "a1")
	q.AnnouncePosition, q.AnnounceIntervalSeconds, q.AnnounceLanguages = true, 45, AnnounceBoth
	q.PromptLanguage = "ar"
	q.ComfortPrompts, q.ComfortIntervalSeconds = []string{"offers", "website"}, 30
	e, _, _ := setup(t, Config{Queues: []QueueConfig{q}, Agents: agentsFor("a1")})
	m := enqueue(t, e, "c1", "support").Media
	if m == nil || m.Announce == nil || !m.Announce.Position || m.Announce.Wait || m.Announce.IntervalSeconds != 45 ||
		m.Announce.Languages != AnnounceBoth || len(m.Languages) != 1 || m.Languages[0] != "ar" ||
		len(m.ComfortPrompts) != 2 || m.ComfortIntervalSeconds != 30 {
		t.Fatalf("media = %+v announce %+v", m, m.Announce)
	}
}
