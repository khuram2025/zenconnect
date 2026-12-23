// Package engine is the ACD's routing core: queues, agent states and the
// routing decision, for one tenant. It does no I/O. Every effect (events to
// publish, commands for pbx-control, rows to persist) goes to a Sink, and time
// comes from a Clock, so the whole engine runs under a fake clock in tests.
// See docs/adr/0005-acd-contract.md.
package engine

import "time"

// Strategy picks one agent among the eligible ones.
type Strategy string

const (
	LongestIdle    Strategy = "longest_idle"
	FewestAnswered Strategy = "fewest_answered"
	MostSkilled    Strategy = "most_skilled"
	// RoundRobin offers to the next member after the last one offered, in
	// member order (ADR 0005 section 12).
	RoundRobin Strategy = "round_robin"
	// Hunt always offers to the first free member in member order.
	Hunt Strategy = "hunt"
	// RingAll rings every free member at once; the first to answer gets the
	// call and the other legs are dropped. Voice only: a digital contact in a
	// ring_all queue is routed as longest_idle.
	RingAll Strategy = "ring_all"
)

// Strategies lists every strategy.
var Strategies = []Strategy{LongestIdle, FewestAnswered, MostSkilled, RoundRobin, Hunt, RingAll}

// ValidStrategy reports whether s is a known strategy.
func ValidStrategy(s Strategy) bool {
	for _, x := range Strategies {
		if s == x {
			return true
		}
	}
	return false
}

// Queue recording modes (acd_queues.recording).
const (
	RecordingPolicy = "policy"  // the recording policy (services/recordings) decides
	RecordingOff    = "off"     // calls from this queue are never recorded
	RecordingOptOut = "opt_out" // recorded by policy unless the caller presses the opt-out key
)

// ValidRecording reports whether m is a known recording mode.
func ValidRecording(m string) bool {
	return m == RecordingPolicy || m == RecordingOff || m == RecordingOptOut
}

// QueueMedia tells pbx-control what a waiting caller hears and whether the
// call may be recorded (enqueue reply and call.cmd.queue_media).
type QueueMedia struct {
	IntroPrompt            string `json:"intro_prompt,omitempty"`
	ComfortPrompt          string `json:"comfort_prompt,omitempty"`
	ComfortIntervalSeconds int    `json:"comfort_interval_seconds,omitempty"`
	// ComfortPrompts are further recordings, played in turn after ComfortPrompt.
	ComfortPrompts []string  `json:"comfort_prompts,omitempty"`
	Announce       *Announce `json:"announce,omitempty"`
	Languages      []string  `json:"languages,omitempty"` // prompt languages to try, in order
	Recording      string    `json:"recording"`
	OptOutDigit    string    `json:"opt_out_digit,omitempty"`
	// Callback key and confirmation prompt, set when the queue offers callbacks.
	CallbackDigit  string `json:"callback_digit,omitempty"`
	CallbackPrompt string `json:"callback_prompt,omitempty"`
}

// Announce is what pbx-control tells a waiting caller with the built-in
// phrases. The numbers come from queue.cmd.position at the time it speaks.
type Announce struct {
	Position        bool   `json:"position"`
	Wait            bool   `json:"wait"`
	HoldMessage     bool   `json:"hold_message"`
	IntervalSeconds int    `json:"interval_seconds"` // 0 = once, on entry
	Languages       string `json:"languages"`        // caller or both
}

// AgentState is one of the ADR 0005 agent states.
type AgentState string

const (
	LoggedOut AgentState = "logged_out"
	Available AgentState = "available"
	Reserved  AgentState = "reserved"
	OnCall    AgentState = "on_call"
	WrapUp    AgentState = "wrap_up"
	Away      AgentState = "away"
)

// Away reasons a person may set. The engine also sets no_answer,
// unregistered and recovering.
// "outbound" keeps an agent who is working a preview or manual outbound
// record away from inbound offers.
var AwayReasons = map[string]bool{"break": true, "lunch": true, "prayer": true, "meeting": true, "training": true, "outbound": true, "other": true}

// Channels a contact can arrive on (ADR 0005 section 11).
const (
	ChannelVoice    = "voice"
	ChannelChat     = "chat"
	ChannelWhatsApp = "whatsapp"
	ChannelEmail    = "email"
	// Added by migration 029 (services/channels adapters).
	ChannelMessenger = "messenger"
	ChannelInstagram = "instagram"
	ChannelTelegram  = "telegram"
	ChannelSMS       = "sms"
)

