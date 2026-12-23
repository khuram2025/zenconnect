package store

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/acd/internal/engine"
)

var (
	nameRe   = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)
	numberRe = regexp.MustCompile(`^80[0-9]{2}$`)
	extRe    = regexp.MustCompile(`^[0-9]{3,6}$`)
	promptRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	langRe   = regexp.MustCompile(`^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$`)
	digitRe  = regexp.MustCompile(`^[0-9]$`)
	supExtRe = regexp.MustCompile(`^[0-9]{2,8}$`)
	// notifyEmailRe is deliberately plain: one address, no display name, no spaces or angle brackets.
	notifyEmailRe  = regexp.MustCompile(`^[a-z0-9.!#$%&'*+/=?^_{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$`)
	voicemailModes = map[string]bool{"off": true, "notify": true, "attach": true, "attach_delete": true}
	uuidRe         = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
)

// ValidUUID reports whether s is a lower-case UUID.
func ValidUUID(s string) bool { return uuidRe.MatchString(s) }

// SkillRef names a skill and a level in API input.
type SkillRef struct {
	Name  string `json:"name"`
	Level int    `json:"level"`
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

// SkillInput is the body of POST/PATCH skills.
type SkillInput struct {
	Name        *string `json:"name"`
	Description *string `json:"description"`
}

const skillCols = `id::text, name, description, created_at`

func scanSkill(row pgx.Row) (Skill, error) {
	var s Skill
	err := row.Scan(&s.ID, &s.Name, &s.Description, &s.CreatedAt)
	return s, err
}

// ListSkills lists a tenant's skills by name.
func (s *Store) ListSkills(ctx context.Context, tid string) ([]Skill, error) {
	out := []Skill{}
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+skillCols+` FROM acd_skills ORDER BY name`)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Skill, error) { return scanSkill(r) })
		return err
	})
	return out, err
}

// CreateSkill adds a skill.
func (s *Store) CreateSkill(ctx context.Context, tid string, in SkillInput) (Skill, error) {
	if in.Name == nil || !nameRe.MatchString(*in.Name) {
		return Skill{}, &FieldError{"name", "required, snake_case, at most 40 characters (e.g. lang_ar)"}
	}
	if err := checkDescription(in.Description); err != nil {
		return Skill{}, err
	}
	var out Skill
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		out, err = scanSkill(tx.QueryRow(ctx, `INSERT INTO acd_skills (tenant_id, name, description)
		  VALUES ($1, $2, nullif($3, '')) RETURNING `+skillCols, tid, *in.Name, deref(in.Description)))
		return err
	})
	return out, mapPgErr(err)
}

// UpdateSkill renames a skill or changes its description.
func (s *Store) UpdateSkill(ctx context.Context, tid, id string, in SkillInput) (Skill, error) {
	if in.Name != nil && !nameRe.MatchString(*in.Name) {
		return Skill{}, &FieldError{"name", "snake_case, at most 40 characters"}
	}
	if err := checkDescription(in.Description); err != nil {
		return Skill{}, err
	}
	var out Skill
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		out, err = scanSkill(tx.QueryRow(ctx, `UPDATE acd_skills SET name = coalesce($2, name),
		    description = CASE WHEN $3::boolean THEN nullif($4, '') ELSE description END
		  WHERE id = $1 RETURNING `+skillCols, id, in.Name, in.Description != nil, deref(in.Description)))
		return err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Skill{}, ErrNotFound
	}
	return out, mapPgErr(err)
}

// DeleteSkill removes a skill from the tenant, its queues and its agents.
func (s *Store) DeleteSkill(ctx context.Context, tid, id string) error {
	return s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `DELETE FROM acd_skills WHERE id = $1`, id)
		if err == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	})
}

func checkDescription(d *string) error {
	if d != nil && len(*d) > 500 {
		return &FieldError{"description", "at most 500 characters"}
	}
	return nil
}

// resolveSkills maps skill names to ids; unknown names are a field error.
func resolveSkills(ctx context.Context, tx pgx.Tx, field string, refs []SkillRef) (map[string]string, error) {
	ids := map[string]string{}
	seen := map[string]bool{}
	for i, r := range refs {
		if r.Level < 1 || r.Level > 5 {
			return nil, &FieldError{field, "level must be 1-5 (" + r.Name + ")"}
		}
		if seen[r.Name] {
			return nil, &FieldError{field, "skill listed twice: " + r.Name}
		}
		seen[r.Name] = true
		var id string
		err := tx.QueryRow(ctx, `SELECT id::text FROM acd_skills WHERE name = $1`, r.Name).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, &FieldError{field, "unknown skill: " + r.Name + " (create it first)"}
		}
		if err != nil {
			return nil, err
		}
		ids[r.Name] = id
		_ = i
	}
	return ids, nil
}

// ---------------------------------------------------------------------------
// Queues
// ---------------------------------------------------------------------------

