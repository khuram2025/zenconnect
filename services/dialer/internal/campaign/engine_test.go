package campaign

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/pacing"
)

type fakePlacer struct {
	mu    sync.Mutex
	dials []DialRequest
	origs []OriginateRequest
	reply Reply
	noID  bool // the agent has several phones: the reply cannot name the call yet
}

func (f *fakePlacer) Dial(_ context.Context, _ string, r DialRequest) Reply {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.dials = append(f.dials, r)
	if f.reply.Code != "" {
		return f.reply
	}
	return Reply{OK: true, CallID: r.CallID}
}

func (f *fakePlacer) Originate(_ context.Context, _ string, r OriginateRequest) Reply {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.origs = append(f.origs, r)
	if f.reply.Code != "" {
		return f.reply
	}
	if f.noID {
		return Reply{OK: true}
	}
	return Reply{OK: true, CallID: fmt.Sprintf("call-%d", len(f.origs))}
}

type recPub struct {
	mu  sync.Mutex
	evs []Event
}

func (p *recPub) Publish(_ string, e Event) { p.mu.Lock(); p.evs = append(p.evs, e); p.mu.Unlock() }
func (p *recPub) types() map[string]int {
	p.mu.Lock()
	defer p.mu.Unlock()
	m := map[string]int{}
	for _, e := range p.evs {
		m[e.Type]++
	}
	return m
}

// Monday 12:00 London.
var t0 = time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)

type harness struct {
	e   *Engine
	st  *MemStore
	pl  *fakePlacer
	pub *recPub
	now time.Time
	c   *Campaign
}

func newHarness(t *testing.T, mode string, nrec int) *harness {
	h := &harness{st: NewMemStore(), pl: &fakePlacer{}, pub: &recPub{}, now: t0}
	h.c = &Campaign{ID: "c1", Name: "test", Mode: mode, Status: StatusRunning, QueueID: "q1", QueueNumber: "8050",
		CallerIDNumber: "+441130000000", DefaultCountry: "GB", AbandonPrompt: "abandon"}
	h.c.ApplyDefaults()
	if err := h.c.Validate(); err != nil {
		t.Fatal(err)
	}
	h.st.Campaigns["c1"] = h.c
	for i := 0; i < nrec; i++ {
		_ = h.st.SaveRecord(context.Background(), "t", &Record{ID: fmt.Sprintf("r%d", i), CampaignID: "c1",
			Phone: fmt.Sprintf("+447700900%03d", i), Status: RecPending, NextAttemptAt: t0.Add(-time.Minute), Priority: i % 2})
	}
	h.e = &Engine{TID: "t", Store: h.st, Placer: h.pl, Pub: h.pub, Now: func() time.Time { return h.now }, Go: func(f func()) { f() }}
	if err := h.e.Load(context.Background()); err != nil {
		t.Fatal(err)
	}
	return h
}

func (h *harness) agents(avail, onCall int) {
	h.e.OnQueueStats(QueueStats{QueueID: "q1", At: h.now, Agents: pacing.Agents{Available: avail, OnCall: onCall, LoggedIn: avail + onCall, AvgTalkSeconds: 120}})
}

func (h *harness) ev(kind, callID string, f func(*CallEvent)) {
	e := CallEvent{Kind: kind, CallID: callID, At: h.now}
	if f != nil {
		f(&e)
	}
	h.e.OnCall(context.Background(), e)
}

func (h *harness) attemptByCall(t *testing.T, id string) *Attempt {
	for _, a := range h.st.Attempts {
		if a.CallID == id {
			return a
		}
	}
	t.Fatalf("no attempt for call %s", id)
	return nil
}

func TestProgressiveDialsPerFreeAgentAndPassesDialFields(t *testing.T) {
	h := newHarness(t, "progressive", 10)
	ctx := context.Background()
	h.e.Tick(ctx)
	if len(h.pl.dials) != 0 {
		t.Fatal("no agents known yet: no dials")
	}
	h.agents(3, 0)
	h.e.Tick(ctx)
	if len(h.pl.dials) != 3 {
		t.Fatalf("want 3 dials, got %d", len(h.pl.dials))
	}
	h.e.Tick(ctx)
	if len(h.pl.dials) != 3 {
		t.Fatal("dials in flight cover the free agents")
	}
	d := h.pl.dials[0]
	if d.OnAnswer.Value != "8050" || d.OnAnswer.MaxWaitSeconds != 2 || d.OnAnswer.OnTimeout.Type != "play" ||
		d.Origin.Connector != "dialer" || d.RingTimeoutSeconds < 15 || d.CallerIDNumber != "+441130000000" {
		t.Fatalf("dial request %+v", d)
	}
	// Priority 1 records go first.
	for _, d := range h.pl.dials {
		a := h.attemptByCall(t, d.CallID)
		if r, _ := h.st.GetRecord(ctx, "t", a.RecordID); r.Priority != 1 || r.Status != RecDialing || r.Attempts != 1 {
			t.Fatalf("record %+v", r)
		}
	}
}