// Channels lists every channel, in display order.
var Channels = []string{ChannelVoice, ChannelChat, ChannelWhatsApp, ChannelEmail,
	ChannelMessenger, ChannelInstagram, ChannelTelegram, ChannelSMS}

// ValidChannel reports whether ch is a known channel.
func ValidChannel(ch string) bool {
	for _, c := range Channels {
		if c == ch {
			return true
		}
	}
	return false
}

// DefaultCapacity is an agent's capacity per channel unless configured.
func DefaultCapacity() map[string]int {
	return map[string]int{ChannelVoice: 1, ChannelChat: 3, ChannelWhatsApp: 3, ChannelEmail: 2,
		ChannelMessenger: 3, ChannelInstagram: 3, ChannelTelegram: 3, ChannelSMS: 3}
}

// Target is where a call goes when it leaves a queue: another queue (Value =
// queue id), an extension, a voicemail box, an IVR node, a prompt to play
// before hanging up (Value = prompt id) or hangup.
type Target struct {
	Type  string `json:"type"`
	Value string `json:"value"`
}

// TargetTypes are the allowed Target.Type values.
var TargetTypes = map[string]bool{"queue": true, "extension": true, "voicemail": true, "ivr": true, "play": true, "hangup": true}

// QueueConfig is a queue as configured by a tenant admin.
type QueueConfig struct {
	ID              string
	Name            string // snake_case, what IVR flows use
	DisplayName     string
	Number          string // 8000-8099
	Strategy        Strategy
	DefaultPriority int // 0-9
	SLASeconds      int // 0 = no service level (within_sla null)
	// Targets (build plan P1-10, migration 073). ServiceLevelGoalPct is the share (%) to answer within
	// SLASeconds; AbandonLimitPct the most callers (%) who may hang up waiting. nil = no target set.
	ServiceLevelGoalPct  *float64
	AbandonLimitPct      *float64
	ShortAbandonSeconds  int
	RingTimeoutSeconds   int
	WrapUpSeconds        int
	MaxWaitSeconds       int // 0 = no limit
	MaxWaiting           int // 0 = no limit
	BullseyeStepSeconds  int // 0 = off
	NoAnswerAway         bool
	OverflowWhenNoAgents bool
	Overflow             *Target
	Enabled              bool
	Channels             map[string]bool // allowed channels; empty = voice only
	AutoAnswer           bool            // voice bridges auto-answer; digital offers are assigned without a click
	Skills               map[string]int  // skill name -> min level 1-5
	Members              map[string]bool // agent ids
	// MemberOrder is the member order for round_robin, hunt and ring_all;
	// members missing from it come last, by id.
	MemberOrder            []string
	IntroPrompt            string // recording name, played once on entry
	ComfortPrompt          string // recording name, played every ComfortIntervalSeconds
	ComfortIntervalSeconds int
	ComfortPrompts         []string // further comfort recordings, played in turn
	// Announcements with the built-in phrases (ADR 0005 section 15).
	AnnouncePosition        bool
	AnnounceWait            bool
	AnnounceHoldMessage     bool
	AnnounceIntervalSeconds int
	AnnounceLanguages       string // caller or both
	PromptLanguage          string // fallback prompt language (default en)
	Recording               string // policy (default), off, opt_out
	OptOutDigit             string // key for opt_out (default 3)
	// Supervisors and notifications (ADR 0005 section 13).
	SupervisorExtensions []string
	NotifyEmails         []string
	NotifySupervisors    bool   // also e-mail the users linked to SupervisorExtensions
	NotifyLostCalls      bool   // a waiting caller hung up (not a short abandon)
	NotifySLABreach      bool   // a contact waited longer than SLASeconds (SLA on only)
	NotifyCallbacks      string // off, failed, all
	NotifyVoicemail      string // off, notify, attach, attach_delete (pbx-control, from the provisioner file)
	// Callbacks: the caller presses CallbackDigit while waiting, hangs up and keeps its place.
	CallbackEnabled      bool
	CallbackDigit        string
	CallbackPrompt       string
	CallbackMaxAttempts  int
	CallbackRetrySeconds int
	// ChatAssignment: acd (one agent at a time) or first_responder (every eligible agent at once,
	// the first to accept gets it) for digital contacts.
	ChatAssignment string
	// Predictive routing (ADR 0005 section 14), off unless a company switches it on.
	PredictiveMode       string // off, shadow, on
	PredictiveGoal       string // resolution, satisfaction
	PredictiveControlPct int    // mode on: share (%) of callers who still get normal routing, to compare
}

