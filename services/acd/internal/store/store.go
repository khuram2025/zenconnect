// Package store keeps the ACD's configuration and history in PostgreSQL
// (tables acd_*, migration 006). Every tenant query runs in a transaction that
// starts with set_config('app.tenant_id', ..., true) (ADR 0003 section 6).
package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/khuram2025/zenconnect/services/acd/internal/engine"
)

// Store is the database layer.
type Store struct {
	Pool *pgxpool.Pool
	Log  *slog.Logger
}

// Open connects to PostgreSQL.
func Open(ctx context.Context, url string, log *slog.Logger) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	cfg.MaxConns = 8
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return &Store{Pool: pool, Log: log}, nil
}

// Close closes the pool.
func (s *Store) Close() { s.Pool.Close() }

// Ping checks the database.
func (s *Store) Ping(ctx context.Context) error { return s.Pool.Ping(ctx) }

// InTenant runs fn in a transaction scoped to one tenant.
func (s *Store) InTenant(ctx context.Context, tenantID string, fn func(pgx.Tx) error) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
	if _, err := tx.Exec(ctx, "SELECT set_config('app.tenant_id', $1, true)", tenantID); err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// TenantsWithConfig lists tenants that have ACD queues or agents.
func (s *Store) TenantsWithConfig(ctx context.Context) ([]string, error) {
	rows, err := s.Pool.Query(ctx, "SELECT t::text FROM acd_tenants_with_config() AS t")
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// ---------------------------------------------------------------------------
// API models
// ---------------------------------------------------------------------------

// Skill is a routing skill.
type Skill struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	Description *string   `json:"description"`
	CreatedAt   time.Time `json:"created_at"`
}

// SkillLevel links a queue or agent to a skill.
type SkillLevel struct {
	SkillID string `json:"skill_id"`
	Name    string `json:"name"`
	Level   int    `json:"level"`
}

// Queue is a queue as stored.
type Queue struct {
	ID              string   `json:"id"`
	Name            string   `json:"name"`
	DisplayName     string   `json:"display_name"`
	Number          *string  `json:"number"` // null for queues without voice
	Channels        []string `json:"channels"`
	AutoAnswer      bool     `json:"auto_answer"`
	Strategy        string   `json:"strategy"`
	DefaultPriority int      `json:"default_priority"`
	SLASeconds      int      `json:"sla_seconds"`
	// Targets (P1-10, migration 073): null = none set.
	ServiceLevelGoalPct  *float64       `json:"service_level_goal_pct"`
	AbandonLimitPct      *float64       `json:"abandon_limit_pct"`
	ShortAbandonSeconds  int            `json:"short_abandon_seconds"`
	RingTimeoutSeconds   int            `json:"ring_timeout_seconds"`
	WrapUpSeconds        int            `json:"wrap_up_seconds"`
	MaxWaitSeconds       int            `json:"max_wait_seconds"`
	MaxWaiting           int            `json:"max_waiting"`
	BullseyeStepSeconds  int            `json:"bullseye_step_seconds"`
	NoAnswerAway         bool           `json:"no_answer_away"`
	OverflowWhenNoAgents bool           `json:"overflow_when_no_agents"`
	Overflow             *engine.Target `json:"overflow"`
	Enabled              bool           `json:"enabled"`
	Skills               []SkillLevel   `json:"skills"`  // Level = min_level
	Members              []string       `json:"members"` // agent ids in member order
	// What waiting callers hear and the recording rule (ADR 0005 section 12).
	IntroPrompt            *string  `json:"intro_prompt"`
	ComfortPrompt          *string  `json:"comfort_prompt"`
	ComfortIntervalSeconds int      `json:"comfort_interval_seconds"`
	ComfortPrompts         []string `json:"comfort_prompts"`
	// Announcements with the built-in phrases (ADR 0005 section 15).
	AnnouncePosition        bool   `json:"announce_position"`
	AnnounceWait            bool   `json:"announce_wait"`
	AnnounceHoldMessage     bool   `json:"announce_hold_message"`
	AnnounceIntervalSeconds int    `json:"announce_interval_seconds"`
	AnnounceLanguages       string `json:"announce_languages"`
	PromptLanguage          string `json:"prompt_language"`
	Recording               string `json:"recording"`
	OptOutDigit             string `json:"opt_out_digit"`
	// Supervisors, notifications, callbacks, chat assignment (ADR 0005 section 13).
	SupervisorExtensions []string `json:"supervisor_extensions"`
	NotifyEmails         []string `json:"notify_emails"`
	NotifySupervisors    bool     `json:"notify_supervisors"`
	NotifyLostCalls      bool     `json:"notify_lost_calls"`
	NotifySLABreach      bool     `json:"notify_sla_breach"`
	NotifyCallbacks      string   `json:"notify_callbacks"`
	NotifyVoicemail      string   `json:"notify_voicemail"`
	CallbackEnabled      bool     `json:"callback_enabled"`
	CallbackDigit        string   `json:"callback_digit"`
	CallbackPrompt       *string  `json:"callback_prompt"`
	CallbackMaxAttempts  int      `json:"callback_max_attempts"`
	CallbackRetrySeconds int      `json:"callback_retry_seconds"`
	ChatAssignment       string   `json:"chat_assignment"`
	// Predictive routing (ADR 0005 section 14).
	PredictiveMode       string    `json:"predictive_mode"`
	PredictiveGoal       string    `json:"predictive_goal"`
	PredictiveControlPct int       `json:"predictive_control_pct"`
	CreatedAt            time.Time `json:"created_at"`
	UpdatedAt            time.Time `json:"updated_at"`
}