// QueueInput is the body of POST/PATCH queues. Absent fields keep their value.
type QueueInput struct {
	Name                 *string         `json:"name"`
	DisplayName          *string         `json:"display_name"`
	Number               *string         `json:"number"` // "" clears it (queues without voice)
	Channels             *[]string       `json:"channels"`
	AutoAnswer           *bool           `json:"auto_answer"`
	Strategy             *string         `json:"strategy"`
	DefaultPriority      *int            `json:"default_priority"`
	SLASeconds           *int            `json:"sla_seconds"`
	ServiceLevelGoalPct  json.RawMessage `json:"service_level_goal_pct"` // percent, or null for none
	AbandonLimitPct      json.RawMessage `json:"abandon_limit_pct"`      // percent, or null for none
	ShortAbandonSeconds  *int            `json:"short_abandon_seconds"`
	RingTimeoutSeconds   *int            `json:"ring_timeout_seconds"`
	WrapUpSeconds        *int            `json:"wrap_up_seconds"`
	MaxWaitSeconds       *int            `json:"max_wait_seconds"`
	MaxWaiting           *int            `json:"max_waiting"`
	BullseyeStepSeconds  *int            `json:"bullseye_step_seconds"`
	NoAnswerAway         *bool           `json:"no_answer_away"`
	OverflowWhenNoAgents *bool           `json:"overflow_when_no_agents"`
	Overflow             json.RawMessage `json:"overflow"` // object, or null to clear
	Enabled              *bool           `json:"enabled"`
	Skills               *[]SkillRef     `json:"skills"`  // level = minimum level
	Members              *[]string       `json:"members"` // agent ids, in member order
	// Prompts are recording names (ivr_prompts.name); "" clears one.
	IntroPrompt             *string   `json:"intro_prompt"`
	ComfortPrompt           *string   `json:"comfort_prompt"`
	ComfortIntervalSeconds  *int      `json:"comfort_interval_seconds"`
	ComfortPrompts          *[]string `json:"comfort_prompts"` // played in turn after comfort_prompt
	AnnouncePosition        *bool     `json:"announce_position"`
	AnnounceWait            *bool     `json:"announce_wait"`
	AnnounceHoldMessage     *bool     `json:"announce_hold_message"`
	AnnounceIntervalSeconds *int      `json:"announce_interval_seconds"`
	AnnounceLanguages       *string   `json:"announce_languages"`
	PromptLanguage          *string   `json:"prompt_language"`
	Recording               *string   `json:"recording"`
	OptOutDigit             *string   `json:"opt_out_digit"`
	SupervisorExtensions    *[]string `json:"supervisor_extensions"`
	NotifyEmails            *[]string `json:"notify_emails"`
	NotifySupervisors       *bool     `json:"notify_supervisors"`
	NotifyLostCalls         *bool     `json:"notify_lost_calls"`
	NotifySLABreach         *bool     `json:"notify_sla_breach"`
	NotifyCallbacks         *string   `json:"notify_callbacks"`
	NotifyVoicemail         *string   `json:"notify_voicemail"`
	CallbackEnabled         *bool     `json:"callback_enabled"`
	CallbackDigit           *string   `json:"callback_digit"`
	CallbackPrompt          *string   `json:"callback_prompt"` // "" clears it
	CallbackMaxAttempts     *int      `json:"callback_max_attempts"`
	CallbackRetrySeconds    *int      `json:"callback_retry_seconds"`
	ChatAssignment          *string   `json:"chat_assignment"`
	PredictiveMode          *string   `json:"predictive_mode"`
	PredictiveGoal          *string   `json:"predictive_goal"`
	PredictiveControlPct    *int      `json:"predictive_control_pct"`
}

const queueCols = `q.id::text, q.name, q.display_name, q.number, q.channels, q.auto_answer, q.strategy, q.default_priority, q.sla_seconds,
  q.short_abandon_seconds, q.ring_timeout_seconds, q.wrap_up_seconds, q.max_wait_seconds, q.max_waiting,
  q.bullseye_step_seconds, q.no_answer_away, q.overflow_when_no_agents, q.overflow_type, q.overflow_value,
  q.enabled, q.created_at, q.updated_at, q.intro_prompt, q.comfort_prompt, q.comfort_interval_seconds,
  q.prompt_language, q.recording, q.opt_out_digit, q.supervisor_extensions, q.notify_emails, q.notify_supervisors,
  q.notify_lost_calls, q.notify_sla_breach, q.notify_callbacks, q.notify_voicemail, q.callback_enabled,
  q.callback_digit, q.callback_prompt, q.callback_max_attempts, q.callback_retry_seconds, q.chat_assignment,
  q.predictive_mode, q.predictive_goal, q.predictive_control_pct,
  q.service_level_goal_pct::float8, q.abandon_limit_pct::float8, q.comfort_prompts, q.announce_position,
  q.announce_wait, q.announce_hold_message, q.announce_interval_seconds, q.announce_languages,
  coalesce((SELECT json_agg(json_build_object('skill_id', s.id, 'name', s.name, 'level', qs.min_level) ORDER BY s.name)
              FROM acd_queue_skills qs JOIN acd_skills s ON s.id = qs.skill_id WHERE qs.queue_id = q.id), '[]'),
  coalesce((SELECT json_agg(m.agent_id ORDER BY m.position, m.agent_id) FROM acd_queue_members m WHERE m.queue_id = q.id), '[]')`

func listQueues(ctx context.Context, tx pgx.Tx, id string) ([]Queue, error) {
	sql := `SELECT ` + queueCols + ` FROM acd_queues q`
	args := []any{}
	if id != "" {
		sql += ` WHERE q.id = $1`
		args = append(args, id)
	}
	rows, err := tx.Query(ctx, sql+` ORDER BY q.name`, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Queue, error) {
		var q Queue
		var ot, ov *string
		var skills, members []byte
		err := r.Scan(&q.ID, &q.Name, &q.DisplayName, &q.Number, &q.Channels, &q.AutoAnswer, &q.Strategy, &q.DefaultPriority, &q.SLASeconds,
			&q.ShortAbandonSeconds, &q.RingTimeoutSeconds, &q.WrapUpSeconds, &q.MaxWaitSeconds, &q.MaxWaiting,
			&q.BullseyeStepSeconds, &q.NoAnswerAway, &q.OverflowWhenNoAgents, &ot, &ov, &q.Enabled, &q.CreatedAt,
			&q.UpdatedAt, &q.IntroPrompt, &q.ComfortPrompt, &q.ComfortIntervalSeconds, &q.PromptLanguage,
			&q.Recording, &q.OptOutDigit, &q.SupervisorExtensions, &q.NotifyEmails, &q.NotifySupervisors,
			&q.NotifyLostCalls, &q.NotifySLABreach, &q.NotifyCallbacks, &q.NotifyVoicemail, &q.CallbackEnabled,
			&q.CallbackDigit, &q.CallbackPrompt, &q.CallbackMaxAttempts, &q.CallbackRetrySeconds, &q.ChatAssignment,
			&q.PredictiveMode, &q.PredictiveGoal, &q.PredictiveControlPct,
			&q.ServiceLevelGoalPct, &q.AbandonLimitPct, &q.ComfortPrompts, &q.AnnouncePosition, &q.AnnounceWait,
			&q.AnnounceHoldMessage, &q.AnnounceIntervalSeconds, &q.AnnounceLanguages, &skills, &members)
		if err != nil {
			return q, err
		}
		if ot != nil {
			q.Overflow = &engine.Target{Type: *ot, Value: deref(ov)}
		}
		if err := json.Unmarshal(skills, &q.Skills); err != nil {
			return q, err
		}
		return q, json.Unmarshal(members, &q.Members)
	})
}

