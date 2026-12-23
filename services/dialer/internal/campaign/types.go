// Package campaign runs outbound campaigns for one tenant: it picks records,
// checks them against the compliance rules, asks the pacer how many to dial,
// sends dial commands to pbx-control and turns call and queue events into
// attempt outcomes, retries, callbacks and dispositions.
package campaign

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/compliance"
	"github.com/khuram2025/zenconnect/services/dialer/internal/pacing"
)

// Campaign statuses.
const (
	StatusDraft     = "draft"
	StatusRunning   = "running"
	StatusPaused    = "paused"
	StatusCompleted = "completed"
	StatusArchived  = "archived"
)

// Record statuses.
const (
	RecPending   = "pending"   // waiting for next_attempt_at
	RecDialing   = "dialing"   // claimed by the engine (a dial or preview is open)
	RecDone      = "done"      // finished (final disposition, attempts used up, invalid number)
	RecBlocked   = "blocked"   // compliance says never (DNC, no consent, unknown country)
	RecCancelled = "cancelled" // removed by an administrator
)

// Attempt outcomes.
const (
	OutConnected     = "connected"      // reached an agent (see Abandoned for the 2 s rule)
	OutAbandoned     = "abandoned"      // live answer that never reached an agent
	OutNoAnswer      = "no_answer"      // rang out
	OutBusy          = "busy"           // busy or congestion at the far end
	OutMachine       = "machine"        // AMD found an answering machine
	OutInvalidNumber = "invalid_number" // the network says the number does not exist
	OutFailed        = "failed"         // anything else on the network side
	OutNoRoute       = "no_route"       // pbx-control has no route (no trunk yet)
	OutLost          = "lost"           // no events arrived in time
	OutSkipped       = "skipped"        // preview: agent skipped the record
	OutBlocked       = "blocked"        // compliance refused (only final refusals are logged)
	OutPreviewEnded  = "preview_ended"  // preview call finished; the disposition says what happened
)

// RetryRule says when to call a record again after an outcome.
type RetryRule struct {
	AfterMinutes int `json:"after_minutes"`
	Max          int `json:"max"` // retries allowed for this outcome (0 = none)
}

// Disposition is a code an agent sets after a call.
type Disposition struct {
	Code     string `json:"code"`
	Label    string `json:"label"`
	Final    bool   `json:"final"`              // record is finished
	Success  bool   `json:"success"`            // counts as a success in reports
	Callback bool   `json:"callback"`           // needs callback_at
	DNC      bool   `json:"dnc"`                // add the number to the tenant's internal DNC list
	RetryAs  string `json:"retry_as,omitempty"` // apply this outcome's retry rule (no_answer, busy, machine...)
}

// AMD configures answering-machine detection.
type AMD struct {
	Enabled       bool   `json:"enabled"`
	MachineAction string `json:"machine_action"` // hangup | play
	Prompt        string `json:"prompt,omitempty"`
}

// PacingSettings are a campaign's pacing knobs.
type PacingSettings struct {
	LinesPerAgent    float64 `json:"lines_per_agent,omitempty"`    // power mode
	MaxLines         int     `json:"max_lines,omitempty"`          // dials in flight (0 = 10 per agent)
	TargetAbandonPct float64 `json:"target_abandon_pct,omitempty"` // default 75% of the limit
	WrapSeconds      float64 `json:"wrap_seconds,omitempty"`       // estimate of wrap-up time
}

// AISettings configure an ai_agent campaign (build plan P4-08).
type AISettings struct {
	// MaxConcurrent is how many calls the campaign may have with the AI agent at once
	// (dials in flight count against it). Default 5.
	MaxConcurrent int `json:"max_concurrent,omitempty"`
	// Language the AI agent starts in ("" = the agent's default).
	Language string `json:"language,omitempty"`
	// Brief is the campaign's instructions for the AI agent on top of its own ("remind about the renewal").
	Brief string `json:"brief,omitempty"`
	// Opening replaces the agent's greeting on these calls, per language ("en", "ar").
	Opening map[string]string `json:"opening,omitempty"`
	// Disclose makes the agent say it is an automated AI call first, also where the pack does not require it.
	Disclose bool `json:"disclose"`
	// SuccessOutcomes are the AI agent's call outcomes that count as a conversion (default below).
	SuccessOutcomes []string `json:"success_outcomes,omitempty"`
}