func TestOutcomesRetriesAndAbandonTiming(t *testing.T) {
	h := newHarness(t, "progressive", 4)
	ctx := context.Background()
	h.agents(4, 0)
	h.e.Tick(ctx)
	if len(h.pl.dials) != 4 {
		t.Fatalf("dials %d", len(h.pl.dials))
	}
	c0, c1, c2, c3 := h.pl.dials[0].CallID, h.pl.dials[1].CallID, h.pl.dials[2].CallID, h.pl.dials[3].CallID
	// c0: no answer -> retry in 120 min.
	h.now = h.now.Add(25 * time.Second)
	h.ev("ended", c0, func(e *CallEvent) { e.HangupCause = "NO_ANSWER" })
	// c1: answered, connected after 1 s -> connected, not abandoned.
	h.ev("answered", c1, nil)
	h.ev("enqueued", c1, nil)
	h.now = h.now.Add(time.Second)
	h.ev("connected", c1, func(e *CallEvent) { e.Extension = "1001" })
	h.now = h.now.Add(60 * time.Second)
	h.ev("ended", c1, func(e *CallEvent) { e.HangupCause = "NORMAL_CLEARING" })
	// c2: answered, connected after 3 s -> connected but abandoned (over 2 s).
	h.ev("answered", c2, nil)
	h.now = h.now.Add(3 * time.Second)
	h.ev("connected", c2, func(e *CallEvent) { e.Extension = "1002" })
	h.ev("ended", c2, nil)
	// c3: answered, the ACD gives up -> abandoned.
	h.ev("answered", c3, nil)
	h.now = h.now.Add(2100 * time.Millisecond)
	h.ev("queue_gave_up", c3, func(e *CallEvent) { e.Reason = "max_wait" })
	h.ev("ended", c3, nil)

	a0, a1, a2, a3 := h.attemptByCall(t, c0), h.attemptByCall(t, c1), h.attemptByCall(t, c2), h.attemptByCall(t, c3)
	if a0.Outcome != OutNoAnswer || a1.Outcome != OutConnected || a1.Abandoned || a2.Outcome != OutConnected || !a2.Abandoned ||
		a3.Outcome != OutAbandoned || !a3.Abandoned {
		t.Fatalf("outcomes %s %s/%v %s/%v %s/%v", a0.Outcome, a1.Outcome, a1.Abandoned, a2.Outcome, a2.Abandoned, a3.Outcome, a3.Abandoned)
	}
	if *a1.WaitToConnectMS != 1000 || *a1.TalkSeconds != 60 || a1.AgentExtension != "1001" {
		t.Fatalf("a1 %+v", a1)
	}
	r0, _ := h.st.GetRecord(ctx, "t", a0.RecordID)
	if r0.Status != RecPending || !r0.NextAttemptAt.Equal(t0.Add(25*time.Second).Add(120*time.Minute)) || r0.OutcomeCounts[OutNoAnswer] != 1 {
		t.Fatalf("no-answer retry %+v", r0)
	}
	r1, _ := h.st.GetRecord(ctx, "t", a1.RecordID)
	if r1.Status != RecDone {
		t.Fatalf("connected record %s", r1.Status)
	}
	st, _ := h.e.Stats("c1")
	if st.Abandon.LiveAnswers != 3 || st.Abandon.Abandoned != 2 {
		t.Fatalf("window %+v", st.Abandon)
	}
	if h.pub.types()["dialer.attempt.completed"] != 4 {
		t.Fatalf("events %v", h.pub.types())
	}
	// The abandoned number may not be redialled (except in preview) for 72 h (GB pack).
	hist, _ := h.st.NumberHistory(ctx, "t", a3.Phone, h.now)
	if hist.LastAbandon.IsZero() {
		t.Fatal("abandon not in history")
	}
}