// ListQueues lists a tenant's queues.
func (s *Store) ListQueues(ctx context.Context, tid string) ([]Queue, error) {
	out := []Queue{}
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		out, err = listQueues(ctx, tx, "")
		return err
	})
	return out, err
}

// GetQueue returns one queue.
func (s *Store) GetQueue(ctx context.Context, tid, id string) (Queue, error) {
	var out Queue
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		qs, err := listQueues(ctx, tx, id)
		if err != nil {
			return err
		}
		if len(qs) == 0 {
			return ErrNotFound
		}
		out = qs[0]
		return nil
	})
	return out, err
}

func defaultQueue() Queue {
	return Queue{
		Strategy: string(engine.LongestIdle), SLASeconds: 20, ShortAbandonSeconds: 5, RingTimeoutSeconds: 20,
		WrapUpSeconds: 10, NoAnswerAway: true, Enabled: true, Channels: []string{engine.ChannelVoice},
		ComfortIntervalSeconds: 30, PromptLanguage: "en", Recording: engine.RecordingPolicy, OptOutDigit: "3",
		SupervisorExtensions: []string{}, NotifyEmails: []string{}, NotifySupervisors: true, NotifyCallbacks: "off",
		NotifyVoicemail: "off", CallbackDigit: "2", CallbackMaxAttempts: 3, CallbackRetrySeconds: 120,
		ChatAssignment: engine.ChatAssignACD,
		PredictiveMode: engine.PredictiveOff, PredictiveGoal: engine.GoalResolution, PredictiveControlPct: 20,
		ComfortPrompts: []string{}, AnnounceIntervalSeconds: 60,
		AnnounceLanguages: engine.AnnounceCaller,
	}
}

