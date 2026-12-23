// Package semantic is the reporting service's semantic layer: a fixed catalog
// of metrics and dimensions over the report fact tables, a JSON query spec
// that names them, a validator and a compiler from spec to parameterised SQL.
//
// Every report (standard, saved, scheduled, dashboard widget or plain-language
// question) is a Spec. Nothing outside this package writes report SQL, and the
// compiler only ever emits identifiers from this catalog; every value a caller
// supplies becomes a bind parameter.
package semantic

import "fmt"

// Unit says how a metric's value should be read and formatted.
type Unit string

const (
	UnitCount   Unit = "count"
	UnitSeconds Unit = "seconds"
	UnitPercent Unit = "percent"
)

// Metric is one measure. Expr is an aggregate SQL expression over the source's
// alias; it is a constant of this package, never built from input.
type Metric struct {
	Name        string `json:"name"`
	Label       string `json:"label"`
	Description string `json:"description"`
	Unit        Unit   `json:"unit"`
	Source      string `json:"source"`
	// Additive metrics (counts and sums) are zero when a time bucket has no rows;
	// averages and ratios are null.
	Additive bool     `json:"-"`
	Expr     string   `json:"-"`
	Needs    []string `json:"-"` // optional joins the expression needs (source-specific)
	// NotForAI keeps the metric out of the AI planner's tool schema, which the AI gateway's policy file repeats.
	NotForAI bool `json:"-"`
}

// DimKind separates time grains from ordinary attributes.
type DimKind string

const (
	DimTime      DimKind = "time"      // bucket of the source's time column (day, hour, ...)
	DimCyclic    DimKind = "cyclic"    // hour_of_day, day_of_week
	DimAttribute DimKind = "attribute" // queue, agent, language, ...
)

// Dimension is a way to group rows.
type Dimension struct {
	Name        string  `json:"name"`
	Label       string  `json:"label"`
	Description string  `json:"description"`
	Kind        DimKind `json:"kind"`
	// Entity dimensions hold an id and get a label from a lookup table ("queue", "agent").
	Entity string `json:"entity,omitempty"`
	// Values lists the fixed set of values when there is one (outcome, direction, ...).
	Values []string `json:"values,omitempty"`
}

// sourceDim maps a dimension onto one source.
type sourceDim struct {
	Expr   string   // SQL expression over the source alias
	Needs  []string // joins required
	Filter string   // optional SQL used for filters instead of Expr (must contain %s for the value array)
}

// Source is one fact table (or join) that metrics are computed from.
type Source struct {
	Name        string
	Label       string
	Description string
	From        string            // FROM clause with alias
	Joins       map[string]string // optional joins by name; {from} and {to} stand for the period bounds
	TimeCol     string            // event time column (empty for interval sources)
	Interval    bool              // facts are intervals that must be split across time buckets
	Dims        map[string]sourceDim
	// Scope limits rows to a supervisor's queues (migration 115); nil: the source cannot be limited, so a
	// limited supervisor cannot use its metrics.
	Scope *sourceScope
}

// sourceScope is a condition with {q} (queue ids), {e} (agent extensions) and {a} (agent ids), each text[].
type sourceScope struct {
	Expr  string
	Needs []string
}

// Catalog is the full set of sources, metrics and dimensions.
type Catalog struct {
	Sources    map[string]*Source
	Metrics    map[string]*Metric
	Dimensions map[string]*Dimension
	// Ordered names for stable output.
	MetricOrder []string
	DimOrder    []string
}

// TimeGrains in increasing size; values are the dimension names.
var TimeGrains = []string{"interval_15m", "hour", "day", "week", "month"}

// Agent filters accept the agent id, extension or display name.
const agentFilter = `(%[1]s.agent_id::text = ANY(%[2]s) OR %[1]s.extension = ANY(%[2]s)
  OR %[1]s.agent_id IN (SELECT id FROM acd_agents WHERE lower(display_name) = ANY(%[3]s)))`

// Queue filters accept the queue id, name (snake_case), display name or number.
const queueFilter = `%[1]s.queue_id IN (SELECT id FROM acd_queues WHERE id::text = ANY(%[2]s) OR name = ANY(%[2]s)
  OR number = ANY(%[2]s) OR lower(display_name) = ANY(%[3]s))`

// Survey rows keep the agent and queue ids as text (an agent filter takes the id or name).
const surveyAgentFilter = `(%[1]s.agent_id = ANY(%[2]s) OR %[1]s.agent_id IN (SELECT id::text FROM acd_agents
  WHERE lower(display_name) = ANY(%[3]s)))`

const surveyQueueFilter = `%[1]s.queue_id IN (SELECT id::text FROM acd_queues WHERE id::text = ANY(%[2]s) OR name = ANY(%[2]s)
  OR number = ANY(%[2]s) OR lower(display_name) = ANY(%[3]s))`

const waitBand = `CASE WHEN %[1]s.wait_seconds IS NULL THEN NULL
  WHEN %[1]s.wait_seconds < 10 THEN '0-10s' WHEN %[1]s.wait_seconds < 20 THEN '10-20s'
  WHEN %[1]s.wait_seconds < 30 THEN '20-30s' WHEN %[1]s.wait_seconds < 60 THEN '30-60s'
  WHEN %[1]s.wait_seconds < 120 THEN '1-2m' WHEN %[1]s.wait_seconds < 300 THEN '2-5m' ELSE '5m+' END`

// callDirection is the call's direction from pbx-control's call events, or a guess from the
// CDR's dialled-number class when the call has no event row (older calls).
const callDirection = `coalesce(r.direction, CASE WHEN c.call_class = 'internal' THEN 'internal'
  WHEN c.call_class IS NOT NULL AND c.call_class <> '' THEN 'outbound' ELSE 'unknown' END)`

// Use the same outcome as the phone and call detail report. Restricted reports
// use the internal extension only and never read caller ID or recording paths.
// callQueue gives q: who answered the call, when, and the talk time (rpt_call_outcome, 062/098). Finished
// calls read the outcome reporting stored for them (rpt_call_outcomes, 109; OutcomeStore fills it) while their
// record still has the values it was worked out from; other calls work it out on the fly (about 30 us a call).
const callQueue = `LEFT JOIN rpt_call_outcomes oc ON oc.tenant_id = c.tenant_id AND oc.call_uuid = c.call_uuid
  AND oc.in_raw IS NOT DISTINCT FROM c.destination_number AND oc.in_caller IS NOT DISTINCT FROM c.caller_extension
  AND oc.in_answer IS NOT DISTINCT FROM c.answer_stamp AND oc.in_end IS NOT DISTINCT FROM c.end_stamp
  AND oc.in_bill IS NOT DISTINCT FROM c.billsec
LEFT JOIN LATERAL (SELECT oc.destination, oc.extension, oc.queue_id, oc.answered, oc.answered_at, oc.talk_seconds
    WHERE oc.call_uuid IS NOT NULL
  UNION ALL
  SELECT * FROM rpt_call_outcome(c.tenant_id, c.call_uuid::text, c.destination_number,
    c.caller_extension, c.answer_stamp, c.end_stamp, c.billsec) WHERE oc.call_uuid IS NULL) q ON true`