func TestDialFailuresAndLostCalls(t *testing.T) {
	h := newHarness(t, "progressive", 3)
	ctx := context.Background()
	h.pl.reply = Reply{Code: "no_route"}
	h.agents(1, 0)
	h.e.Tick(ctx)
	a := h.attemptByCall(t, h.pl.dials[0].CallID)
	if a.Outcome != OutNoRoute {
		t.Fatalf("outcome %s", a.Outcome)
	}
	h.pl.reply = Reply{Code: "invalid_caller_id"}
	h.e.Tick(ctx)
	if c, _ := h.e.Campaign("c1"); c.Status != StatusPaused || c.StatusReason != "invalid_caller_id" {
		t.Fatalf("campaign must pause on a bad caller id: %s %s", c.Status, c.StatusReason)
	}
	if h.pub.types()["dialer.campaign.state_changed"] != 1 {
		t.Fatal("state change event")
	}
	// A dial with no events at all is closed as lost after ring timeout + 60 s.
	h2 := newHarness(t, "progressive", 1)
	h2.agents(1, 0)
	h2.e.Tick(ctx)
	h2.now = h2.now.Add(2 * time.Minute)
	h2.e.Tick(ctx)
	if a := h2.attemptByCall(t, h2.pl.dials[0].CallID); a.Outcome != OutLost {
		t.Fatalf("outcome %s", a.Outcome)
	}
	if h2.e.OpenCount("c1") != 0 {
		t.Fatal("lost attempt still open")
	}
}

