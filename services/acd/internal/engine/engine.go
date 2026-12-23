package engine

import (
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"math"
	"sort"
	"strings"
	"sync"
	"time"
)

// offerGrace is added to a queue's ring timeout before the ACD gives up on an
// offer that pbx-control never reported on.
const offerGrace = 5 * time.Second

// commandRetryDelay keeps a contact out of routing for a moment after a
// command to pbx-control failed, so a broken PBX link does not spin.
const commandRetryDelay = 2 * time.Second

// maxHops limits overflow chains between ACD queues (a -> b -> a ...).
const maxHops = 5

// ringAllPause keeps a ring_all contact out of routing for a moment after
// every leg of a round failed, so agents who are busy or reject do not get
// a new ring at once (and the ACD and pbx-control do not spin).
const ringAllPause = 2 * time.Second

// ringAllMax is the most targets pbx-control takes in one bridge command
// (RING_ALL_MAX). A ring_all queue with more free members rings them in turns.
const ringAllMax = 50

// phoneBusyPause is how long an agent whose phone was busy is left out of
// voice routing. The agent did nothing wrong (a direct or outgoing call), so
// the state stays available and the next offer comes after the pause.
const phoneBusyPause = 10 * time.Second

// minRingSeconds is the shortest ring pbx-control accepts.
const minRingSeconds = 5

type agent struct {
	cfg            AgentConfig
	state          AgentState
	reason         string
	since          time.Time
	pending        AgentState
	pendingReason  string
	availableSince time.Time
	lastOfferAt    time.Time           // last offer of any channel (longest_idle)
	contact        *contact            // the voice contact (reserved, on_call, wrap_up)
	digital        map[string]*contact // offered or connected digital contacts by id
	load           map[string]int      // digital contacts held per channel
	wrapUntil      time.Time
	phoneBusyUntil time.Time // no voice offers until then (phoneBusyPause)
	answeredToday  int
	deleted        bool // removed from config; dropped when its contact ends
}

type contact struct {
	id              string
	channel         string
	callID          string // voice
	convID          string // digital channels
	q               *queue
	callerNumber    string
	callerName      string
	language        string
	intent          string
	priority        int
	requiredSkills  []string
	maxWait         int
	onTimeout       *Target
	preferredExt    string
	preferredAgent  string
	stickyUntil     time.Time
	enqueuedAt      time.Time
	queueEnteredAt  time.Time
	status          string
	agent           *agent
	attempts        int
	offerDeadline   time.Time
	notBefore       time.Time
	answeredAt      time.Time
	seq             uint64
	hops            int
	timeoutHandled  bool // max wait reached with nowhere to go: stop re-checking
	noAgentsHandled bool
	// group is set while a ring_all round rings several agents at once
	// (agent is nil until one answers); groupBase is the round's first attempt.
	group     []*ringLeg
	groupBase int
	// callback: the caller asked to be called back and hung up (ADR 0005 section 13).
	callback      bool
	cbRequestedAt time.Time
	cbAttempts    int    // calls to the caller that did not connect
	cbCallID      string // the call the agent made back, once the agent answered
	cbCause       string
	cbDialing     bool // the agent answered; the caller's number is ringing
	slaNotified   bool
	// ring_all with more free members than ringAllMax: the last member of the
	// latest batch (its position, and its id for members without one).
	ringPos int
	ringID  string
	// Checks against pbx-control (reconcile.go).
	seenAt      time.Time // the call was last known to exist (zero after a restart)
	goneAt      time.Time // the first of two checks in a row said it is gone
	talkUnknown bool      // it ended while nobody watched: no talk time
}

// ringLeg is one agent ringing in a ring_all round, with its own attempt.
type ringLeg struct {
	a       *agent
	attempt int
}

type queue struct {
	cfg       QueueConfig
	contacts  map[string]*contact // waiting, offered and connected contacts that belong here
	day       DayCounters
	dirty     bool
	lastStats time.Time
	removed   bool           // deleted from config; kept until its contacts are gone
	pos       map[string]int // agent id -> member position (1 = first)
	rrPos     int            // round_robin: position of the last member offered (0 = none yet)
	predictor Predictor      // predictive routing model (nil: normal routing)
	handled   []float64      // talk seconds of the latest finished voice calls (announce.go)
	below     string         // targets missed at the last stats ("service_level,abandon"), for below/on target events
}

// position of an agent in the queue's member order (members missing from the
// order come after the ordered ones).
func (q *queue) memberPos(a *agent) int {
	if p, ok := q.pos[a.cfg.ID]; ok {
		return p
	}
	return 1 << 30
}

// Engine routes contacts for one tenant. All methods are safe for concurrent use.
type Engine struct {
	mu       sync.Mutex
	tenantID string
	clock    Clock
	sink     Sink

	queues   map[string]*queue
	byName   map[string]*queue
	byNumber map[string]*queue
	agents   map[string]*agent
	byExt    map[string]*agent
	byUser   map[string]*agent
	contacts map[string]*contact // by id, active only
	byCall   map[string]*contact // by key (call id, or "conv:" + conversation id), active only
	seq      uint64
	day      string // YYYY-MM-DD (UTC) the day counters belong to
	demo     bool   // Config.Demo

	// DecisionTime, if set, receives the duration of every routing pass
	// (used by tests and metrics).
	DecisionTime func(time.Duration)
	// OnDecision, if set, receives every choice predictive routing looked at.
	// Like a Sink, it must not call back into the engine.
	OnDecision func(RoutingDecision)
}

// New builds an engine for a tenant.
func New(tenantID string, clock Clock, sink Sink, cfg Config) *Engine {
	if clock == nil {
		clock = SystemClock{}
	}
	e := &Engine{
		tenantID: tenantID, clock: clock, sink: sink,
		queues: map[string]*queue{}, byName: map[string]*queue{}, byNumber: map[string]*queue{},
		agents: map[string]*agent{}, byExt: map[string]*agent{}, byUser: map[string]*agent{},
		contacts: map[string]*contact{}, byCall: map[string]*contact{},
	}
	e.day = dayOf(clock.Now())
	e.mu.Lock()
	e.applyConfig(cfg)
	e.mu.Unlock()
	return e
}

// TenantID returns the tenant this engine serves.
func (e *Engine) TenantID() string { return e.tenantID }

func dayOf(t time.Time) string { return t.UTC().Format("2006-01-02") }

// ApplyConfig replaces queue and agent configuration and keeps live state.
func (e *Engine) ApplyConfig(cfg Config) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.applyConfig(cfg)
	e.dispatch()
}

func (e *Engine) applyConfig(cfg Config) {
	now := e.clock.Now()
	e.demo = cfg.Demo
	seenQ := map[string]bool{}
	for _, qc := range cfg.Queues {
		qc := normalizeQueue(qc)
		seenQ[qc.ID] = true
		q := e.queues[qc.ID]
		if q == nil {
			q = &queue{contacts: map[string]*contact{}}
			e.queues[qc.ID] = q
		}
		if q.cfg.PredictiveGoal != qc.PredictiveGoal {
			q.predictor = nil // learned for another goal
		}
		q.cfg, q.removed, q.dirty = qc, false, true
		q.pos = map[string]int{}
		for _, id := range qc.MemberOrder {
			if qc.Members[id] && q.pos[id] == 0 {
				q.pos[id] = len(q.pos) + 1
			}
		}
	}
	for id, q := range e.queues {
		if !seenQ[id] {
			q.removed, q.cfg.Enabled, q.dirty = true, false, true
			if len(q.contacts) == 0 {
				delete(e.queues, id)
			}
		}
	}
	e.byName, e.byNumber = map[string]*queue{}, map[string]*queue{}
	for _, q := range e.queues {
		if q.removed {
			continue
		}
		e.byName[q.cfg.Name] = q
		if q.cfg.Number != "" {
			e.byNumber[q.cfg.Number] = q
		}
	}

	seenA := map[string]bool{}
	for _, ac := range cfg.Agents {
		seenA[ac.ID] = true
		a := e.agents[ac.ID]
		if a == nil {
			a = &agent{state: LoggedOut, since: now, digital: map[string]*contact{}, load: map[string]int{}}
			e.agents[ac.ID] = a
		}
		if ac.Skills == nil {
			ac.Skills = map[string]int{}
		}
		a.cfg = ac
		a.deleted = false
		if !ac.Enabled && (a.state == Available || a.state == Away) {
			e.setState(a, LoggedOut, "disabled", nil)
		} else if !ac.Enabled && (a.state == Reserved || a.state == OnCall || a.state == WrapUp) {
			a.pending, a.pendingReason = LoggedOut, "disabled"
		}
	}
	for id, a := range e.agents {
		if seenA[id] {
			continue
		}
		if a.state == Reserved || a.state == OnCall || a.state == WrapUp {
			a.cfg.Enabled, a.deleted = false, true
			a.pending, a.pendingReason = LoggedOut, "deleted"
			continue
		}
		if a.state != LoggedOut {
			e.setState(a, LoggedOut, "deleted", nil)
		}
		delete(e.agents, id)
	}
	e.byExt, e.byUser = map[string]*agent{}, map[string]*agent{}
	for _, a := range e.agents {
		if a.cfg.Extension != "" {
			e.byExt[a.cfg.Extension] = a
		}
		if a.cfg.UserID != "" {
			e.byUser[a.cfg.UserID] = a
		}
	}
	for _, q := range e.queues {
		q.dirty = true
	}
}

func normalizeQueue(q QueueConfig) QueueConfig {
	if !ValidStrategy(q.Strategy) {
		q.Strategy = LongestIdle
	}
	if q.RingTimeoutSeconds <= 0 {
		q.RingTimeoutSeconds = 20
	}
	if q.SLASeconds < 0 {
		q.SLASeconds = 0 // 0 = no service level
	}
	if !ValidRecording(q.Recording) {
		q.Recording = RecordingPolicy
	}
	if len(q.OptOutDigit) != 1 || q.OptOutDigit[0] < '0' || q.OptOutDigit[0] > '9' {
		q.OptOutDigit = "3"
	}
	if q.PromptLanguage == "" {
		q.PromptLanguage = "en"
	}
	if q.ComfortIntervalSeconds < 0 {
		q.ComfortIntervalSeconds = 0
	}
	if q.AnnounceLanguages != AnnounceBoth {
		q.AnnounceLanguages = AnnounceCaller
	}
	if q.AnnounceIntervalSeconds < 0 {
		q.AnnounceIntervalSeconds = 0
	}
	if q.NotifyCallbacks != "failed" && q.NotifyCallbacks != "all" {
		q.NotifyCallbacks = "off"
	}
	switch q.NotifyVoicemail {
	case "notify", "attach", "attach_delete":
	default:
		q.NotifyVoicemail = "off"
	}
	if len(q.CallbackDigit) != 1 || q.CallbackDigit[0] < '0' || q.CallbackDigit[0] > '9' {
		q.CallbackDigit = "2"
	}
	if q.CallbackMaxAttempts <= 0 {
		q.CallbackMaxAttempts = 3
	}
	q.CallbackMaxAttempts = clamp(q.CallbackMaxAttempts, 1, 10)
	if q.CallbackRetrySeconds <= 0 {
		q.CallbackRetrySeconds = 120
	}
	q.CallbackRetrySeconds = clamp(q.CallbackRetrySeconds, 30, 3600)
	if q.ChatAssignment != ChatAssignFirstResponder {
		q.ChatAssignment = ChatAssignACD
	}
	if !ValidPredictiveMode(q.PredictiveMode) || q.Strategy == RingAll {
		q.PredictiveMode = PredictiveOff // everybody rings at once: nobody to choose
	}
	if !ValidPredictiveGoal(q.PredictiveGoal) {
		q.PredictiveGoal = GoalResolution
	}
	q.PredictiveControlPct = clamp(q.PredictiveControlPct, 5, 50)
	if q.Skills == nil {
		q.Skills = map[string]int{}
	}
	if q.Members == nil {
		q.Members = map[string]bool{}
	}
	if len(q.Channels) == 0 {
		q.Channels = map[string]bool{ChannelVoice: true}
	}
	q.DefaultPriority = clamp(q.DefaultPriority, 0, 9)
	return q
}