// Chat assignment modes.
const (
	ChatAssignACD            = "acd"
	ChatAssignFirstResponder = "first_responder"
)

// Notification kinds (zc.<tid>.queue.notification and call.cmd.queue_notify).
const (
	NotifyLostCall          = "lost_call"
	NotifySLABreach         = "sla_breach"
	NotifyCallbackCompleted = "callback_completed"
	NotifyCallbackFailed    = "callback_failed"
)

// Notification is the data of call.cmd.queue_notify: what pbx-control e-mails. It is a command
// (never stored in a stream), so it may carry the caller's number.
type Notification struct {
	Kind                 string    `json:"kind"`
	QueueName            string    `json:"queue_name"`
	QueueDisplayName     string    `json:"queue_display_name"`
	QueueNumber          string    `json:"queue_number,omitempty"`
	Channel              string    `json:"channel"`
	CallerNumber         string    `json:"caller_number,omitempty"`
	CallerName           string    `json:"caller_name,omitempty"`
	WaitSeconds          float64   `json:"wait_seconds"`
	SLASeconds           int       `json:"sla_seconds,omitempty"`
	AgentExtension       string    `json:"agent_extension,omitempty"`
	Attempts             int       `json:"attempts,omitempty"`
	Cause                string    `json:"cause,omitempty"`
	At                   time.Time `json:"at"`
	Emails               []string  `json:"emails"`
	SupervisorExtensions []string  `json:"supervisor_extensions"`
}

// DigitalOffer is one agent of a first_responder offer.
type DigitalOffer struct {
	AgentID string `json:"agent_id"`
	UserID  string `json:"user_id,omitempty"`
	Attempt int    `json:"attempt"`
}

// Callback results (zc.<tid>.call.callback_result outcome).
const (
	CallbackAgentAnswered    = "agent_answered"    // the agent picked up; the caller's number is ringing
	CallbackCustomerAnswered = "customer_answered" // connected: the callback is done
	CallbackCustomerMissed   = "customer_no_answer"
	CallbackCustomerBusy     = "customer_busy"
	CallbackAgentMissed      = "agent_no_answer" // the agent did not pick up (cause says why)
	CallbackFailed           = "failed"          // could not dial (no route, error)
)

// CallbackRequestResult is the reply to queue.cmd.callback.
type CallbackRequestResult struct {
	OK        bool   `json:"ok"`
	ContactID string `json:"contact_id,omitempty"`
	Prompt    string `json:"prompt,omitempty"`
	Code      string `json:"code,omitempty"`
	Message   string `json:"message,omitempty"`
}

// AgentConfig is an agent as configured by a tenant admin.
type AgentConfig struct {
	ID          string
	UserID      string // web_users.id, may be empty
	Extension   string
	DisplayName string
	Enabled     bool
	Skills      map[string]int // skill name -> level 1-5
	Capacity    map[string]int // channel -> parallel contacts; missing = DefaultCapacity
}

// Config is everything the engine needs to know about a tenant's setup.
type Config struct {
	Queues []QueueConfig
	Agents []AgentConfig
	Demo   bool // a made-up company (tenants.demo): pbx-control does not know its calls
}

// EnqueueRequest is the data of zc.<tid>.queue.cmd.enqueue.
type EnqueueRequest struct {
	Channel            string   `json:"channel,omitempty"` // default voice
	CallID             string   `json:"call_id,omitempty"`
	ConversationID     string   `json:"conversation_id,omitempty"` // instead of call_id for digital channels
	QueueID            string   `json:"queue_id,omitempty"`
	QueueName          string   `json:"queue_name,omitempty"`
	QueueNumber        string   `json:"queue_number,omitempty"`
	CallerNumber       string   `json:"caller_number,omitempty"`
	CallerName         string   `json:"caller_name,omitempty"`
	Priority           *int     `json:"priority,omitempty"`
	RequiredSkills     []string `json:"required_skills,omitempty"`
	Language           string   `json:"language,omitempty"`
	Intent             string   `json:"intent,omitempty"`
	MaxWaitSeconds     int      `json:"max_wait_seconds,omitempty"`
	OnTimeout          *Target  `json:"on_timeout,omitempty"`
	PreferredExtension string   `json:"preferred_extension,omitempty"`
	PreferredAgentID   string   `json:"preferred_agent_id,omitempty"`
	StickySeconds      int      `json:"sticky_seconds,omitempty"`
	// ReplacesContactID completes that (connected) contact in the same step,
	// for a conversation an agent transferred back to a queue.
	ReplacesContactID string `json:"replaces_contact_id,omitempty"`
}