// Agent is an agent as stored.
type Agent struct {
	ID              string  `json:"id"`
	SipSubscriberID *int64  `json:"sip_subscriber_id"` // null for agents without a phone
	Extension       *string `json:"extension"`
	// UserID is the web user who works as this agent (agent desktop, chats).
	// For an agent with a phone it defaults to the user linked to that
	// extension (web_users.sip_subscriber_id); UserFromExtension says so.
	UserID            *string        `json:"user_id"`
	UserFromExtension bool           `json:"user_from_extension"`
	ownUserID         *string        // acd_agents.user_id as stored
	DisplayName       string         `json:"display_name"`
	Enabled           bool           `json:"enabled"`
	Skills            []SkillLevel   `json:"skills"`
	Capacity          map[string]int `json:"capacity"`
	CreatedAt         time.Time      `json:"created_at"`
	UpdatedAt         time.Time      `json:"updated_at"`
}

// Errors the API maps to problems.
var (
	ErrNotFound = errors.New("not found")
)

// ConflictError is a unique or foreign-key violation with an API code.
type ConflictError struct {
	Code, Detail string
}

func (e *ConflictError) Error() string { return e.Code + ": " + e.Detail }

// FieldError is a validation error on one field.
type FieldError struct {
	Field, Message string
}

func (e *FieldError) Error() string { return e.Field + ": " + e.Message }

func mapPgErr(err error) error {
	var pe *pgconn.PgError
	if !errors.As(err, &pe) {
		return err
	}
	switch pe.Code {
	case "23505":
		switch pe.ConstraintName {
		case "acd_queues_tenant_id_name_key":
			return &ConflictError{"queue_name_exists", "a queue with this name exists"}
		case "acd_queues_tenant_id_number_key":
			return &ConflictError{"queue_number_exists", "a queue with this number exists"}
		case "zc_dial_number_unique":
			// 044 guard: the number is already an IVR, extension or group of the tenant.
			return &ConflictError{"number_in_use", "this number is already used by an IVR, extension or group"}
		case "zc_feature_code_number":
			// 048 guard (feature codes branch): the number is a feature code of the tenant.
			return &ConflictError{"number_in_use", "this number is a feature code of the company"}
		case "acd_skills_tenant_id_name_key":
			return &ConflictError{"skill_exists", "a skill with this name exists"}
		case "acd_agents_tenant_id_sip_subscriber_id_key":
			return &ConflictError{"agent_exists", "this extension is already an agent"}
		case "acd_agents_user_key":
			return &ConflictError{"user_already_agent", "this user is already an agent"}
		}
		return &ConflictError{"conflict", pe.Message}
	case "23503":
		return &FieldError{"", "a referenced record does not exist in this tenant"}
	case "23514":
		return &FieldError{"", "a value is out of range (" + pe.ConstraintName + ")"}
	}
	return err
}

// ---------------------------------------------------------------------------
// Configuration load (for the engine)
// ---------------------------------------------------------------------------