// applyQueueInput merges in into q and validates the result.
func applyQueueInput(q *Queue, in QueueInput) error {
	set := func(dst *int, src *int) {
		if src != nil {
			*dst = *src
		}
	}
	if in.Name != nil {
		q.Name = *in.Name
	}
	if in.DisplayName != nil {
		q.DisplayName = strings.TrimSpace(*in.DisplayName)
	}
	if in.Number != nil {
		if *in.Number == "" {
			q.Number = nil
		} else {
			n := *in.Number
			q.Number = &n
		}
	}
	if in.Channels != nil {
		seen := map[string]bool{}
		q.Channels = []string{}
		for _, ch := range engine.Channels { // keep display order
			for _, x := range *in.Channels {
				if x == ch && !seen[ch] {
					seen[ch] = true
					q.Channels = append(q.Channels, ch)
				}
			}
		}
		for _, x := range *in.Channels {
			if !engine.ValidChannel(x) {
				return &FieldError{"channels", "each one of " + strings.Join(engine.Channels, ", ")}
			}
		}
		if len(q.Channels) == 0 {
			return &FieldError{"channels", "at least one channel"}
		}
	}
	if in.AutoAnswer != nil {
		q.AutoAnswer = *in.AutoAnswer
	}
	if in.Strategy != nil {
		q.Strategy = *in.Strategy
	}
	set(&q.DefaultPriority, in.DefaultPriority)
	set(&q.SLASeconds, in.SLASeconds)
	if err := setPct(&q.ServiceLevelGoalPct, in.ServiceLevelGoalPct, "service_level_goal_pct", false); err != nil {
		return err
	}
	if err := setPct(&q.AbandonLimitPct, in.AbandonLimitPct, "abandon_limit_pct", true); err != nil {
		return err
	}
	set(&q.ShortAbandonSeconds, in.ShortAbandonSeconds)
	set(&q.RingTimeoutSeconds, in.RingTimeoutSeconds)
	set(&q.WrapUpSeconds, in.WrapUpSeconds)
	set(&q.MaxWaitSeconds, in.MaxWaitSeconds)
	set(&q.MaxWaiting, in.MaxWaiting)
	set(&q.BullseyeStepSeconds, in.BullseyeStepSeconds)
	if in.NoAnswerAway != nil {
		q.NoAnswerAway = *in.NoAnswerAway
	}
	if in.OverflowWhenNoAgents != nil {
		q.OverflowWhenNoAgents = *in.OverflowWhenNoAgents
	}
	if in.Enabled != nil {
		q.Enabled = *in.Enabled
	}
	if len(in.Overflow) > 0 {
		if string(in.Overflow) == "null" {
			q.Overflow = nil
		} else {
			var t engine.Target
			if err := json.Unmarshal(in.Overflow, &t); err != nil {
				return &FieldError{"overflow", "must be {type, value} or null"}
			}
			q.Overflow = &t
		}
	}
	setPrompt := func(dst **string, src *string) {
		if src != nil {
			if *src == "" {
				*dst = nil
			} else {
				v := *src
				*dst = &v
			}
		}
	}
	setPrompt(&q.IntroPrompt, in.IntroPrompt)
	setPrompt(&q.ComfortPrompt, in.ComfortPrompt)
	set(&q.ComfortIntervalSeconds, in.ComfortIntervalSeconds)
	if in.ComfortPrompts != nil {
		q.ComfortPrompts = append([]string{}, *in.ComfortPrompts...)
	}
	set(&q.AnnounceIntervalSeconds, in.AnnounceIntervalSeconds)
	if in.AnnounceLanguages != nil {
		q.AnnounceLanguages = *in.AnnounceLanguages
	}
	if in.PromptLanguage != nil {
		q.PromptLanguage = *in.PromptLanguage
	}
	if in.Recording != nil {
		q.Recording = *in.Recording
	}
	if in.OptOutDigit != nil {
		q.OptOutDigit = *in.OptOutDigit
	}
	if in.SupervisorExtensions != nil {
		q.SupervisorExtensions = dedupeStrings(*in.SupervisorExtensions)
	}
	if in.NotifyEmails != nil {
		q.NotifyEmails = []string{}
		for _, m := range *in.NotifyEmails {
			q.NotifyEmails = append(q.NotifyEmails, strings.ToLower(strings.TrimSpace(m)))
		}
		q.NotifyEmails = dedupeStrings(q.NotifyEmails)
	}
	setBool := func(dst *bool, src *bool) {
		if src != nil {
			*dst = *src
		}
	}
	setBool(&q.NotifySupervisors, in.NotifySupervisors)
	setBool(&q.NotifyLostCalls, in.NotifyLostCalls)
	setBool(&q.NotifySLABreach, in.NotifySLABreach)
	setBool(&q.CallbackEnabled, in.CallbackEnabled)
	setBool(&q.AnnouncePosition, in.AnnouncePosition)
	setBool(&q.AnnounceWait, in.AnnounceWait)
	setBool(&q.AnnounceHoldMessage, in.AnnounceHoldMessage)
	if in.NotifyCallbacks != nil {
		q.NotifyCallbacks = *in.NotifyCallbacks
	}
	if in.NotifyVoicemail != nil {
		q.NotifyVoicemail = *in.NotifyVoicemail
	}
	if in.CallbackDigit != nil {
		q.CallbackDigit = *in.CallbackDigit
	}
	setPrompt(&q.CallbackPrompt, in.CallbackPrompt)
	set(&q.CallbackMaxAttempts, in.CallbackMaxAttempts)
	set(&q.CallbackRetrySeconds, in.CallbackRetrySeconds)
	if in.ChatAssignment != nil {
		q.ChatAssignment = *in.ChatAssignment
	}
	if in.PredictiveMode != nil {
		q.PredictiveMode = *in.PredictiveMode
	}
	if in.PredictiveGoal != nil {
		q.PredictiveGoal = *in.PredictiveGoal
	}
	set(&q.PredictiveControlPct, in.PredictiveControlPct)
	if q.DisplayName == "" && q.Name != "" {
		q.DisplayName = q.Name
	}
	rng := func(field string, v, lo, hi int) error {
		if v < lo || v > hi {
			return &FieldError{field, "must be between " + itoa(lo) + " and " + itoa(hi)}
		}
		return nil
	}
	switch {
	case !nameRe.MatchString(q.Name):
		return &FieldError{"name", "required, snake_case, at most 40 characters (IVR flows use it)"}
	case len(q.DisplayName) > 120:
		return &FieldError{"display_name", "at most 120 characters"}
	case q.Number != nil && !numberRe.MatchString(*q.Number):
		return &FieldError{"number", "8000-8099"}
	case q.Number == nil && hasChannel(q.Channels, engine.ChannelVoice):
		return &FieldError{"number", "required when the queue takes voice calls, 8000-8099"}
	case !engine.ValidStrategy(engine.Strategy(q.Strategy)):
		return &FieldError{"strategy", "one of longest_idle, fewest_answered, most_skilled, round_robin, hunt, ring_all"}
	case q.IntroPrompt != nil && !promptRe.MatchString(*q.IntroPrompt):
		return &FieldError{"intro_prompt", "a recording name: lower case letters, digits, - and _"}
	case q.ComfortPrompt != nil && !promptRe.MatchString(*q.ComfortPrompt):
		return &FieldError{"comfort_prompt", "a recording name: lower case letters, digits, - and _"}
	case len(q.ComfortPrompts) > 14:
		return &FieldError{"comfort_prompts", "at most 14 more recordings"}
	case q.AnnounceIntervalSeconds != 0 && (q.AnnounceIntervalSeconds < 20 || q.AnnounceIntervalSeconds > 600):
		return &FieldError{"announce_interval_seconds", "0 (once) or between 20 and 600"}
	case q.AnnounceLanguages != engine.AnnounceCaller && q.AnnounceLanguages != engine.AnnounceBoth:
		return &FieldError{"announce_languages", "one of caller, both"}
	case !langRe.MatchString(q.PromptLanguage):
		return &FieldError{"prompt_language", "a language code such as en or ar"}
	case !engine.ValidRecording(q.Recording):
		return &FieldError{"recording", "one of policy, off, opt_out"}
	case !digitRe.MatchString(q.OptOutDigit):
		return &FieldError{"opt_out_digit", "one key, 0-9"}
	case len(q.SupervisorExtensions) > 20:
		return &FieldError{"supervisor_extensions", "at most 20 extensions"}
	case len(q.NotifyEmails) > 20:
		return &FieldError{"notify_emails", "at most 20 addresses"}
	case q.NotifyCallbacks != "off" && q.NotifyCallbacks != "failed" && q.NotifyCallbacks != "all":
		return &FieldError{"notify_callbacks", "one of off, failed, all"}
	case !voicemailModes[q.NotifyVoicemail]:
		return &FieldError{"notify_voicemail", "one of off, notify, attach, attach_delete"}
	case !digitRe.MatchString(q.CallbackDigit):
		return &FieldError{"callback_digit", "one key, 0-9"}
	case q.CallbackEnabled && q.Recording == engine.RecordingOptOut && q.CallbackDigit == q.OptOutDigit:
		return &FieldError{"callback_digit", "must differ from the recording opt-out key"}
	case q.CallbackPrompt != nil && !promptRe.MatchString(*q.CallbackPrompt):
		return &FieldError{"callback_prompt", "a recording name: lower case letters, digits, - and _"}
	case q.ChatAssignment != engine.ChatAssignACD && q.ChatAssignment != engine.ChatAssignFirstResponder:
		return &FieldError{"chat_assignment", "one of acd, first_responder"}
	case !engine.ValidPredictiveMode(q.PredictiveMode):
		return &FieldError{"predictive_mode", "one of off, shadow, on"}
	case !engine.ValidPredictiveGoal(q.PredictiveGoal):
		return &FieldError{"predictive_goal", "one of resolution, satisfaction"}
	case q.PredictiveMode != engine.PredictiveOff && q.Strategy == string(engine.RingAll):
		return &FieldError{"predictive_mode", "must be off when every agent rings at once (ring_all)"}
	}
	for _, p := range q.ComfortPrompts {
		if !promptRe.MatchString(p) {
			return &FieldError{"comfort_prompts", "recording names: lower case letters, digits, - and _"}
		}
	}
	for _, x := range q.SupervisorExtensions {
		if !supExtRe.MatchString(x) {
			return &FieldError{"supervisor_extensions", "extension numbers, 2-8 digits"}
		}
	}
	for _, m := range q.NotifyEmails {
		if !notifyEmailRe.MatchString(m) || len(m) > 254 {
			return &FieldError{"notify_emails", "e-mail addresses (name@example.com)"}
		}
	}
	for _, c := range []error{
		rng("default_priority", q.DefaultPriority, 0, 9), rng("sla_seconds", q.SLASeconds, 0, 3600),
		rng("short_abandon_seconds", q.ShortAbandonSeconds, 0, 120), rng("ring_timeout_seconds", q.RingTimeoutSeconds, 5, 120),
		rng("wrap_up_seconds", q.WrapUpSeconds, 0, 3600), rng("max_wait_seconds", q.MaxWaitSeconds, 0, 86400),
		rng("max_waiting", q.MaxWaiting, 0, 10000), rng("bullseye_step_seconds", q.BullseyeStepSeconds, 0, 3600),
		rng("comfort_interval_seconds", q.ComfortIntervalSeconds, 0, 3600),
		rng("callback_max_attempts", q.CallbackMaxAttempts, 1, 10), rng("callback_retry_seconds", q.CallbackRetrySeconds, 30, 3600),
		rng("predictive_control_pct", q.PredictiveControlPct, 5, 50),
	} {
		if c != nil {
			return c
		}
	}
	if t := q.Overflow; t != nil {
		if !engine.TargetTypes[t.Type] {
			return &FieldError{"overflow.type", "one of queue, extension, voicemail, ivr, play, hangup"}
		}
		switch t.Type {
		case "queue":
			if !ValidUUID(t.Value) {
				return &FieldError{"overflow.value", "queue id"}
			}
			if t.Value == q.ID {
				return &FieldError{"overflow.value", "a queue cannot overflow to itself"}
			}
		case "extension", "voicemail":
			if !extRe.MatchString(t.Value) {
				return &FieldError{"overflow.value", "extension number"}
			}
		case "ivr":
			if t.Value == "" || len(t.Value) > 200 {
				return &FieldError{"overflow.value", "IVR target, e.g. <flow_id>:<node_id>"}
			}
		case "play":
			if t.Value == "" || len(t.Value) > 200 {
				return &FieldError{"overflow.value", "prompt id to play before hanging up"}
			}
		case "hangup":
			t.Value = ""
		}
	}
	return nil
}