// EnqueueResult is the reply to an enqueue.
type EnqueueResult struct {
	OK        bool    `json:"ok"`
	ContactID string  `json:"contact_id,omitempty"`
	QueueID   string  `json:"queue_id,omitempty"`
	Position  int     `json:"position,omitempty"`
	Code      string  `json:"code,omitempty"`
	Message   string  `json:"message,omitempty"`
	Fallback  *Target `json:"fallback,omitempty"`
	// Media is set for voice contacts: prompts and recording rules for pbx-control.
	Media *QueueMedia `json:"media,omitempty"`
}

// StateResult is the reply to an agent state change.
type StateResult struct {
	OK      bool       `json:"ok"`
	State   AgentState `json:"state,omitempty"`
	Pending bool       `json:"pending"`
	Code    string     `json:"code,omitempty"`
	Message string     `json:"message,omitempty"`
}

// Contact statuses.
const (
	StatusWaiting   = "waiting"
	StatusOffered   = "offered"
	StatusConnected = "connected"
	StatusEnded     = "ended"
)

// Contact outcomes (acd_contacts.outcome).
const (
	OutcomeCompleted  = "completed"
	OutcomeAbandoned  = "abandoned"
	OutcomeOverflowed = "overflowed"
)

// Event is a fact to publish as zc.<tid>.<Type>.
type Event struct {
	Type          string // e.g. "queue.contact.enqueued"
	Subject       string // CloudEvents subject, e.g. "contact/<id>"
	CorrelationID string
	Data          any
	CoreOnly      bool // not stored in JetStream (stats snapshots)
}

// Command is a request for pbx-control (zc.<tid>.call.cmd.<Action>: bridge,
// cancel_bridge, transfer, queue_media) or for the channels service
// (zc.<tid>.conversation.cmd.<Action>: offer, cancel_offer, transfer).
type Command struct {
	Domain string // "call" or "conversation"
	Action string
	Data   CommandData
}

// Key identifies the call or conversation a command is about.
func (c Command) Key() string {
	if c.Data.ConversationID != "" {
		return c.Data.ConversationID
	}
	return c.Data.CallID
}

// CommandData is the body of a call or conversation command.
type CommandData struct {
	CallID              string  `json:"call_id,omitempty"`
	ConversationID      string  `json:"conversation_id,omitempty"`
	AgentID             string  `json:"agent_id,omitempty"`
	UserID              string  `json:"user_id,omitempty"`
	OfferTimeoutSeconds int     `json:"offer_timeout_seconds,omitempty"`
	AutoAccept          bool    `json:"auto_accept,omitempty"`
	AutoAnswer          bool    `json:"auto_answer,omitempty"`
	ContactID           string  `json:"contact_id"`
	QueueID             string  `json:"queue_id"`
	Attempt             int     `json:"attempt"`
	Target              *Target `json:"target,omitempty"`
	// Targets are the agents a ring_all bridge rings at once, each with its
	// own attempt; Target is then the first of them and Attempt the first
	// attempt (ADR 0005 section 12).
	Targets            []BridgeTarget `json:"targets,omitempty"`
	RingTimeoutSeconds int            `json:"ring_timeout_seconds,omitempty"`
	CallerIDName       string         `json:"caller_id_name,omitempty"`
	Media              *QueueMedia    `json:"media,omitempty"` // queue_media
	// Number is the caller's number a callback dials after the agent answers (call.cmd.callback).
	Number string `json:"number,omitempty"`
	// Offers are the agents of a first_responder conversation offer, each with its own attempt;
	// AgentID, UserID and Attempt are then the first of them.
	Offers []DigitalOffer `json:"offers,omitempty"`
	// Notify is the body of call.cmd.queue_notify.
	Notify *Notification `json:"notification,omitempty"`
}