// LoadConfig reads a tenant's queues and agents in engine form.
func (s *Store) LoadConfig(ctx context.Context, tenantID string) (engine.Config, error) {
	var cfg engine.Config
	err := s.InTenant(ctx, tenantID, func(tx pgx.Tx) error {
		qs, err := listQueues(ctx, tx, "")
		if err != nil {
			return err
		}
		as, err := listAgents(ctx, tx, "")
		if err != nil {
			return err
		}
		for _, q := range qs {
			cfg.Queues = append(cfg.Queues, QueueToEngine(q))
		}
		for _, a := range as {
			cfg.Agents = append(cfg.Agents, AgentToEngine(a))
		}
		return tx.QueryRow(ctx, "SELECT coalesce((SELECT demo FROM tenants WHERE id = $1), false)", tenantID).Scan(&cfg.Demo)
	})
	return cfg, err
}

// QueueToEngine converts a stored queue.
func QueueToEngine(q Queue) engine.QueueConfig {
	ec := engine.QueueConfig{
		ID: q.ID, Name: q.Name, DisplayName: q.DisplayName, Number: deref(q.Number), Strategy: engine.Strategy(q.Strategy),
		DefaultPriority: q.DefaultPriority, SLASeconds: q.SLASeconds, ShortAbandonSeconds: q.ShortAbandonSeconds,
		ServiceLevelGoalPct: q.ServiceLevelGoalPct, AbandonLimitPct: q.AbandonLimitPct,
		RingTimeoutSeconds: q.RingTimeoutSeconds, WrapUpSeconds: q.WrapUpSeconds, MaxWaitSeconds: q.MaxWaitSeconds,
		MaxWaiting: q.MaxWaiting, BullseyeStepSeconds: q.BullseyeStepSeconds, NoAnswerAway: q.NoAnswerAway,
		OverflowWhenNoAgents: q.OverflowWhenNoAgents, Overflow: q.Overflow, Enabled: q.Enabled,
		AutoAnswer: q.AutoAnswer, Skills: map[string]int{}, Members: map[string]bool{}, Channels: map[string]bool{},
		MemberOrder: append([]string(nil), q.Members...), IntroPrompt: deref(q.IntroPrompt), ComfortPrompt: deref(q.ComfortPrompt),
		ComfortPrompts: append([]string(nil), q.ComfortPrompts...), AnnouncePosition: q.AnnouncePosition,
		AnnounceWait: q.AnnounceWait, AnnounceHoldMessage: q.AnnounceHoldMessage,
		AnnounceIntervalSeconds: q.AnnounceIntervalSeconds, AnnounceLanguages: q.AnnounceLanguages,
		ComfortIntervalSeconds: q.ComfortIntervalSeconds, PromptLanguage: q.PromptLanguage, Recording: q.Recording,
		OptOutDigit: q.OptOutDigit, SupervisorExtensions: append([]string(nil), q.SupervisorExtensions...),
		NotifyEmails: append([]string(nil), q.NotifyEmails...), NotifySupervisors: q.NotifySupervisors,
		NotifyLostCalls: q.NotifyLostCalls, NotifySLABreach: q.NotifySLABreach, NotifyCallbacks: q.NotifyCallbacks,
		NotifyVoicemail: q.NotifyVoicemail, CallbackEnabled: q.CallbackEnabled, CallbackDigit: q.CallbackDigit,
		CallbackPrompt: deref(q.CallbackPrompt), CallbackMaxAttempts: q.CallbackMaxAttempts,
		CallbackRetrySeconds: q.CallbackRetrySeconds, ChatAssignment: q.ChatAssignment,
		PredictiveMode: q.PredictiveMode, PredictiveGoal: q.PredictiveGoal, PredictiveControlPct: q.PredictiveControlPct,
	}
	for _, ch := range q.Channels {
		ec.Channels[ch] = true
	}
	for _, sk := range q.Skills {
		ec.Skills[sk.Name] = sk.Level
	}
	for _, m := range q.Members {
		ec.Members[m] = true
	}
	return ec
}

// AgentToEngine converts a stored agent.
func AgentToEngine(a Agent) engine.AgentConfig {
	ec := engine.AgentConfig{ID: a.ID, Extension: deref(a.Extension), DisplayName: a.DisplayName, Enabled: a.Enabled,
		Skills: map[string]int{}, Capacity: map[string]int{}}
	for ch, n := range a.Capacity {
		ec.Capacity[ch] = n
	}
	if a.UserID != nil {
		ec.UserID = *a.UserID
	}
	for _, sk := range a.Skills {
		ec.Skills[sk.Name] = sk.Level
	}
	return ec
}