func hasChannel(chs []string, ch string) bool {
	for _, x := range chs {
		if x == ch {
			return true
		}
	}
	return false
}

func itoa(i int) string {
	b, _ := json.Marshal(i)
	return string(b)
}

// CreateQueue adds a queue.
func (s *Store) CreateQueue(ctx context.Context, tid string, in QueueInput) (Queue, error) {
	q := defaultQueue()
	if err := applyQueueInput(&q, in); err != nil {
		return Queue{}, err
	}
	var out Queue
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `INSERT INTO acd_queues (tenant_id, name, display_name, number, channels)
		  VALUES ($1, $2, $3, $4, $5) RETURNING id::text`, tid, q.Name, q.DisplayName, q.Number, q.Channels).Scan(&q.ID); err != nil {
			return mapPgErr(err)
		}
		if err := writeQueue(ctx, tx, q, in); err != nil {
			return err
		}
		qs, err := listQueues(ctx, tx, q.ID)
		if err == nil {
			out = qs[0]
		}
		return err
	})
	return out, err
}

// UpdateQueue patches a queue.
func (s *Store) UpdateQueue(ctx context.Context, tid, id string, in QueueInput) (Queue, error) {
	var out Queue
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		qs, err := listQueues(ctx, tx, id)
		if err != nil {
			return err
		}
		if len(qs) == 0 {
			return ErrNotFound
		}
		q := qs[0]
		if err := applyQueueInput(&q, in); err != nil {
			return err
		}
		if err := writeQueue(ctx, tx, q, in); err != nil {
			return err
		}
		qs, err = listQueues(ctx, tx, id)
		if err == nil {
			out = qs[0]
		}
		return err
	})
	return out, err
}