func clamp(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// ---------------------------------------------------------------------------
// Enqueue
// ---------------------------------------------------------------------------

// Enqueue puts a call in a queue (zc.<tid>.queue.cmd.enqueue).
func (e *Engine) Enqueue(req EnqueueRequest) EnqueueResult {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.clock.Now()
	e.rollDay(now)

	ch := req.Channel
	if ch == "" {
		ch = ChannelVoice
	}
	if !ValidChannel(ch) {
		return EnqueueResult{Code: "invalid", Message: "channel must be one of " + strings.Join(Channels, ", ")}
	}
	if ch == ChannelVoice && (req.CallID == "" || req.ConversationID != "") {
		return EnqueueResult{Code: "invalid", Message: "voice contacts need call_id and no conversation_id"}
	}
	if ch != ChannelVoice && (req.ConversationID == "" || req.CallID != "") {
		return EnqueueResult{Code: "invalid", Message: "digital contacts (non-voice) need conversation_id and no call_id"}
	}
	if req.ReplacesContactID != "" {
		if old := e.contacts[req.ReplacesContactID]; old != nil && old.key() == contactKey(ch, req.CallID, req.ConversationID) &&
			old.status == StatusConnected {
			e.endContact(old, now, "transferred")
		}
	}
	if c := e.byCall[contactKey(ch, req.CallID, req.ConversationID)]; c != nil {
		return EnqueueResult{OK: true, ContactID: c.id, QueueID: c.q.cfg.ID, Position: e.position(c), Media: c.media()}
	}
	var q *queue
	n := 0
	if req.QueueID != "" {
		n++
		if x := e.queues[req.QueueID]; x != nil && !x.removed {
			q = x
		}
	}
	if req.QueueName != "" {
		n++
		q = e.byName[req.QueueName]
	}
	if req.QueueNumber != "" {
		n++
		q = e.byNumber[req.QueueNumber]
	}
	if n != 1 {
		return EnqueueResult{Code: "invalid", Message: "give exactly one of queue_id, queue_name, queue_number"}
	}
	if q == nil {
		return EnqueueResult{Code: "unknown_queue", Message: "no such queue"}
	}
	if !q.cfg.Enabled {
		return EnqueueResult{Code: "queue_disabled", Message: "queue is disabled", Fallback: q.cfg.Overflow}
	}
	if !q.cfg.Channels[ch] {
		return EnqueueResult{Code: "channel_not_allowed", Message: "queue does not take " + ch + " contacts"}
	}
	if req.Priority != nil && (*req.Priority < 0 || *req.Priority > 9) {
		return EnqueueResult{Code: "invalid", Message: "priority must be 0-9"}
	}
	if req.OnTimeout != nil && !TargetTypes[req.OnTimeout.Type] {
		return EnqueueResult{Code: "invalid", Message: "on_timeout.type is not valid"}
	}
	if req.PreferredAgentID != "" && req.PreferredExtension != "" {
		return EnqueueResult{Code: "invalid", Message: "give at most one of preferred_agent_id, preferred_extension"}
	}
	if req.MaxWaitSeconds < 0 || req.StickySeconds < 0 {
		return EnqueueResult{Code: "invalid", Message: "max_wait_seconds and sticky_seconds must not be negative"}
	}
	if q.cfg.MaxWaiting > 0 && e.waitingIn(q) >= q.cfg.MaxWaiting {
		return EnqueueResult{Code: "queue_full", Message: "queue is full", Fallback: q.cfg.Overflow}
	}
	if q.cfg.OverflowWhenNoAgents && e.loggedInMembers(q) == 0 {
		return EnqueueResult{Code: "no_agents", Message: "no agent is logged in to this queue", Fallback: q.cfg.Overflow}
	}

	if req.PreferredAgentID != "" && e.agents[req.PreferredAgentID] == nil {
		req.PreferredAgentID = "" // unknown or deleted agent: no preference
	}
	prio := q.cfg.DefaultPriority
	if req.Priority != nil {
		prio = *req.Priority
	}
	e.seq++
	c := &contact{
		id: NewID(), channel: ch, callID: req.CallID, convID: req.ConversationID, q: q,
		callerNumber: req.CallerNumber, callerName: req.CallerName,
		language: req.Language, intent: req.Intent, priority: prio, requiredSkills: dedupe(req.RequiredSkills),
		maxWait: req.MaxWaitSeconds, onTimeout: req.OnTimeout, preferredExt: req.PreferredExtension,
		preferredAgent: req.PreferredAgentID, enqueuedAt: now, queueEnteredAt: now, status: StatusWaiting, seq: e.seq,
	}
	if (c.preferredExt != "" || c.preferredAgent != "") && req.StickySeconds > 0 {
		c.stickyUntil = now.Add(time.Duration(req.StickySeconds) * time.Second)
	}
	e.addContact(c)
	q.day.Offered++
	q.dirty = true
	pos := e.position(c)
	e.emit("queue.contact.enqueued", c, map[string]any{
		"contact_id": c.id, "queue_id": q.cfg.ID, "queue_name": q.cfg.Name,
		"priority": c.priority, "language": nullStr(c.language), "intent": nullStr(c.intent),
		"required_skills": nonNil(c.requiredSkills), "position": pos, "enqueued_at": c.enqueuedAt,
	})
	e.save(c)
	e.dispatch()
	if c.status == StatusWaiting {
		pos = e.position(c)
	} else {
		pos = 0
	}
	return EnqueueResult{OK: true, ContactID: c.id, QueueID: q.cfg.ID, Position: pos, Media: c.media()}
}

// media is what pbx-control plays to a waiting caller and its recording rule
// (nil for digital contacts).
func (c *contact) media() *QueueMedia {
	if c.digital() {
		return nil
	}
	q := c.q.cfg
	m := &QueueMedia{IntroPrompt: q.IntroPrompt, ComfortPrompt: q.ComfortPrompt, ComfortPrompts: q.ComfortPrompts,
		Recording: q.Recording}
	comfort := q.ComfortPrompt != "" || len(q.ComfortPrompts) > 0
	if comfort {
		m.ComfortIntervalSeconds = q.ComfortIntervalSeconds
	}
	if q.AnnouncePosition || q.AnnounceWait || q.AnnounceHoldMessage {
		m.Announce = &Announce{Position: q.AnnouncePosition, Wait: q.AnnounceWait, HoldMessage: q.AnnounceHoldMessage,
			IntervalSeconds: q.AnnounceIntervalSeconds, Languages: q.AnnounceLanguages}
	}
	if q.IntroPrompt != "" || comfort || m.Announce != nil {
		if c.language != "" && c.language != q.PromptLanguage {
			m.Languages = append(m.Languages, c.language)
		}
		m.Languages = append(m.Languages, q.PromptLanguage)
	}
	if q.Recording == RecordingOptOut {
		m.OptOutDigit = q.OptOutDigit
	}
	if q.CallbackEnabled && (q.Recording != RecordingOptOut || q.CallbackDigit != q.OptOutDigit) {
		m.CallbackDigit, m.CallbackPrompt = q.CallbackDigit, q.CallbackPrompt
	}
	return m
}

// contactKey is the byCall key of a call or conversation.
func contactKey(channel, callID, convID string) string {
	if channel == "" || channel == ChannelVoice {
		return callID
	}
	return "conv:" + convID
}

func (c *contact) key() string { return contactKey(c.channel, c.callID, c.convID) }

func (c *contact) digital() bool { return c.channel != ChannelVoice }

func (e *Engine) addContact(c *contact) {
	e.contacts[c.id] = c
	e.byCall[c.key()] = c
	c.q.contacts[c.id] = c
}

func (e *Engine) removeContact(c *contact) {
	delete(e.contacts, c.id)
	if e.byCall[c.key()] == c {
		delete(e.byCall, c.key())
	}
	if k := contactKey(ChannelVoice, c.cbCallID, ""); c.cbCallID != "" && e.byCall[k] == c {
		delete(e.byCall, k)
	}
	delete(c.q.contacts, c.id)
	if c.q.removed && len(c.q.contacts) == 0 {
		delete(e.queues, c.q.cfg.ID)
	}
}

func (e *Engine) waitingIn(q *queue) int {
	n := 0
	for _, c := range q.contacts {
		if c.status == StatusWaiting || c.status == StatusOffered {
			n++
		}
	}
	return n
}

func (e *Engine) loggedInMembers(q *queue) int {
	n := 0
	for id := range q.cfg.Members {
		if a := e.agents[id]; a != nil && a.cfg.Enabled && a.state != LoggedOut {
			n++
		}
	}
	return n
}

// position is the 1-based place of a waiting contact in its queue, counting
// only contacts that are not already ringing at an agent.
func (e *Engine) position(c *contact) int {
	if c.status != StatusWaiting && c.status != StatusOffered {
		return 0
	}
	pos := 1
	for _, o := range c.q.contacts {
		if o != c && o.status == StatusWaiting && before(o, c) {
			pos++
		}
	}
	return pos
}

// before orders contacts: priority (high first), then enqueued_at, then arrival sequence.
func before(a, b *contact) bool {
	if a.priority != b.priority {
		return a.priority > b.priority
	}
	if !a.enqueuedAt.Equal(b.enqueuedAt) {
		return a.enqueuedAt.Before(b.enqueuedAt)
	}
	return a.seq < b.seq
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

// capacity is an agent's capacity for a channel.
func (a *agent) capacity(ch string) int {
	if n, ok := a.cfg.Capacity[ch]; ok {
		return n
	}
	return defaultCapacity[ch]
}

var defaultCapacity = DefaultCapacity()

// capacities returns the agent's capacity for every channel.
func (a *agent) capacities() map[string]int {
	m := make(map[string]int, len(Channels))
	for _, ch := range Channels {
		m[ch] = a.capacity(ch)
	}
	return m
}

// loads returns the contacts the agent holds per channel (voice counts the
// reserved, connected or wrap-up call).
func (a *agent) loads() map[string]int {
	m := make(map[string]int, len(Channels))
	for _, ch := range Channels {
		m[ch] = a.load[ch]
	}
	if a.contact != nil {
		m[ChannelVoice] = 1
	}
	return m
}

// hasRoom reports whether an available agent can take one more contact of ch.
// Voice needs a free phone and no open chat or WhatsApp conversation (email
// does not block voice).
func (a *agent) hasRoom(ch string) bool {
	if a.state != Available || !a.cfg.Enabled {
		return false
	}
	if ch == ChannelVoice {
		return a.contact == nil && a.cfg.Extension != "" && a.capacity(ChannelVoice) > 0 && a.load[ChannelChat] == 0 && a.load[ChannelWhatsApp] == 0
	}
	return a.load[ch] < a.capacity(ch)
}

func (a *agent) hasAnyRoom() bool {
	for _, ch := range Channels {
		if a.hasRoom(ch) {
			return true
		}
	}
	return false
}

// idleSince is the longest_idle key: the later of becoming available and the
// last offer of any channel.
func (a *agent) idleSince() time.Time {
	if a.lastOfferAt.After(a.availableSince) {
		return a.lastOfferAt
	}
	return a.availableSince
}

func (a *agent) addDigital(c *contact) {
	if a.digital[c.id] == nil {
		a.digital[c.id] = c
		a.load[c.channel]++
	}
}

func (a *agent) removeDigital(c *contact) bool {
	if a.digital[c.id] == nil {
		return false
	}
	delete(a.digital, c.id)
	a.load[c.channel]--
	return true
}

// dispatch offers waiting contacts to available agents. Greedy in contact order.
func (e *Engine) dispatch() {
	start := time.Now()
	defer func() {
		if e.DecisionTime != nil {
			e.DecisionTime(time.Since(start))
		}
	}()
	now := e.clock.Now()
	var avail []*agent
	for _, a := range e.agents {
		if a.hasAnyRoom() {
			avail = append(avail, a)
		}
	}
	if len(avail) == 0 {
		return
	}
	var waiting []*contact
	for _, c := range e.contacts {
		if c.status == StatusWaiting && !c.notBefore.After(now) && c.q.cfg.Enabled {
			waiting = append(waiting, c)
		}
	}
	if len(waiting) == 0 {
		return
	}
	sort.Slice(waiting, func(i, j int) bool { return before(waiting[i], waiting[j]) })
	free := len(avail)
	var cands []candidate
	for _, c := range waiting {
		if free == 0 {
			return
		}
		cands = cands[:0]
		for _, a := range avail {
			if !a.hasRoom(c.channel) {
				continue
			}
			if score, ok := e.eligible(c, a, now); ok {
				cands = append(cands, candidate{a, score})
			}
		}
		if len(cands) == 0 {
			continue
		}
		if c.digital() && c.q.cfg.ChatAssignment == ChatAssignFirstResponder && !c.q.cfg.AutoAnswer && len(cands) > 1 {
			agents := e.byIdle(cands)
			e.offerDigitalGroup(c, agents, now)
			continue
		}
		if c.q.cfg.Strategy == RingAll && !c.digital() && !c.callback {
			q := c.q
			sort.Slice(cands, func(i, j int) bool {
				pi, pj := q.memberPos(cands[i].a), q.memberPos(cands[j].a)
				if pi != pj {
					return pi < pj
				}
				return cands[i].a.cfg.ID < cands[j].a.cfg.ID
			})
			agents := make([]*agent, len(cands))
			for i, x := range cands {
				agents[i] = x.a
			}
			agents = c.ringAllBatch(agents)
			e.offerGroup(c, agents, now)
			for _, a := range agents {
				if !a.hasAnyRoom() {
					free--
				}
			}
			continue
		}
		best := e.predictive(c, cands, pick(c.q, cands), now)
		e.offer(c, best, now)
		if !best.hasAnyRoom() {
			free--
		}
	}
}

// candidate is an eligible agent and its skill score for one contact.
type candidate struct {
	a     *agent
	score int
}

// pick chooses one agent among eligible candidates by the queue's strategy.
func pick(q *queue, cands []candidate) *agent {
	switch q.cfg.Strategy {
	case Hunt:
		best := cands[0].a
		for _, x := range cands[1:] {
			if p, bp := q.memberPos(x.a), q.memberPos(best); p < bp || (p == bp && x.a.cfg.ID < best.cfg.ID) {
				best = x.a
			}
		}
		return best
	case RoundRobin:
		// The first member after the last one offered, wrapping round to the top.
		var next, first *agent
		for _, x := range cands {
			p := q.memberPos(x.a)
			if p > q.rrPos && (next == nil || p < q.memberPos(next) || (p == q.memberPos(next) && x.a.cfg.ID < next.cfg.ID)) {
				next = x.a
			}
			if first == nil || p < q.memberPos(first) || (p == q.memberPos(first) && x.a.cfg.ID < first.cfg.ID) {
				first = x.a
			}
		}
		if next != nil {
			return next
		}
		return first
	}
	best, bestScore := cands[0].a, cands[0].score
	for _, x := range cands[1:] {
		if better(q.cfg.Strategy, x.a, x.score, best, bestScore) {
			best, bestScore = x.a, x.score
		}
	}
	return best
}

// preferred returns the agent a contact is sticky to, if that agent is logged
// in to the contact's queue.
func (e *Engine) preferred(c *contact) *agent {
	var p *agent
	if c.preferredAgent != "" {
		p = e.agents[c.preferredAgent]
	} else if c.preferredExt != "" {
		p = e.byExt[c.preferredExt]
	}
	if p != nil && p.cfg.Enabled && p.state != LoggedOut && c.q.cfg.Members[p.cfg.ID] && p.capacity(c.channel) > 0 {
		return p
	}
	return nil
}

// eligible reports whether a may take c now, and a's skill score for c.
func (e *Engine) eligible(c *contact, a *agent, now time.Time) (int, bool) {
	q := c.q
	if !q.cfg.Members[a.cfg.ID] {
		return 0, false
	}
	if !c.digital() && now.Before(a.phoneBusyUntil) {
		return 0, false
	}
	if now.Before(c.stickyUntil) {
		if p := e.preferred(c); p != nil && p != a {
			return 0, false
		}
	}
	relax := 0
	if q.cfg.BullseyeStepSeconds > 0 {
		relax = int(now.Sub(c.queueEnteredAt) / (time.Duration(q.cfg.BullseyeStepSeconds) * time.Second))
	}
	score := 0
	for skill, min := range q.cfg.Skills {
		need := min - relax
		if need < 1 {
			need = 1
		}
		lvl := a.cfg.Skills[skill]
		if lvl < need {
			return 0, false
		}
		score += lvl
	}
	for _, skill := range c.requiredSkills {
		lvl := a.cfg.Skills[skill]
		if lvl < 1 {
			return 0, false
		}
		if _, counted := q.cfg.Skills[skill]; !counted {
			score += lvl
		}
	}
	return score, true
}

// better reports whether candidate a beats the current best b.
func better(s Strategy, a *agent, as int, b *agent, bs int) bool {
	switch s {
	case FewestAnswered:
		if a.answeredToday != b.answeredToday {
			return a.answeredToday < b.answeredToday
		}
	case MostSkilled:
		if as != bs {
			return as > bs
		}
	}
	ai, bi := a.idleSince(), b.idleSince()
	if !ai.Equal(bi) {
		return ai.Before(bi)
	}
	return a.cfg.ID < b.cfg.ID
}

// ringSeconds is how long an offer rings: the queue's ring timeout, cut to
// the time left before the contact's wait limit (never under 5 s) when that
// limit has somewhere to send the caller, so a ringing caller still leaves
// close to the limit.
func (e *Engine) ringSeconds(c *contact, now time.Time) int {
	ring := c.q.cfg.RingTimeoutSeconds
	if left, ok := e.waitLeft(c, now); ok {
		s := int(math.Ceil(left.Seconds()))
		if s < minRingSeconds {
			s = minRingSeconds
		}
		if s < ring {
			ring = s
		}
	}
	return ring
}

// waitLeft is the time before c's wait limit sends it to an overflow target;
// ok is false when no limit with a target applies.
func (e *Engine) waitLeft(c *contact, now time.Time) (time.Duration, bool) {
	var left time.Duration
	ok := false
	if c.maxWait > 0 && !c.timeoutHandled && (c.onTimeout != nil || c.q.cfg.Overflow != nil) {
		left, ok = time.Duration(c.maxWait)*time.Second-now.Sub(c.enqueuedAt), true
	}
	if q := c.q.cfg; q.MaxWaitSeconds > 0 && !c.timeoutHandled && q.Overflow != nil {
		l := time.Duration(q.MaxWaitSeconds)*time.Second - now.Sub(c.queueEnteredAt)
		if !ok || l < left {
			left, ok = l, true
		}
	}
	return left, ok
}

func (e *Engine) offer(c *contact, a *agent, now time.Time) {
	q := c.q
	c.status, c.agent = StatusOffered, a
	c.attempts++
	ring := q.cfg.RingTimeoutSeconds
	if !c.digital() && !c.callback {
		ring = e.ringSeconds(c, now)
	}
	c.offerDeadline = now.Add(time.Duration(ring)*time.Second + offerGrace)
	a.lastOfferAt = now
	if q.cfg.Strategy == RoundRobin {
		q.rrPos = q.memberPos(a)
	}
	e.emit("queue.contact.offered", c, map[string]any{
		"contact_id": c.id, "queue_id": q.cfg.ID, "agent_id": a.cfg.ID,
		"extension": nullStr(a.cfg.Extension), "attempt": c.attempts, "wait_seconds": secs(now.Sub(c.enqueuedAt)),
	})
	if c.digital() {
		a.addDigital(c)
		e.emitAgentPrev(a, a.state, c) // load changed
		e.markAgentQueuesDirty(a)
		e.sink.Command(e.tenantID, Command{Domain: "conversation", Action: "offer", Data: CommandData{
			ConversationID: c.convID, ContactID: c.id, QueueID: q.cfg.ID, Attempt: c.attempts,
			AgentID: a.cfg.ID, UserID: a.cfg.UserID, OfferTimeoutSeconds: q.cfg.RingTimeoutSeconds,
			AutoAccept: q.cfg.AutoAnswer,
		}})
	} else if c.callback {
		a.contact = c
		e.setState(a, Reserved, "", c)
		e.sink.Command(e.tenantID, Command{Domain: "call", Action: "callback", Data: CommandData{
			ContactID: c.id, QueueID: q.cfg.ID, Attempt: c.attempts, Number: c.callerNumber,
			Target: &Target{Type: "extension", Value: a.cfg.Extension}, RingTimeoutSeconds: q.cfg.RingTimeoutSeconds,
			CallerIDName: callbackName(c),
		}})
	} else {
		a.contact = c
		e.setState(a, Reserved, "", c)
		e.sink.Command(e.tenantID, Command{Domain: "call", Action: "bridge", Data: CommandData{
			CallID: c.callID, ContactID: c.id, QueueID: q.cfg.ID, Attempt: c.attempts,
			Target: &Target{Type: "extension", Value: a.cfg.Extension}, RingTimeoutSeconds: ring,
			CallerIDName: callerIDName(c), AutoAnswer: q.cfg.AutoAnswer,
		}})
	}
	q.dirty = true
	e.save(c)
}

// callerIDName is what the agent's phone shows: "[queue] caller".
func callerIDName(c *contact) string {
	name := c.q.cfg.Name
	if c.callerName != "" {
		name = "[" + c.q.cfg.Name + "] " + c.callerName
	} else if c.callerNumber != "" {
		name = "[" + c.q.cfg.Name + "] " + c.callerNumber
	}
	return name
}

// ringAllBatch cuts a ring_all round to what one bridge command takes. agents
// are the free members in member order; each round starts after the last member
// of the round before and wraps round to the top, so everyone gets a turn.
func (c *contact) ringAllBatch(agents []*agent) []*agent {
	if len(agents) <= ringAllMax {
		return agents
	}
	q := c.q
	start := sort.Search(len(agents), func(i int) bool {
		p := q.memberPos(agents[i])
		return p > c.ringPos || (p == c.ringPos && agents[i].cfg.ID > c.ringID)
	})
	batch := make([]*agent, 0, ringAllMax)
	for i := 0; i < ringAllMax; i++ {
		batch = append(batch, agents[(start+i)%len(agents)])
	}
	last := batch[len(batch)-1]
	c.ringPos, c.ringID = q.memberPos(last), last.cfg.ID
	return batch
}

// offerGroup rings every agent in agents at once (ring_all): each gets its
// own attempt, one bridge command carries them all, and the first to answer
// gets the call (ADR 0005 section 12).
func (e *Engine) offerGroup(c *contact, agents []*agent, now time.Time) {
	q := c.q
	ring := e.ringSeconds(c, now)
	c.status, c.agent, c.group = StatusOffered, nil, nil
	c.groupBase = c.attempts + 1
	c.offerDeadline = now.Add(time.Duration(ring)*time.Second + offerGrace)
	targets := make([]BridgeTarget, 0, len(agents))
	for _, a := range agents {
		c.attempts++
		c.group = append(c.group, &ringLeg{a: a, attempt: c.attempts})
		a.lastOfferAt = now
		a.contact = c
		e.emit("queue.contact.offered", c, map[string]any{
			"contact_id": c.id, "queue_id": q.cfg.ID, "agent_id": a.cfg.ID,
			"extension": nullStr(a.cfg.Extension), "attempt": c.attempts, "wait_seconds": secs(now.Sub(c.enqueuedAt)),
			"ring_all": true,
		})
		e.setState(a, Reserved, "", c)
		targets = append(targets, BridgeTarget{Type: "extension", Value: a.cfg.Extension, Attempt: c.attempts})
	}
	e.sink.Command(e.tenantID, Command{Domain: "call", Action: "bridge", Data: CommandData{
		CallID: c.callID, ContactID: c.id, QueueID: q.cfg.ID, Attempt: c.groupBase,
		Target:  &Target{Type: "extension", Value: targets[0].Value},
		Targets: targets, RingTimeoutSeconds: ring, CallerIDName: callerIDName(c), AutoAnswer: q.cfg.AutoAnswer,
	}})
	q.dirty = true
	e.save(c)
}

// groupLeg finds the ringing leg a call event is about: by the leg's own
// attempt, or by extension when the event carries the round's first attempt
// (or none).
func (c *contact) groupLeg(attempt int, ext string) *ringLeg {
	for _, l := range c.group {
		if attempt != 0 && attempt == l.attempt && (ext == "" || ext == l.a.cfg.Extension) {
			return l
		}
	}
	if ext == "" || (attempt != 0 && attempt != c.groupBase) {
		return nil
	}
	for _, l := range c.group {
		if l.a.cfg.Extension == ext {
			return l
		}
	}
	return nil
}

// releaseRinger frees an agent whose ring_all leg ended without the call:
// back to available (a ring nobody picked up is not the agent's fault), away
// when the phone is not registered, or its pending state.
func (e *Engine) releaseRinger(a *agent, c *contact, cause string) {
	if a.contact == c {
		a.contact = nil
	}
	if cause == "busy" {
		a.phoneBusyUntil = e.clock.Now().Add(phoneBusyPause)
	}
	switch {
	case a.pending != "":
		e.applyPending(a, nil)
	case cause == "unregistered":
		e.setState(a, Away, "unregistered", nil)
	default:
		e.setState(a, Available, "", nil)
	}
}

// dropLeg ends one ring_all leg with an offer_failed event.
func (e *Engine) dropLeg(c *contact, l *ringLeg, now time.Time, cause string) {
	for i, x := range c.group {
		if x == l {
			c.group = append(c.group[:i], c.group[i+1:]...)
			break
		}
	}
	e.emit("queue.contact.offer_failed", c, map[string]any{
		"contact_id": c.id, "queue_id": c.q.cfg.ID, "agent_id": l.a.cfg.ID,
		"extension": nullStr(l.a.cfg.Extension), "attempt": l.attempt, "cause": cause, "wait_seconds": secs(now.Sub(c.enqueuedAt)),
	})
	e.releaseRinger(l.a, c, cause)
}

// groupFailed ends a ring_all round in which nobody answered: every leg still
// ringing is dropped and the contact waits again (after a short pause).
func (e *Engine) groupFailed(c *contact, now time.Time, cause string) {
	for len(c.group) > 0 {
		e.dropLeg(c, c.group[0], now, cause)
	}
	e.groupEmpty(c, now)
}

// groupEmpty puts a contact whose ring_all round has no leg left back to waiting.
func (e *Engine) groupEmpty(c *contact, now time.Time) {
	c.group, c.status = nil, StatusWaiting
	c.notBefore = now.Add(ringAllPause)
	c.q.dirty = true
	e.save(c)
}

// ---------------------------------------------------------------------------
// Call events from pbx-control
// ---------------------------------------------------------------------------

// findContact resolves a contact by id, falling back to the call id.
func (e *Engine) findContact(callID, contactID string) *contact {
	var c *contact
	if contactID != "" {
		c = e.contacts[contactID]
	} else {
		c = e.byCall[callID]
	}
	if c == nil || c.digital() {
		return nil
	}
	if c.callback && (c.cbCallID == "" || (callID != "" && callID != c.cbCallID)) {
		return nil // events of the caller's first call, which is over
	}
	return c
}

// findConversation resolves a digital contact by id, falling back to the
// conversation id.
func (e *Engine) findConversation(convID, contactID string) *contact {
	var c *contact
	if contactID != "" {
		c = e.contacts[contactID]
	} else if convID != "" {
		c = e.byCall[contactKey(ChannelChat, "", convID)]
	}
	if c == nil || !c.digital() {
		return nil
	}
	return c
}

// CallBridged handles zc.<tid>.call.bridged: the agent answered.
func (e *Engine) CallBridged(callID, contactID string, attempt int, extension string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.clock.Now()
	e.rollDay(now)
	c := e.findContact(callID, contactID)
	if c == nil || c.status != StatusOffered || c.callback {
		return false
	}
	if c.group != nil {
		l := c.groupLeg(attempt, extension)
		if l == nil {
			return false
		}
		a := l.a
		losers := make([]*ringLeg, 0, len(c.group)-1)
		for _, x := range c.group {
			if x != l {
				losers = append(losers, x)
			}
		}
		c.group, c.agent = nil, a
		e.answered(c, a, now)
		e.setState(a, OnCall, "", c)
		// pbx-control drops the other legs itself when one answers.
		for _, x := range losers {
			c.group = append(c.group, x)
		}
		for len(c.group) > 0 {
			e.dropLeg(c, c.group[0], now, "answered_elsewhere")
		}
		c.group = nil
		e.save(c)
		e.dispatch()
		return true
	}
	if attempt != 0 && attempt != c.attempts {
		return false
	}
	a := c.agent
	if a == nil || (extension != "" && a.cfg.Extension != extension) {
		return false
	}
	e.answered(c, a, now)
	e.setState(a, OnCall, "", c)
	return true
}

// answered counts an answered contact and emits queue.contact.answered.
func (e *Engine) answered(c *contact, a *agent, now time.Time) {
	q := c.q
	c.status, c.answeredAt = StatusConnected, now
	c.seenAt, c.goneAt = now, time.Time{}
	wait := now.Sub(c.enqueuedAt)
	var within any // null when the queue has no service level (and for callbacks)
	if q.cfg.SLASeconds > 0 && !c.callback {
		w := wait <= time.Duration(q.cfg.SLASeconds)*time.Second
		within = w
		if w {
			q.day.AnsweredWithinSLA++
		}
	}
	q.day.Answered++
	q.day.WaitSecondsAnswered += wait.Seconds()
	q.dirty = true
	a.answeredToday++
	e.emit("queue.contact.answered", c, map[string]any{
		"contact_id": c.id, "queue_id": q.cfg.ID, "agent_id": a.cfg.ID,
		"extension": nullStr(a.cfg.Extension), "wait_seconds": secs(wait), "within_sla": within,
	})
	e.save(c)
}

// BridgeFailed handles zc.<tid>.call.bridge_failed: the agent leg did not connect.
func (e *Engine) BridgeFailed(callID, contactID string, attempt int, extension, cause string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.clock.Now()
	e.rollDay(now)
	c := e.findContact(callID, contactID)
	if c == nil || c.status != StatusOffered || c.callback {
		return false
	}
	if c.group != nil {
		if cause == "call_gone" {
			e.endContact(c, now, "call_gone")
			e.dispatch()
			return true
		}
		if extension == "" && (attempt == 0 || attempt == c.groupBase) && len(c.group) > 1 {
			e.groupFailed(c, now, cause) // the whole round failed
			e.dispatch()
			return true
		}
		l := c.groupLeg(attempt, extension)
		if l == nil {
			return false
		}
		e.dropLeg(c, l, now, cause)
		if len(c.group) == 0 {
			e.groupEmpty(c, now)
		}
		e.dispatch()
		return true
	}
	if attempt != 0 && attempt != c.attempts {
		return false
	}
	if c.agent == nil || (extension != "" && c.agent.cfg.Extension != extension) {
		return false
	}
	if cause == "call_gone" {
		e.endContact(c, now, "call_gone")
		e.dispatch()
		return true
	}
	e.offerFailed(c, now, cause, false)
	e.dispatch()
	return true
}

// offerFailed returns an offered contact to its queue and decides the agent's next state.
func (e *Engine) offerFailed(c *contact, now time.Time, cause string, retryLater bool) {
	a, q := c.agent, c.q
	c.status, c.agent = StatusWaiting, nil
	if retryLater {
		c.notBefore = now.Add(commandRetryDelay)
	}
	if a != nil && c.digital() {
		a.removeDigital(c)
		e.digitalOfferMissed(a, c, cause, retryLater)
	} else if a != nil {
		a.contact = nil
		if cause == "busy" {
			a.phoneBusyUntil = now.Add(phoneBusyPause)
		}
		switch {
		case a.pending != "":
			e.applyPending(a, nil)
		case cause == "unregistered":
			e.setState(a, Away, "unregistered", nil)
		case cause == "busy":
			// On another call: not a missed offer.
			e.setState(a, Available, "", nil)
		case retryLater:
			// The PBX link failed, not the agent.
			e.setState(a, Available, "", nil)
		case q.cfg.NoAnswerAway:
			e.setState(a, Away, "no_answer", nil)
		default:
			e.setState(a, Available, "", nil)
		}
	}
	var ext, agentID any
	if a != nil {
		ext, agentID = nullStr(a.cfg.Extension), a.cfg.ID
	}
	e.emit("queue.contact.offer_failed", c, map[string]any{
		"contact_id": c.id, "queue_id": q.cfg.ID, "agent_id": agentID,
		"extension": ext, "cause": cause, "wait_seconds": secs(now.Sub(c.enqueuedAt)),
	})
	q.dirty = true
	e.save(c)
}

// digitalOfferMissed decides an agent's state after a digital offer was not
// accepted. The agent keeps its open conversations either way.
func (e *Engine) digitalOfferMissed(a *agent, c *contact, cause string, retryLater bool) {
	if e.agents[a.cfg.ID] != a {
		return // deleted
	}
	reason := ""
	switch {
	case retryLater:
	case cause == "agent_offline":
		reason = "offline"
	case cause == "declined" || cause == "timeout" || cause == "no_answer":
		if c.q.cfg.NoAnswerAway {
			reason = "no_answer"
		}
	}
	switch {
	case reason != "" && a.state == Available:
		e.setState(a, Away, reason, c)
		return
	case reason != "" && a.pending == "" && (a.state == Reserved || a.state == OnCall || a.state == WrapUp):
		a.pending, a.pendingReason = Away, reason
		e.saveAgent(a)
	}
	e.emitAgentPrev(a, a.state, c) // load changed
	e.markAgentQueuesDirty(a)
}

// AgentReleased ends only the original agent's connected queue contact.
// A transfer can leave the caller talking to a different extension.
func (e *Engine) AgentReleased(callID, contactID, extension string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	c := e.contacts[contactID]
	if c == nil || callID == "" || contactID == "" || extension == "" ||
		c.callID != callID || c.callback || c.digital() || c.status != StatusConnected ||
		c.agent == nil || c.agent.cfg.Extension != extension {
		return false
	}
	now := e.clock.Now()
	e.rollDay(now)
	e.endContact(c, now, "agent_released")
	e.dispatch()
	return true
}

// CallEnded handles zc.<tid>.call.ended for the caller's leg.
func (e *Engine) CallEnded(callID, contactID, cause string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.clock.Now()
	e.rollDay(now)
	c := e.findContact(callID, contactID)
	if c == nil || (c.callback && c.status != StatusConnected) {
		return false // a callback that has not connected ends with call.callback_result
	}
	e.endContact(c, now, cause)
	e.dispatch()
	return true
}

// ---------------------------------------------------------------------------
// Conversation events from the channels service
// ---------------------------------------------------------------------------

// ConversationAccepted handles zc.<tid>.conversation.accepted: the agent took
// the conversation (or the queue auto-accepts).
func (e *Engine) ConversationAccepted(convID, contactID string, attempt int, agentID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.clock.Now()
	e.rollDay(now)
	c := e.findConversation(convID, contactID)
	if c != nil && c.status == StatusOffered && c.group != nil {
		return e.digitalGroupAccepted(c, attempt, agentID, now)
	}
	if c == nil || c.status != StatusOffered || (attempt != 0 && attempt != c.attempts) {
		return false
	}
	a := c.agent
	if a == nil || (agentID != "" && a.cfg.ID != agentID) {
		return false
	}
	e.answered(c, a, now)
	e.emitAgentPrev(a, a.state, c)
	e.markAgentQueuesDirty(a)
	return true
}

// ConversationOfferDeclined handles zc.<tid>.conversation.offer_declined.
// cause is declined, timeout or agent_offline.
func (e *Engine) ConversationOfferDeclined(convID, contactID string, attempt int, agentID, cause string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.clock.Now()
	e.rollDay(now)
	c := e.findConversation(convID, contactID)
	if c != nil && c.status == StatusOffered && c.group != nil {
		return e.digitalGroupDeclined(c, attempt, agentID, cause, now)
	}
	if c == nil || c.status != StatusOffered || (attempt != 0 && attempt != c.attempts) {
		return false
	}
	if c.agent == nil || (agentID != "" && c.agent.cfg.ID != agentID) {
		return false
	}
	if cause == "" {
		cause = "declined"
	}
	e.offerFailed(c, now, cause, false)
	e.dispatch()
	return true
}

// ConversationEnded handles zc.<tid>.conversation.ended.
func (e *Engine) ConversationEnded(convID, contactID, reason string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.clock.Now()
	e.rollDay(now)
	c := e.findConversation(convID, contactID)
	if c == nil {
		return false
	}
	e.endContact(c, now, reason)
	e.dispatch()
	return true
}

// endContact ends a contact because the call or conversation is over.
func (e *Engine) endContact(c *contact, now time.Time, cause string) {
	e.endContactAt(c, now, now, cause)
}

// endContactAt is endContact for a connected call whose end was noticed late:
// end is when it was over, and the agent's wrap-up still starts now.
func (e *Engine) endContactAt(c *contact, now, end time.Time, cause string) {
	q := c.q
	switch c.status {
	case StatusWaiting, StatusOffered:
		for _, l := range c.group {
			if c.digital() {
				l.a.removeDigital(c)
				e.loadChanged(l.a, c)
			} else {
				e.releaseRinger(l.a, c, "")
			}
		}
		c.group = nil
		if c.status == StatusOffered && c.agent != nil {
			a := c.agent
			if c.digital() {
				a.removeDigital(c)
				e.loadChanged(a, c)
			} else {
				a.contact = nil
				if a.pending != "" {
					e.applyPending(a, nil)
				} else {
					e.setState(a, Available, "", nil)
				}
			}
		}
		wait := now.Sub(c.enqueuedAt)
		short := wait < time.Duration(q.cfg.ShortAbandonSeconds)*time.Second
		q.day.Abandoned++
		if short {
			q.day.ShortAbandoned++
		}
		c.status = StatusEnded
		data := map[string]any{
			"contact_id": c.id, "queue_id": q.cfg.ID,
			"wait_seconds": secs(wait), "short_abandon": short,
		}
		if c.callback {
			data["callback"], data["cause"] = true, cause
		}
		e.emit("queue.contact.abandoned", c, data)
		e.saveEnd(c, now, OutcomeAbandoned, nil, short)
		if !c.digital() && !short && !c.callback {
			e.notify(c, NotifyLostCall, now, nil)
		}
	case StatusConnected:
		a := c.agent
		var talk any // null when nobody knows how long the call lasted
		if !c.talkUnknown {
			d := end.Sub(c.answeredAt)
			q.day.Completed++
			q.day.TalkSeconds += d.Seconds()
			talk = secs(d)
			if !c.digital() {
				q.addHandled(d)
			}
		}
		c.status = StatusEnded
		var agentID, ext any
		if a != nil {
			agentID, ext = a.cfg.ID, nullStr(a.cfg.Extension)
		}
		e.emit("queue.contact.completed", c, map[string]any{
			"contact_id": c.id, "queue_id": q.cfg.ID, "agent_id": agentID,
			"extension": ext, "wait_seconds": secs(c.answeredAt.Sub(c.enqueuedAt)), "talk_seconds": talk,
		})
		e.saveEnd(c, end, OutcomeCompleted, nil, false)
		switch {
		case a == nil:
		case !c.digital() && a.contact != c:
			// Restored without its agent, who had left it before the restart.
		case c.digital():
			// No wrap-up for digital contacts.
			a.removeDigital(c)
			e.loadChanged(a, c)
		default:
			a.contact = nil
			if q.cfg.WrapUpSeconds > 0 {
				a.wrapUntil = now.Add(time.Duration(q.cfg.WrapUpSeconds) * time.Second)
				e.setState(a, WrapUp, "", c)
			} else if a.pending != "" {
				e.applyPending(a, c)
			} else {
				e.setState(a, Available, "", c)
			}
		}
	default:
		return
	}
	q.dirty = true
	e.removeContact(c)
}

// loadChanged publishes agent.state_changed after an agent's digital load
// changed, unless the agent was deleted.
func (e *Engine) loadChanged(a *agent, c *contact) {
	if e.agents[a.cfg.ID] != a {
		return
	}
	e.emitAgentPrev(a, a.state, c)
	e.markAgentQueuesDirty(a)
}

// CommandFailed is called when a command to pbx-control or the channels
// service got an error reply or no reply. code call_gone or conversation_gone
// means the customer has left; agent_offline means the agent's desktop is not
// connected.
func (e *Engine) CommandFailed(cmd Command, code string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.clock.Now()
	c := e.contacts[cmd.Data.ContactID]
	if c == nil {
		return
	}
	switch cmd.Action {
	case "callback":
		if !c.callback || c.status != StatusOffered || c.attempts != cmd.Data.Attempt {
			return
		}
		switch code {
		case "no_route", "invalid":
			// The number cannot be dialled: retrying will not help.
			e.releaseCallbackAgent(c)
			e.callbackGiveUp(c, now, code)
		default:
			e.offerFailed(c, now, "command_failed", true)
		}
		e.dispatch()
	case "bridge", "offer":
		if c.group != nil && c.digital() && c.status == StatusOffered && cmd.Data.Attempt == c.groupBase {
			if code == "conversation_gone" {
				e.endContact(c, now, code)
			} else {
				e.digitalGroupFailed(c, now)
				c.notBefore = now.Add(commandRetryDelay)
			}
			e.dispatch()
			return
		}
		if c.group != nil && c.status == StatusOffered && cmd.Data.Attempt == c.groupBase {
			if code == "call_gone" {
				e.endContact(c, now, code)
			} else {
				e.groupFailed(c, now, "command_failed")
			}
			e.dispatch()
			return
		}
		if c.status != StatusOffered || c.attempts != cmd.Data.Attempt {
			return
		}
		switch code {
		case "call_gone", "conversation_gone":
			e.endContact(c, now, code)
		case "agent_offline":
			e.offerFailed(c, now, "agent_offline", false)
		case "busy":
			// Same news as call.bridge_failed, whichever arrives first.
			e.offerFailed(c, now, "busy", false)
		default:
			e.offerFailed(c, now, "command_failed", true)
		}
		e.dispatch()
	}
}

// ---------------------------------------------------------------------------
// Agent state
// ---------------------------------------------------------------------------

// SetAgentState is a person's request to change an agent's state.
func (e *Engine) SetAgentState(agentID string, state AgentState, reason string) StateResult {
	e.mu.Lock()
	defer e.mu.Unlock()
	a := e.agents[agentID]
	if a == nil {
		return StateResult{Code: "not_found", Message: "no such agent"}
	}
	return e.setAgentState(a, state, reason)
}

// SetAgentStateByExtension is SetAgentState for desk-phone feature codes.
func (e *Engine) SetAgentStateByExtension(ext string, state AgentState, reason string) StateResult {
	e.mu.Lock()
	defer e.mu.Unlock()
	a := e.byExt[ext]
	if a == nil {
		return StateResult{Code: "not_found", Message: "no agent has this extension"}
	}
	return e.setAgentState(a, state, reason)
}

func (e *Engine) setAgentState(a *agent, state AgentState, reason string) StateResult {
	now := e.clock.Now()
	e.rollDay(now)
	if !a.cfg.Enabled {
		return StateResult{Code: "agent_disabled", Message: "agent is disabled"}
	}
	switch state {
	case Available, LoggedOut:
		reason = ""
	case Away:
		if reason == "" {
			reason = "other"
		}
		if !AwayReasons[reason] {
			return StateResult{Code: "invalid", Message: "reason must be one of break, lunch, prayer, meeting, training, outbound, other"}
		}
	default:
		return StateResult{Code: "invalid", Message: "state must be available, away or logged_out"}
	}
	switch a.state {
	case Reserved, OnCall:
		if state == Available {
			a.pending, a.pendingReason = "", ""
		} else {
			a.pending, a.pendingReason = state, reason
		}
		e.emitAgentPrev(a, a.state, a.contact)
		e.saveAgent(a)
		return StateResult{OK: true, State: a.state, Pending: a.pending != ""}
	}
	a.pending, a.pendingReason = "", ""
	if state == Available {
		a.phoneBusyUntil = time.Time{}
	}
	if a.state == state && a.reason == reason {
		return StateResult{OK: true, State: a.state}
	}
	e.setState(a, state, reason, nil)
	e.dispatch()
	return StateResult{OK: true, State: a.state}
}

func (e *Engine) applyPending(a *agent, c *contact) {
	st, rs := a.pending, a.pendingReason
	a.pending, a.pendingReason = "", ""
	if !a.cfg.Enabled {
		st, rs = LoggedOut, "disabled"
	}
	e.setState(a, st, rs, c)
	if a.deleted {
		delete(e.agents, a.cfg.ID)
		if e.byExt[a.cfg.Extension] == a {
			delete(e.byExt, a.cfg.Extension)
		}
		if a.cfg.UserID != "" && e.byUser[a.cfg.UserID] == a {
			delete(e.byUser, a.cfg.UserID)
		}
	}
}

// setState changes an agent's state and emits agent.state_changed. c is the
// contact that caused it (for correlation), if any.
func (e *Engine) setState(a *agent, st AgentState, reason string, c *contact) {
	now := e.clock.Now()
	prev := a.state
	a.state, a.reason, a.since = st, reason, now
	if st == Available {
		a.availableSince = now
	}
	if st != WrapUp {
		a.wrapUntil = time.Time{}
	}
	e.emitAgentPrev(a, prev, c)
	e.saveAgent(a)
	e.markAgentQueuesDirty(a)
}

func (e *Engine) markAgentQueuesDirty(a *agent) {
	for _, q := range e.queues {
		if q.cfg.Members[a.cfg.ID] {
			q.dirty = true
		}
	}
}

func (e *Engine) emitAgentPrev(a *agent, prev AgentState, c *contact) {
	if c == nil {
		c = a.contact
	}
	var contactID, queueID, corr any
	if c != nil {
		contactID, queueID, corr = c.id, c.q.cfg.ID, c.id
	}
	corrStr, _ := corr.(string)
	e.sink.Event(e.tenantID, Event{
		Type: "agent.state_changed", Subject: "agent/" + a.cfg.ID, CorrelationID: corrStr,
		Data: map[string]any{
			"agent_id": a.cfg.ID, "extension": nullStr(a.cfg.Extension), "display_name": a.cfg.DisplayName,
			"state": a.state, "previous_state": prev, "reason": nullStr(a.reason),
			"pending_state": nullStr(string(a.pending)), "since": a.since,
			"contact_id": contactID, "queue_id": queueID,
			"load": a.loads(), "capacity": a.capacities(),
		},
	})
}

// ---------------------------------------------------------------------------
// Timers
// ---------------------------------------------------------------------------

// Tick runs timers (offer timeouts, wrap-up, overflow, bullseye and sticky
// expiry, statistics). Call it about every 250 ms.
func (e *Engine) Tick() {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.clock.Now()
	e.rollDay(now)

	for _, a := range e.agents {
		if a.state == WrapUp && !a.wrapUntil.IsZero() && !now.Before(a.wrapUntil) {
			if a.pending != "" {
				e.applyPending(a, nil)
			} else {
				e.setState(a, Available, "", nil)
			}
		}
	}
	// Stable order so effects are deterministic.
	cs := make([]*contact, 0, len(e.contacts))
	for _, c := range e.contacts {
		cs = append(cs, c)
	}
	sort.Slice(cs, func(i, j int) bool { return cs[i].seq < cs[j].seq })
	for _, c := range cs {
		switch c.status {
		case StatusOffered:
			if !now.Before(c.offerDeadline) {
				e.sink.Command(e.tenantID, e.cancelOffer(c))
				if c.callback && c.cbDialing {
					e.callbackMissed(c, now, "timeout")
				} else if c.group != nil && c.digital() {
					e.digitalGroupFailed(c, now)
				} else if c.group != nil {
					e.groupFailed(c, now, "timeout")
				} else {
					e.offerFailed(c, now, "timeout", false)
				}
			}
		case StatusWaiting:
			if !c.callback {
				e.checkOverflow(c, now)
			}
		}
		if c.status == StatusWaiting || c.status == StatusOffered {
			e.checkSLA(c, now)
		}
	}
	e.dispatch()
	e.publishStats(now, false)
}

// cancelOffer is the command that withdraws c's current offer.
func (e *Engine) cancelOffer(c *contact) Command {
	if c.digital() {
		attempt := c.attempts
		if c.group != nil {
			attempt = c.groupBase
		}
		return Command{Domain: "conversation", Action: "cancel_offer", Data: CommandData{
			ConversationID: c.convID, ContactID: c.id, QueueID: c.q.cfg.ID, Attempt: attempt,
		}}
	}
	if c.callback {
		// No caller call to name: pbx-control finds the callback by contact and attempt.
		return Command{Domain: "call", Action: "cancel_bridge", Data: CommandData{
			CallID: c.cbCallID, ContactID: c.id, QueueID: c.q.cfg.ID, Attempt: c.attempts,
		}}
	}
	attempt := c.attempts
	if c.group != nil {
		attempt = c.groupBase // pbx-control drops every leg of the round
	}
	return Command{Domain: "call", Action: "cancel_bridge", Data: CommandData{
		CallID: c.callID, ContactID: c.id, QueueID: c.q.cfg.ID, Attempt: attempt,
	}}
}

func (e *Engine) checkOverflow(c *contact, now time.Time) {
	q := c.q
	waited := now.Sub(c.queueEnteredAt)
	total := now.Sub(c.enqueuedAt)
	if c.maxWait > 0 && total >= time.Duration(c.maxWait)*time.Second && !c.timeoutHandled {
		t := c.onTimeout
		if t == nil {
			t = q.cfg.Overflow
		}
		if e.overflow(c, now, t, "max_wait") {
			return
		}
		c.timeoutHandled = true
	}
	if q.cfg.MaxWaitSeconds > 0 && waited >= time.Duration(q.cfg.MaxWaitSeconds)*time.Second && !c.timeoutHandled {
		if e.overflow(c, now, q.cfg.Overflow, "max_wait") {
			return
		}
		c.timeoutHandled = true
	}
	if q.cfg.OverflowWhenNoAgents && !c.noAgentsHandled && e.loggedInMembers(q) == 0 {
		if e.overflow(c, now, q.cfg.Overflow, "no_agents") {
			return
		}
		c.noAgentsHandled = true
	}
}

// overflow moves c to target. It returns false when there is nowhere to go.
func (e *Engine) overflow(c *contact, now time.Time, t *Target, reason string) bool {
	if t == nil || c.hops >= maxHops {
		return false
	}
	from := c.q
	var to *queue
	if t.Type == "queue" {
		to = e.queues[t.Value]
		if to == nil || to.removed || !to.cfg.Enabled || to == from || !to.cfg.Channels[c.channel] {
			return false
		}
	}
	from.day.Overflowed++
	from.dirty = true
	c.hops++
	e.emit("queue.contact.overflowed", c, map[string]any{
		"contact_id": c.id, "from_queue_id": from.cfg.ID,
		"target": t, "reason": reason, "wait_seconds": secs(now.Sub(c.enqueuedAt)),
	})
	if to != nil {
		delete(from.contacts, c.id)
		if from.removed && len(from.contacts) == 0 {
			delete(e.queues, from.cfg.ID)
		}
		c.q, c.queueEnteredAt = to, now
		c.timeoutHandled, c.noAgentsHandled = false, false
		c.ringPos, c.ringID = 0, ""
		if c.maxWait > 0 {
			// The caller's own limit (from the IVR) is spent; the new queue's rules apply.
			c.maxWait, c.onTimeout = 0, nil
		}
		to.contacts[c.id] = c
		to.day.Offered++
		to.dirty = true
		e.emit("queue.contact.enqueued", c, map[string]any{
			"contact_id": c.id, "queue_id": to.cfg.ID, "queue_name": to.cfg.Name,
			"priority": c.priority, "language": nullStr(c.language), "intent": nullStr(c.intent),
			"required_skills": nonNil(c.requiredSkills), "position": e.position(c), "enqueued_at": c.enqueuedAt,
		})
		if !c.digital() {
			// The caller now hears the new queue's prompts under its recording rule.
			e.sink.Command(e.tenantID, Command{Domain: "call", Action: "queue_media", Data: CommandData{
				CallID: c.callID, ContactID: c.id, QueueID: to.cfg.ID, Attempt: c.attempts, Media: c.media(),
			}})
		}
		e.save(c)
		return true
	}
	c.attempts++
	if c.digital() {
		e.sink.Command(e.tenantID, Command{Domain: "conversation", Action: "transfer", Data: CommandData{
			ConversationID: c.convID, ContactID: c.id, QueueID: from.cfg.ID, Attempt: c.attempts, Target: t,
		}})
	} else {
		e.sink.Command(e.tenantID, Command{Domain: "call", Action: "transfer", Data: CommandData{
			CallID: c.callID, ContactID: c.id, QueueID: from.cfg.ID, Attempt: c.attempts, Target: t,
		}})
	}
	c.status = StatusEnded
	e.saveEnd(c, now, OutcomeOverflowed, t, false)
	e.removeContact(c)
	return true
}

// rollDay resets day counters at midnight UTC.
func (e *Engine) rollDay(now time.Time) {
	d := dayOf(now)
	if d == e.day {
		return
	}
	e.day = d
	for _, q := range e.queues {
		q.day = DayCounters{}
		q.dirty = true
	}
	for _, a := range e.agents {
		a.answeredToday = 0
	}
}

// ---------------------------------------------------------------------------
// Statistics and snapshots
// ---------------------------------------------------------------------------

func (e *Engine) publishStats(now time.Time, force bool) {
	ids := make([]string, 0, len(e.queues))
	for id := range e.queues {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		q := e.queues[id]
		if q.removed {
			continue
		}
		since := now.Sub(q.lastStats)
		due := force || (q.dirty && since >= time.Second) || (e.waitingIn(q) > 0 && since >= 5*time.Second)
		if !due {
			continue
		}
		q.dirty, q.lastStats = false, now
		st := e.stats(q, now)
		e.sink.Event(e.tenantID, Event{
			Type: "queue.stats_updated", Subject: "queue/" + q.cfg.ID, Data: st, CoreOnly: true,
		})
		e.targetEvents(q, st)
	}
}

func (e *Engine) stats(q *queue, now time.Time) QueueStats {
	s := QueueStats{
		QueueID: q.cfg.ID, Name: q.cfg.Name, DisplayName: q.cfg.DisplayName, Number: q.cfg.Number,
		Today: q.day, SLASeconds: q.cfg.SLASeconds, At: now,
		ServiceLevelGoalPct: q.cfg.ServiceLevelGoalPct, AbandonLimitPct: q.cfg.AbandonLimitPct, BelowTarget: []string{},
	}
	for _, c := range q.contacts {
		if c.status == StatusWaiting || c.status == StatusOffered {
			s.Waiting++
			if w := int(now.Sub(c.enqueuedAt).Seconds()); w > s.LongestWaitSeconds {
				s.LongestWaitSeconds = w
			}
		}
	}
	for id := range q.cfg.Members {
		a := e.agents[id]
		if a == nil || a.state == LoggedOut {
			continue
		}
		s.Agents.LoggedIn++
		switch a.state {
		case Available:
			s.Agents.Available++
		case Reserved:
			s.Agents.Reserved++
		case OnCall:
			s.Agents.OnCall++
		case WrapUp:
			s.Agents.WrapUp++
		case Away:
			s.Agents.Away++
		}
	}
	d := q.day
	if den := d.Answered + d.Abandoned - d.ShortAbandoned; den > 0 && q.cfg.SLASeconds > 0 {
		v := round1(100 * float64(d.AnsweredWithinSLA) / float64(den))
		s.ServiceLevelPct = &v
	}
	if den := d.Answered + d.Abandoned - d.ShortAbandoned; den > 0 {
		v := round1(100 * float64(d.Abandoned-d.ShortAbandoned) / float64(den))
		s.AbandonRatePct = &v
	}
	s.BelowTarget = belowTarget(s, d)
	if d.Answered > 0 {
		v := round1(d.WaitSecondsAnswered / float64(d.Answered))
		s.AvgWaitSeconds = &v
	}
	if d.Completed > 0 {
		v := round1(d.TalkSeconds / float64(d.Completed))
		s.AvgTalkSeconds = &v
	}
	return s
}

// Stats returns current statistics for one queue, or for every queue when
// queueID is empty. ok is false when the queue does not exist.
func (e *Engine) Stats(queueID string) ([]QueueStats, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.clock.Now()
	e.rollDay(now)
	out := []QueueStats{}
	if queueID != "" {
		q := e.queues[queueID]
		if q == nil || q.removed {
			return nil, false
		}
		return append(out, e.stats(q, now)), true
	}
	for _, q := range e.queues {
		if !q.removed {
			out = append(out, e.stats(q, now))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, true
}

// AgentView is an agent in a snapshot.
type AgentView struct {
	AgentID       string         `json:"agent_id"`
	UserID        *string        `json:"user_id"`
	Extension     string         `json:"extension"`
	DisplayName   string         `json:"display_name"`
	Enabled       bool           `json:"enabled"`
	State         AgentState     `json:"state"`
	Reason        *string        `json:"reason"`
	PendingState  *string        `json:"pending_state"`
	Since         time.Time      `json:"since"`
	ContactID     *string        `json:"contact_id"`
	ContactIDs    []string       `json:"contact_ids"` // digital contacts offered or open
	Load          map[string]int `json:"load"`
	Capacity      map[string]int `json:"capacity"`
	QueueIDs      []string       `json:"queue_ids"`
	Skills        map[string]int `json:"skills"`
	AnsweredToday int            `json:"answered_today"`
}

// ContactView is a live contact in a snapshot (includes caller data).
type ContactView struct {
	ContactID      string    `json:"contact_id"`
	QueueID        string    `json:"queue_id"`
	Channel        string    `json:"channel"`
	CallID         *string   `json:"call_id"`
	ConversationID *string   `json:"conversation_id"`
	CallerNumber   string    `json:"caller_number"`
	CallerName     string    `json:"caller_name"`
	Language       *string   `json:"language"`
	Intent         *string   `json:"intent"`
	Priority       int       `json:"priority"`
	RequiredSkills []string  `json:"required_skills"`
	Status         string    `json:"status"`
	Position       int       `json:"position"`
	AgentID        *string   `json:"agent_id"`
	RingingAgents  []string  `json:"ringing_agent_ids"` // ring_all: agents ringing now
	EnqueuedAt     time.Time `json:"enqueued_at"`
	WaitSeconds    int       `json:"wait_seconds"`
}

// Snapshot is the wallboard bootstrap.
type Snapshot struct {
	TenantID string        `json:"tenant_id"`
	At       time.Time     `json:"at"`
	Queues   []QueueStats  `json:"queues"`
	Agents   []AgentView   `json:"agents"`
	Contacts []ContactView `json:"contacts"`
}

// Snapshot returns the live view of every queue, agent and contact.
func (e *Engine) Snapshot() Snapshot {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.clock.Now()
	e.rollDay(now)
	s := Snapshot{TenantID: e.tenantID, At: now, Queues: []QueueStats{}, Agents: []AgentView{}, Contacts: []ContactView{}}
	for _, q := range e.queues {
		if !q.removed {
			s.Queues = append(s.Queues, e.stats(q, now))
		}
	}
	sort.Slice(s.Queues, func(i, j int) bool { return s.Queues[i].Name < s.Queues[j].Name })
	for _, a := range e.agents {
		s.Agents = append(s.Agents, e.agentView(a))
	}
	sort.Slice(s.Agents, func(i, j int) bool { return s.Agents[i].Extension < s.Agents[j].Extension })
	for _, c := range e.contacts {
		v := ContactView{
			ContactID: c.id, QueueID: c.q.cfg.ID, Channel: c.channel, CallID: strPtr(c.callID),
			ConversationID: strPtr(c.convID), CallerNumber: c.callerNumber,
			CallerName: c.callerName, Language: strPtr(c.language), Intent: strPtr(c.intent), Priority: c.priority,
			RequiredSkills: nonNil(c.requiredSkills), Status: c.status, Position: e.position(c),
			EnqueuedAt: c.enqueuedAt, WaitSeconds: int(now.Sub(c.enqueuedAt).Seconds()),
		}
		if c.agent != nil {
			v.AgentID = strPtr(c.agent.cfg.ID)
		}
		v.RingingAgents = []string{}
		for _, l := range c.group {
			v.RingingAgents = append(v.RingingAgents, l.a.cfg.ID)
		}
		s.Contacts = append(s.Contacts, v)
	}
	sort.Slice(s.Contacts, func(i, j int) bool { return s.Contacts[i].EnqueuedAt.Before(s.Contacts[j].EnqueuedAt) })
	return s
}

func (e *Engine) agentView(a *agent) AgentView {
	v := AgentView{
		AgentID: a.cfg.ID, UserID: strPtr(a.cfg.UserID), Extension: a.cfg.Extension, DisplayName: a.cfg.DisplayName,
		Enabled: a.cfg.Enabled, State: a.state, Reason: strPtr(a.reason), PendingState: strPtr(string(a.pending)),
		Since: a.since, QueueIDs: []string{}, Skills: a.cfg.Skills, AnsweredToday: a.answeredToday,
		ContactIDs: []string{}, Load: a.loads(), Capacity: a.capacities(),
	}
	if a.contact != nil {
		v.ContactID = strPtr(a.contact.id)
	}
	for id := range a.digital {
		v.ContactIDs = append(v.ContactIDs, id)
	}
	sort.Strings(v.ContactIDs)
	for _, q := range e.queues {
		if q.cfg.Members[a.cfg.ID] && !q.removed {
			v.QueueIDs = append(v.QueueIDs, q.cfg.ID)
		}
	}
	sort.Strings(v.QueueIDs)
	return v
}

// Agent returns one agent's view.
func (e *Engine) Agent(id string) (AgentView, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	a := e.agents[id]
	if a == nil {
		return AgentView{}, false
	}
	return e.agentView(a), true
}

// AgentIDForUser maps a web_users id to an agent id.
func (e *Engine) AgentIDForUser(userID string) (string, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	a := e.byUser[userID]
	if a == nil {
		return "", false
	}
	return a.cfg.ID, true
}

// AgentIDForExtension finds the agent on an extension.
func (e *Engine) AgentIDForExtension(ext string) (string, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	a := e.byExt[ext]
	if a == nil {
		return "", false
	}
	return a.cfg.ID, true
}

// ActiveContacts counts live contacts in a queue (to refuse deleting a busy queue).
func (e *Engine) ActiveContacts(queueID string) int {
	e.mu.Lock()
	defer e.mu.Unlock()
	if q := e.queues[queueID]; q != nil {
		return len(q.contacts)
	}
	return 0
}

// AgentBusy reports whether an agent is reserved, on a call or holds digital
// contacts.
func (e *Engine) AgentBusy(agentID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	a := e.agents[agentID]
	return a != nil && (a.state == Reserved || a.state == OnCall || len(a.digital) > 0)
}

// ---------------------------------------------------------------------------
// Restore after restart
// ---------------------------------------------------------------------------

// RestoreAgent sets an agent's state from acd_agent_status after a restart.
// Agents that were mid-contact come back as away/recovering, except those whose
// call RestoreCall brought back first.
func (e *Engine) RestoreAgent(r AgentStatusRecord) {
	e.mu.Lock()
	defer e.mu.Unlock()
	a := e.agents[r.AgentID]
	if a == nil || !a.cfg.Enabled || a.contact != nil {
		return
	}
	switch r.State {
	case Available, Away, LoggedOut:
		a.state, a.reason, a.since = r.State, r.Reason, r.Since
		if r.State == Available {
			a.availableSince = r.Since
		}
	default:
		now := e.clock.Now()
		a.state, a.reason, a.since = Away, "recovering", now
		e.emitAgentPrev(a, r.State, nil)
		e.saveAgent(a)
	}
	e.markAgentQueuesDirty(a)
}

// restored rebuilds a contact from its row, as waiting.
func (e *Engine) restored(r ContactRecord, q *queue) *contact {
	ch := r.Channel
	if ch == "" {
		ch = ChannelVoice
	}
	e.seq++
	c := &contact{
		id: r.ID, channel: ch, callID: r.CallID, convID: r.ConversationID, q: q,
		callerNumber: r.CallerNumber, callerName: r.CallerName,
		language: r.Language, intent: r.Intent, priority: r.Priority, requiredSkills: r.RequiredSkills,
		maxWait: r.MaxWaitSeconds, onTimeout: r.OnTimeout, preferredExt: r.PreferredExtension,
		preferredAgent: r.PreferredAgentID, enqueuedAt: r.EnqueuedAt, queueEnteredAt: r.QueueEnteredAt,
		status: StatusWaiting, attempts: r.Attempts, seq: e.seq, hops: r.Hops,
	}
	if r.StickyUntil != nil {
		c.stickyUntil = *r.StickyUntil
	}
	if r.Callback && !c.digital() {
		c.callback, c.cbAttempts, c.cbCause = true, r.CallbackAttempts, r.CallbackLastCause
		c.timeoutHandled, c.noAgentsHandled = true, true
		if r.CallbackRequestedAt != nil {
			c.cbRequestedAt = *r.CallbackRequestedAt
		}
		if r.CallbackNotBefore != nil {
			c.notBefore = *r.CallbackNotBefore
		}
	}
	return c
}

// RestoreContact puts a contact that was waiting (or being offered) before a
// restart back in its queue. Offers in flight are not resumed. Connected calls
// come back with RestoreCall.
func (e *Engine) RestoreContact(r ContactRecord) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	q := e.queues[r.QueueID]
	if r.ConnectedCall() || q == nil || q.removed || e.byCall[contactKey(r.Channel, r.CallID, r.ConversationID)] != nil {
		return false
	}
	c := e.restored(r, q)
	if c.callback {
		if r.Status == StatusOffered {
			// The ring (or call) may still be on: withdraw it and dial again later.
			c.cbCallID = r.CallbackCallID
			e.sink.Command(e.tenantID, e.cancelOffer(c))
			c.cbCallID = ""
		}
		e.addContact(c)
		delete(e.byCall, c.key()) // the caller's own call is over
		q.dirty = true
		e.save(c)
		return true
	}
	switch {
	case r.Status == StatusConnected && c.digital():
		// Open conversations stay with their agent.
		c.status = StatusConnected
		if r.AnsweredAt != nil {
			c.answeredAt = *r.AnsweredAt
		}
		if a := e.agents[r.AgentID]; a != nil {
			c.agent = a
			a.addDigital(c)
			e.markAgentQueuesDirty(a)
		}
	case r.Status == StatusOffered:
		// Withdraw an offer that may still be ringing or showing.
		e.sink.Command(e.tenantID, e.cancelOffer(c))
	}
	e.addContact(c)
	q.dirty = true
	e.save(c)
	return true
}

// RestoreCall brings back a call that was with an agent at the restart. st is
// that agent's stored status: when it names this call the agent is on it again,
// otherwise the agent had left it (or the row was left behind by an earlier
// restart) and only the contact comes back. The call ends as usual with
// call.ended, or through CallsChecked when it is over already. Call this for the
// newest call first, after RestoreContact and before RestoreAgent.
func (e *Engine) RestoreCall(r ContactRecord, st AgentStatusRecord) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.demo || !r.ConnectedCall() {
		return false
	}
	callID := r.CallID
	if r.Callback {
		callID = r.CallbackCallID // the caller's own call is over
	}
	q := e.queues[r.QueueID]
	if q == nil || q.removed || callID == "" || r.AnsweredAt == nil || e.byCall[callID] != nil {
		// The queue is gone, or the call is in a queue again: this part of it is over.
		now := e.clock.Now()
		r.Status, r.Outcome, r.EndedAt = StatusEnded, OutcomeCompleted, &now
		e.sink.SaveContact(e.tenantID, r)
		return false
	}
	c := e.restored(r, q)
	c.status, c.answeredAt = StatusConnected, *r.AnsweredAt
	if c.callback {
		c.cbCallID = callID
	}
	e.contacts[c.id], q.contacts[c.id], e.byCall[callID] = c, c, c
	q.dirty = true
	a := e.agents[r.AgentID]
	c.agent = a
	if a == nil || a.contact != nil || st.AgentID != r.AgentID || st.ContactID != r.ID {
		return true
	}
	a.contact = c
	a.state, a.reason, a.since = OnCall, "", st.Since
	a.pending, a.pendingReason = st.PendingState, st.PendingReason
	if !a.cfg.Enabled {
		a.pending, a.pendingReason = LoggedOut, "disabled"
	}
	if st.State != OnCall {
		// Stopped between the answer and the agent's new state.
		a.since = c.answeredAt
		e.emitAgentPrev(a, st.State, c)
		e.saveAgent(a)
	}
	e.markAgentQueuesDirty(a)
	return true
}

// RestoreDay loads a queue's counters for today (from acd_contacts).
func (e *Engine) RestoreDay(queueID string, d DayCounters) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if q := e.queues[queueID]; q != nil {
		q.day = d
		q.dirty = true
	}
}

// RestoreAnswered sets agents' answered-today counts (for fewest_answered).
func (e *Engine) RestoreAnswered(counts map[string]int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	for id, n := range counts {
		if a := e.agents[id]; a != nil {
			a.answeredToday = n
		}
	}
}

// Kick runs a routing pass (after restores).
func (e *Engine) Kick() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.dispatch()
	e.publishStats(e.clock.Now(), true)
}