const callAnswered = `q.answered`
const callAnsweredAt = `q.answered_at`
const callTalk = `q.talk_seconds`

// callMenuOnly is a caller who reached only the phone menu or a recorded message (migration 148). Those calls
// are neither answered nor missed, and answer rates leave them out.
const callMenuOnly = `rpt_call_menu_only(c.destination_number, c.answer_stamp, q.answered, q.queue_id)`

const callStatus = `CASE WHEN ` + callAnswered + ` THEN 'answered' WHEN ` + callMenuOnly + ` THEN 'menu_only'
  WHEN c.answer_stamp IS NOT NULL AND q.queue_id IS NOT NULL THEN 'abandoned'
  WHEN c.hangup_cause = 'USER_BUSY' THEN 'busy'
  WHEN c.hangup_cause IS NULL OR c.hangup_cause IN ('NO_ANSWER', 'ORIGINATOR_CANCEL', 'NO_USER_RESPONSE', 'ALLOTTED_TIMEOUT',
  'NORMAL_CLEARING', 'LOSE_RACE', 'PICKED_OFF', 'CALL_REJECTED', 'USER_NOT_REGISTERED', 'SUBSCRIBER_ABSENT') THEN 'no_answer'
  ELSE 'failed' END`

const durationBand = `CASE WHEN NOT ` + callAnswered + ` THEN NULL
  WHEN ` + callTalk + ` < 30 THEN '0-30s' WHEN ` + callTalk + ` < 60 THEN '30-60s' WHEN ` + callTalk + ` < 180 THEN '1-3m'
  WHEN ` + callTalk + ` < 300 THEN '3-5m' WHEN ` + callTalk + ` < 600 THEN '5-10m' WHEN ` + callTalk + ` < 1800 THEN '10-30m' ELSE '30m+' END`

// officeHoursJoin reads the company's office-hours schedule once per report (migration 110).
const officeHoursJoin = "LEFT JOIN rpt_office_hours(app_current_tenant()) oh ON true"

// officeHours is open, closed or holiday at the time %s by the office-hours schedule, or no_schedule.
func officeHours(at string) string {
	return "coalesce(rpt_office_hours_state(oh.tz, oh.weekly, oh.holiday_days, oh.holidays, " + at + "), 'no_schedule')"
}

// DurationBands is the order of the duration_band values.
var DurationBands = []string{"0-30s", "30-60s", "1-3m", "3-5m", "5-10m", "10-30m", "30m+"}

// WaitBands is the order of the wait_band values.
var WaitBands = []string{"0-10s", "10-20s", "20-30s", "30-60s", "1-2m", "2-5m", "5m+"}

// Default is the catalog the service uses.
var Default = build()