// DefaultSuccessOutcomes count as a conversion when the AI agent ends a call with them.
var DefaultSuccessOutcomes = []string{"resolved", "promised", "paid", "renewed", "booked", "accepted", "success"}

// BestTimeSettings turn on best-time dialling (build plan P4-11, ADR 0012 section 11).
type BestTimeSettings struct {
	Enabled bool `json:"enabled"`
	// HoldoutPct of records (by record id) keep the default order, so connect rates with and
	// without best time can be compared. 0-50, default 20.
	HoldoutPct int `json:"holdout_pct"`
	// MaxDelayHours: a record is held back for its best hour only if that hour comes within this
	// time. 1-72, default 24.
	MaxDelayHours int `json:"max_delay_hours,omitempty"`
}

// Campaign is a campaign's configuration.
type Campaign struct {
	ID                 string                  `json:"id"`
	TenantID           string                  `json:"tenant_id"`
	Name               string                  `json:"name"`
	Description        string                  `json:"description,omitempty"`
	Mode               string                  `json:"mode"`
	Status             string                  `json:"status"`
	StatusReason       string                  `json:"status_reason,omitempty"`
	QueueID            string                  `json:"queue_id"`
	QueueNumber        string                  `json:"queue_number"`
	CallerIDNumber     string                  `json:"caller_id_number"`
	CallerIDName       string                  `json:"caller_id_name,omitempty"`
	DefaultCountry     string                  `json:"default_country"`
	Priority           int                     `json:"priority"`
	RingTimeoutSeconds int                     `json:"ring_timeout_seconds"`
	AbandonPrompt      string                  `json:"abandon_prompt,omitempty"`
	AMD                AMD                     `json:"amd"`
	AIVoice            bool                    `json:"ai_voice"`
	Pacing             PacingSettings          `json:"pacing"`
	Restrictions       compliance.Restrictions `json:"restrictions"`
	MaxAttempts        int                     `json:"max_attempts"`
	Retry              map[string]RetryRule    `json:"retry"`
	Dispositions       []Disposition           `json:"dispositions"`
	DNCLists           []string                `json:"dnc_lists"`
	PreviewSeconds     int                     `json:"preview_seconds"`
	PreviewAutoDial    bool                    `json:"preview_auto_dial"`
	AIAgentID          string                  `json:"ai_agent_id,omitempty"`
	AI                 AISettings              `json:"ai"`
	BestTime           BestTimeSettings        `json:"best_time"`
	// ResultsToCRM writes the outcome and summary of every completed attempt to the
	// company's CRM through the action framework (build plan P4-14).
	ResultsToCRM bool `json:"results_to_crm"`
	// StartAt holds a running campaign until this time ("Scheduled 16:00").
	StartAt *time.Time `json:"start_at,omitempty"`
	// Source names where the numbers came from, for people ("Salesforce", "CSV file").
	Source    string    `json:"source,omitempty"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

var (
	nameRe   = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)
	codeRe   = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)
	queueRe  = regexp.MustCompile(`^80[0-9]{2}$`)
	promptRe = regexp.MustCompile(`^[A-Za-z0-9_./-]{1,120}$`)
	numRe    = regexp.MustCompile(`^\+[1-9][0-9]{6,14}$`)
	listRe   = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)
	agentRe  = regexp.MustCompile(`^[a-z][a-z0-9_-]{1,39}$`)
	langRe   = regexp.MustCompile(`^[a-z]{2}$`)
)

// Outcomes that a retry rule can name.
var RetryOutcomes = []string{OutNoAnswer, OutBusy, OutMachine, OutAbandoned, OutFailed, OutNoRoute, OutLost}

// DefaultRetry is applied for outcomes the campaign does not configure.
func DefaultRetry() map[string]RetryRule {
	return map[string]RetryRule{
		OutNoAnswer:  {AfterMinutes: 120, Max: 3},
		OutBusy:      {AfterMinutes: 15, Max: 3},
		OutMachine:   {AfterMinutes: 240, Max: 2},
		OutAbandoned: {AfterMinutes: 60, Max: 2},
		OutFailed:    {AfterMinutes: 30, Max: 2},
		OutNoRoute:   {AfterMinutes: 30, Max: 2},
		OutLost:      {AfterMinutes: 30, Max: 2},
	}
}

// DefaultDispositions is used when a campaign defines none.
func DefaultDispositions() []Disposition {
	return []Disposition{
		{Code: "success", Label: "Success", Final: true, Success: true},
		{Code: "not_interested", Label: "Not interested", Final: true},
		{Code: "callback", Label: "Call back", Callback: true},
		{Code: "do_not_call", Label: "Do not call", Final: true, DNC: true},
		{Code: "wrong_number", Label: "Wrong number", Final: true},
		{Code: "no_answer", Label: "No answer", RetryAs: OutNoAnswer},
		{Code: "busy", Label: "Busy", RetryAs: OutBusy},
		{Code: "answering_machine", Label: "Answering machine", RetryAs: OutMachine},
	}
}

// ApplyDefaults fills unset fields.
func (c *Campaign) ApplyDefaults() {
	if c.Mode == "" {
		c.Mode = compliance.ModeProgressive
	}
	if c.Status == "" {
		c.Status = StatusDraft
	}
	if c.RingTimeoutSeconds == 0 {
		c.RingTimeoutSeconds = 25
	}
	if c.MaxAttempts == 0 {
		c.MaxAttempts = 5
	}
	if c.Retry == nil {
		c.Retry = map[string]RetryRule{}
	}
	for k, v := range DefaultRetry() {
		if _, ok := c.Retry[k]; !ok {
			c.Retry[k] = v
		}
	}
	if len(c.Dispositions) == 0 {
		c.Dispositions = DefaultDispositions()
	}
	if c.AMD.MachineAction == "" {
		c.AMD.MachineAction = "hangup"
	}
	if c.PreviewSeconds == 0 {
		c.PreviewSeconds = 120
	}
	if c.DNCLists == nil {
		c.DNCLists = []string{}
	}
	if c.Mode == compliance.ModeAIAgent {
		c.AIVoice = true
		if c.AI.MaxConcurrent == 0 {
			c.AI.MaxConcurrent = 5
		}
		if len(c.AI.SuccessOutcomes) == 0 {
			c.AI.SuccessOutcomes = append([]string(nil), DefaultSuccessOutcomes...)
		}
	}
	if c.BestTime.MaxDelayHours == 0 {
		c.BestTime.MaxDelayHours = 24
	}
	c.DefaultCountry = strings.ToUpper(c.DefaultCountry)
}

// FieldError is one invalid field.
type FieldError struct {
	Field   string `json:"field"`
	Message string `json:"message"`
}

// ValidationError lists invalid fields.
type ValidationError []FieldError

func (v ValidationError) Error() string {
	parts := make([]string, len(v))
	for i, e := range v {
		parts[i] = e.Field + ": " + e.Message
	}
	return "invalid campaign: " + strings.Join(parts, "; ")
}

// Validate checks a campaign after ApplyDefaults.
func (c *Campaign) Validate() error {
	var errs ValidationError
	add := func(f, m string) { errs = append(errs, FieldError{f, m}) }
	if !nameRe.MatchString(c.Name) {
		add("name", "lower-case letters, digits and _ (1-40), starting with a letter")
	}
	if len(c.Description) > 500 {
		add("description", "at most 500 characters")
	}
	switch c.Mode {
	case compliance.ModePreview, compliance.ModeProgressive, compliance.ModePredictive, compliance.ModePower, compliance.ModeAIAgent:
	default:
		add("mode", "preview, progressive, predictive, power or ai_agent")
	}
	if c.Mode == compliance.ModeAIAgent {
		if !agentRe.MatchString(c.AIAgentID) {
			add("ai_agent_id", "the AI agent that takes the answered calls is required (its id, e.g. rayan)")
		}
		if (c.QueueID != "" || c.QueueNumber != "") && (c.QueueID == "" || !queueRe.MatchString(c.QueueNumber)) {
			add("queue", "leave the queue empty, or give queue_id and queue_number (80xx) together")
		}
		if c.AI.MaxConcurrent < 1 || c.AI.MaxConcurrent > 200 {
			add("ai.max_concurrent", "1-200")
		}
		if c.AI.Language != "" && !langRe.MatchString(c.AI.Language) {
			add("ai.language", "two-letter language code, e.g. en or ar")
		}
		if len(c.AI.Brief) > 2000 {
			add("ai.brief", "at most 2000 characters")
		}
		for k, v := range c.AI.Opening {
			if !langRe.MatchString(k) || len(v) > 300 {
				add("ai.opening."+k, "language code with at most 300 characters")
			}
		}
		for _, o := range c.AI.SuccessOutcomes {
			if !codeRe.MatchString(o) {
				add("ai.success_outcomes", "snake_case outcome names")
				break
			}
		}
	} else {
		if c.AIAgentID != "" {
			add("ai_agent_id", "only an ai_agent campaign names an AI agent")
		}
		if c.QueueID == "" || !queueRe.MatchString(c.QueueNumber) {
			add("queue", "queue_id and queue_number (80xx) of the ACD queue whose members work this campaign are required")
		}
	}
	if c.BestTime.HoldoutPct < 0 || c.BestTime.HoldoutPct > 50 {
		add("best_time.holdout_pct", "0-50")
	}
	if c.BestTime.MaxDelayHours < 1 || c.BestTime.MaxDelayHours > 72 {
		add("best_time.max_delay_hours", "1-72")
	}
	if len(c.Source) > 60 {
		add("source", "at most 60 characters")
	}
	if c.CallerIDNumber != "" && !numRe.MatchString(c.CallerIDNumber) {
		add("caller_id_number", "E.164, e.g. +97143000000")
	}
	if len(c.CallerIDName) > 40 {
		add("caller_id_name", "at most 40 characters")
	}
	if c.DefaultCountry == "" {
		add("default_country", "ISO country used for numbers without a country code and as the pack fallback")
	}
	if c.Priority < 0 || c.Priority > 9 {
		add("priority", "0-9")
	}
	if c.RingTimeoutSeconds < 5 || c.RingTimeoutSeconds > 120 {
		add("ring_timeout_seconds", "5-120")
	}
	if c.AbandonPrompt != "" && !promptRe.MatchString(c.AbandonPrompt) {
		add("abandon_prompt", "prompt id: letters, digits, _ . / -")
	}
	if c.AMD.MachineAction != "hangup" && c.AMD.MachineAction != "play" {
		add("amd.machine_action", "hangup or play")
	}
	if c.AMD.MachineAction == "play" && !promptRe.MatchString(c.AMD.Prompt) {
		add("amd.prompt", "required when machine_action is play")
	}
	if c.Mode == compliance.ModePower && c.Pacing.LinesPerAgent != 0 && (c.Pacing.LinesPerAgent < 1 || c.Pacing.LinesPerAgent > 5) {
		add("pacing.lines_per_agent", "1-5")
	}
	if c.Pacing.MaxLines < 0 || c.Pacing.MaxLines > 2000 {
		add("pacing.max_lines", "0-2000")
	}
	if c.Pacing.TargetAbandonPct < 0 || c.Pacing.TargetAbandonPct > 100 {
		add("pacing.target_abandon_pct", "0-100")
	}
	if c.Pacing.WrapSeconds < 0 || c.Pacing.WrapSeconds > 3600 {
		add("pacing.wrap_seconds", "0-3600")
	}
	if err := c.Restrictions.Validate(); err != nil {
		add("restrictions", err.Error())
	}
	if c.MaxAttempts < 1 || c.MaxAttempts > 50 {
		add("max_attempts", "1-50")
	}
	for k, r := range c.Retry {
		if !contains(RetryOutcomes, k) {
			add("retry."+k, "unknown outcome")
		}
		if r.AfterMinutes < 1 || r.AfterMinutes > 60*24*30 || r.Max < 0 || r.Max > 50 {
			add("retry."+k, "after_minutes 1-43200, max 0-50")
		}
	}
	seen := map[string]bool{}
	for i, d := range c.Dispositions {
		f := fmt.Sprintf("dispositions[%d]", i)
		if !codeRe.MatchString(d.Code) || seen[d.Code] {
			add(f+".code", "unique snake_case code")
		}
		seen[d.Code] = true
		if strings.TrimSpace(d.Label) == "" || len(d.Label) > 80 {
			add(f+".label", "1-80 characters")
		}
		if d.RetryAs != "" && !contains(RetryOutcomes, d.RetryAs) {
			add(f+".retry_as", "an outcome with a retry rule")
		}
		if d.Callback && (d.Final || d.RetryAs != "") {
			add(f, "a callback disposition is neither final nor a retry")
		}
	}
	if len(c.Dispositions) > 50 {
		add("dispositions", "at most 50")
	}
	for i, l := range c.DNCLists {
		if !listRe.MatchString(l) {
			add(fmt.Sprintf("dnc_lists[%d]", i), "list name: snake_case")
		}
	}
	if c.PreviewSeconds < 10 || c.PreviewSeconds > 3600 {
		add("preview_seconds", "10-3600")
	}
	if len(errs) > 0 {
		return errs
	}
	return nil
}

// Disposition returns the campaign's disposition with code.
func (c *Campaign) Disposition(code string) (Disposition, bool) {
	for _, d := range c.Dispositions {
		if d.Code == code {
			return d, true
		}
	}
	return Disposition{}, false
}

// Record is one number to call.
type Record struct {
	ID                string          `json:"id"`
	CampaignID        string          `json:"campaign_id"`
	ListID            string          `json:"list_id,omitempty"`
	Phone             string          `json:"phone"` // E.164
	Timezone          string          `json:"timezone,omitempty"`
	Consent           map[string]bool `json:"consent,omitempty"`
	Fields            map[string]any  `json:"fields,omitempty"` // shown to the agent (name, account...)
	ExternalRef       string          `json:"external_ref,omitempty"`
	Priority          int             `json:"priority"`
	Status            string          `json:"status"`
	Attempts          int             `json:"attempts"`
	OutcomeCounts     map[string]int  `json:"outcome_counts,omitempty"`
	NextAttemptAt     time.Time       `json:"next_attempt_at"`
	LastOutcome       string          `json:"last_outcome,omitempty"`
	LastAttemptAt     *time.Time      `json:"last_attempt_at,omitempty"`
	BlockReason       string          `json:"block_reason,omitempty"`
	CallbackAt        *time.Time      `json:"callback_at,omitempty"`
	CallbackExtension string          `json:"callback_extension,omitempty"`
	CreatedAt         time.Time       `json:"created_at"`
}

// Attempt is one dial (or one preview) of a record.
type Attempt struct {
	ID              string     `json:"id"`
	CampaignID      string     `json:"campaign_id"`
	RecordID        string     `json:"record_id"`
	ListID          string     `json:"list_id,omitempty"`
	Mode            string     `json:"mode"`
	CallID          string     `json:"call_id,omitempty"`
	Phone           string     `json:"phone"`
	AttemptNo       int        `json:"attempt_no"`
	CreatedAt       time.Time  `json:"created_at"`
	DialedAt        *time.Time `json:"dialed_at,omitempty"`
	AnsweredAt      *time.Time `json:"answered_at,omitempty"`
	AMDResult       string     `json:"amd_result,omitempty"`
	EnqueuedAt      *time.Time `json:"enqueued_at,omitempty"`
	ConnectedAt     *time.Time `json:"connected_at,omitempty"`
	EndedAt         *time.Time `json:"ended_at,omitempty"`
	Outcome         string     `json:"outcome,omitempty"`
	Abandoned       bool       `json:"abandoned"`
	HangupCause     string     `json:"hangup_cause,omitempty"`
	AgentExtension  string     `json:"agent_extension,omitempty"`
	WaitToConnectMS *int64     `json:"wait_to_connect_ms,omitempty"`
	TalkSeconds     *int       `json:"talk_seconds,omitempty"`
	Disposition     string     `json:"disposition,omitempty"`
	DispositionNote string     `json:"disposition_note,omitempty"`
	DispositionedAt *time.Time `json:"dispositioned_at,omitempty"`
	DispositionedBy string     `json:"dispositioned_by,omitempty"`
	CallbackAt      *time.Time `json:"callback_at,omitempty"`
	PackID          string     `json:"pack_id,omitempty"`
	PackStatus      string     `json:"pack_status,omitempty"`
	BlockReason     string     `json:"block_reason,omitempty"`
	PreviewAgent    string     `json:"preview_agent,omitempty"` // extension holding a preview
	PreviewUntil    *time.Time `json:"preview_until,omitempty"`
	// AI agent campaigns (P4-08): what the AI did on the call (voice.ended).
	AIAgentID       string     `json:"ai_agent_id,omitempty"`
	AISessionID     string     `json:"ai_session_id,omitempty"`
	AIStartedAt     *time.Time `json:"ai_started_at,omitempty"`
	AIEndedAt       *time.Time `json:"ai_ended_at,omitempty"`
	AIOutcome       string     `json:"ai_outcome,omitempty"` // contained | handoff | abandoned | error
	AIFlowOutcome   string     `json:"ai_flow_outcome,omitempty"`
	AIHandoffReason string     `json:"ai_handoff_reason,omitempty"`
	AIDisclosed     *bool      `json:"ai_disclosed,omitempty"`
	AISummary       string     `json:"ai_summary,omitempty"`
	// Best time (P4-11): the group the record was in when it was dialled, and its best hour (UTC).
	BestTimeGroup string `json:"best_time_group,omitempty"`
	BestHour      *int   `json:"best_hour,omitempty"`
	// CRM write-back (P4-14).
	CRMStatus    string     `json:"crm_status,omitempty"` // pending | written | failed | skipped
	CRMNextAt    *time.Time `json:"-"`
	CRMRef       string     `json:"crm_ref,omitempty"`
	CRMWrittenAt *time.Time `json:"crm_written_at,omitempty"`
	CRMError     string     `json:"crm_error,omitempty"`

	live       bool       // live answer known (counted once)
	amdAt      *time.Time // when AMD's result arrived (not stored; EnqueuedAt stands in after a restart)
	finalized  bool
	lastChange time.Time
}

// Open reports whether the attempt has not finished.
func (a *Attempt) Open() bool { return a.Outcome == "" }

// LiveAnswer is one live answer in a compliance window (for warm-up).
type LiveAnswer struct {
	At        time.Time
	Abandoned bool
}

// DNCEntry is one number on a tenant do-not-call list.
type DNCEntry struct {
	List      string     `json:"list"`
	Phone     string     `json:"phone"`
	Source    string     `json:"source"` // agent | customer_request | import | api
	Reason    string     `json:"reason,omitempty"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	AddedBy   string     `json:"added_by,omitempty"`
	CreatedAt time.Time  `json:"created_at"`
}