// ---------------------------------------------------------------------------
// Persistence and event helpers
// ---------------------------------------------------------------------------

func (e *Engine) emit(typ string, c *contact, data map[string]any) {
	data["channel"] = c.channel
	data["call_id"] = nullStr(c.callID)
	data["conversation_id"] = nullStr(c.convID)
	e.sink.Event(e.tenantID, Event{Type: typ, Subject: "contact/" + c.id, CorrelationID: c.id, Data: data})
}

func (e *Engine) record(c *contact) ContactRecord {
	r := ContactRecord{
		ID: c.id, Channel: c.channel, QueueID: c.q.cfg.ID, CallID: c.callID, ConversationID: c.convID,
		PreferredAgentID: c.preferredAgent, CallerNumber: c.callerNumber, CallerName: c.callerName,
		Language: c.language, Intent: c.intent, Priority: c.priority, RequiredSkills: nonNil(c.requiredSkills),
		MaxWaitSeconds: c.maxWait, OnTimeout: c.onTimeout, PreferredExtension: c.preferredExt,
		Status: c.status, Attempts: c.attempts, EnqueuedAt: c.enqueuedAt, QueueEnteredAt: c.queueEnteredAt, Hops: c.hops,
	}
	if !c.stickyUntil.IsZero() {
		t := c.stickyUntil
		r.StickyUntil = &t
	}
	if c.agent != nil {
		r.AgentID = c.agent.cfg.ID
	}
	if c.callback {
		t := c.cbRequestedAt
		r.Callback, r.CallbackRequestedAt, r.CallbackAttempts = true, &t, c.cbAttempts
		r.CallbackCallID, r.CallbackLastCause = c.cbCallID, c.cbCause
		if c.notBefore.After(c.cbRequestedAt) {
			nb := c.notBefore
			r.CallbackNotBefore = &nb
		}
	}
	if !c.answeredAt.IsZero() {
		t := c.answeredAt
		r.AnsweredAt = &t
		w := c.answeredAt.Sub(c.enqueuedAt).Seconds()
		r.WaitSeconds = &w
		if c.q.cfg.SLASeconds > 0 && !c.callback {
			within := c.answeredAt.Sub(c.enqueuedAt) <= time.Duration(c.q.cfg.SLASeconds)*time.Second
			r.WithinSLA = &within
		}
	}
	return r
}