func writeQueue(ctx context.Context, tx pgx.Tx, q Queue, in QueueInput) error {
	var ot, ov any
	if q.Overflow != nil {
		ot = q.Overflow.Type
		if q.Overflow.Value != "" {
			ov = q.Overflow.Value
		}
		if q.Overflow.Type == "queue" {
			var n int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM acd_queues WHERE id = $1`, q.Overflow.Value).Scan(&n); err != nil {
				return err
			}
			if n == 0 {
				return &FieldError{"overflow.value", "no such queue in this tenant"}
			}
		}
	}
	_, err := tx.Exec(ctx, `UPDATE acd_queues SET name = $2, display_name = $3, number = $4, strategy = $5,
	    default_priority = $6, sla_seconds = $7, short_abandon_seconds = $8, ring_timeout_seconds = $9,
	    wrap_up_seconds = $10, max_wait_seconds = $11, max_waiting = $12, bullseye_step_seconds = $13,
	    no_answer_away = $14, overflow_when_no_agents = $15, overflow_type = $16, overflow_value = $17,
	    enabled = $18, channels = $19, auto_answer = $20, intro_prompt = $21, comfort_prompt = $22,
	    comfort_interval_seconds = $23, prompt_language = $24, recording = $25, opt_out_digit = $26,
	    supervisor_extensions = $27, notify_emails = $28, notify_supervisors = $29, notify_lost_calls = $30,
	    notify_sla_breach = $31, notify_callbacks = $32, notify_voicemail = $33, callback_enabled = $34,
	    callback_digit = $35, callback_prompt = $36, callback_max_attempts = $37, callback_retry_seconds = $38,
	    chat_assignment = $39, service_level_goal_pct = $40, abandon_limit_pct = $41, predictive_mode = $42,
	    predictive_goal = $43, predictive_control_pct = $44, comfort_prompts = $45,
	    announce_position = $46, announce_wait = $47, announce_hold_message = $48, announce_interval_seconds = $49,
	    announce_languages = $50, updated_at = now()
	  WHERE id = $1`, q.ID, q.Name, q.DisplayName, q.Number, q.Strategy, q.DefaultPriority, q.SLASeconds,
		q.ShortAbandonSeconds, q.RingTimeoutSeconds, q.WrapUpSeconds, q.MaxWaitSeconds, q.MaxWaiting,
		q.BullseyeStepSeconds, q.NoAnswerAway, q.OverflowWhenNoAgents, ot, ov, q.Enabled, q.Channels, q.AutoAnswer,
		q.IntroPrompt, q.ComfortPrompt, q.ComfortIntervalSeconds, q.PromptLanguage, q.Recording, q.OptOutDigit,
		nonNilStrings(q.SupervisorExtensions), nonNilStrings(q.NotifyEmails), q.NotifySupervisors, q.NotifyLostCalls,
		q.NotifySLABreach, q.NotifyCallbacks, q.NotifyVoicemail, q.CallbackEnabled, q.CallbackDigit, q.CallbackPrompt,
		q.CallbackMaxAttempts, q.CallbackRetrySeconds, q.ChatAssignment, q.ServiceLevelGoalPct, q.AbandonLimitPct,
		q.PredictiveMode, q.PredictiveGoal, q.PredictiveControlPct,
		nonNilStrings(q.ComfortPrompts), q.AnnouncePosition, q.AnnounceWait, q.AnnounceHoldMessage,
		q.AnnounceIntervalSeconds, q.AnnounceLanguages)
	if err != nil {
		return mapPgErr(err)
	}
	if in.Skills != nil {
		ids, err := resolveSkills(ctx, tx, "skills", *in.Skills)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM acd_queue_skills WHERE queue_id = $1`, q.ID); err != nil {
			return err
		}
		for _, r := range *in.Skills {
			if _, err := tx.Exec(ctx, `INSERT INTO acd_queue_skills (tenant_id, queue_id, skill_id, min_level)
			  VALUES (app_current_tenant(), $1, $2, $3)`, q.ID, ids[r.Name], r.Level); err != nil {
				return mapPgErr(err)
			}
		}
	}
	if in.Members != nil {
		seen := map[string]bool{}
		for _, m := range *in.Members {
			if !ValidUUID(m) {
				return &FieldError{"members", "agent ids (UUIDs)"}
			}
			if seen[m] {
				return &FieldError{"members", "agent listed twice"}
			}
			seen[m] = true
		}
		var n int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM acd_agents WHERE id = ANY($1::uuid[])`, *in.Members).Scan(&n); err != nil {
			return err
		}
		if n != len(*in.Members) {
			return &FieldError{"members", "unknown agent id"}
		}
		if _, err := tx.Exec(ctx, `DELETE FROM acd_queue_members WHERE queue_id = $1`, q.ID); err != nil {
			return err
		}
		// The list order is the member order (round_robin, hunt, ring_all).
		if _, err := tx.Exec(ctx, `INSERT INTO acd_queue_members (tenant_id, queue_id, agent_id, position)
		  SELECT app_current_tenant(), $1, m.agent_id, m.pos FROM unnest($2::uuid[]) WITH ORDINALITY AS m (agent_id, pos)`,
			q.ID, *in.Members); err != nil {
			return mapPgErr(err)
		}
	}
	return nil
}

// DeleteQueue removes a queue. It refuses while another queue overflows to it.
func (s *Store) DeleteQueue(ctx context.Context, tid, id string) error {
	return s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var ref string
		err := tx.QueryRow(ctx, `SELECT name FROM acd_queues WHERE overflow_type = 'queue' AND overflow_value = $1 LIMIT 1`, id).Scan(&ref)
		if err == nil {
			return &ConflictError{"queue_in_use", "queue " + ref + " overflows to this queue"}
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		tag, err := tx.Exec(ctx, `DELETE FROM acd_queues WHERE id = $1`, id)
		if err == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	})
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

// AgentInput is the body of POST/PATCH agents.
type AgentInput struct {
	Extension       *string         `json:"extension"`
	SipSubscriberID *int64          `json:"sip_subscriber_id"`
	UserID          json.RawMessage `json:"user_id"` // uuid, or null to unlink
	DisplayName     *string         `json:"display_name"`
	Enabled         *bool           `json:"enabled"`
	Skills          *[]SkillRef     `json:"skills"`
	Capacity        map[string]int  `json:"capacity"` // per channel; given channels replace, others keep
}

const agentCols = `a.id::text, a.sip_subscriber_id, s.username, a.user_id::text,
  (SELECT u.id::text FROM web_users u WHERE u.sip_subscriber_id = a.sip_subscriber_id AND NOT u.disabled LIMIT 1),
  a.display_name, a.enabled,
  a.capacity, a.created_at, a.updated_at,
  coalesce((SELECT json_agg(json_build_object('skill_id', k.id, 'name', k.name, 'level', ak.level) ORDER BY k.name)
              FROM acd_agent_skills ak JOIN acd_skills k ON k.id = ak.skill_id WHERE ak.agent_id = a.id), '[]')`

func listAgents(ctx context.Context, tx pgx.Tx, id string) ([]Agent, error) {
	sql := `SELECT ` + agentCols + ` FROM acd_agents a LEFT JOIN sip_subscribers s ON s.id = a.sip_subscriber_id`
	args := []any{}
	if id != "" {
		sql += ` WHERE a.id = $1`
		args = append(args, id)
	}
	rows, err := tx.Query(ctx, sql+` ORDER BY s.username NULLS LAST, a.display_name, a.id`, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Agent, error) {
		var a Agent
		var skills, capacity []byte
		var linked *string
		if err := r.Scan(&a.ID, &a.SipSubscriberID, &a.Extension, &a.ownUserID, &linked, &a.DisplayName, &a.Enabled,
			&capacity, &a.CreatedAt, &a.UpdatedAt, &skills); err != nil {
			return a, err
		}
		// A user set on the agent wins; otherwise whoever owns the extension
		// signs in as this agent, so relinking the extension moves the agent.
		a.UserID = a.ownUserID
		if a.UserID == nil && linked != nil {
			a.UserID, a.UserFromExtension = linked, true
		}
		a.Capacity = engine.DefaultCapacity()
		if err := json.Unmarshal(capacity, &a.Capacity); err != nil {
			return a, err
		}
		return a, json.Unmarshal(skills, &a.Skills)
	})
}

// ListAgents lists a tenant's agents.
func (s *Store) ListAgents(ctx context.Context, tid string) ([]Agent, error) {
	out := []Agent{}
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		out, err = listAgents(ctx, tx, "")
		return err
	})
	return out, err
}

// GetAgent returns one agent.
func (s *Store) GetAgent(ctx context.Context, tid, id string) (Agent, error) {
	var out Agent
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		as, err := listAgents(ctx, tx, id)
		if err != nil {
			return err
		}
		if len(as) == 0 {
			return ErrNotFound
		}
		out = as[0]
		return nil
	})
	return out, err
}

// CreateAgent makes an extension a contact center agent.
func (s *Store) CreateAgent(ctx context.Context, tid string, in AgentInput) (Agent, error) {
	var out Agent
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		subID, subName, err := resolveSubscriber(ctx, tx, in)
		if err != nil {
			return err
		}
		userID, _, err := parseUserID(ctx, tx, in.UserID)
		if err != nil {
			return err
		}
		if subID == 0 && userID == nil {
			// An agent without a phone takes chat, WhatsApp and email only and
			// is reached through its web user.
			return &FieldError{"extension", "extension, sip_subscriber_id or user_id is required"}
		}
		name := subName
		if in.DisplayName != nil {
			name = strings.TrimSpace(*in.DisplayName)
		}
		if name == "" || len(name) > 120 {
			return &FieldError{"display_name", "1-120 characters"}
		}
		capacity, err := mergeCapacity(engine.DefaultCapacity(), in.Capacity)
		if err != nil {
			return err
		}
		var sub any
		if subID != 0 {
			sub = subID
		}
		enabled := in.Enabled == nil || *in.Enabled
		var id string
		if err := tx.QueryRow(ctx, `INSERT INTO acd_agents (tenant_id, sip_subscriber_id, user_id, display_name, enabled, capacity)
		  VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text`, tid, sub, userID, name, enabled, capacity).Scan(&id); err != nil {
			return mapPgErr(err)
		}
		if err := writeAgentSkills(ctx, tx, id, in.Skills); err != nil {
			return err
		}
		as, err := listAgents(ctx, tx, id)
		if err == nil {
			out = as[0]
		}
		return err
	})
	return out, err
}

// UpdateAgent patches an agent.
func (s *Store) UpdateAgent(ctx context.Context, tid, id string, in AgentInput) (Agent, error) {
	var out Agent
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		as, err := listAgents(ctx, tx, id)
		if err != nil {
			return err
		}
		if len(as) == 0 {
			return ErrNotFound
		}
		a := as[0]
		subID, _, err := resolveSubscriber(ctx, tx, in)
		if err != nil {
			return err
		}
		var sub any
		if subID != 0 {
			sub = subID
		} else if a.SipSubscriberID != nil {
			sub = *a.SipSubscriberID
		}
		capacity, err := mergeCapacity(a.Capacity, in.Capacity)
		if err != nil {
			return err
		}
		if in.DisplayName != nil {
			a.DisplayName = strings.TrimSpace(*in.DisplayName)
			if a.DisplayName == "" || len(a.DisplayName) > 120 {
				return &FieldError{"display_name", "1-120 characters"}
			}
		}
		if in.Enabled != nil {
			a.Enabled = *in.Enabled
		}
		userID, given, err := parseUserID(ctx, tx, in.UserID)
		if err != nil {
			return err
		}
		if !given && a.ownUserID != nil {
			userID = *a.ownUserID
		}
		if sub == nil && userID == nil {
			return &FieldError{"user_id", "an agent without an extension needs a user"}
		}
		if _, err := tx.Exec(ctx, `UPDATE acd_agents SET sip_subscriber_id = $2, user_id = $3, display_name = $4,
		    enabled = $5, capacity = $6, updated_at = now() WHERE id = $1`, id, sub, userID, a.DisplayName, a.Enabled,
			capacity); err != nil {
			return mapPgErr(err)
		}
		if err := writeAgentSkills(ctx, tx, id, in.Skills); err != nil {
			return err
		}
		as, err = listAgents(ctx, tx, id)
		if err == nil {
			out = as[0]
		}
		return err
	})
	return out, err
}

// DeleteAgent removes an agent.
func (s *Store) DeleteAgent(ctx context.Context, tid, id string) error {
	return s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `DELETE FROM acd_agents WHERE id = $1`, id)
		if err == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	})
}

func resolveSubscriber(ctx context.Context, tx pgx.Tx, in AgentInput) (int64, string, error) {
	var id int64
	var name *string
	var username string
	switch {
	case in.SipSubscriberID != nil:
		err := tx.QueryRow(ctx, `SELECT id, username, display_name FROM sip_subscribers WHERE id = $1`, *in.SipSubscriberID).
			Scan(&id, &username, &name)
		if errors.Is(err, pgx.ErrNoRows) {
			return 0, "", &FieldError{"sip_subscriber_id", "no such extension in this tenant"}
		}
		if err != nil {
			return 0, "", err
		}
	case in.Extension != nil:
		if !extRe.MatchString(*in.Extension) {
			return 0, "", &FieldError{"extension", "3-6 digits"}
		}
		err := tx.QueryRow(ctx, `SELECT id, username, display_name FROM sip_subscribers WHERE username = $1`, *in.Extension).
			Scan(&id, &username, &name)
		if errors.Is(err, pgx.ErrNoRows) {
			return 0, "", &FieldError{"extension", "no such extension in this tenant"}
		}
		if err != nil {
			return 0, "", err
		}
	default:
		return 0, "", nil
	}
	if name != nil && *name != "" {
		return id, *name, nil
	}
	return id, "Agent " + username, nil
}

// parseUserID reads user_id: absent (given=false), null, or a uuid that must
// be a web user of this tenant.
func parseUserID(ctx context.Context, tx pgx.Tx, raw json.RawMessage) (any, bool, error) {
	if len(raw) == 0 {
		return nil, false, nil
	}
	if string(raw) == "null" {
		return nil, true, nil
	}
	var u string
	if err := json.Unmarshal(raw, &u); err != nil || !ValidUUID(u) {
		return nil, true, &FieldError{"user_id", "a web user id (UUID) or null"}
	}
	var n int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM web_users WHERE id = $1`, u).Scan(&n); err != nil {
		return nil, true, err
	}
	if n == 0 {
		return nil, true, &FieldError{"user_id", "no such user in this tenant"}
	}
	return u, true, nil
}