// InternalDNC is the list every campaign checks.
const InternalDNC = "internal"

// Store is the persistence the engine needs.
type Store interface {
	RunningCampaigns(ctx context.Context, tid string) ([]Campaign, error)
	// ClaimRecords marks up to n due records of a campaign as dialing and
	// returns them: due callbacks first, then priority, then due time.
	// forExtension (preview) limits personal callbacks to that agent.
	ClaimRecords(ctx context.Context, tid, campaignID string, now time.Time, n int, forExtension string) ([]Record, error)
	SaveRecord(ctx context.Context, tid string, r *Record) error
	GetRecord(ctx context.Context, tid, id string) (*Record, error)
	GetAttempt(ctx context.Context, tid, id string) (*Attempt, error)
	SaveAttempt(ctx context.Context, tid string, a *Attempt) error
	OpenAttempts(ctx context.Context, tid, campaignID string) ([]Attempt, error)
	NumberHistory(ctx context.Context, tid, phone string, now time.Time) (compliance.History, error)
	IsDNC(ctx context.Context, tid, phone string, lists []string, now time.Time) (bool, error)
	AddDNC(ctx context.Context, tid string, e DNCEntry) error
	// PackFor returns the pack for a callee's country (fallback when the
	// country is unknown): the tenant's own pack for that country, else the
	// built-in one, else the tenant's default pack, else the built-in default.
	PackFor(ctx context.Context, tid, country, fallback string) (compliance.Pack, error)
	LiveAnswers(ctx context.Context, tid, campaignID string, since time.Time) ([]LiveAnswer, error)
	SetCampaignStatus(ctx context.Context, tid, id, status, reason string) error
	// ContactHours returns dials and live answers of a number by UTC hour (P4-11).
	ContactHours(ctx context.Context, tid, phone string) ([24]HourStat, error)
	// RecordDialHour adds one dial (and whether it was answered live) to a number's hour.
	RecordDialHour(ctx context.Context, tid, phone string, at time.Time, answered bool) error
	// SaveAIResult stores what the AI agent did on an attempt's call (P4-08), by attempt id.
	SaveAIResult(ctx context.Context, tid, attemptID string, r AIResult) error
	// OutboundTrunk returns the trunk campaign calls leave through (the tenant's default outbound trunk) with
	// its call limits; nil when there is none.
	OutboundTrunk(ctx context.Context, tid string) (*Trunk, error)
}