func TestDispositionsCallbacksAndDNC(t *testing.T) {
	h := newHarness(t, "progressive", 3)
	ctx := context.Background()
	h.agents(3, 0)
	h.e.Tick(ctx)
	var ids []string
	for _, d := range h.pl.dials {
		h.ev("answered", d.CallID, nil)
		h.ev("connected", d.CallID, func(e *CallEvent) { e.Extension = "1001" })
		h.ev("ended", d.CallID, nil)
		ids = append(ids, h.attemptByCall(t, d.CallID).ID)
	}
	cb := h.now.Add(48 * time.Hour)
	c, _ := h.e.Campaign("c1")
	if _, err := h.e.Dispose(ctx, c, ids[0], DispositionInput{Code: "callback", CallbackAt: &cb, Personal: true, By: "u1"}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.e.Dispose(ctx, c, ids[0], DispositionInput{Code: "success"}); !errors.Is(err, ErrAlreadyDialed) {
		t.Fatalf("second disposition: %v", err)
	}
	if _, err := h.e.Dispose(ctx, c, ids[1], DispositionInput{Code: "do_not_call", By: "u1"}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.e.Dispose(ctx, c, ids[2], DispositionInput{Code: "nope"}); !errors.Is(err, ErrBadRequest) {
		t.Fatalf("unknown code: %v", err)
	}
	if _, err := h.e.Dispose(ctx, c, ids[2], DispositionInput{Code: "callback"}); !errors.Is(err, ErrBadRequest) {
		t.Fatalf("callback without time: %v", err)
	}
	a0, _ := h.st.GetAttempt(ctx, "t", ids[0])
	r0, _ := h.st.GetRecord(ctx, "t", a0.RecordID)
	if r0.Status != RecPending || !r0.NextAttemptAt.Equal(cb) || r0.CallbackExtension != "1001" {
		t.Fatalf("callback record %+v", r0)
	}
	a1, _ := h.st.GetAttempt(ctx, "t", ids[1])
	if dnc, _ := h.st.IsDNC(ctx, "t", a1.Phone, []string{InternalDNC}, h.now); !dnc {
		t.Fatal("do_not_call must add the number to the internal DNC list")
	}
	// At callback time the personal callback is dialled with a preferred agent.
	h.now = cb.Add(time.Minute)
	h.agents(1, 0)
	h.e.Tick(ctx)
	last := h.pl.dials[len(h.pl.dials)-1]
	if last.OnAnswer.PreferredExtension != "1001" || last.ToNumber != a0.Phone {
		t.Fatalf("callback dial %+v", last)
	}
}

func TestPreviewScheduleAndExpiry(t *testing.T) {
	h := newHarness(t, "preview", 2)
	ctx := context.Background()
	start := h.now.Add(time.Minute)
	h.c.StartAt = &start
	if err := h.e.Upsert(ctx, *h.c); err != nil {
		t.Fatal(err)
	}
	if _, _, err := h.e.PreviewNext(ctx, "c1", "1001"); !errors.Is(err, ErrNotRunning) {
		t.Fatal(err)
	}
	h.now = start
	a, _, err := h.e.PreviewNext(ctx, "c1", "1001")
	if err != nil {
		t.Fatal(err)
	}
	h.now = h.now.Add(3 * time.Minute)
	if err := h.e.PreviewDial(ctx, a.ID, "1001"); err == nil {
		t.Fatal("dialed an expired reservation")
	}
}

func TestPreviewAutoDialOnce(t *testing.T) {
	h := newHarness(t, "preview", 2)
	ctx := context.Background()
	h.c.PreviewAutoDial = true
	if err := h.e.Upsert(ctx, *h.c); err != nil {
		t.Fatal(err)
	}
	a, _, err := h.e.PreviewNext(ctx, "c1", "1001")
	if err != nil {
		t.Fatal(err)
	}
	h.now = a.PreviewUntil.Add(time.Second)
	h.e.Tick(ctx)
	h.e.Tick(ctx)
	got, err := h.st.GetAttempt(ctx, "t", a.ID)
	if err != nil || got.DialedAt == nil || len(h.pl.origs) != 1 {
		t.Fatalf("expected exactly one automatic dial, got %d (%v)", len(h.pl.origs), err)
	}
	if _, _, err := h.e.PreviewNext(ctx, "c1", "1001"); !errors.Is(err, ErrAlreadyDialed) {
		t.Fatalf("a second preview was allowed during a call: %v", err)
	}
}

// The agent answers in the phone app: its own leg carries the call, under another call id than the reply named.
func TestPreviewAnsweredInThePhoneApp(t *testing.T) {
	h := newHarness(t, "preview", 3)
	ctx := context.Background()
	h.e.Tick(ctx)
	a, _, err := h.e.PreviewNext(ctx, "c1", "1001")
	if err != nil {
		t.Fatal(err)
	}
	if err := h.e.PreviewDial(ctx, a.ID, "1001"); err != nil {
		t.Fatal(err)
	}
	h.e.OnCall(ctx, CallEvent{Kind: "answered", CallID: "app-leg", AttemptID: a.ID, At: h.now})
	h.now = h.now.Add(time.Minute)
	h.ev("ended", "app-leg", nil)
	got, _ := h.st.GetAttempt(ctx, "t", a.ID)
	if got.CallID != "app-leg" || got.AnsweredAt == nil || got.Outcome != OutPreviewEnded {
		t.Fatalf("attempt %+v", got)
	}
}

func TestPreviewFlow(t *testing.T) {
	h := newHarness(t, "preview", 3)
	ctx := context.Background()
	h.e.Tick(ctx)
	if len(h.pl.dials) != 0 {
		t.Fatal("preview never auto-dials")
	}
	a, rec, err := h.e.PreviewNext(ctx, "c1", "1001")
	if err != nil {
		t.Fatal(err)
	}
	if again, _, _ := h.e.PreviewNext(ctx, "c1", "1001"); again.ID != a.ID {
		t.Fatal("an agent holds one preview at a time")
	}
	if err := h.e.PreviewDial(ctx, a.ID, "1002"); !errors.Is(err, ErrNotYours) {
		t.Fatalf("other agent: %v", err)
	}
	if err := h.e.PreviewDial(ctx, a.ID, "1001"); err != nil {
		t.Fatal(err)
	}
	if err := h.e.PreviewDial(ctx, a.ID, "1001"); !errors.Is(err, ErrAlreadyDialed) {
		t.Fatalf("double dial: %v", err)
	}
	o := h.pl.origs[0]
	if o.FromExtension != "1001" || o.ToNumber != rec.Phone || o.Origin.RecordID != a.ID {
		t.Fatalf("originate %+v", o)
	}
	h.ev("answered", "call-1", nil)
	h.now = h.now.Add(90 * time.Second)
	h.ev("ended", "call-1", nil)
	got, _ := h.st.GetAttempt(ctx, "t", a.ID)
	if got.Outcome != OutPreviewEnded {
		t.Fatalf("outcome %s", got.Outcome)
	}
	c, _ := h.e.Campaign("c1")
	if _, err := h.e.Dispose(ctx, c, a.ID, DispositionInput{Code: "busy", By: "u1"}); err != nil {
		t.Fatal(err)
	}
	r, _ := h.st.GetRecord(ctx, "t", a.RecordID)
	if r.Status != RecPending || r.OutcomeCounts[OutBusy] != 1 {
		t.Fatalf("busy disposition must retry: %+v", r)
	}
	// Skip and timeout release records without counting an attempt.
	b, _, _ := h.e.PreviewNext(ctx, "c1", "1002")
	if err := h.e.PreviewSkip(ctx, b.ID, "1002"); err != nil {
		t.Fatal(err)
	}
	rb, _ := h.st.GetRecord(ctx, "t", b.RecordID)
	if rb.Attempts != 0 || rb.Status != RecPending {
		t.Fatalf("skipped record %+v", rb)
	}
	x, _, _ := h.e.PreviewNext(ctx, "c1", "1003")
	h.now = h.now.Add(3 * time.Minute)
	h.e.Tick(ctx)
	if gx, _ := h.st.GetAttempt(ctx, "t", x.ID); gx.Outcome != OutSkipped || gx.BlockReason != "preview_timeout" {
		t.Fatalf("timeout %+v", gx)
	}
}

// Several phones of the agent ring: the call id comes with the first event, matched by origin.record_id.
func TestPreviewCallIDFromTheFirstEvent(t *testing.T) {
	h := newHarness(t, "preview", 1)
	h.pl.noID = true
	ctx := context.Background()
	a, _, err := h.e.PreviewNext(ctx, "c1", "1001")
	if err != nil {
		t.Fatal(err)
	}
	if err := h.e.PreviewDial(ctx, a.ID, "1001"); err != nil {
		t.Fatal(err)
	}
	h.ev("answered", "phone-2", func(e *CallEvent) { e.AttemptID = a.ID })
	h.now = h.now.Add(time.Minute)
	h.ev("ended", "phone-2", nil)
	got, err := h.st.GetAttempt(ctx, "t", a.ID)
	if err != nil || got.CallID != "phone-2" || got.Outcome != OutPreviewEnded {
		t.Fatalf("attempt %+v (%v)", got, err)
	}
}

func TestPreviewRefusedOutsideHours(t *testing.T) {
	h := newHarness(t, "preview", 1)
	ctx := context.Background()
	a, _, err := h.e.PreviewNext(ctx, "c1", "1001")
	if err != nil {
		t.Fatal(err)
	}
	h.now = time.Date(2026, 12, 7, 21, 0, 30, 0, time.UTC) // London 21:00:30
	var ce *ComplianceError
	if err := h.e.PreviewDial(ctx, a.ID, "1001"); !errors.As(err, &ce) || ce.Decision.Reason != "outside_hours" {
		t.Fatalf("got %v", err)
	}
	if len(h.pl.origs) != 0 {
		t.Fatal("must not dial")
	}
	r, _ := h.st.GetRecord(ctx, "t", a.RecordID)
	if r.Status != RecPending || !r.NextAttemptAt.Equal(time.Date(2026, 12, 8, 8, 0, 0, 0, time.UTC)) {
		t.Fatalf("record %+v", r)
	}
}

func TestEventsForOtherCallsIgnoredAndLateEvents(t *testing.T) {
	h := newHarness(t, "progressive", 1)
	ctx := context.Background()
	h.ev("ended", "not-ours", nil)
	h.agents(1, 0)
	h.e.Tick(ctx)
	id := h.pl.dials[0].CallID
	h.ev("ended", id, func(e *CallEvent) { e.HangupCause = "USER_BUSY" })
	h.ev("connected", id, nil) // late, after the end: ignored
	if a := h.attemptByCall(t, id); a.Outcome != OutBusy || a.ConnectedAt != nil {
		t.Fatalf("%+v", a)
	}
}

func TestCampaignValidation(t *testing.T) {
	c := Campaign{Name: "Bad Name", Mode: "turbo", QueueNumber: "9000", Retry: map[string]RetryRule{"weird": {1, 1}},
		Dispositions: []Disposition{{Code: "a", Label: "A"}, {Code: "a", Label: "B"}}}
	c.ApplyDefaults()
	err := c.Validate()
	var ve ValidationError
	if !errors.As(err, &ve) || len(ve) < 5 {
		t.Fatalf("got %v", err)
	}
}