// mergeCapacity applies the given per-channel capacities (0-50) to base.
func mergeCapacity(base, in map[string]int) (map[string]int, error) {
	out := engine.DefaultCapacity()
	for ch, n := range base {
		out[ch] = n
	}
	for ch, n := range in {
		if !engine.ValidChannel(ch) {
			return nil, &FieldError{"capacity", "keys are " + strings.Join(engine.Channels, ", ")}
		}
		if n < 0 || n > 50 || (ch == engine.ChannelVoice && n > 1) {
			return nil, &FieldError{"capacity." + ch, "0-50 (voice 0 or 1)"}
		}
		out[ch] = n
	}
	return out, nil
}

func writeAgentSkills(ctx context.Context, tx pgx.Tx, agentID string, refs *[]SkillRef) error {
	if refs == nil {
		return nil
	}
	ids, err := resolveSkills(ctx, tx, "skills", *refs)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM acd_agent_skills WHERE agent_id = $1`, agentID); err != nil {
		return err
	}
	for _, r := range *refs {
		if _, err := tx.Exec(ctx, `INSERT INTO acd_agent_skills (tenant_id, agent_id, skill_id, level)
		  VALUES (app_current_tenant(), $1, $2, $3)`, agentID, ids[r.Name], r.Level); err != nil {
			return mapPgErr(err)
		}
	}
	return nil
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func dedupeStrings(in []string) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, x := range in {
		if !seen[x] {
			seen[x] = true
			out = append(out, x)
		}
	}
	return out
}

func nonNilStrings(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// setPct applies a percentage target from a request: absent keeps it, null clears it, otherwise a
// number above 0 (or 0 when zeroOK) and at most 100, kept to two decimals as the column stores it.
func setPct(dst **float64, raw json.RawMessage, field string, zeroOK bool) error {
	if len(raw) == 0 {
		return nil
	}
	if string(raw) == "null" {
		*dst = nil
		return nil
	}
	var v float64
	low := "above 0"
	if zeroOK {
		low = "from 0"
	}
	if err := json.Unmarshal(raw, &v); err != nil || v > 100 || v < 0 || (v == 0 && !zeroOK) {
		return &FieldError{field, "a percentage " + low + " to 100, or null for no target"}
	}
	v = math.Round(v*100) / 100
	*dst = &v
	return nil
}