// HourStat is one hour of a number's dial history.
type HourStat struct {
	Dials   int
	Answers int
}

// AIResult is the voice agent's end-of-session report for a campaign call (voice.ended).
type AIResult struct {
	CallID        string
	SessionID     string
	AgentID       string
	Outcome       string // contained | handoff | abandoned | error
	FlowOutcome   string
	HandoffReason string
	Summary       string
	Disclosed     *bool
	EndedAt       time.Time
	// Provisional results come from pbx-control's call.ai_ended, for a voice.ended that is late or lost: they
	// fill an empty AI result only, and voice.ended (the runtime's own report) replaces them.
	Provisional bool
}

// Event is something the engine publishes (ADR 0012).
type Event struct {
	Type     string // e.g. "dialer.attempt.completed"
	Subject  string
	Corr     string
	Data     any
	CoreOnly bool
}

// Publisher sends events.
type Publisher interface {
	Publish(tid string, e Event)
}

// OnAnswer tells pbx-control what to do with a live answer: an ACD queue
// (type queue), or a named AI agent (type ai_agent, build plan P4-08).
type OnAnswer struct {
	Type               string  `json:"type"` // queue | ai_agent
	Value              string  `json:"value"`
	Priority           int     `json:"priority,omitempty"`
	MaxWaitSeconds     int     `json:"max_wait_seconds,omitempty"`
	OnTimeout          *Target `json:"on_timeout,omitempty"`
	PreferredExtension string  `json:"preferred_extension,omitempty"`
	StickySeconds      int     `json:"sticky_seconds,omitempty"`
	// ai_agent only: the session_open fields pbx-control passes to the voice agent (ADR 0011 section 2).
	Language string         `json:"language,omitempty"`
	Node     map[string]any `json:"node,omitempty"`
	Inputs   map[string]any `json:"inputs,omitempty"`
	Fallback *Target        `json:"fallback,omitempty"` // when the AI cannot take the call
}