// BridgeTarget is one agent leg of a ring_all bridge.
type BridgeTarget struct {
	Type    string `json:"type"`
	Value   string `json:"value"`
	Attempt int    `json:"attempt"`
}

// ContactRecord is the persisted form of a contact (acd_contacts row).
type ContactRecord struct {
	ID                 string
	Channel            string // voice when empty
	PreferredAgentID   string
	QueueID            string
	CallID             string
	ConversationID     string
	CallerNumber       string
	CallerName         string
	Language           string
	Intent             string
	Priority           int
	RequiredSkills     []string
	MaxWaitSeconds     int
	OnTimeout          *Target
	PreferredExtension string
	StickyUntil        *time.Time
	Status             string
	Outcome            string
	AgentID            string
	Attempts           int
	EnqueuedAt         time.Time
	QueueEnteredAt     time.Time
	AnsweredAt         *time.Time
	EndedAt            *time.Time
	WaitSeconds        *float64
	TalkSeconds        *float64
	WithinSLA          *bool
	ShortAbandon       bool
	OverflowTarget     *Target
	Hops               int
	// Callbacks (052).
	Callback            bool
	CallbackRequestedAt *time.Time
	CallbackAttempts    int
	CallbackNotBefore   *time.Time
	CallbackCallID      string
	CallbackLastCause   string
}

// ConnectedCall reports whether the row is a call that is with an agent.
func (r ContactRecord) ConnectedCall() bool {
	return r.Status == StatusConnected && (r.Channel == "" || r.Channel == ChannelVoice)
}

// AgentStatusRecord is the persisted current state of an agent.
type AgentStatusRecord struct {
	AgentID       string
	State         AgentState
	Reason        string
	PendingState  AgentState
	PendingReason string
	Since         time.Time
	ContactID     string
}

// Sink receives the engine's effects. Implementations must not call back
// into the engine synchronously (the engine holds its lock).
type Sink interface {
	Event(tenantID string, e Event)
	Command(tenantID string, c Command)
	SaveContact(tenantID string, r ContactRecord)
	SaveAgentStatus(tenantID string, r AgentStatusRecord)
}

// Clock gives the current time.
type Clock interface{ Now() time.Time }

// SystemClock is the wall clock.
type SystemClock struct{}

func (SystemClock) Now() time.Time { return time.Now().UTC() }

// DayCounters are a queue's counters for the current day.
type DayCounters struct {
	Offered           int `json:"offered"`
	Answered          int `json:"answered"`
	Abandoned         int `json:"abandoned"`
	ShortAbandoned    int `json:"short_abandoned"`
	Overflowed        int `json:"overflowed"`
	AnsweredWithinSLA int `json:"answered_within_sla"`
	Completed         int `json:"-"`
	// sums for averages
	WaitSecondsAnswered float64 `json:"-"`
	TalkSeconds         float64 `json:"-"`
}

// AgentCounts counts a queue's members by state.
type AgentCounts struct {
	LoggedIn  int `json:"logged_in"`
	Available int `json:"available"`
	Reserved  int `json:"reserved"`
	OnCall    int `json:"on_call"`
	WrapUp    int `json:"wrap_up"`
	Away      int `json:"away"`
}

// QueueStats is the data of zc.queue.stats_updated.
type QueueStats struct {
	QueueID            string      `json:"queue_id"`
	Name               string      `json:"name"`
	DisplayName        string      `json:"display_name"`
	Number             string      `json:"number"`
	Waiting            int         `json:"waiting"`
	LongestWaitSeconds int         `json:"longest_wait_seconds"`
	Agents             AgentCounts `json:"agents"`
	Today              DayCounters `json:"today"`
	SLASeconds         int         `json:"sla_seconds"`
	ServiceLevelPct    *float64    `json:"service_level_pct"`
	// Targets (P1-10): the queue's own goals (null = none set), today's abandon rate and which
	// targets the queue misses now ("service_level", "abandon"); judged once TargetMinContacts
	// contacts counted today.
	ServiceLevelGoalPct *float64  `json:"service_level_goal_pct"`
	AbandonLimitPct     *float64  `json:"abandon_limit_pct"`
	AbandonRatePct      *float64  `json:"abandon_rate_pct"`
	BelowTarget         []string  `json:"below_target"`
	AvgWaitSeconds      *float64  `json:"avg_wait_seconds"`
	AvgTalkSeconds      *float64  `json:"avg_talk_seconds"`
	At                  time.Time `json:"at"`
}
