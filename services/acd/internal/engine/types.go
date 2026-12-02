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
)

// ValidStrategy reports whether s is a known strategy.
func ValidStrategy(s Strategy) bool {
	return s == LongestIdle || s == FewestAnswered || s == MostSkilled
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
var AwayReasons = map[string]bool{"break": true, "lunch": true, "meeting": true, "training": true, "outbound": true, "other": true}

// Target is where a call goes when it leaves a queue: another queue (Value =
// queue id), an extension, a voicemail box, an IVR node or hangup.
type Target struct {
	Type  string `json:"type"`
	Value string `json:"value"`
}

// TargetTypes are the allowed Target.Type values. "play" plays a tenant prompt, then hangs up
// (pbx-control transfer type play, ADR 0004 section 7): the dialer's abandon message (ADR 0012).
var TargetTypes = map[string]bool{"queue": true, "extension": true, "voicemail": true, "ivr": true, "hangup": true, "play": true}

// QueueConfig is a queue as configured by a tenant admin.
type QueueConfig struct {
	ID                   string
	Name                 string // snake_case, what IVR flows use
	DisplayName          string
	Number               string // 8000-8099
	Strategy             Strategy
	DefaultPriority      int // 0-9
	SLASeconds           int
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
	Skills               map[string]int  // skill name -> min level 1-5
	Members              map[string]bool // agent ids
}

// AgentConfig is an agent as configured by a tenant admin.
type AgentConfig struct {
	ID          string
	UserID      string // web_users.id, may be empty
	Extension   string
	DisplayName string
	Enabled     bool
	Skills      map[string]int // skill name -> level 1-5
}

// Config is everything the engine needs to know about a tenant's setup.
type Config struct {
	Queues []QueueConfig
	Agents []AgentConfig
}

// EnqueueRequest is the data of zc.<tid>.queue.cmd.enqueue.
type EnqueueRequest struct {
	CallID             string   `json:"call_id"`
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
	StickySeconds      int      `json:"sticky_seconds,omitempty"`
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

// Command is a request for pbx-control: zc.<tid>.call.cmd.<Action>.
type Command struct {
	Action string // bridge, transfer, cancel_bridge
	Data   CommandData
}

// CommandData is the body of a call command.
type CommandData struct {
	CallID             string  `json:"call_id"`
	ContactID          string  `json:"contact_id"`
	QueueID            string  `json:"queue_id"`
	Attempt            int     `json:"attempt"`
	Target             *Target `json:"target,omitempty"`
	RingTimeoutSeconds int     `json:"ring_timeout_seconds,omitempty"`
	CallerIDName       string  `json:"caller_id_name,omitempty"`
}

// ContactRecord is the persisted form of a contact (acd_contacts row).
type ContactRecord struct {
	ID                 string
	QueueID            string
	CallID             string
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
	AvgWaitSeconds     *float64    `json:"avg_wait_seconds"`
	AvgTalkSeconds     *float64    `json:"avg_talk_seconds"`
	At                 time.Time   `json:"at"`
}
