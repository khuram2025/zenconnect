package campaign

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/compliance"
	"github.com/khuram2025/zenconnect/services/dialer/internal/pacing"
	"github.com/khuram2025/zenconnect/services/dialer/internal/phone"
)

// Extra outcomes and refusal reasons the engine adds to the compliance ones.
const (
	OutCallerHungUp    = "caller_hung_up" // live answer that hung up within the connect limit, before an agent
	ReasonNoAbandonMsg = "no_abandon_message"
)

func init() { RetryOutcomes = append(RetryOutcomes, OutCallerHungUp) }

// Errors returned to the API.
var (
	ErrNotFound      = errors.New("not found")
	ErrNotRunning    = errors.New("campaign is not running")
	ErrWrongMode     = errors.New("campaign mode does not allow this")
	ErrNotYours      = errors.New("this preview belongs to another agent")
	ErrAlreadyDialed = errors.New("already dialed")
	ErrNoRecords     = errors.New("no record can be called now")
	ErrBadRequest    = errors.New("bad request")
)

// ComplianceError is returned when a preview dial is refused.
type ComplianceError struct{ Decision compliance.Decision }

func (e *ComplianceError) Error() string { return "dial refused: " + e.Decision.Reason }

// Engine runs one tenant's campaigns. All exported methods are safe for
// concurrent use.
type Engine struct {
	TID    string
	Store  Store
	Placer Placer
	Pub    Publisher
	Log    *slog.Logger
	Now    func() time.Time
	// Go runs placer calls; default: a goroutine. The simulator runs them inline.
	Go func(func())
	// StatsEvery is how often campaign stats are published (default 2 s).
	StatsEvery time.Duration
	// TrunkReservePct is the share of the trunk's lines campaigns leave free for normal calls
	// (0 = DefaultTrunkReservePct, negative = none).
	TrunkReservePct int

	previewClaims sync.Map // one outstanding claim per preview agent
	mu            sync.Mutex
	runs          map[string]*run
	attempts      map[string]*Attempt // open attempts by id
	byCall        map[string]*Attempt // open attempts by call id
	queues        map[string]*queueView
	effects       []func(context.Context)
	// recentAI maps the call id of a finished AI campaign attempt to it, for a voice.ended that comes
	// after call.ended (kept 2 hours).
	recentAI map[string]recentAttempt
	// The trunk campaign calls leave through, and pbx-control's last usage report per trunk (trunk.go).
	trunk     *Trunk
	trunkRead bool
	trunkAt   time.Time
	trunkUse  map[string]trunkView
	trunkTurn int
	// No automatic dials before this time: pbx-control said it has no capacity.
	holdUntil time.Time
}

type recentAttempt struct {
	attemptID, campaignID string
	at                    time.Time
}

type run struct {
	c         Campaign
	pacer     *pacing.Pacer
	limitPct  float64
	connectS  int
	clock     string // compliance.ClockAnswer or ClockGreetingEnd
	lastPlan  pacing.Plan
	lastStats time.Time
	day       string
	today     map[string]int
}

type queueView struct {
	agents        pacing.Agents
	at            time.Time
	have          bool
	connectsSince int
}

func (e *Engine) now() time.Time {
	if e.Now != nil {
		return e.Now().UTC()
	}
	return time.Now().UTC()
}

func (e *Engine) goFn(f func()) {
	if e.Go != nil {
		e.Go(f)
		return
	}
	go f()
}

func (e *Engine) log() *slog.Logger {
	if e.Log != nil {
		return e.Log
	}
	return slog.Default()
}

func (e *Engine) init() {
	if e.runs == nil {
		e.runs = map[string]*run{}
		e.attempts = map[string]*Attempt{}
		e.byCall = map[string]*Attempt{}
		e.queues = map[string]*queueView{}
		e.recentAI = map[string]recentAttempt{}
		e.trunkUse = map[string]trunkView{}
	}
}

// lock takes the engine lock; unlock releases it and then runs the store
// writes and publishes queued while it was held, in order.
func (e *Engine) lock() { e.mu.Lock(); e.init() }

func (e *Engine) unlock(ctx context.Context) {
	fx := e.effects
	e.effects = nil
	e.mu.Unlock()
	for _, f := range fx {
		f(ctx)
	}
}

func (e *Engine) later(f func(context.Context)) { e.effects = append(e.effects, f) }