// LiveState is what the engine needs after a restart.
type LiveState struct {
	Agents   []engine.AgentStatusRecord
	Contacts []engine.ContactRecord
	Day      map[string]engine.DayCounters
	Answered map[string]int
}

// LoadLive reads agent statuses, live contacts and today's counters.
func (s *Store) LoadLive(ctx context.Context, tenantID string, dayStart time.Time) (LiveState, error) {
	ls := LiveState{Day: map[string]engine.DayCounters{}, Answered: map[string]int{}}
	err := s.InTenant(ctx, tenantID, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT agent_id::text, state, coalesce(reason, ''), coalesce(pending_state, ''),
		        coalesce(pending_reason, ''), since, coalesce(contact_id::text, '') FROM acd_agent_status`)
		if err != nil {
			return err
		}
		for rows.Next() {
			var r engine.AgentStatusRecord
			var st, pst string
			if err := rows.Scan(&r.AgentID, &st, &r.Reason, &pst, &r.PendingReason, &r.Since, &r.ContactID); err != nil {
				return err
			}
			r.State, r.PendingState = engine.AgentState(st), engine.AgentState(pst)
			ls.Agents = append(ls.Agents, r)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		rows, err = tx.Query(ctx, `SELECT id::text, coalesce(queue_id::text, ''), channel, coalesce(call_id, ''),
		        coalesce(conversation_id, ''), coalesce(caller_number, ''),
		        coalesce(caller_name, ''), coalesce(language, ''), coalesce(intent, ''), priority, required_skills,
		        max_wait_seconds, on_timeout, coalesce(preferred_extension, ''), coalesce(preferred_agent_id::text, ''),
		        sticky_until, status, attempts, hops, enqueued_at, queue_entered_at, coalesce(agent_id::text, ''), answered_at,
		        callback, callback_requested_at, callback_attempts, callback_not_before, coalesce(callback_call_id, ''),
		        coalesce(callback_last_cause, ''), wait_seconds, within_sla
		   FROM acd_contacts WHERE status <> 'ended' ORDER BY enqueued_at`)
		if err != nil {
			return err
		}
		for rows.Next() {
			var r engine.ContactRecord
			var onTimeout []byte
			if err := rows.Scan(&r.ID, &r.QueueID, &r.Channel, &r.CallID, &r.ConversationID, &r.CallerNumber,
				&r.CallerName, &r.Language, &r.Intent, &r.Priority, &r.RequiredSkills, &r.MaxWaitSeconds, &onTimeout,
				&r.PreferredExtension, &r.PreferredAgentID, &r.StickyUntil, &r.Status, &r.Attempts, &r.Hops,
				&r.EnqueuedAt, &r.QueueEnteredAt, &r.AgentID, &r.AnsweredAt, &r.Callback, &r.CallbackRequestedAt,
				&r.CallbackAttempts, &r.CallbackNotBefore, &r.CallbackCallID, &r.CallbackLastCause, &r.WaitSeconds,
				&r.WithinSLA); err != nil {
				return err
			}
			if len(onTimeout) > 0 {
				r.OnTimeout = &engine.Target{}
				_ = json.Unmarshal(onTimeout, r.OnTimeout)
			}
			ls.Contacts = append(ls.Contacts, r)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		// Today's counters by the contact's current (final) queue.
		rows, err = tx.Query(ctx, `SELECT queue_id::text,
		        count(*),
		        count(*) FILTER (WHERE answered_at IS NOT NULL),
		        count(*) FILTER (WHERE outcome = 'abandoned'),
		        count(*) FILTER (WHERE outcome = 'abandoned' AND short_abandon),
		        count(*) FILTER (WHERE outcome = 'overflowed'),
		        count(*) FILTER (WHERE within_sla),
		        count(*) FILTER (WHERE outcome = 'completed' AND talk_seconds IS NOT NULL),
		        coalesce(sum(wait_seconds) FILTER (WHERE answered_at IS NOT NULL), 0),
		        coalesce(sum(talk_seconds) FILTER (WHERE outcome = 'completed'), 0)
		   FROM acd_contacts WHERE enqueued_at >= $1 AND queue_id IS NOT NULL GROUP BY queue_id`, dayStart)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			var d engine.DayCounters
			if err := rows.Scan(&id, &d.Offered, &d.Answered, &d.Abandoned, &d.ShortAbandoned, &d.Overflowed,
				&d.AnsweredWithinSLA, &d.Completed, &d.WaitSecondsAnswered, &d.TalkSeconds); err != nil {
				return err
			}
			ls.Day[id] = d
		}
		if err := rows.Err(); err != nil {
			return err
		}
		rows, err = tx.Query(ctx, `SELECT agent_id::text, count(*) FROM acd_contacts
		  WHERE enqueued_at >= $1 AND answered_at IS NOT NULL AND agent_id IS NOT NULL GROUP BY agent_id`, dayStart)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			var n int
			if err := rows.Scan(&id, &n); err != nil {
				return err
			}
			ls.Answered[id] = n
		}
		return rows.Err()
	})
	return ls, err
}

// ---------------------------------------------------------------------------
// Write-through of live state
// ---------------------------------------------------------------------------

// SaveContact upserts a contact row.
func (s *Store) SaveContact(ctx context.Context, tenantID string, r engine.ContactRecord) error {
	return s.InTenant(ctx, tenantID, func(tx pgx.Tx) error {
		ch := r.Channel
		if ch == "" {
			ch = engine.ChannelVoice
		}
		_, err := tx.Exec(ctx, `INSERT INTO acd_contacts (id, tenant_id, queue_id, call_id, caller_number, caller_name,
		    language, intent, priority, required_skills, max_wait_seconds, on_timeout, preferred_extension, sticky_until,
		    status, outcome, agent_id, attempts, hops, enqueued_at, queue_entered_at, answered_at, ended_at, wait_seconds,
		    talk_seconds, within_sla, short_abandon, overflow_target, channel, conversation_id, preferred_agent_id,
		    callback, callback_requested_at, callback_attempts, callback_not_before, callback_call_id,
		    callback_last_cause, updated_at)
		  VALUES ($1, $2, $3, nullif($4, ''), nullif($5, ''), nullif($6, ''), nullif($7, ''), nullif($8, ''), $9, $10,
		    $11, $12, nullif($13, ''), $14, $15, nullif($16, ''), $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27,
		    $28, $29, nullif($30, ''), $31, $32, $33, $34, $35, nullif($36, ''), nullif($37, ''), now())
		  ON CONFLICT (id) DO UPDATE SET queue_id = EXCLUDED.queue_id, priority = EXCLUDED.priority,
		    max_wait_seconds = EXCLUDED.max_wait_seconds, on_timeout = EXCLUDED.on_timeout, status = EXCLUDED.status,
		    outcome = EXCLUDED.outcome, agent_id = coalesce(EXCLUDED.agent_id, acd_contacts.agent_id),
		    attempts = EXCLUDED.attempts, hops = EXCLUDED.hops, queue_entered_at = EXCLUDED.queue_entered_at,
		    answered_at = EXCLUDED.answered_at, ended_at = EXCLUDED.ended_at, wait_seconds = EXCLUDED.wait_seconds,
		    talk_seconds = EXCLUDED.talk_seconds, within_sla = EXCLUDED.within_sla,
		    short_abandon = EXCLUDED.short_abandon, overflow_target = EXCLUDED.overflow_target,
		    callback = EXCLUDED.callback, callback_requested_at = EXCLUDED.callback_requested_at,
		    callback_attempts = EXCLUDED.callback_attempts, callback_not_before = EXCLUDED.callback_not_before,
		    callback_call_id = coalesce(EXCLUDED.callback_call_id, acd_contacts.callback_call_id),
		    callback_last_cause = EXCLUDED.callback_last_cause, updated_at = now()`,
			r.ID, tenantID, nullUUID(r.QueueID), r.CallID, r.CallerNumber, r.CallerName, r.Language, r.Intent, r.Priority,
			nonNil(r.RequiredSkills), r.MaxWaitSeconds, jsonOrNil(r.OnTimeout), r.PreferredExtension, r.StickyUntil,
			r.Status, r.Outcome, nullUUID(r.AgentID), r.Attempts, r.Hops, r.EnqueuedAt, r.QueueEnteredAt, r.AnsweredAt,
			r.EndedAt, r.WaitSeconds, r.TalkSeconds, r.WithinSLA, r.ShortAbandon, jsonOrNil(r.OverflowTarget),
			ch, r.ConversationID, nullUUID(r.PreferredAgentID), r.Callback, r.CallbackRequestedAt, r.CallbackAttempts,
			r.CallbackNotBefore, r.CallbackCallID, r.CallbackLastCause)
		return err
	})
}

// SaveAgentStatus upserts the agent's current state and, when the state or
// reason changed, closes the open history interval and opens a new one.
func (s *Store) SaveAgentStatus(ctx context.Context, tenantID string, r engine.AgentStatusRecord) error {
	return s.InTenant(ctx, tenantID, func(tx pgx.Tx) error {
		var prevState, prevReason string
		err := tx.QueryRow(ctx, `SELECT state, coalesce(reason, '') FROM acd_agent_state_log
		  WHERE agent_id = $1 AND ended_at IS NULL`, r.AgentID).Scan(&prevState, &prevReason)
		changed := errors.Is(err, pgx.ErrNoRows) || prevState != string(r.State) || prevReason != r.Reason
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		// The agent may just have been deleted (its final logged_out); then there is nothing to keep.
		tag, err := tx.Exec(ctx, `INSERT INTO acd_agent_status (tenant_id, agent_id, state, reason, pending_state, pending_reason, since, contact_id)
		  SELECT $1, $2, $3, nullif($4, ''), nullif($5, ''), nullif($6, ''), $7, $8
		   WHERE EXISTS (SELECT 1 FROM acd_agents WHERE id = $2)
		  ON CONFLICT (agent_id) DO UPDATE SET state = EXCLUDED.state, reason = EXCLUDED.reason,
		    pending_state = EXCLUDED.pending_state, pending_reason = EXCLUDED.pending_reason,
		    since = EXCLUDED.since, contact_id = EXCLUDED.contact_id`,
			tenantID, r.AgentID, string(r.State), r.Reason, string(r.PendingState), r.PendingReason, r.Since, nullUUID(r.ContactID))
		if err != nil {
			return err
		}
		if !changed || tag.RowsAffected() == 0 {
			return nil
		}
		if _, err := tx.Exec(ctx, `UPDATE acd_agent_state_log SET ended_at = $2 WHERE agent_id = $1 AND ended_at IS NULL`,
			r.AgentID, r.Since); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO acd_agent_state_log (tenant_id, agent_id, state, reason, started_at, contact_id)
		  VALUES ($1, $2, $3, nullif($4, ''), $5, $6)`, tenantID, r.AgentID, string(r.State), r.Reason, r.Since, nullUUID(r.ContactID))
		return err
	})
}