// Target is a transfer target.
type Target struct {
	Type  string `json:"type"`
	Value string `json:"value,omitempty"`
}

// Origin marks calls placed for a dialer attempt (echoed in call events).
type Origin struct {
	Connector string `json:"connector"`
	RecordID  string `json:"record_id"`
}

// DialRequest is zc.<tid>.call.cmd.dial (customer first; ADR 0004 section 4).
type DialRequest struct {
	CallID             string   `json:"call_id"`
	ToNumber           string   `json:"to_number"`
	CallerIDNumber     string   `json:"caller_id_number"`
	CallerIDName       string   `json:"caller_id_name,omitempty"`
	RingTimeoutSeconds int      `json:"ring_timeout_seconds"`
	AMD                AMD      `json:"amd"`
	OnAnswer           OnAnswer `json:"on_answer"`
	Origin             Origin   `json:"origin"`
}

// OriginateRequest is zc.<tid>.call.cmd.originate (agent first, preview).
type OriginateRequest struct {
	FromExtension      string `json:"from_extension"`
	ToNumber           string `json:"to_number"`
	Origin             Origin `json:"origin"`
	RingTimeoutSeconds int    `json:"ring_timeout_seconds,omitempty"`
	CallerIDNumber     string `json:"caller_id_number,omitempty"`
}

// Reply is pbx-control's reply.
type Reply struct {
	OK      bool   `json:"ok"`
	Code    string `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
	CallID  string `json:"call_id,omitempty"`
}

// Placer places calls (pbx-control over NATS, or a simulator).
type Placer interface {
	Dial(ctx context.Context, tid string, r DialRequest) Reply
	Originate(ctx context.Context, tid string, r OriginateRequest) Reply
}

// CallEvent is a call or queue fact, normalised from NATS events.
type CallEvent struct {
	Kind        string // answered | amd | enqueued | connected | queue_gave_up | ended | ai_started | ai_unavailable | ai_ended
	CallID      string
	AttemptID   string // origin.record_id when the event carries it
	At          time.Time
	AMD         string // human | machine | unknown
	Extension   string // connected
	ContactID   string
	Reason      string // queue_gave_up: max_wait | caller_hangup | ...
	HangupCause string // ended
	Billsec     int
	AgentID     string // ai_started
	SessionID   string // ai_started
	Outcome     string // ai_ended: the end frame's outcome, if the runtime sent one
}

// QueueStats is the ACD's picture of a queue (queue.stats_updated).
type QueueStats struct {
	QueueID string
	Agents  pacing.Agents
	At      time.Time
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}