// NewID returns a UUIDv7.
func NewID() string {
	var b [16]byte
	binary.BigEndian.PutUint64(b[0:8], uint64(time.Now().UnixMilli())<<16)
	_, _ = rand.Read(b[6:])
	b[6] = (b[6] & 0x0f) | 0x70
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// Load reads running and paused campaigns, their open attempts and the live
// answers in each compliance window. Call once at start.
func (e *Engine) Load(ctx context.Context) error {
	cs, err := e.Store.RunningCampaigns(ctx, e.TID)
	if err != nil {
		return err
	}
	for _, c := range cs {
		if err := e.Upsert(ctx, c); err != nil {
			return err
		}
		open, err := e.Store.OpenAttempts(ctx, e.TID, c.ID)
		if err != nil {
			return err
		}
		e.lock()
		for i := range open {
			a := open[i]
			a.lastChange = e.now()
			e.attempts[a.ID] = &a
			if a.CallID != "" {
				e.byCall[a.CallID] = &a
			}
		}
		e.unlock(ctx)
	}
	return nil
}

// Upsert adds or refreshes a campaign (after create, update, start, pause...).
func (e *Engine) Upsert(ctx context.Context, c Campaign) error {
	c.ApplyDefaults()
	pack, err := e.Store.PackFor(ctx, e.TID, c.DefaultCountry, c.DefaultCountry)
	if err != nil {
		return err
	}
	rules := compliance.Merge(pack, c.Restrictions)
	span := 24 * time.Hour
	if rules.AbandonWindow == "30d" {
		span = 30 * 24 * time.Hour
	}
	cfg := pacing.Config{
		Mode: c.Mode, LinesPerAgent: c.Pacing.LinesPerAgent, MaxLines: c.Pacing.MaxLines,
		LimitPct: rules.MaxAbandonRatePct, TargetPct: c.Pacing.TargetAbandonPct, WrapSeconds: c.Pacing.WrapSeconds,
	}
	e.lock()
	r := e.runs[c.ID]
	needWarm := false
	if r == nil || r.pacer.Window.Span() != span {
		r = &run{pacer: pacing.New(cfg, span), today: map[string]int{}}
		e.runs[c.ID] = r
		needWarm = true
	}
	r.c, r.limitPct, r.connectS, r.clock = c, rules.MaxAbandonRatePct, rules.AbandonConnectSeconds, rules.AbandonClockStart
	r.pacer.SetConfig(cfg)
	e.unlock(ctx)
	if needWarm {
		live, err := e.Store.LiveAnswers(ctx, e.TID, c.ID, e.now().Add(-span))
		if err != nil {
			return err
		}
		e.lock()
		for _, l := range live {
			r.pacer.Window.Add(l.At, l.Abandoned)
		}
		e.unlock(ctx)
	}
	return nil
}

// Reload re-reads the rules for every loaded campaign (after a pack change).
func (e *Engine) Reload(ctx context.Context) error {
	e.lock()
	var cs []Campaign
	for _, r := range e.runs {
		cs = append(cs, r.c)
	}
	e.unlock(ctx)
	for _, c := range cs {
		if err := e.Upsert(ctx, c); err != nil {
			return err
		}
	}
	return nil
}

// Explain runs the compliance check for a number without dialing it.
func (e *Engine) Explain(ctx context.Context, c Campaign, rec *Record, mode string) (compliance.Decision, compliance.Rules, error) {
	if mode == "" {
		mode = c.Mode
	}
	return e.check(ctx, c, rec, mode, e.now())
}

// Campaign returns the engine's copy of a campaign.
func (e *Engine) Campaign(id string) (Campaign, bool) {
	e.lock()
	defer e.unlock(context.Background())
	r, ok := e.runs[id]
	if !ok {
		return Campaign{}, false
	}
	return r.c, true
}

// RunningOnQueue returns another running campaign using the queue, if any.
func (e *Engine) RunningOnQueue(queueID, except string) string {
	e.lock()
	defer e.unlock(context.Background())
	for id, r := range e.runs {
		if id != except && r.c.Status == StatusRunning && r.c.QueueID == queueID {
			return id
		}
	}
	return ""
}

// OnQueueStats records the ACD's view of a queue.
func (e *Engine) OnQueueStats(s QueueStats) {
	e.lock()
	defer e.unlock(context.Background())
	q := e.queues[s.QueueID]
	if q == nil {
		q = &queueView{}
		e.queues[s.QueueID] = q
	}
	if q.have && s.At.Before(q.at) {
		return
	}
	q.agents, q.at, q.have, q.connectsSince = s.Agents, s.At, true, 0
}

// counts returns dials in flight and live answers waiting for an agent.
func (e *Engine) counts(campaignID string) (inFlight, waiting int) {
	for _, a := range e.attempts {
		if a.CampaignID != campaignID || a.Mode == compliance.ModePreview {
			continue
		}
		switch {
		case a.AnsweredAt == nil:
			inFlight++
		case a.ConnectedAt == nil && a.AMDResult != "machine":
			waiting++
		}
	}
	return
}

type launchJob struct {
	c Campaign
	n int
}

// Tick runs one pacing pass: timeouts, then dials for every running
// campaign. Call it every 250 ms to 1 s.
func (e *Engine) Tick(ctx context.Context) {
	now := e.now()
	e.refreshTrunk(ctx, now)
	e.lock()
	e.sweep(now)
	var running, planned []*run
	ids := make([]string, 0, len(e.runs))
	for id := range e.runs {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		r := e.runs[id]
		if r.c.Status != StatusRunning {
			continue
		}
		running = append(running, r)
		if r.c.StartAt != nil && now.Before(*r.c.StartAt) {
			r.lastPlan = pacing.Plan{Mode: r.c.Mode, Why: "scheduled to start at " + r.c.StartAt.UTC().Format(time.RFC3339)}
		} else if r.c.Mode == compliance.ModeAIAgent {
			r.lastPlan = e.aiPlan(r, now)
			planned = append(planned, r)
		} else if r.c.Mode != compliance.ModePreview {
			q := e.queues[r.c.QueueID]
			var ag pacing.Agents
			if q != nil && q.have {
				ag = q.agents
				ag.Available = max(0, ag.Available-q.connectsSince)
			}
			inFlight, waiting := e.counts(id)
			r.lastPlan = r.pacer.Decide(ag, inFlight, waiting, now)
			planned = append(planned, r)
		}
	}
	e.fitTrunk(planned, now)
	var jobs []launchJob
	for _, r := range planned {
		if r.lastPlan.Dials > 0 {
			jobs = append(jobs, launchJob{r.c, r.lastPlan.Dials})
		}
	}
	for _, r := range running {
		every := e.StatsEvery
		if every == 0 {
			every = 2 * time.Second
		}
		if now.Sub(r.lastStats) >= every {
			r.lastStats = now
			st := e.stats(r, now)
			e.later(func(context.Context) {
				e.publish(Event{Type: "dialer.campaign.stats_updated", Subject: "campaign/" + st.CampaignID, Corr: st.CampaignID, Data: st, CoreOnly: true})
			})
		}
	}
	e.unlock(ctx)
	for _, j := range jobs {
		e.launch(ctx, j.c, j.n, now)
	}
}

func (e *Engine) publish(ev Event) {
	if e.Pub != nil {
		e.Pub.Publish(e.TID, ev)
	}
}

func (r *run) count(now time.Time, key string, n int) {
	day := now.Format("2006-01-02")
	if r.day != day {
		r.day, r.today = day, map[string]int{}
	}
	r.today[key] += n
}

// rulesFor returns the effective rules for a number.
func (e *Engine) rulesFor(ctx context.Context, c Campaign, number string) (compliance.Rules, error) {
	country := ""
	if ctry, ok := phone.Lookup(number); ok {
		country = ctry.ISO
	}
	pack, err := e.Store.PackFor(ctx, e.TID, country, c.DefaultCountry)
	if err != nil {
		return compliance.Rules{}, err
	}
	return compliance.Merge(pack, c.Restrictions), nil
}

// check runs every compliance rule for one record.
func (e *Engine) check(ctx context.Context, c Campaign, rec *Record, mode string, now time.Time) (compliance.Decision, compliance.Rules, error) {
	rules, err := e.rulesFor(ctx, c, rec.Phone)
	if err != nil {
		return compliance.Decision{}, rules, err
	}
	hist, err := e.Store.NumberHistory(ctx, e.TID, rec.Phone, now)
	if err != nil {
		return compliance.Decision{}, rules, err
	}
	dnc, err := e.Store.IsDNC(ctx, e.TID, rec.Phone, append([]string{InternalDNC}, c.DNCLists...), now)
	if err != nil {
		return compliance.Decision{}, rules, err
	}
	d := compliance.Check(rules, compliance.Callee{E164: rec.Phone, Timezone: rec.Timezone, Consent: rec.Consent},
		hist, mode, c.AIVoice || c.Mode == compliance.ModeAIAgent, dnc, c.CallerIDNumber, now)
	if d.OK && mode != compliance.ModePreview && mode != compliance.ModeAIAgent && rules.AbandonMessageRequired && c.AbandonPrompt == "" {
		d = compliance.Decision{Reason: ReasonNoAbandonMsg, RetryAt: now.Add(time.Hour)}
	}
	return d, rules, nil
}

// refuse records a compliance refusal on a claimed record.
func (e *Engine) refuse(ctx context.Context, c Campaign, rec *Record, d compliance.Decision, rules compliance.Rules, now time.Time) {
	rec.BlockReason = d.Reason
	if d.RetryAt.IsZero() {
		rec.Status = RecBlocked
		a := &Attempt{ID: NewID(), CampaignID: c.ID, RecordID: rec.ID, ListID: rec.ListID, Mode: c.Mode, Phone: rec.Phone,
			AttemptNo: rec.Attempts, CreatedAt: now, EndedAt: &now, Outcome: OutBlocked, BlockReason: d.Reason,
			PackID: rules.PackID, PackStatus: rules.PackStatus}
		if err := e.Store.SaveAttempt(ctx, e.TID, a); err != nil {
			e.log().Error("save blocked attempt", "err", err)
		}
	} else {
		rec.Status = RecPending
		rec.NextAttemptAt = d.RetryAt
	}
	if err := e.Store.SaveRecord(ctx, e.TID, rec); err != nil {
		e.log().Error("save record", "err", err)
	}
	e.lock()
	if r := e.runs[c.ID]; r != nil {
		r.count(now, "blocked_"+d.Reason, 1)
	}
	e.unlock(ctx)
}

// launch claims up to n records and dials the ones compliance allows.
func (e *Engine) launch(ctx context.Context, c Campaign, n int, now time.Time) {
	recs, err := e.Store.ClaimRecords(ctx, e.TID, c.ID, now, n, "")
	if err != nil {
		e.log().Error("claim records", "campaign", c.ID, "err", err)
		return
	}
	for i := range recs {
		rec := &recs[i]
		group, bestHour := "", -1
		if c.BestTime.Enabled && rec.CallbackAt == nil {
			var wait time.Time
			group, bestHour, wait = e.bestTime(ctx, c, rec, now)
			if !wait.IsZero() {
				// P4-11: the number answers best in another hour; hold it back until then.
				rec.Status, rec.NextAttemptAt = RecPending, wait
				if err := e.Store.SaveRecord(ctx, e.TID, rec); err != nil {
					e.log().Error("save record", "err", err)
				}
				e.lock()
				if r := e.runs[c.ID]; r != nil {
					r.count(now, "best_time_deferred", 1)
				}
				e.unlock(ctx)
				continue
			}
		}
		d, rules, err := e.check(ctx, c, rec, c.Mode, now)
		if err != nil {
			e.log().Error("compliance check", "err", err)
			rec.Status, rec.NextAttemptAt = RecPending, now.Add(time.Minute)
			_ = e.Store.SaveRecord(ctx, e.TID, rec)
			continue
		}
		if !d.OK {
			e.refuse(ctx, c, rec, d, rules, now)
			continue
		}
		ring := c.RingTimeoutSeconds
		if rules.MinRingSeconds > 0 && ring < rules.MinRingSeconds {
			ring = rules.MinRingSeconds
		}
		if rules.MaxRingSeconds > 0 && ring > rules.MaxRingSeconds {
			ring = rules.MaxRingSeconds
		}
		rec.Attempts++
		rec.LastAttemptAt = &now
		rec.BlockReason = ""
		a := &Attempt{ID: NewID(), CampaignID: c.ID, RecordID: rec.ID, ListID: rec.ListID, Mode: c.Mode, CallID: NewID(),
			Phone: rec.Phone, AttemptNo: rec.Attempts, CreatedAt: now, DialedAt: &now,
			PackID: rules.PackID, PackStatus: rules.PackStatus, lastChange: now, BestTimeGroup: group}
		if bestHour >= 0 {
			h := bestHour
			a.BestHour = &h
		}
		if c.Mode == compliance.ModeAIAgent {
			a.AIAgentID = c.AIAgentID
		}
		if err := e.Store.SaveRecord(ctx, e.TID, rec); err != nil {
			e.log().Error("save record", "err", err)
			continue
		}
		if err := e.Store.SaveAttempt(ctx, e.TID, a); err != nil {
			e.log().Error("save attempt", "err", err)
			continue
		}
		amd := c.AMD
		if !rules.AMDAllowed {
			amd.Enabled = false
		}
		var onAnswer OnAnswer
		if c.Mode == compliance.ModeAIAgent {
			onAnswer = aiOnAnswer(c, rec, a, rules)
		} else {
			onAnswer = OnAnswer{Type: "queue", Value: c.QueueNumber, Priority: c.Priority, MaxWaitSeconds: rules.AbandonConnectSeconds}
			if c.AbandonPrompt != "" {
				onAnswer.OnTimeout = &Target{Type: "play", Value: c.AbandonPrompt}
			} else {
				onAnswer.OnTimeout = &Target{Type: "hangup"}
			}
			if rec.CallbackExtension != "" {
				onAnswer.PreferredExtension, onAnswer.StickySeconds = rec.CallbackExtension, rules.AbandonConnectSeconds
			}
		}
		req := DialRequest{CallID: a.CallID, ToNumber: rec.Phone, CallerIDNumber: c.CallerIDNumber, CallerIDName: c.CallerIDName,
			RingTimeoutSeconds: ring, AMD: amd, OnAnswer: onAnswer, Origin: Origin{Connector: "dialer", RecordID: a.ID}}
		e.lock()
		e.attempts[a.ID] = a
		e.byCall[a.CallID] = a
		if r := e.runs[c.ID]; r != nil {
			r.count(now, "dials", 1)
		}
		e.unlock(ctx)
		id := a.ID
		e.goFn(func() {
			rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			e.onDialReply(rctx, id, e.Placer.Dial(rctx, e.TID, req))
		})
	}
}

// neverPlaced reports whether an attempt ended without calling the number (no capacity, or the preview agent
// did not pick up). After a "timeout" nobody knows, so that one counts as a call. The store's NumberHistory
// applies the same rule.
func neverPlaced(a *Attempt) bool { return a.Outcome == OutSkipped && a.HangupCause != "timeout" }

func (e *Engine) onDialReply(ctx context.Context, attemptID string, rep Reply) {
	if rep.OK {
		return
	}
	now := e.now()
	e.lock()
	a := e.attempts[attemptID]
	if a == nil || !a.Open() {
		e.unlock(ctx)
		return
	}
	a.HangupCause = rep.Code
	outcome := OutFailed
	switch rep.Code {
	case "no_route":
		outcome = OutNoRoute
	case "capacity", "backlog_full", "timeout":
		// Our side (or pbx-control) is full: not an attempt on the number.
		outcome = OutSkipped
		e.holdUntil = now.Add(capacityHold)
	case "invalid_caller_id":
		if r := e.runs[a.CampaignID]; r != nil && r.c.Status == StatusRunning {
			r.c.Status, r.c.StatusReason = StatusPaused, "invalid_caller_id"
			id := r.c.ID
			e.later(func(ctx context.Context) {
				_ = e.Store.SetCampaignStatus(ctx, e.TID, id, StatusPaused, "invalid_caller_id")
				e.publish(Event{Type: "dialer.campaign.state_changed", Subject: "campaign/" + id, Corr: id,
					Data: map[string]any{"campaign_id": id, "status": StatusPaused, "previous_status": StatusRunning, "reason": "invalid_caller_id", "by": "system"}})
			})
		}
	}
	e.finalize(a, outcome, now)
	e.unlock(ctx)
}

// OnCall handles a call or queue event.
func (e *Engine) OnCall(ctx context.Context, ev CallEvent) {
	e.lock()
	defer e.unlock(ctx)
	a := e.byCall[ev.CallID]
	if a == nil && ev.AttemptID != "" {
		// Preview: the agent may answer in the phone app, whose own leg then carries the call instead of the one
		// the originate reply named (pbx-control alert_first). That first leg leaves no events.
		a = e.attempts[ev.AttemptID]
		moved := a != nil && ev.Kind == "answered" && a.Mode == compliance.ModePreview && a.AnsweredAt == nil
		if a != nil && ev.CallID != "" && (a.CallID == "" || moved) {
			delete(e.byCall, a.CallID)
			a.CallID = ev.CallID
			e.byCall[ev.CallID] = a
		}
	}
	if ev.Kind == "ai_ended" {
		e.provisionalAIResult(a, ev)
	}
	if a == nil || !a.Open() {
		return
	}
	at := ev.At
	if at.IsZero() {
		at = e.now()
	}
	a.lastChange = at
	r := e.runs[a.CampaignID]
	preview := a.Mode == compliance.ModePreview
	switch ev.Kind {
	case "answered":
		if a.AnsweredAt == nil {
			a.AnsweredAt = &at
		}
		if !preview && (r == nil || !r.c.AMD.Enabled) {
			e.markLive(a, r)
		}
	case "amd":
		a.AMDResult = ev.AMD
		if a.amdAt == nil {
			a.amdAt = &at
		}
		if a.AnsweredAt == nil {
			a.AnsweredAt = &at
		}
		if ev.AMD != "machine" && !preview {
			e.markLive(a, r)
		}
	case "enqueued":
		if a.EnqueuedAt == nil {
			a.EnqueuedAt = &at
		}
		if a.AnsweredAt == nil {
			a.AnsweredAt = &at
		}
		e.markLive(a, r)
	case "ai_started":
		if a.AnsweredAt == nil {
			a.AnsweredAt = &at
		}
		if a.AIStartedAt == nil {
			a.AIStartedAt = &at
		}
		if ev.SessionID != "" {
			a.AISessionID = ev.SessionID
		}
		if ev.AgentID != "" {
			a.AIAgentID = ev.AgentID
		}
		if a.ConnectedAt != nil {
			return
		}
		// The AI agent took the call: for the abandon rule it is connected, like an agent answering.
		a.ConnectedAt = &at
		e.markLive(a, r)
		wait := at.Sub(connectClockStart(a, r)).Milliseconds()
		a.WaitToConnectMS = &wait
		limit := 2
		if r != nil && r.connectS > 0 {
			limit = r.connectS
		}
		e.liveOutcome(a, r, wait > int64(limit)*1000, at)
	case "ai_unavailable":
		// pbx-control sends the caller to the fallback (the agent's handover queue); queue events follow.
		if a.AnsweredAt == nil {
			a.AnsweredAt = &at
		}
		e.markLive(a, r)
	case "ai_ended":
		if a.AIEndedAt == nil {
			a.AIEndedAt = &at
		}
	case "connected":
		if a.ConnectedAt != nil {
			if a.AgentExtension == "" && ev.Extension != "" {
				a.AgentExtension = ev.Extension // a person took over from the AI agent
			}
			return
		}
		a.ConnectedAt = &at
		a.AgentExtension = ev.Extension
		if a.AnsweredAt == nil {
			a.AnsweredAt = &at
		}
		e.markLive(a, r)
		wait := at.Sub(connectClockStart(a, r)).Milliseconds()
		a.WaitToConnectMS = &wait
		limit := 2
		if r != nil && r.connectS > 0 {
			limit = r.connectS
		}
		e.liveOutcome(a, r, wait > int64(limit)*1000, at)
		if r != nil {
			if q := e.queues[r.c.QueueID]; q != nil {
				q.connectsSince++
			}
		}
	case "queue_gave_up":
		if a.ConnectedAt == nil {
			e.markLive(a, r)
			e.liveOutcome(a, r, true, at)
		}
	case "ended":
		a.HangupCause = ev.HangupCause
		e.finalize(a, e.classify(a, r, ev, at), at)
	}
}

// connectClockStart is when the abandon connect clock started: the answer,
// or, when the pack counts from the end of the greeting and AMD heard it,
// AMD's result (the enqueue time after a restart, when pbx-control enqueues
// right after AMD). The ACD's max_wait timer starts at the enqueue, so with
// greeting_end both clocks agree.
func connectClockStart(a *Attempt, r *run) time.Time {
	start := *a.AnsweredAt
	if r == nil || r.clock != compliance.ClockGreetingEnd || a.AMDResult == "" || a.AMDResult == "machine" {
		return start
	}
	switch {
	case a.amdAt != nil && a.amdAt.After(start):
		return *a.amdAt
	case a.EnqueuedAt != nil && a.EnqueuedAt.After(start):
		return *a.EnqueuedAt
	}
	return start
}

// markLive records that a dial became a live answer (once).
func (e *Engine) markLive(a *Attempt, r *run) {
	if a.live {
		return
	}
	a.live = true
	if r != nil && a.DialedAt != nil && a.AnsweredAt != nil {
		r.pacer.ObserveDial(true, a.AnsweredAt.Sub(*a.DialedAt))
		r.count(*a.AnsweredAt, "live", 1)
	}
}

// liveOutcome records whether a live answer was abandoned (once).
func (e *Engine) liveOutcome(a *Attempt, r *run, abandoned bool, at time.Time) {
	if a.finalized {
		return
	}
	a.finalized = true
	a.Abandoned = abandoned
	if r != nil {
		when := at
		if a.AnsweredAt != nil {
			when = *a.AnsweredAt
		}
		r.pacer.ObserveLive(when, abandoned)
		if abandoned {
			r.count(at, "abandoned", 1)
		}
	}
}

func (e *Engine) classify(a *Attempt, r *run, ev CallEvent, at time.Time) string {
	if a.Mode == compliance.ModePreview {
		if a.AnsweredAt == nil && ev.Billsec == 0 {
			// The agent's own leg never answered: not an attempt on the number.
			return OutSkipped
		}
		return OutPreviewEnded
	}
	if a.ConnectedAt != nil {
		return OutConnected
	}
	if a.AMDResult == "machine" {
		return OutMachine
	}
	if a.live || a.AnsweredAt != nil {
		if !a.finalized {
			limit := 2
			if r != nil && r.connectS > 0 {
				limit = r.connectS
			}
			e.markLive(a, r)
			e.liveOutcome(a, r, at.Sub(connectClockStart(a, r)) > time.Duration(limit)*time.Second, at)
		}
		if a.Abandoned {
			return OutAbandoned
		}
		return OutCallerHungUp
	}
	switch ev.HangupCause {
	case "NO_ANSWER", "NO_USER_RESPONSE", "ALLOTTED_TIMEOUT", "RECOVERY_ON_TIMER_EXPIRE", "ORIGINATOR_CANCEL", "":
		return OutNoAnswer
	case "USER_BUSY", "CALL_REJECTED", "NORMAL_CIRCUIT_CONGESTION", "SWITCH_CONGESTION", "USER_CHALLENGE":
		return OutBusy
	case "UNALLOCATED_NUMBER", "NO_ROUTE_DESTINATION", "INVALID_NUMBER_FORMAT", "NUMBER_CHANGED", "INCOMPATIBLE_DESTINATION":
		return OutInvalidNumber
	}
	return OutFailed
}

// finalize closes an attempt (lock held) and queues the store writes.
func (e *Engine) finalize(a *Attempt, outcome string, at time.Time) {
	if !a.Open() {
		return
	}
	a.Outcome = outcome
	if a.EndedAt == nil {
		a.EndedAt = &at
	}
	if a.ConnectedAt != nil {
		talk := int(a.EndedAt.Sub(*a.ConnectedAt).Seconds())
		a.TalkSeconds = &talk
	}
	delete(e.attempts, a.ID)
	if a.CallID != "" {
		delete(e.byCall, a.CallID)
	}
	r := e.runs[a.CampaignID]
	var c Campaign
	if r != nil {
		c = r.c
		if !a.live && a.Mode != compliance.ModePreview && outcome != OutSkipped {
			r.pacer.ObserveDial(false, 0)
		}
		r.count(at, outcome, 1)
	}
	if c.ResultsToCRM && outcome != OutSkipped && a.CRMStatus == "" {
		// P4-14: written by the CRM writer once the AI's report (voice.ended) has had time to arrive.
		next := at.Add(CRMGrace)
		a.CRMStatus, a.CRMNextAt = "pending", &next
	}
	if a.AIAgentID != "" && a.CallID != "" {
		e.recentAI[a.CallID] = recentAttempt{attemptID: a.ID, campaignID: a.CampaignID, at: at}
	}
	snap := *a
	dialHour := a.Mode != compliance.ModePreview && a.DialedAt != nil && outcome != OutSkipped && outcome != OutNoRoute && outcome != OutLost
	answered := a.AnsweredAt != nil && a.AMDResult != "machine" && outcome != OutMachine
	e.later(func(ctx context.Context) {
		if err := e.Store.SaveAttempt(ctx, e.TID, &snap); err != nil {
			e.log().Error("save attempt", "err", err)
		}
		if dialHour {
			if err := e.Store.RecordDialHour(ctx, e.TID, snap.Phone, *snap.DialedAt, answered); err != nil {
				e.log().Error("record dial hour", "err", err)
			}
		}
		if c.ID != "" && snap.Disposition == "" {
			e.updateRecordAfter(ctx, c, &snap, at)
		}
		e.publish(Event{Type: "dialer.attempt.completed", Subject: "attempt/" + snap.ID, Corr: snap.CallID, Data: completedData(&snap)})
	})
}

// updateRecordAfter applies the outcome to the record (retry rules).
func (e *Engine) updateRecordAfter(ctx context.Context, c Campaign, a *Attempt, now time.Time) {
	rec, err := e.Store.GetRecord(ctx, e.TID, a.RecordID)
	if err != nil {
		e.log().Error("get record", "err", err)
		return
	}
	if rec.Status != RecDialing {
		return // changed meanwhile (disposition, cancel)
	}
	applyOutcome(c, rec, a.Outcome, a.DialedAt != nil, now)
	if err := e.Store.SaveRecord(ctx, e.TID, rec); err != nil {
		e.log().Error("save record", "err", err)
	}
}

// applyOutcome moves a record on after an outcome. dialed says whether the
// attempt was counted against the record when it was placed.
func applyOutcome(c Campaign, rec *Record, outcome string, dialed bool, now time.Time) {
	rec.LastOutcome = outcome
	switch outcome {
	case OutConnected, OutPreviewEnded, OutInvalidNumber:
		rec.Status = RecDone
		return
	case OutSkipped:
		if dialed && rec.Attempts > 0 {
			rec.Attempts--
		}
		rec.Status, rec.NextAttemptAt = RecPending, now.Add(time.Minute)
		return
	}
	if rec.OutcomeCounts == nil {
		rec.OutcomeCounts = map[string]int{}
	}
	rec.OutcomeCounts[outcome]++
	rule, ok := c.Retry[outcome]
	if !ok {
		rule = DefaultRetry()[outcome]
	}
	if rule.Max == 0 || rec.OutcomeCounts[outcome] > rule.Max || rec.Attempts >= c.MaxAttempts {
		rec.Status = RecDone
		return
	}
	rec.Status, rec.NextAttemptAt = RecPending, now.Add(time.Duration(rule.AfterMinutes)*time.Minute)
}

// sweep closes attempts whose events never came (lock held).
func (e *Engine) sweep(now time.Time) {
	for k, v := range e.recentAI {
		if now.Sub(v.at) > 2*time.Hour {
			delete(e.recentAI, k)
		}
	}
	for _, a := range e.attempts {
		r := e.runs[a.CampaignID]
		ring := 60 * time.Second
		if r != nil {
			ring = time.Duration(r.c.RingTimeoutSeconds) * time.Second
		}
		switch {
		case a.Mode == compliance.ModePreview && a.DialedAt == nil:
			if a.PreviewUntil != nil && now.After(*a.PreviewUntil) {
				if r != nil && r.c.PreviewAutoDial && r.c.Status == StatusRunning {
					id, ext := a.ID, a.PreviewAgent
					a.PreviewUntil = nil
					e.later(func(ctx context.Context) {
						if err := e.PreviewDial(ctx, id, ext); err != nil {
							// A failed lookup or write must not leave the cleared timer holding a contact forever.
							_ = e.PreviewSkip(ctx, id, ext)
							e.log().Warn("preview auto-dial", "attempt", id, "err", err)
						}
					})
				} else {
					a.BlockReason = "preview_timeout"
					e.finalize(a, OutSkipped, now)
				}
			}
		case a.AnsweredAt == nil && now.Sub(a.lastChange) > ring+60*time.Second:
			e.finalize(a, OutLost, now)
		case a.AnsweredAt != nil && a.ConnectedAt == nil && now.Sub(a.lastChange) > 10*time.Minute:
			if a.live && !a.finalized {
				e.liveOutcome(a, r, true, now)
			}
			e.finalize(a, OutLost, now)
		case now.Sub(a.lastChange) > 4*time.Hour:
			out := OutLost
			if a.ConnectedAt != nil {
				out = OutConnected
			}
			e.finalize(a, out, now)
		}
	}
}

// PreviewNext gives the agent at extension the next record of a preview
// campaign, holding it for the campaign's preview_seconds. If the agent
// already holds one, that one is returned.
func (e *Engine) PreviewNext(ctx context.Context, campaignID, ext string) (*Attempt, *Record, error) {
	if _, busy := e.previewClaims.LoadOrStore(ext, true); busy {
		return nil, nil, ErrAlreadyDialed
	}
	defer e.previewClaims.Delete(ext)
	now := e.now()
	e.lock()
	r := e.runs[campaignID]
	if r == nil || r.c.Status != StatusRunning || (r.c.StartAt != nil && now.Before(*r.c.StartAt)) {
		e.unlock(ctx)
		return nil, nil, ErrNotRunning
	}
	if r.c.Mode != compliance.ModePreview {
		e.unlock(ctx)
		return nil, nil, ErrWrongMode
	}
	c := r.c
	for _, a := range e.attempts {
		if a.Mode == compliance.ModePreview && a.PreviewAgent == ext {
			if a.CampaignID != campaignID || a.DialedAt != nil {
				e.unlock(ctx)
				return nil, nil, ErrAlreadyDialed
			}
			cp := *a
			e.unlock(ctx)
			rec, err := e.Store.GetRecord(ctx, e.TID, cp.RecordID)
			return &cp, rec, err
		}
	}
	e.unlock(ctx)
	for tries := 0; tries < 20; tries++ {
		recs, err := e.Store.ClaimRecords(ctx, e.TID, campaignID, now, 1, ext)
		if err != nil {
			return nil, nil, err
		}
		if len(recs) == 0 {
			return nil, nil, ErrNoRecords
		}
		rec := &recs[0]
		d, rules, err := e.check(ctx, c, rec, compliance.ModePreview, now)
		if err != nil {
			return nil, nil, err
		}
		if !d.OK {
			e.refuse(ctx, c, rec, d, rules, now)
			continue
		}
		until := now.Add(time.Duration(c.PreviewSeconds) * time.Second)
		a := &Attempt{ID: NewID(), CampaignID: c.ID, RecordID: rec.ID, ListID: rec.ListID, Mode: compliance.ModePreview,
			Phone: rec.Phone, AttemptNo: rec.Attempts + 1, CreatedAt: now, PreviewAgent: ext, PreviewUntil: &until,
			PackID: rules.PackID, PackStatus: rules.PackStatus, lastChange: now}
		if err := e.Store.SaveAttempt(ctx, e.TID, a); err != nil {
			return nil, nil, err
		}
		e.lock()
		e.attempts[a.ID] = a
		cp := *a
		e.unlock(ctx)
		return &cp, rec, nil
	}
	return nil, nil, ErrNoRecords
}

// PreviewDial dials the previewed record from the agent's extension (agent
// first), after checking compliance again.
func (e *Engine) PreviewDial(ctx context.Context, attemptID, ext string) error {
	now := e.now()
	e.lock()
	a := e.attempts[attemptID]
	if a == nil || a.Mode != compliance.ModePreview {
		e.unlock(ctx)
		return ErrNotFound
	}
	if a.PreviewAgent != ext {
		e.unlock(ctx)
		return ErrNotYours
	}
	if a.DialedAt != nil {
		e.unlock(ctx)
		return ErrAlreadyDialed
	}
	a.DialedAt = &now // reserve against a double click
	r := e.runs[a.CampaignID]
	var c Campaign
	if r != nil {
		c = r.c
	}
	e.unlock(ctx)
	if c.ID == "" || c.Status != StatusRunning || (c.StartAt != nil && now.Before(*c.StartAt)) || c.Mode != compliance.ModePreview {
		e.lock()
		a.DialedAt = nil
		e.finalize(a, OutSkipped, now)
		e.unlock(ctx)
		return ErrNotRunning
	}
	rec, err := e.Store.GetRecord(ctx, e.TID, a.RecordID)
	if err != nil {
		e.lock()
		a.DialedAt = nil
		e.unlock(ctx)
		return err
	}
	d, rules, err := e.check(ctx, c, rec, compliance.ModePreview, now)
	if err != nil {
		e.lock()
		a.DialedAt = nil
		e.unlock(ctx)
		return err
	}
	if !d.OK {
		e.lock()
		a.DialedAt = nil
		a.BlockReason = d.Reason
		delete(e.attempts, a.ID)
		a.Outcome, a.EndedAt = OutBlocked, &now
		snap := *a
		e.unlock(ctx)
		_ = e.Store.SaveAttempt(ctx, e.TID, &snap)
		e.refuse(ctx, c, rec, d, rules, now)
		return &ComplianceError{Decision: d}
	}
	e.lock()
	current := e.runs[a.CampaignID]
	if current == nil || current.c.Status != StatusRunning || current.c.Mode != compliance.ModePreview ||
		(current.c.StartAt != nil && e.now().Before(*current.c.StartAt)) {
		a.DialedAt = nil
		e.finalize(a, OutSkipped, now)
		e.unlock(ctx)
		return ErrNotRunning
	}
	if !e.previewLineFree(rec.Phone, now) {
		a.DialedAt = nil // the agent keeps the card and can try again
		e.unlock(ctx)
		return ErrLinesBusy
	}
	e.unlock(ctx)
	if a.PreviewUntil != nil && !e.now().Before(*a.PreviewUntil) {
		e.lock()
		a.DialedAt = nil
		a.BlockReason = "preview_timeout"
		e.finalize(a, OutSkipped, now)
		e.unlock(ctx)
		return ErrAlreadyDialed
	}
	rec.Attempts++
	rec.LastAttemptAt = &now
	if err := e.Store.SaveRecord(ctx, e.TID, rec); err != nil {
		e.lock()
		a.DialedAt = nil
		e.unlock(ctx)
		return err
	}
	rep := e.Placer.Originate(ctx, e.TID, OriginateRequest{FromExtension: ext, ToNumber: rec.Phone,
		Origin: Origin{Connector: "dialer", RecordID: a.ID}, RingTimeoutSeconds: c.RingTimeoutSeconds, CallerIDNumber: c.CallerIDNumber})
	e.lock()
	if r := e.runs[c.ID]; r != nil {
		r.count(now, "dials", 1)
	}
	if !rep.OK {
		a.HangupCause = rep.Code
		out := OutFailed
		switch rep.Code {
		case "unknown_extension", "unregistered", "busy", "rejected", "capacity", "timeout":
			out = OutSkipped // the agent's side failed
		case "no_route":
			out = OutNoRoute
		}
		e.finalize(a, out, now)
		e.unlock(ctx)
		return fmt.Errorf("%w: %s", ErrBadRequest, rep.Code)
	}
	if a.CallID == "" && rep.CallID != "" {
		a.CallID = rep.CallID
		e.byCall[rep.CallID] = a
	}
	a.lastChange = now
	snap := *a
	e.unlock(ctx)
	return e.Store.SaveAttempt(ctx, e.TID, &snap)
}

// PreviewSkip releases a previewed record without dialing.
func (e *Engine) PreviewSkip(ctx context.Context, attemptID, ext string) error {
	now := e.now()
	e.lock()
	defer e.unlock(ctx)
	a := e.attempts[attemptID]
	if a == nil || a.Mode != compliance.ModePreview {
		return ErrNotFound
	}
	if a.PreviewAgent != ext {
		return ErrNotYours
	}
	if a.DialedAt != nil {
		return ErrAlreadyDialed
	}
	e.finalize(a, OutSkipped, now)
	return nil
}

// DispositionInput is an agent's wrap-up for an attempt.
type DispositionInput struct {
	Code       string
	Note       string
	CallbackAt *time.Time
	Personal   bool // callback goes to the same agent
	By         string
}

// Dispose records a disposition and moves the record on.
func (e *Engine) Dispose(ctx context.Context, c Campaign, attemptID string, in DispositionInput) (*Attempt, error) {
	now := e.now()
	d, ok := c.Disposition(in.Code)
	if !ok {
		return nil, fmt.Errorf("%w: unknown disposition %q", ErrBadRequest, in.Code)
	}
	if len(in.Note) > 2000 {
		return nil, fmt.Errorf("%w: note longer than 2000 characters", ErrBadRequest)
	}
	if d.Callback {
		if in.CallbackAt == nil || !in.CallbackAt.After(now) || in.CallbackAt.After(now.AddDate(0, 0, 90)) {
			return nil, fmt.Errorf("%w: callback_at must be in the next 90 days", ErrBadRequest)
		}
	}
	e.lock()
	live := e.attempts[attemptID]
	var a *Attempt
	if live != nil {
		cp := *live
		a = &cp
	}
	e.unlock(ctx)
	if a == nil {
		var err error
		if a, err = e.Store.GetAttempt(ctx, e.TID, attemptID); err != nil {
			return nil, err
		}
	}
	if a.CampaignID != c.ID {
		return nil, ErrNotFound
	}
	if a.Outcome == OutBlocked || a.Outcome == OutSkipped || (a.Mode == compliance.ModePreview && a.DialedAt == nil) {
		return nil, fmt.Errorf("%w: this attempt was not dialed", ErrBadRequest)
	}
	if a.Mode != compliance.ModePreview && a.ConnectedAt == nil {
		return nil, fmt.Errorf("%w: only connected calls take a disposition", ErrBadRequest)
	}
	if a.Disposition != "" {
		return nil, fmt.Errorf("%w: already dispositioned", ErrAlreadyDialed)
	}
	a.Disposition, a.DispositionNote, a.DispositionedAt, a.DispositionedBy = d.Code, in.Note, &now, in.By
	if d.Callback {
		a.CallbackAt = in.CallbackAt
	}
	e.lock()
	if live := e.attempts[attemptID]; live != nil {
		live.Disposition, live.DispositionNote, live.DispositionedAt, live.DispositionedBy, live.CallbackAt =
			a.Disposition, a.DispositionNote, a.DispositionedAt, a.DispositionedBy, a.CallbackAt
	}
	if r := e.runs[c.ID]; r != nil {
		r.count(now, "disposition_"+d.Code, 1)
		if d.Success {
			r.count(now, "success", 1)
		}
	}
	e.unlock(ctx)
	if err := e.Store.SaveAttempt(ctx, e.TID, a); err != nil {
		return nil, err
	}
	rec, err := e.Store.GetRecord(ctx, e.TID, a.RecordID)
	if err != nil {
		return nil, err
	}
	switch {
	case d.DNC:
		if err := e.Store.AddDNC(ctx, e.TID, DNCEntry{List: InternalDNC, Phone: rec.Phone, Source: "agent", Reason: d.Code, AddedBy: in.By, CreatedAt: now}); err != nil {
			return nil, err
		}
		rec.Status, rec.LastOutcome = RecDone, "dnc"
	case d.Callback:
		rec.Status, rec.NextAttemptAt, rec.CallbackAt = RecPending, *in.CallbackAt, in.CallbackAt
		rec.CallbackExtension = ""
		if in.Personal {
			rec.CallbackExtension = a.AgentExtension
			if rec.CallbackExtension == "" {
				rec.CallbackExtension = a.PreviewAgent
			}
		}
	case d.RetryAs != "":
		applyOutcome(c, rec, d.RetryAs, true, now)
	default:
		rec.Status = RecDone
	}
	if !d.Callback {
		rec.CallbackAt, rec.CallbackExtension = nil, ""
	}
	if err := e.Store.SaveRecord(ctx, e.TID, rec); err != nil {
		return nil, err
	}
	if n, ok := e.Store.(interface {
		CRMNow(ctx context.Context, tid, attemptID string, now time.Time) error
	}); ok {
		_ = n.CRMNow(ctx, e.TID, a.ID, now) // a pending CRM write waited for this disposition
	}
	e.publish(Event{Type: "dialer.attempt.dispositioned", Subject: "attempt/" + a.ID, Corr: a.CallID, Data: map[string]any{
		"attempt_id": a.ID, "campaign_id": a.CampaignID, "record_id": a.RecordID, "external_ref": rec.ExternalRef,
		"disposition": d.Code, "success": d.Success, "final": d.Final || d.DNC, "callback_at": a.CallbackAt,
		"agent_extension": firstNonEmpty(a.AgentExtension, a.PreviewAgent), "dispositioned_by": in.By, "dispositioned_at": now,
	}})
	return a, nil
}

func firstNonEmpty(s ...string) string {
	for _, x := range s {
		if x != "" {
			return x
		}
	}
	return ""
}

func completedData(a *Attempt) map[string]any {
	return map[string]any{
		"attempt_id": a.ID, "campaign_id": a.CampaignID, "record_id": a.RecordID, "list_id": a.ListID, "mode": a.Mode,
		"call_id": a.CallID, "attempt_no": a.AttemptNo, "outcome": a.Outcome, "abandoned": a.Abandoned,
		"amd_result": a.AMDResult, "hangup_cause": a.HangupCause, "agent_extension": firstNonEmpty(a.AgentExtension, a.PreviewAgent),
		"dialed_at": a.DialedAt, "answered_at": a.AnsweredAt, "connected_at": a.ConnectedAt, "ended_at": a.EndedAt,
		"wait_to_connect_ms": a.WaitToConnectMS, "talk_seconds": a.TalkSeconds, "block_reason": a.BlockReason,
		"pack_id": a.PackID, "pack_status": a.PackStatus, "ai_agent_id": a.AIAgentID, "ai_session_id": a.AISessionID,
		"ai_outcome": a.AIOutcome, "best_time_group": a.BestTimeGroup,
	}
}

// Stats is a campaign's live picture (REST and dialer.campaign.stats_updated).
type Stats struct {
	CampaignID    string         `json:"campaign_id"`
	Name          string         `json:"name"`
	Status        string         `json:"status"`
	Mode          string         `json:"mode"`
	EffectiveMode string         `json:"effective_mode"`
	PacingNote    string         `json:"pacing_note,omitempty"`
	InFlight      int            `json:"in_flight"`
	WaitingLive   int            `json:"waiting_live"`
	Previews      int            `json:"previews_open"`
	Agents        *pacing.Agents `json:"agents"`
	AI            *AIStats       `json:"ai,omitempty"`
	Trunk         *TrunkStats    `json:"trunk,omitempty"` // only when the trunk has a call limit
	AgentsAt      *time.Time     `json:"agents_at"`
	AnswerRate    float64        `json:"answer_rate"`
	Aggressive    float64        `json:"aggressiveness"`
	Abandon       AbandonStats   `json:"abandon"`
	Today         map[string]int `json:"today"`
	At            time.Time      `json:"at"`
}

// AbandonStats is the compliance window picture.
type AbandonStats struct {
	Window       string  `json:"window"`
	LiveAnswers  int     `json:"live_answers"`
	Abandoned    int     `json:"abandoned"`
	RatePct      float64 `json:"rate_pct"`
	LimitPct     float64 `json:"limit_pct"`
	ConnectLimit int     `json:"connect_seconds"`
}

func (e *Engine) stats(r *run, now time.Time) Stats {
	inFlight, waiting := e.counts(r.c.ID)
	previews := 0
	for _, a := range e.attempts {
		if a.CampaignID == r.c.ID && a.Mode == compliance.ModePreview {
			previews++
		}
	}
	live, ab := r.pacer.Window.Counts(now)
	st := Stats{CampaignID: r.c.ID, Name: r.c.Name, Status: r.c.Status, Mode: r.c.Mode, EffectiveMode: r.lastPlan.Mode,
		PacingNote: r.lastPlan.Why, InFlight: inFlight, WaitingLive: waiting, Previews: previews,
		AnswerRate: r.pacer.AnswerRate(), Aggressive: r.pacer.Aggr,
		Abandon: AbandonStats{Window: r.pacer.Window.Span().String(), LiveAnswers: live, Abandoned: ab,
			RatePct: r.pacer.Window.RatePct(now), LimitPct: r.limitPct, ConnectLimit: r.connectS},
		Today: map[string]int{}, At: now}
	if st.EffectiveMode == "" {
		st.EffectiveMode = r.c.Mode
	}
	if r.c.Mode == compliance.ModeAIAgent {
		inFl, busy := e.aiCounts(r.c.ID)
		st.AI = &AIStats{AgentID: r.c.AIAgentID, MaxConcurrent: r.c.AI.MaxConcurrent, OnCalls: busy, Dialling: inFl}
	} else if q := e.queues[r.c.QueueID]; q != nil && q.have {
		ag, at := q.agents, q.at
		st.Agents, st.AgentsAt = &ag, &at
	}
	if e.trunkRead && !labCampaign(r.c) {
		st.Trunk, _ = e.trunkState(now)
	}
	if r.day == now.Format("2006-01-02") {
		for k, v := range r.today {
			st.Today[k] = v
		}
	}
	return st
}

// Stats returns a campaign's live picture.
func (e *Engine) Stats(id string) (Stats, bool) {
	e.lock()
	defer e.unlock(context.Background())
	r := e.runs[id]
	if r == nil {
		return Stats{}, false
	}
	return e.stats(r, e.now()), true
}

// OpenCount returns the number of open attempts of a campaign.
func (e *Engine) OpenCount(id string) int {
	e.lock()
	defer e.unlock(context.Background())
	n := 0
	for _, a := range e.attempts {
		if a.CampaignID == id {
			n++
		}
	}
	return n
}