func (e *Engine) save(c *contact) { e.sink.SaveContact(e.tenantID, e.record(c)) }

func (e *Engine) saveEnd(c *contact, now time.Time, outcome string, t *Target, short bool) {
	r := e.record(c)
	r.Status, r.Outcome, r.OverflowTarget, r.ShortAbandon = StatusEnded, outcome, t, short
	r.EndedAt = &now
	if r.WaitSeconds == nil {
		w := now.Sub(c.enqueuedAt).Seconds()
		r.WaitSeconds = &w
	}
	if !c.answeredAt.IsZero() && !c.talkUnknown {
		talk := now.Sub(c.answeredAt).Seconds()
		r.TalkSeconds = &talk
	}
	e.sink.SaveContact(e.tenantID, r)
}

func (e *Engine) saveAgent(a *agent) {
	r := AgentStatusRecord{
		AgentID: a.cfg.ID, State: a.state, Reason: a.reason, PendingState: a.pending,
		PendingReason: a.pendingReason, Since: a.since,
	}
	if a.contact != nil {
		r.ContactID = a.contact.id
	}
	e.sink.SaveAgentStatus(e.tenantID, r)
}

func secs(d time.Duration) float64 { return round1(d.Seconds()) }

func round1(v float64) float64 { return math.Round(v*10) / 10 }

func nullStr(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func strPtr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func dedupe(s []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, x := range s {
		if x != "" && !seen[x] {
			seen[x] = true
			out = append(out, x)
		}
	}
	return out
}

// NewID returns a UUIDv7 (RFC 9562), time-ordered.
func NewID() string {
	var b [16]byte
	ms := uint64(time.Now().UnixMilli())
	binary.BigEndian.PutUint64(b[0:8], ms<<16)
	_, _ = rand.Read(b[6:])
	b[6] = (b[6] & 0x0f) | 0x70
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}