func build() *Catalog {
	c := &Catalog{Sources: map[string]*Source{}, Metrics: map[string]*Metric{}, Dimensions: map[string]*Dimension{}}

	dims := []*Dimension{
		{Name: "interval_15m", Label: "15-minute interval", Kind: DimTime, Description: "Start of each 15-minute interval (local time)"},
		{Name: "hour", Label: "Hour", Kind: DimTime, Description: "Each hour (local time)"},
		{Name: "day", Label: "Day", Kind: DimTime, Description: "Each calendar day (local time)"},
		{Name: "week", Label: "Week", Kind: DimTime, Description: "Each week, starting on the tenant's first day of the week"},
		{Name: "month", Label: "Month", Kind: DimTime, Description: "Each calendar month"},
		{Name: "hour_of_day", Label: "Hour of day", Kind: DimCyclic, Description: "0-23, local time, across all days in the period"},
		{Name: "day_of_week", Label: "Day of week", Kind: DimCyclic, Description: "Monday..Sunday across all weeks in the period",
			Values: []string{"Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"}},
		{Name: "queue", Label: "Queue", Kind: DimAttribute, Entity: "queue", Description: "Contact center queue (filter by name, number or id)"},
		{Name: "agent", Label: "Agent", Kind: DimAttribute, Entity: "agent", Description: "Human agent (filter by extension, name or id)"},
		{Name: "channel", Label: "Channel", Kind: DimAttribute, Description: "voice, chat, whatsapp, messenger, instagram, telegram, sms or email"},
		{Name: "language", Label: "Language", Kind: DimAttribute, Description: "Language code of the contact or AI session, e.g. en, ar"},
		{Name: "intent", Label: "Intent", Kind: DimAttribute, Description: "Caller intent detected by the IVR or AI agent"},
		{Name: "priority", Label: "Priority", Kind: DimAttribute, Description: "Queue priority 0-9"},
		{Name: "outcome", Label: "Queue outcome", Kind: DimAttribute, Description: "How the queue visit ended",
			Values: []string{"completed", "abandoned", "overflowed", "connected", "waiting"}},
		{Name: "wait_band", Label: "Wait time band", Kind: DimAttribute, Description: "Wait time bucket", Values: WaitBands},
		{Name: "agent_state", Label: "Agent state", Kind: DimAttribute, Description: "Agent state",
			Values: []string{"available", "reserved", "on_call", "wrap_up", "away"}},
		{Name: "away_reason", Label: "Away reason", Kind: DimAttribute, Description: "Reason given for away (break, lunch, prayer, meeting, training, other, no_answer, unregistered, recovering)"},
		{Name: "offer_result", Label: "Offer result", Kind: DimAttribute, Description: "Result of offering a contact to an agent",
			Values: []string{"answered", "failed", "cancelled", "pending"}},
		{Name: "offer_failure_cause", Label: "Offer failure cause", Kind: DimAttribute, Description: "Why an offer failed",
			Values: []string{"no_answer", "busy", "rejected", "unregistered", "timeout", "call_gone"}},
		{Name: "direction", Label: "Call direction", Kind: DimAttribute, Description: "inbound, outbound or internal",
			Values: []string{"inbound", "outbound", "internal", "unknown"}},
		{Name: "hangup_cause", Label: "Hangup cause", Kind: DimAttribute, Description: "Q.850 hangup cause name, e.g. NORMAL_CLEARING"},
		{Name: "answered_extension", Label: "Answered by extension", Kind: DimAttribute, Description: "Extension that answered the call"},
		{Name: "call_status", Label: "Call status", Kind: DimAttribute, Description: "How the call ended: answered, menu_only (reached only the phone menu), abandoned (hung up in a queue), no_answer, busy or failed",
			Values: []string{"answered", "menu_only", "abandoned", "no_answer", "busy", "failed"}},
		{Name: "duration_band", Label: "Talk time band", Kind: DimAttribute, Description: "Answered duration bucket (unanswered calls have none)", Values: DurationBands},
		{Name: "extension", Label: "Extension", Kind: DimAttribute, Entity: "extension",
			Description: "The company extension on the call: who answered an inbound call, or who placed an outbound or internal one"},
		{Name: "call_class", Label: "Call type", Kind: DimAttribute,
			Description: "What was dialled: internal, local, national, mobile, tollfree, international, premium, emergency"},
		{Name: "trunk", Label: "Trunk", Kind: DimAttribute, Entity: "trunk", Description: "SIP trunk (phone line provider) the call used"},
		{Name: "office_hours", Label: "Office hours", Kind: DimAttribute,
			Description: "Whether the contact started inside the company's office hours (its business-hours schedule): open, closed, holiday or no_schedule",
			Values:      []string{"open", "closed", "holiday", "no_schedule"}},
		{Name: "ai_agent", Label: "AI agent", Kind: DimAttribute, Description: "Name of the AI voice agent or bot"},
		{Name: "ai_outcome", Label: "AI outcome", Kind: DimAttribute, Description: "How the AI session ended",
			Values: []string{"contained", "handoff", "abandoned", "error"}},
		{Name: "handoff_reason", Label: "Handoff reason", Kind: DimAttribute, Description: "Why the AI handed the caller to a human",
			Values: []string{"caller_request", "policy", "low_confidence", "tool_denied", "error", "other"}},
		{Name: "handoff_queue", Label: "Handoff queue", Kind: DimAttribute, Description: "Queue the AI handed the caller to"},
		{Name: "ai_profile", Label: "AI profile", Kind: DimAttribute, Description: "AI pipeline used (cascade_cloud, cascade_local, ...)"},
		{Name: "handled_by", Label: "Handled by", Kind: DimAttribute, Description: "Who handled the conversation",
			Values: []string{"ai", "agent", "ai_then_agent", "self_service", "none"}},
		{Name: "resolved_by", Label: "Resolved by", Kind: DimAttribute, Description: "Who resolved the conversation",
			Values: []string{"ai", "agent", "none"}},
		{Name: "conversation_outcome", Label: "Conversation outcome", Kind: DimAttribute, Description: "How the conversation ended",
			Values: []string{"resolved", "handed_over", "abandoned", "callback", "voicemail", "failed"}},
		{Name: "survey_score", Label: "Survey score", Kind: DimAttribute, Description: "The customer's 1-5 answer",
			Values: []string{"1", "2", "3", "4", "5"}},
		{Name: "contact_reason", Label: "Contact reason", Kind: DimAttribute,
			Description: "Why the customer got in touch: a code from the company's reason list (wrap-up)"},
		{Name: "wrap_up_outcome", Label: "Wrap-up outcome", Kind: DimAttribute,
			Description: "The outcome code chosen at wrap-up from the company's list (resolved, follow_up, escalated, ...)"},
		{Name: "wrap_up_method", Label: "Wrap-up written by", Kind: DimAttribute,
			Description: "model (AI draft), extractive (drafted from the transcript without a model) or human",
			Values:      []string{"model", "extractive", "human"}},
		{Name: "scorecard", Label: "Scorecard", Kind: DimAttribute, Description: "Quality scorecard name"},
		{Name: "evaluator", Label: "Evaluator", Kind: DimAttribute, Description: "ai or human", Values: []string{"ai", "human"}},
		{Name: "sentiment", Label: "Customer sentiment", Kind: DimAttribute, Description: "positive, neutral or negative",
			Values: []string{"positive", "neutral", "negative"}},
	}
	for _, d := range dims {
		c.Dimensions[d.Name] = d
		c.DimOrder = append(c.DimOrder, d.Name)
	}

	// --- queue: one row per queue visit ---------------------------------------------
	q := &Source{
		Name: "queue", Label: "Queue contacts", From: "rpt_queue_legs l", TimeCol: "l.leg_started_at",
		Scope:       &sourceScope{Expr: `l.queue_id::text = ANY({q}) OR l.extension = ANY({e})`},
		Description: "One row per visit of a contact to a queue (an overflow to another queue is a new visit).",
		Joins: map[string]string{
			"acw": `LEFT JOIN LATERAL (SELECT sum(extract(epoch FROM (coalesce(w.ended_at, now()) - w.started_at))) AS secs
			        FROM rpt_agent_states w WHERE w.tenant_id = l.tenant_id AND w.contact_id = l.contact_id
			        AND w.agent_id = l.agent_id AND w.state = 'wrap_up') acw ON l.outcome = 'completed'`,
		},
		Dims: map[string]sourceDim{
			"queue":     {Expr: "l.queue_id", Filter: queueFilter},
			"agent":     {Expr: "l.agent_id", Filter: agentFilter},
			"channel":   {Expr: "l.channel"},
			"language":  {Expr: "l.language"},
			"intent":    {Expr: "l.intent"},
			"priority":  {Expr: "l.priority::text"},
			"outcome":   {Expr: "coalesce(l.outcome, CASE WHEN l.answered_at IS NULL THEN 'waiting' ELSE 'connected' END)"},
			"wait_band": {Expr: "(" + fmt.Sprintf(waitBand, "l") + ")"},
		},
	}
	answered := "l.answered_at IS NOT NULL"
	abandoned := "l.outcome = 'abandoned'"
	short := "l.outcome = 'abandoned' AND l.short_abandon"
	addSource(c, q, []*Metric{
		{Name: "offered", Label: "Offered", Unit: UnitCount, Additive: true, Expr: "count(*)",
			Description: "Contacts that entered the queue"},
		{Name: "answered", Label: "Answered", Unit: UnitCount, Additive: true, Expr: "count(*) FILTER (WHERE " + answered + ")",
			Description: "Contacts answered by an agent"},
		{Name: "abandoned", Label: "Abandoned", Unit: UnitCount, Additive: true, Expr: "count(*) FILTER (WHERE " + abandoned + ")",
			Description: "Contacts that hung up while waiting (including short abandons)"},
		{Name: "short_abandoned", Label: "Short abandons", Unit: UnitCount, Additive: true, Expr: "count(*) FILTER (WHERE " + short + ")",
			Description: "Abandons within the queue's short-abandon threshold (excluded from service level and abandon rate)"},
		{Name: "overflowed", Label: "Overflowed", Unit: UnitCount, Additive: true, Expr: "count(*) FILTER (WHERE l.outcome = 'overflowed')",
			Description: "Contacts sent to another queue or destination by overflow rules"},
		{Name: "answered_within_sla", Label: "Answered within SLA", Unit: UnitCount, Additive: true,
			Expr:        "count(*) FILTER (WHERE " + answered + " AND l.within_sla)",
			Description: "Contacts answered within the queue's service level threshold"},
		{Name: "service_level_pct", Label: "Service level %", Unit: UnitPercent,
			Expr: "CASE WHEN count(l.within_sla) = 0 AND count(l.answered_at) > 0 THEN NULL ELSE round((100.0 * count(*) FILTER (WHERE " + answered + " AND l.within_sla) / NULLIF(count(*) FILTER (WHERE " + answered +
				") + count(*) FILTER (WHERE " + abandoned + " AND NOT l.short_abandon), 0))::numeric, 1) END",
			Description: "Answered within SLA / (answered + abandoned - short abandons) x 100, blank when answered calls have no SLA measurement"},
		{Name: "abandon_rate_pct", Label: "Abandon rate %", Unit: UnitPercent,
			Expr: "round((100.0 * count(*) FILTER (WHERE " + abandoned + " AND NOT l.short_abandon) / NULLIF(count(*) - count(*) FILTER (WHERE " +
				short + "), 0))::numeric, 1)",
			Description: "(Abandoned - short abandons) / (offered - short abandons) x 100"},
		{Name: "answer_rate_pct", Label: "Answer rate %", Unit: UnitPercent,
			Expr:        "round((100.0 * count(*) FILTER (WHERE " + answered + ") / NULLIF(count(*), 0))::numeric, 1)",
			Description: "Answered / offered x 100"},
		{Name: "asa_seconds", Label: "Average speed of answer", Unit: UnitSeconds,
			Expr:        "round(avg(l.wait_seconds) FILTER (WHERE " + answered + ")::numeric, 1)",
			Description: "Average wait of answered contacts, from first entering a queue to answer"},
		{Name: "avg_abandon_wait_seconds", Label: "Average time to abandon", Unit: UnitSeconds,
			Expr:        "round(avg(l.wait_seconds) FILTER (WHERE " + abandoned + ")::numeric, 1)",
			Description: "Average wait of abandoned contacts"},
		{Name: "max_wait_seconds", Label: "Longest wait", Unit: UnitSeconds, Expr: "round(max(l.wait_seconds)::numeric, 1)",
			Description: "Longest wait of any contact"},
		{Name: "total_wait_seconds", Label: "Total wait time", Unit: UnitSeconds, Additive: true,
			Expr: "round(coalesce(sum(l.wait_seconds), 0)::numeric, 1)", Description: "Sum of waits"},
		{Name: "handled", Label: "Handled", Unit: UnitCount, Additive: true, Expr: "count(*) FILTER (WHERE l.outcome = 'completed')",
			Description: "Contacts answered and finished (talk ended)"},
		{Name: "avg_talk_seconds", Label: "Average talk time", Unit: UnitSeconds,
			Expr:        "round(avg(l.talk_seconds) FILTER (WHERE l.outcome = 'completed')::numeric, 1)",
			Description: "Average talk time of handled contacts"},
		{Name: "total_talk_seconds", Label: "Total talk time", Unit: UnitSeconds, Additive: true,
			Expr: "round(coalesce(sum(l.talk_seconds) FILTER (WHERE l.outcome = 'completed'), 0)::numeric, 1)", Description: "Sum of talk time of handled contacts"},
		{Name: "avg_acw_seconds", Label: "Average after-call work", Unit: UnitSeconds, Needs: []string{"acw"},
			Expr:        "round(avg(coalesce(acw.secs, 0)) FILTER (WHERE l.outcome = 'completed')::numeric, 1)",
			Description: "Average wrap-up time after handled contacts"},
		{Name: "aht_seconds", Label: "Average handle time", Unit: UnitSeconds, Needs: []string{"acw"},
			Expr:        "round(avg(l.talk_seconds + coalesce(acw.secs, 0)) FILTER (WHERE l.outcome = 'completed')::numeric, 1)",
			Description: "Average talk + after-call work of handled contacts (hold is not tracked yet)"},
	})

	// --- agent_states: agent state intervals, split across time buckets ----------------
	s := &Source{
		Name: "agent_states", Label: "Agent states", From: "rpt_agent_states s", Interval: true,
		Scope:       &sourceScope{Expr: `s.extension = ANY({e})`},
		Description: "Agent state intervals (time in each state); intervals are split across time buckets.",
		Dims: map[string]sourceDim{
			"agent":       {Expr: "s.agent_id", Filter: agentFilter},
			"agent_state": {Expr: "s.state"},
			"away_reason": {Expr: "CASE WHEN s.state = 'away' THEN coalesce(s.reason, 'other') END"},
		},
	}
	dur := func(cond string) string {
		if cond == "" {
			return "round(coalesce(sum(_dur), 0)::numeric, 0)"
		}
		return "round(coalesce(sum(_dur) FILTER (WHERE " + cond + "), 0)::numeric, 0)"
	}
	busy := "s.state IN ('reserved', 'on_call', 'wrap_up')"
	staffed := "s.state IN ('available', 'reserved', 'on_call', 'wrap_up')"
	addSource(c, s, []*Metric{
		{Name: "logged_in_seconds", Label: "Logged-in time", Unit: UnitSeconds, Additive: true, Expr: dur("s.state <> 'logged_out'"),
			Description: "Time logged in, in any state"},
		{Name: "available_seconds", Label: "Available time", Unit: UnitSeconds, Additive: true, Expr: dur("s.state = 'available'"),
			Description: "Time ready and waiting for a contact"},
		{Name: "reserved_seconds", Label: "Ringing time", Unit: UnitSeconds, Additive: true, Expr: dur("s.state = 'reserved'"),
			Description: "Time with a contact ringing"},
		{Name: "on_call_seconds", Label: "On-call time", Unit: UnitSeconds, Additive: true, Expr: dur("s.state = 'on_call'"),
			Description: "Time talking on queue contacts"},
		{Name: "wrap_up_seconds", Label: "Wrap-up time", Unit: UnitSeconds, Additive: true, Expr: dur("s.state = 'wrap_up'"),
			Description: "After-call work time"},
		{Name: "away_seconds", Label: "Away time", Unit: UnitSeconds, Additive: true, Expr: dur("s.state = 'away'"),
			Description: "Logged in but not ready (breaks, meetings, missed offers)"},
		{Name: "occupancy_pct", Label: "Occupancy %", Unit: UnitPercent,
			Expr:        "round((100.0 * sum(_dur) FILTER (WHERE " + busy + ") / NULLIF(sum(_dur) FILTER (WHERE " + staffed + "), 0))::numeric, 1)",
			Description: "(Ringing + on call + wrap-up) / (available + ringing + on call + wrap-up) x 100"},
		{Name: "utilization_pct", Label: "Utilization %", Unit: UnitPercent,
			Expr:        "round((100.0 * sum(_dur) FILTER (WHERE s.state IN ('on_call', 'wrap_up')) / NULLIF(sum(_dur) FILTER (WHERE s.state <> 'logged_out'), 0))::numeric, 1)",
			Description: "(On call + wrap-up) / logged-in time x 100"},
	})

	// --- offers: each time a contact rang at an agent ---------------------------------
	o := &Source{
		Name: "offers", Label: "Offers to agents", From: "rpt_offers o", TimeCol: "o.offered_at",
		Scope:       &sourceScope{Expr: `o.queue_id::text = ANY({q}) OR o.extension = ANY({e})`},
		Description: "One row per time a contact was offered (rang) to an agent.",
		Dims: map[string]sourceDim{
			"queue":               {Expr: "o.queue_id", Filter: queueFilter},
			"agent":               {Expr: "o.agent_id", Filter: agentFilter},
			"offer_result":        {Expr: "o.result"},
			"offer_failure_cause": {Expr: "o.cause"},
		},
	}
	missed := "o.result = 'failed' AND o.cause IN ('no_answer', 'timeout')"
	addSource(c, o, []*Metric{
		{Name: "offers", Label: "Offers", Unit: UnitCount, Additive: true, Expr: "count(*)", Description: "Contacts offered to agents"},
		{Name: "offers_answered", Label: "Offers answered", Unit: UnitCount, Additive: true,
			Expr: "count(*) FILTER (WHERE o.result = 'answered')", Description: "Offers the agent answered"},
		{Name: "offers_missed", Label: "Missed offers", Unit: UnitCount, Additive: true, Expr: "count(*) FILTER (WHERE " + missed + ")",
			Description: "Offers not answered in time (ring no answer)"},
		{Name: "offers_rejected", Label: "Rejected offers", Unit: UnitCount, Additive: true,
			Expr:        "count(*) FILTER (WHERE o.result = 'failed' AND o.cause IN ('busy', 'rejected', 'unregistered'))",
			Description: "Offers the phone rejected, was busy or not registered"},
		{Name: "offer_answer_rate_pct", Label: "Offer answer rate %", Unit: UnitPercent,
			Expr:        "round((100.0 * count(*) FILTER (WHERE o.result = 'answered') / NULLIF(count(*) FILTER (WHERE o.result IN ('answered', 'failed')), 0))::numeric, 1)",
			Description: "Answered offers / (answered + failed offers) x 100"},
	})

	// --- calls: every call (CDR), enriched with call events --------------------------------
	k := &Source{
		Name: "calls", Label: "Calls", From: AggregateCalls, TimeCol: "c.start_stamp",
		Scope:       &sourceScope{Expr: `r.queue_id::text = ANY({q}) OR r.answered_by_extension = ANY({e})`, Needs: []string{"ev"}},
		Description: "Every call the phone system handled (one CDR per call), with direction from call events.",
		Joins: map[string]string{
			"ev": "LEFT JOIN rpt_calls r ON r.tenant_id = c.tenant_id AND r.call_id = c.call_uuid::text",
			"q":  callQueue,
			"oh": officeHoursJoin,
		},
		Dims: map[string]sourceDim{
			"direction":          {Expr: callDirection, Needs: []string{"ev"}},
			"hangup_cause":       {Expr: "c.hangup_cause"},
			"answered_extension": {Expr: "q.extension", Needs: []string{"ev", "q"}},
			"call_status":        {Expr: callStatus, Needs: []string{"q"}},
			"duration_band":      {Expr: "(" + durationBand + ")", Needs: []string{"q"}},
			"extension":          {Expr: "coalesce(q.extension, c.caller_extension)", Needs: []string{"ev", "q"}},
			"call_class":         {Expr: "c.call_class"},
			"office_hours":       {Expr: officeHours("c.start_stamp"), Needs: []string{"oh"}},
			"trunk":              {Expr: "c.trunk_id", Filter: `%[1]s.trunk_id IN (SELECT id FROM sip_trunks WHERE id::text = ANY(%[2]s) OR lower(name) = ANY(%[3]s))`},
		},
	}
	inbound := callDirection + " = 'inbound'"
	outsideHours := officeHours("c.start_stamp") + " IN ('closed', 'holiday')"
	addSource(c, k, []*Metric{
		{Name: "calls", Label: "Calls", Unit: UnitCount, Additive: true, Expr: "count(*)", Description: "Calls (CDRs)"},
		{Name: "calls_answered", Label: "Answered calls", Unit: UnitCount, Additive: true, Needs: []string{"q"},
			Expr: "count(*) FILTER (WHERE " + callAnswered + ")", Description: "Calls a person (or an AI agent) answered; a caller who hung up in a queue or only reached the phone menu is not answered"},
		{Name: "calls_unanswered", Label: "Unanswered calls", Unit: UnitCount, Additive: true, Needs: []string{"q"},
			Expr:        "count(*) FILTER (WHERE NOT " + callAnswered + " AND NOT " + callMenuOnly + ")",
			Description: "Calls nobody answered, including callers who hung up in a queue; calls that only reached the phone menu are counted apart"},
		{Name: "calls_menu_only", Label: "Reached the menu only", Unit: UnitCount, Additive: true, Needs: []string{"q"}, NotForAI: true,
			Expr:        "count(*) FILTER (WHERE " + callMenuOnly + ")",
			Description: "Calls that ended in the phone menu or on a recorded message; neither answered nor missed"},
		{Name: "calls_inbound", Label: "Inbound calls", Unit: UnitCount, Additive: true, Needs: []string{"ev"},
			Expr: "count(*) FILTER (WHERE " + inbound + ")", Description: "Calls from outside the company"},
		{Name: "calls_outbound", Label: "Outbound calls", Unit: UnitCount, Additive: true, Needs: []string{"ev"},
			Expr: "count(*) FILTER (WHERE " + callDirection + " = 'outbound')", Description: "Calls to outside numbers"},
		{Name: "calls_internal", Label: "Internal calls", Unit: UnitCount, Additive: true, Needs: []string{"ev"},
			Expr: "count(*) FILTER (WHERE " + callDirection + " = 'internal')", Description: "Calls between extensions"},
		{Name: "calls_missed", Label: "Missed inbound calls", Unit: UnitCount, Additive: true, Needs: []string{"ev", "q"},
			Expr:        "count(*) FILTER (WHERE " + inbound + " AND NOT " + callAnswered + " AND NOT " + callMenuOnly + ")",
			Description: "Inbound calls nobody answered; calls that only reached the phone menu are counted apart"},
		{Name: "calls_outside_hours", Label: "Inbound calls outside office hours", Unit: UnitCount, Additive: true, Needs: []string{"ev", "oh"},
			Expr:        "count(*) FILTER (WHERE " + inbound + " AND " + outsideHours + ")",
			Description: "Inbound calls that came in while the office-hours schedule was closed or on a holiday"},
		{Name: "calls_answered_outside_hours", Label: "Answered outside office hours", Unit: UnitCount, Additive: true,
			Needs:       []string{"ev", "q", "oh"},
			Expr:        "count(*) FILTER (WHERE " + inbound + " AND " + outsideHours + " AND " + callAnswered + ")",
			Description: "Inbound calls that came in outside office hours and were answered (by a person or an AI agent)"},
		{Name: "call_answer_rate_pct", Label: "Answer rate %", Unit: UnitPercent, Needs: []string{"q"},
			Expr:        "round((100.0 * count(*) FILTER (WHERE " + callAnswered + ") / NULLIF(count(*) FILTER (WHERE NOT " + callMenuOnly + "), 0))::numeric, 1)",
			Description: "Answered calls / calls x 100, leaving out calls that only reached the phone menu"},
		{Name: "inbound_answer_rate_pct", Label: "Inbound answer rate %", Unit: UnitPercent, Needs: []string{"ev", "q"},
			Expr: "round((100.0 * count(*) FILTER (WHERE " + inbound + " AND " + callAnswered + ") / NULLIF(count(*) FILTER (WHERE " +
				inbound + " AND NOT " + callMenuOnly + "), 0))::numeric, 1)",
			Description: "Answered inbound calls / inbound calls x 100, leaving out calls that only reached the phone menu"},
		{Name: "avg_ring_seconds", Label: "Average time to answer", Unit: UnitSeconds, Needs: []string{"q"},
			Expr:        "round(avg(extract(epoch FROM (" + callAnsweredAt + " - c.start_stamp))) FILTER (WHERE " + callAnswered + ")::numeric, 1)",
			Description: "Average time from the start of a call to its answer (ringing, IVR and queue time)"},
		{Name: "avg_call_duration_seconds", Label: "Average call duration", Unit: UnitSeconds,
			Expr: "round(avg(c.duration)::numeric, 1)", Description: "Average duration from start to hangup"},
		{Name: "avg_call_talk_seconds", Label: "Average talk time", Unit: UnitSeconds, Needs: []string{"q"},
			Expr: "round(avg(" + callTalk + ") FILTER (WHERE " + callAnswered + ")::numeric, 1)", Description: "Average answered duration of answered calls"},
		{Name: "max_call_talk_seconds", Label: "Longest call", Unit: UnitSeconds, Needs: []string{"q"},
			Expr: "max(" + callTalk + ")::numeric", Description: "Longest answered duration of any call"},
		{Name: "total_call_talk_seconds", Label: "Total talk time", Unit: UnitSeconds, Additive: true, Needs: []string{"q"},
			Expr: "coalesce(sum(" + callTalk + "), 0)::numeric", Description: "Sum of answered time of all calls"},
		{Name: "total_call_minutes", Label: "Total call minutes", Unit: UnitCount, Additive: true, Needs: []string{"q"},
			Expr: "round(coalesce(sum(" + callTalk + "), 0) / 60.0, 1)", Description: "Sum of answered minutes"},
		{Name: "calls_recorded", Label: "Recorded calls", Unit: UnitCount, Additive: true, Needs: []string{"ev"},
			Expr: "count(*) FILTER (WHERE r.recording)", Description: "Calls with a recording"},
	})

	// --- ai: AI agent sessions ------------------------------------------------------------
	a := &Source{
		Name: "ai", Label: "AI agent sessions", From: "rpt_ai_sessions a", TimeCol: "a.started_at",
		Description: "One row per AI voice agent session.",
		Dims: map[string]sourceDim{
			"channel":        {Expr: "a.channel"},
			"language":       {Expr: "a.language"},
			"intent":         {Expr: "a.intent"},
			"ai_agent":       {Expr: "a.agent_name"},
			"ai_outcome":     {Expr: "a.outcome"},
			"handoff_reason": {Expr: "a.handoff_reason"},
			"handoff_queue":  {Expr: "a.handoff_queue"},
			"ai_profile":     {Expr: "a.ai_profile"},
		},
	}
	addSource(c, a, []*Metric{
		{Name: "ai_sessions", Label: "AI sessions", Unit: UnitCount, Additive: true, Expr: "count(*)", Description: "Sessions handled by an AI agent"},
		{Name: "ai_contained", Label: "Contained by AI", Unit: UnitCount, Additive: true,
			Expr: "count(*) FILTER (WHERE a.outcome = 'contained')", Description: "Sessions the AI finished without a human"},
		{Name: "ai_handoffs", Label: "Handed to a human", Unit: UnitCount, Additive: true,
			Expr: "count(*) FILTER (WHERE a.outcome = 'handoff')", Description: "Sessions the AI handed to a human agent"},
		{Name: "ai_abandoned", Label: "Abandoned in AI", Unit: UnitCount, Additive: true,
			Expr: "count(*) FILTER (WHERE a.outcome = 'abandoned')", Description: "Callers who hung up during the AI session"},
		{Name: "ai_errors", Label: "AI errors", Unit: UnitCount, Additive: true,
			Expr: "count(*) FILTER (WHERE a.outcome = 'error')", Description: "Sessions that ended in an error"},
		{Name: "containment_rate_pct", Label: "Containment rate %", Unit: UnitPercent,
			Expr:        "round((100.0 * count(*) FILTER (WHERE a.outcome = 'contained') / NULLIF(count(*), 0))::numeric, 1)",
			Description: "Contained / AI sessions x 100"},
		{Name: "handoff_rate_pct", Label: "Handoff rate %", Unit: UnitPercent,
			Expr:        "round((100.0 * count(*) FILTER (WHERE a.outcome = 'handoff') / NULLIF(count(*), 0))::numeric, 1)",
			Description: "Handoffs / AI sessions x 100"},
		{Name: "ai_avg_duration_seconds", Label: "Average AI session length", Unit: UnitSeconds,
			Expr: "round(avg(a.duration_sec)::numeric, 1)", Description: "Average AI session duration"},
		{Name: "ai_avg_turns", Label: "Average turns", Unit: UnitCount,
			Expr: "round(avg(a.turns)::numeric, 1)", Description: "Average conversation turns per AI session"},
	})

	// --- conversations: one row per customer interaction (ADR 0022) --------------------------
	v := &Source{
		Name: "conversations", Label: "Conversations", From: "rpt_conversations v", TimeCol: "v.started_at",
		Description: "One row per customer conversation (an outside call, with its AI, queue and agent segments).",
		Joins: map[string]string{
			// The score an AI agent asked for at the end of the call (P1-03, 078); the IVR survey's is v.csat.
			"survey": `LEFT JOIN chn_surveys sv ON sv.tenant_id = v.tenant_id AND sv.channel = 'voice'
			           AND sv.conversation_id = v.call_id AND sv.status = 'answered'`,
			"oh": officeHoursJoin,
		},
		Dims: map[string]sourceDim{
			"channel":              {Expr: "v.channel"},
			"direction":            {Expr: "v.direction"},
			"language":             {Expr: "v.language"},
			"handled_by":           {Expr: "v.handled_by"},
			"resolved_by":          {Expr: "v.resolved_by"},
			"conversation_outcome": {Expr: "v.outcome"},
			"office_hours":         {Expr: officeHours("v.started_at"), Needs: []string{"oh"}},
		},
	}
	addSource(c, v, []*Metric{
		{Name: "conversations", Label: "Conversations", Unit: UnitCount, Additive: true, Expr: "count(*)",
			Description: "Customer conversations (internal calls are not counted)"},
		{Name: "conversations_resolved", Label: "Resolved conversations", Unit: UnitCount, Additive: true,
			Expr: "count(*) FILTER (WHERE v.resolved_by IN ('ai', 'agent'))", Description: "Conversations resolved by AI or a person"},
		{Name: "resolved_by_ai", Label: "Resolved by AI", Unit: UnitCount, Additive: true,
			Expr: "count(*) FILTER (WHERE v.resolved_by = 'ai')", Description: "Conversations an AI agent resolved without a person"},
		{Name: "resolved_by_agent", Label: "Resolved by agents", Unit: UnitCount, Additive: true,
			Expr: "count(*) FILTER (WHERE v.resolved_by = 'agent')", Description: "Conversations a person resolved"},
		{Name: "ai_resolution_rate_pct", Label: "AI resolution rate %", Unit: UnitPercent,
			Expr:        "round((100.0 * count(*) FILTER (WHERE v.resolved_by = 'ai') / NULLIF(count(*), 0))::numeric, 1)",
			Description: "Resolved by AI / conversations x 100"},
		{Name: "conversation_resolution_rate_pct", Label: "Resolution rate %", Unit: UnitPercent,
			Expr:        "round((100.0 * count(*) FILTER (WHERE v.resolved_by IN ('ai', 'agent')) / NULLIF(count(*), 0))::numeric, 1)",
			Description: "Resolved conversations / conversations x 100"},
		{Name: "conversations_rated", Label: "Rated conversations", Unit: UnitCount, Additive: true, Needs: []string{"survey"},
			Expr: "count(*) FILTER (WHERE coalesce(sv.score, v.csat) IS NOT NULL)", Description: "Conversations with a post-call survey rating"},
		{Name: "csat_avg", Label: "Average CSAT (1-5)", Unit: UnitCount, Needs: []string{"survey"},
			Expr:        "round(avg(coalesce(sv.score, v.csat))::numeric, 2)",
			Description: "Average post-call survey rating (IVR survey, or the AI agent's question), 1 (poor) to 5 (excellent)"},
		{Name: "fcr_rate_pct", Label: "First-contact resolution %", Unit: UnitPercent,
			Expr:        "round((100.0 * count(*) FILTER (WHERE v.first_contact_resolution) / NULLIF(count(*) FILTER (WHERE v.first_contact_resolution IS NOT NULL), 0))::numeric, 1)",
			Description: "Conversations resolved with no repeat contact from the same customer within the company's window (default 7 days)"},
		{Name: "conversation_avg_handle_seconds", Label: "Average handling time", Unit: UnitSeconds,
			Expr:        "round(avg(coalesce(v.talk_seconds, 0) + coalesce(v.ai_seconds, 0)) FILTER (WHERE v.handled_by <> 'none')::numeric, 1)",
			Description: "Average AI plus agent time in handled conversations"},
	})

	// --- surveys: satisfaction answers on every channel (P1-03, 078 rpt_surveys) ---------------
	sv := &Source{
		Name: "surveys", Label: "Satisfaction surveys", From: "rpt_surveys s", TimeCol: "s.sent_at",
		Scope:       &sourceScope{Expr: `s.queue_id = ANY({q}) OR s.agent_id = ANY({a})`},
		Description: "One row per survey: asked after a chat, messaging conversation or AI-handled call, or answered in the post-call IVR survey.",
		Dims: map[string]sourceDim{
			"channel":      {Expr: "s.channel"},
			"language":     {Expr: "s.language"},
			"handled_by":   {Expr: "s.handled_by"},
			"agent":        {Expr: "s.agent_id", Filter: surveyAgentFilter},
			"queue":        {Expr: "s.queue_id", Filter: surveyQueueFilter},
			"ai_agent":     {Expr: "s.ai_agent"},
			"survey_score": {Expr: "s.score::text"},
		},
	}
	answeredSv := "s.score IS NOT NULL"
	addSource(c, sv, []*Metric{
		{Name: "surveys_sent", Label: "Surveys sent", Unit: UnitCount, Additive: true, Expr: "count(*) FILTER (WHERE s.asked)",
			Description: "Satisfaction questions sent after a chat, messaging conversation or AI-handled call"},
		{Name: "surveys_answered", Label: "Survey answers", Unit: UnitCount, Additive: true,
			Expr: "count(*) FILTER (WHERE " + answeredSv + ")", Description: "Scores given, the post-call IVR survey included"},
		{Name: "survey_response_rate_pct", Label: "Survey response rate %", Unit: UnitPercent,
			Expr:        "round((100.0 * count(*) FILTER (WHERE s.asked AND " + answeredSv + ") / NULLIF(count(*) FILTER (WHERE s.asked), 0))::numeric, 1)",
			Description: "Answered / sent x 100 (the IVR survey keeps only answers, so it is not in this rate)"},
		{Name: "survey_csat_avg", Label: "Average satisfaction (1-5)", Unit: UnitCount,
			Expr: "round(avg(s.score)::numeric, 2)", Description: "Average score, 1 (poor) to 5 (excellent)"},
		{Name: "survey_satisfied_pct", Label: "Satisfied %", Unit: UnitPercent,
			Expr:        "round((100.0 * count(*) FILTER (WHERE s.score >= 4) / NULLIF(count(*) FILTER (WHERE " + answeredSv + "), 0))::numeric, 1)",
			Description: "Answers of 4 or 5 / answers x 100"},
		{Name: "surveys_declined", Label: "Surveys declined", Unit: UnitCount, Additive: true,
			Expr: "count(*) FILTER (WHERE s.status = 'declined')", Description: "Customers who said no or asked never to be surveyed"},
	})

	// --- wrapups: the wrap-up drafted at hang-up and what the agent did with it (P2-12, 080 rpt_wrapups) ----
	wu := &Source{
		Name: "wrapups", Label: "Wrap-ups", From: "rpt_wrapups w", TimeCol: "w.at",
		Scope:       &sourceScope{Expr: `w.queue_id::text = ANY({q}) OR w.agent_extension = ANY({e})`},
		Description: "One row per conversation with a wrap-up summary: when the draft was ready, whether the agent confirmed or edited it.",
		Dims: map[string]sourceDim{
			"channel":         {Expr: "w.channel"},
			"language":        {Expr: "w.language"},
			"extension":       {Expr: "w.agent_extension"},
			"queue":           {Expr: "w.queue_id", Filter: surveyQueueFilter},
			"contact_reason":  {Expr: "w.reason"},
			"wrap_up_outcome": {Expr: "w.disposition"},
			"wrap_up_method":  {Expr: "w.method"},
		},
	}
	addSource(c, wu, []*Metric{
		{Name: "wrapups_drafted", Label: "Wrap-ups drafted", Unit: UnitCount, Additive: true,
			Expr: "count(*) FILTER (WHERE w.generated_at IS NOT NULL)", Description: "Conversations whose wrap-up was drafted when they ended"},
		{Name: "wrapups_confirmed", Label: "Wrap-ups confirmed", Unit: UnitCount, Additive: true,
			Expr: "count(*) FILTER (WHERE w.status = 'confirmed')", Description: "Wrap-ups the agent saved"},
		{Name: "wrapups_edited", Label: "Wrap-ups edited", Unit: UnitCount, Additive: true,
			Expr: "count(*) FILTER (WHERE w.edited)", Description: "Confirmed wrap-ups where the agent changed the text, outcome or reason"},
		{Name: "wrapup_edited_pct", Label: "Edited wrap-ups %", Unit: UnitPercent,
			Expr:        "round((100.0 * count(*) FILTER (WHERE w.edited) / NULLIF(count(*) FILTER (WHERE w.edited IS NOT NULL), 0))::numeric, 1)",
			Description: "Edited / confirmed drafts x 100 (wrap-ups written without a draft are left out)"},
		{Name: "wrapup_ready_avg_seconds", Label: "Wrap-up ready after", Unit: UnitSeconds,
			Expr: "round(avg(w.ready_seconds)::numeric, 1)", Description: "Average seconds from the end of the conversation to the draft"},
		{Name: "wrapup_ready_5s_pct", Label: "Ready within 5 s %", Unit: UnitPercent,
			Expr:        "round((100.0 * count(*) FILTER (WHERE w.ready_seconds <= 5) / NULLIF(count(*) FILTER (WHERE w.ready_seconds IS NOT NULL), 0))::numeric, 1)",
			Description: "Drafts ready within 5 seconds of the end / drafts x 100"},
	})

	// --- qa: quality evaluations -------------------------------------------------------------
	e := &Source{
		Name: "qa", Label: "Quality evaluations", From: "rpt_qa_evaluations e", TimeCol: "e.evaluated_at",
		Scope:       &sourceScope{Expr: `e.queue_id::text = ANY({q}) OR e.extension = ANY({e})`},
		Description: "Quality evaluations (AI or human), latest version of each.",
		Dims: map[string]sourceDim{
			"queue":     {Expr: "e.queue_id", Filter: queueFilter},
			"agent":     {Expr: "e.agent_id", Filter: agentFilter},
			"scorecard": {Expr: "e.scorecard_name"},
			"evaluator": {Expr: "e.evaluator"},
			"sentiment": {Expr: "e.customer_sentiment"},
		},
	}
	addSource(c, e, []*Metric{
		{Name: "evaluations", Label: "Evaluations", Unit: UnitCount, Additive: true, Expr: "count(*)", Description: "Interactions evaluated"},
		{Name: "avg_quality_score_pct", Label: "Average quality score %", Unit: UnitPercent,
			Expr: "round(avg(e.score_pct)::numeric, 1)", Description: "Average scorecard score"},
		{Name: "quality_pass_rate_pct", Label: "Quality pass rate %", Unit: UnitPercent,
			Expr:        "round((100.0 * count(*) FILTER (WHERE e.passed) / NULLIF(count(*), 0))::numeric, 1)",
			Description: "Passed evaluations / evaluations x 100"},
		{Name: "quality_auto_fails", Label: "Auto-fails", Unit: UnitCount, Additive: true,
			Expr: "count(*) FILTER (WHERE e.auto_fail)", Description: "Evaluations failed by an auto-fail rule"},
		{Name: "negative_sentiment_pct", Label: "Negative sentiment %", Unit: UnitPercent,
			Expr:        "round((100.0 * count(*) FILTER (WHERE e.customer_sentiment = 'negative') / NULLIF(count(*) FILTER (WHERE e.customer_sentiment IS NOT NULL), 0))::numeric, 1)",
			Description: "Evaluations with negative customer sentiment / evaluations with a sentiment x 100"},
	})

	return c
}

func addSource(c *Catalog, s *Source, metrics []*Metric) {
	c.Sources[s.Name] = s
	for _, m := range metrics {
		m.Source = s.Name
		c.Metrics[m.Name] = m
		c.MetricOrder = append(c.MetricOrder, m.Name)
	}
}

// SourceDims lists the dimensions a source supports, time and cyclic included.
func (c *Catalog) SourceDims(src string) []string {
	s := c.Sources[src]
	var out []string
	for _, n := range c.DimOrder {
		d := c.Dimensions[n]
		if d.Kind != DimAttribute {
			out = append(out, n)
			continue
		}
		if _, ok := s.Dims[n]; ok {
			out = append(out, n)
		}
	}
	return out
}