func nullUUID(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func jsonOrNil(t *engine.Target) any {
	if t == nil {
		return nil
	}
	b, _ := json.Marshal(t)
	return b
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// Writer applies engine write-throughs in order on one goroutine, so the
// engine never waits for the database.
type Writer struct {
	s  *Store
	ch chan func(context.Context) error
}

// NewWriter starts a writer with a bounded backlog.
func NewWriter(ctx context.Context, s *Store, backlog int) *Writer {
	w := &Writer{s: s, ch: make(chan func(context.Context) error, backlog)}
	go w.run(ctx)
	return w
}

func (w *Writer) run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			// Drain what is queued, briefly.
			dctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			for {
				select {
				case fn := <-w.ch:
					_ = fn(dctx)
				default:
					cancel()
					return
				}
			}
		case fn := <-w.ch:
			var err error
			for attempt := 0; attempt < 3; attempt++ {
				if err = fn(ctx); err == nil {
					break
				}
				time.Sleep(time.Duration(attempt+1) * 200 * time.Millisecond)
			}
			if err != nil {
				w.s.Log.Error("acd write failed", "err", err)
			}
		}
	}
}

func (w *Writer) push(fn func(context.Context) error) {
	select {
	case w.ch <- fn:
	default:
		w.s.Log.Error("acd write backlog full; dropping a write")
	}
}

// SaveContact queues a contact write.
func (w *Writer) SaveContact(tenantID string, r engine.ContactRecord) {
	w.push(func(ctx context.Context) error { return w.s.SaveContact(ctx, tenantID, r) })
}

// SaveAgentStatus queues an agent status write.
func (w *Writer) SaveAgentStatus(tenantID string, r engine.AgentStatusRecord) {
	w.push(func(ctx context.Context) error { return w.s.SaveAgentStatus(ctx, tenantID, r) })
}

// Flush waits until everything queued so far is written (tests, shutdown).
func (w *Writer) Flush(ctx context.Context) error {
	done := make(chan struct{})
	w.push(func(context.Context) error { close(done); return nil })
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("flush: %w", ctx.Err())
	}
}
