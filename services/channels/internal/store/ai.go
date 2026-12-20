package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

// ErrBadTimeZone is returned when the time zone of a stats query is unknown to PostgreSQL.
var ErrBadTimeZone = errors.New("unknown time zone")

// DueAIResumes lists AI sessions whose pause (a person typing) ran out.
func (s *Store) DueAIResumes(ctx context.Context, now time.Time, limit int) ([]TenantRef, error) {
	return s.refs(ctx, `SELECT tenant_id::text, id::text FROM chn_due_ai_resumes($1, $2)`, now, limit)
}

// ---------------------------------------------------------------------------
// Audit (003, 074): append-only for zen_app
// ---------------------------------------------------------------------------

// Audit appends one audit_log row for this tenant and returns its id. actorUserID may be empty (the service).
func (t *Tx) Audit(ctx context.Context, actorUserID, action, target string, detail map[string]any) (int64, error) {
	b, err := json.Marshal(detail)
	if err != nil {
		return 0, err
	}
	var id int64
	err = t.tx.QueryRow(ctx, `INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail)
	  VALUES ($1, $2, $3, $4, $5) RETURNING id`, t.TenantID, ns(actorUserID), action, ns(target), b).Scan(&id)
	return id, mapErr(err)
}

// ---------------------------------------------------------------------------
// AI sessions (088)
// ---------------------------------------------------------------------------

const aiSessionCols = `conversation_id::text, agent_id, agent_version, agent_name, state, paused_until, paused_by::text,
  taken_over_by::text, taken_over_at, language, turns, tool_calls, outcome, handover_reason, summary, started_at,
  last_turn_at, ended_at`

func scanAISession(r pgx.Row) (model.AISession, error) {
	var a model.AISession
	var pb, tb, lang, out, hr, sum *string
	err := r.Scan(&a.ConversationID, &a.AgentID, &a.AgentVersion, &a.AgentName, &a.State, &a.PausedUntil, &pb, &tb,
		&a.TakenOverAt, &lang, &a.Turns, &a.ToolCalls, &out, &hr, &sum, &a.StartedAt, &a.LastTurnAt, &a.EndedAt)
	if err != nil {
		return a, mapErr(err)
	}
	a.PausedBy, a.TakenOverBy, a.Language, a.Outcome, a.HandoverReason, a.Summary =
		strOr(pb), strOr(tb), strOr(lang), strOr(out), strOr(hr), strOr(sum)
	return a, nil
}

// AISession loads the AI session of a conversation (ErrNotFound if no AI agent worked on it).
func (t *Tx) AISession(ctx context.Context, convID string) (model.AISession, error) {
	return scanAISession(t.tx.QueryRow(ctx, `SELECT `+aiSessionCols+` FROM chn_ai_sessions WHERE conversation_id = $1`, convID))
}

// LockAISession loads the AI session and locks it until the transaction ends.
func (t *Tx) LockAISession(ctx context.Context, convID string) (model.AISession, error) {
	return scanAISession(t.tx.QueryRow(ctx, `SELECT `+aiSessionCols+` FROM chn_ai_sessions WHERE conversation_id = $1 FOR UPDATE`, convID))
}

// SaveAISession inserts or updates the session row.
func (t *Tx) SaveAISession(ctx context.Context, a model.AISession) error {
	if a.StartedAt.IsZero() {
		a.StartedAt = time.Now().UTC()
	}
	_, err := t.tx.Exec(ctx, `INSERT INTO chn_ai_sessions (tenant_id, conversation_id, agent_id, agent_version, agent_name,
	    state, paused_until, paused_by, taken_over_by, taken_over_at, language, turns, tool_calls, outcome, handover_reason,
	    summary, started_at, last_turn_at, ended_at, updated_at)
	  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, now())
	  ON CONFLICT (tenant_id, conversation_id) DO UPDATE SET agent_id = EXCLUDED.agent_id,
	    agent_version = EXCLUDED.agent_version, agent_name = EXCLUDED.agent_name, state = EXCLUDED.state,
	    paused_until = EXCLUDED.paused_until, paused_by = EXCLUDED.paused_by, taken_over_by = EXCLUDED.taken_over_by,
	    taken_over_at = EXCLUDED.taken_over_at, language = EXCLUDED.language, turns = EXCLUDED.turns,
	    tool_calls = EXCLUDED.tool_calls, outcome = EXCLUDED.outcome, handover_reason = EXCLUDED.handover_reason,
	    summary = EXCLUDED.summary, last_turn_at = EXCLUDED.last_turn_at, ended_at = EXCLUDED.ended_at, updated_at = now()`,
		t.TenantID, a.ConversationID, a.AgentID, a.AgentVersion, trunc(a.AgentName, 80), a.State, a.PausedUntil,
		ns(a.PausedBy), ns(a.TakenOverBy), a.TakenOverAt, ns(trunc(a.Language, 20)), a.Turns, a.ToolCalls, ns(a.Outcome),
		ns(trunc(a.HandoverReason, 60)), ns(trunc(a.Summary, 1000)), a.StartedAt, a.LastTurnAt, a.EndedAt)
	return mapErr(err)
}

// ---------------------------------------------------------------------------
// AI steps (088)
// ---------------------------------------------------------------------------

const aiStepCols = `id::text, conversation_id::text, turn, kind, tool, label, system, status, summary, tool_call_id, grant_id,
  run_id, args_sha256, pending, audit_id, ms, created_at`

func scanAIStep(r pgx.Row) (model.AIStep, error) {
	var s model.AIStep
	var sys, sum, tc, g, run, h *string
	var pending []byte
	err := r.Scan(&s.ID, &s.ConversationID, &s.Turn, &s.Kind, &s.Tool, &s.Label, &sys, &s.Status, &sum, &tc, &g, &run, &h,
		&pending, &s.AuditID, &s.MS, &s.CreatedAt)
	if err != nil {
		return s, mapErr(err)
	}
	s.System, s.Summary, s.ToolCallID, s.GrantID, s.RunID, s.ArgsSHA256 = strOr(sys), strOr(sum), strOr(tc), strOr(g), strOr(run), strOr(h)
	if len(pending) > 0 {
		s.Pending = pending
	}
	return s, nil
}

// InsertAIStep writes the step and its audit_log row in this transaction (the step keeps the row's id).
func (t *Tx) InsertAIStep(ctx context.Context, s *model.AIStep, actorUserID, auditAction string, detail map[string]any) error {
	id, err := t.Audit(ctx, actorUserID, auditAction, "conversation/"+s.ConversationID, detail)
	if err != nil {
		return err
	}
	s.AuditID = id
	var pending any
	if len(s.Pending) > 0 {
		pending = []byte(s.Pending)
	}
	if s.CreatedAt.IsZero() {
		s.CreatedAt = time.Now().UTC()
	}
	_, err = t.tx.Exec(ctx, `INSERT INTO chn_ai_steps (id, tenant_id, conversation_id, turn, kind, tool, label, system, status,
	    summary, tool_call_id, grant_id, run_id, args_sha256, pending, audit_id, ms, created_at)
	  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
		s.ID, t.TenantID, s.ConversationID, s.Turn, s.Kind, s.Tool, trunc(s.Label, 200), ns(s.System), s.Status,
		ns(trunc(s.Summary, 500)), ns(trunc(s.ToolCallID, 100)), ns(trunc(s.GrantID, 100)), ns(trunc(s.RunID, 100)),
		ns(s.ArgsSHA256), pending, s.AuditID, s.MS, s.CreatedAt)
	return mapErr(err)
}

// AISteps lists a conversation's steps, oldest first.
func (t *Tx) AISteps(ctx context.Context, convID string, limit int) ([]model.AIStep, error) {
	rows, err := t.tx.Query(ctx, `SELECT `+aiStepCols+` FROM chn_ai_steps WHERE conversation_id = $1
	  ORDER BY created_at, id LIMIT $2`, convID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.AIStep{}
	for rows.Next() {
		s, err := scanAIStep(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// PendingAIStep returns the newest tool call waiting for the customer's confirmation, locked.
func (t *Tx) PendingAIStep(ctx context.Context, convID string) (model.AIStep, error) {
	return scanAIStep(t.tx.QueryRow(ctx, `SELECT `+aiStepCols+` FROM chn_ai_steps
	  WHERE conversation_id = $1 AND status = 'needs_confirmation' ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE`, convID))
}

// SetAIStepStatus moves a pending step on (confirmed, declined, discarded) and drops its pending call.
func (t *Tx) SetAIStepStatus(ctx context.Context, id, status string) error {
	_, err := t.tx.Exec(ctx, `UPDATE chn_ai_steps SET status = $2, pending = NULL WHERE id = $1`, id, status)
	return mapErr(err)
}

// AgentMessages counts the messages people sent in a conversation (for the resolved-by rule).
func (t *Tx) AgentMessages(ctx context.Context, convID string) (int, error) {
	var n int
	err := t.tx.QueryRow(ctx, `SELECT count(*) FROM chn_messages WHERE conversation_id = $1 AND author = 'agent'`, convID).Scan(&n)
	return n, err
}

// LastAuthor returns the author of the newest customer, agent or bot message ("" if none).
func (t *Tx) LastAuthor(ctx context.Context, convID string) (string, error) {
	var a string
	err := t.tx.QueryRow(ctx, `SELECT author FROM chn_messages WHERE conversation_id = $1 AND author <> 'system'
	  ORDER BY created_at DESC, id DESC LIMIT 1`, convID).Scan(&a)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return a, err
}

// ---------------------------------------------------------------------------
// AI drafts (089)
// ---------------------------------------------------------------------------

const aiDraftCols = `id::text, conversation_id::text, reply_to_message_id::text, agent_id, agent_version, subject, text, status,
  edited, sent_message_id::text, decided_by::text, decided_at, created_at`

func scanAIDraft(r pgx.Row) (model.AIDraft, error) {
	var d model.AIDraft
	var rt, subj, sent, by *string
	err := r.Scan(&d.ID, &d.ConversationID, &rt, &d.AgentID, &d.AgentVersion, &subj, &d.Text, &d.Status, &d.Edited, &sent,
		&by, &d.DecidedAt, &d.CreatedAt)
	if err != nil {
		return d, mapErr(err)
	}
	d.ReplyToMessageID, d.Subject, d.SentMessageID, d.DecidedBy = strOr(rt), strOr(subj), strOr(sent), strOr(by)
	return d, nil
}

// InsertAIDraft supersedes the conversation's ready draft, if any, and adds d as the ready one.
func (t *Tx) InsertAIDraft(ctx context.Context, d model.AIDraft) error {
	if _, err := t.tx.Exec(ctx, `UPDATE chn_ai_drafts SET status = 'superseded', updated_at = now()
	  WHERE conversation_id = $1 AND status = 'ready'`, d.ConversationID); err != nil {
		return err
	}
	_, err := t.tx.Exec(ctx, `INSERT INTO chn_ai_drafts (id, tenant_id, conversation_id, reply_to_message_id, agent_id,
	    agent_version, subject, text, status, created_at, updated_at)
	  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'ready', now(), now())`,
		d.ID, t.TenantID, d.ConversationID, ns(d.ReplyToMessageID), d.AgentID, d.AgentVersion, ns(trunc(d.Subject, 500)), d.Text)
	return mapErr(err)
}

// LockAIDraft loads one draft of a conversation, locked.
func (t *Tx) LockAIDraft(ctx context.Context, convID, id string) (model.AIDraft, error) {
	return scanAIDraft(t.tx.QueryRow(ctx, `SELECT `+aiDraftCols+` FROM chn_ai_drafts WHERE conversation_id = $1 AND id = $2 FOR UPDATE`, convID, id))
}

// DecideAIDraft records a person's decision on a ready draft.
func (t *Tx) DecideAIDraft(ctx context.Context, d model.AIDraft) error {
	_, err := t.tx.Exec(ctx, `UPDATE chn_ai_drafts SET status = $2, edited = $3, sent_message_id = $4, decided_by = $5,
	  decided_at = $6, text = $7, subject = $8, updated_at = now() WHERE id = $1`,
		d.ID, d.Status, d.Edited, ns(d.SentMessageID), ns(d.DecidedBy), d.DecidedAt, d.Text, ns(trunc(d.Subject, 500)))
	return mapErr(err)
}

// SupersedeAIDrafts retires a conversation's ready draft (a person answered another way).
func (t *Tx) SupersedeAIDrafts(ctx context.Context, convID string) error {
	_, err := t.tx.Exec(ctx, `UPDATE chn_ai_drafts SET status = 'superseded', updated_at = now()
	  WHERE conversation_id = $1 AND status = 'ready'`, convID)
	return err
}

// AIDrafts lists a conversation's drafts, newest first.
func (t *Tx) AIDrafts(ctx context.Context, convID string) ([]model.AIDraft, error) {
	rows, err := t.tx.Query(ctx, `SELECT `+aiDraftCols+` FROM chn_ai_drafts WHERE conversation_id = $1
	  ORDER BY created_at DESC, id DESC LIMIT 20`, convID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.AIDraft{}
	for rows.Next() {
		d, err := scanAIDraft(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// ---------------------------------------------------------------------------
// Inbox (P4-04)
// ---------------------------------------------------------------------------

// Inbox views.
const (
	ViewAll         = "all"
	ViewNeedsPerson = "needs_person"
	ViewMine        = "mine"
	ViewClosed      = "closed"
)

// InboxFilter selects the inbox list.
type InboxFilter struct {
	View    string
	Channel string
	// Me is the web user asking; OnlyMine limits every view to their own conversations (agents).
	Me       string
	OnlyMine bool
	Scope    Scope
	Limit    int
	Cursor   string
}

// InboxPreview is the newest message of a conversation.
type InboxPreview struct {
	Text      string    `json:"text"`
	Author    string    `json:"author"`
	Direction string    `json:"direction"`
	At        time.Time `json:"at"`
}

// InboxRow is one conversation in the inbox list.
type InboxRow struct {
	Conversation model.Conversation
	Preview      *InboxPreview
	AI           *model.AISession
	DraftReady   bool
}

// needsPerson: waiting for a person, or an AI draft waits for approval.
const needsPerson = `(c.status IN ('queued', 'offered', 'backlog')
  OR (c.status <> 'closed' AND EXISTS (SELECT 1 FROM chn_ai_drafts d WHERE d.conversation_id = c.id AND d.status = 'ready')))`

// mineFor: offered to or assigned to the web user in placeholder p.
func mineFor(p string) string {
	return `(` + p + `::text <> '' AND ((c.status = 'assigned' AND c.user_id::text = ` + p + `::text) OR (c.status = 'offered' AND (c.offer_user_id::text = ` + p + `::text
  OR c.offer_candidates @> jsonb_build_array(jsonb_build_object('user_id', ` + p + `::text))))))`
}

// prefixed puts alias in front of every column of a column list.
func prefixed(alias, cols string) string {
	parts := strings.Split(cols, ",")
	for i, c := range parts {
		parts[i] = alias + strings.TrimSpace(c)
	}
	return strings.Join(parts, ", ")
}

// Inbox lists conversations for the inbox, most recent activity first.
func (t *Tx) Inbox(ctx context.Context, f InboxFilter) ([]InboxRow, string, error) {
	after, afterID := time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC), ""
	if f.Cursor != "" {
		if ts, id, ok := decodeCursor(f.Cursor); ok {
			after, afterID = ts, id
		}
	}
	var where string
	switch f.View {
	case ViewNeedsPerson:
		where = needsPerson
	case ViewMine:
		where = mineFor("$3")
	case ViewClosed:
		where = `c.status = 'closed'`
	default:
		where = `c.status <> 'closed'`
	}
	if f.OnlyMine {
		if f.View == ViewClosed {
			where += ` AND c.user_id::text = $3::text`
		} else {
			where += ` AND ` + mineFor("$3")
		}
	}
	rows, err := t.tx.Query(ctx, `SELECT `+prefixed("c.", convCols)+`, p.text, p.author, p.direction, p.created_at,
	    `+prefixed("s.", aiSessionCols)+`, s.conversation_id IS NOT NULL,
	    EXISTS (SELECT 1 FROM chn_ai_drafts d WHERE d.conversation_id = c.id AND d.status = 'ready')
	  FROM chn_conversations c
	  LEFT JOIN chn_ai_sessions s ON s.tenant_id = c.tenant_id AND s.conversation_id = c.id
	  LEFT JOIN LATERAL (SELECT m.text, m.author, m.direction, m.created_at FROM chn_messages m
	                      WHERE m.conversation_id = c.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) p ON true
	  WHERE `+where+`
	    AND ($1 = '' OR c.channel = $1)
	    AND (coalesce(c.last_message_at, c.created_at), c.id::text) < ($4, $5)
	    AND $2::int > 0 AND $3::text IS NOT NULL
	    AND `+scopeSQL("c.", "$6", "$7", "$8")+`
	  ORDER BY coalesce(c.last_message_at, c.created_at) DESC, c.id::text DESC LIMIT $2`,
		append([]any{f.Channel, f.Limit + 1, f.Me, after, ifEmpty(afterID, "￿")}, f.Scope.args()...)...)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	out := []InboxRow{}
	for rows.Next() {
		var r InboxRow
		var pText, pAuthor, pDir *string
		var pAt *time.Time
		var s model.AISession
		var hasAI bool
		var sv, said, sname, sstate *string
		var sStarted *time.Time
		var pb, tb, lang, oc, hr, sum *string
		var sTurns, sTools *int
		c, err := scanConvExtra(rows, t.TenantID, []any{&pText, &pAuthor, &pDir, &pAt,
			&sv, &said, &s.AgentVersion, &sname, &sstate, &s.PausedUntil, &pb, &tb, &s.TakenOverAt, &lang, &sTurns, &sTools,
			&oc, &hr, &sum, &sStarted, &s.LastTurnAt, &s.EndedAt, &hasAI, &r.DraftReady})
		if err != nil {
			return nil, "", err
		}
		r.Conversation = c
		if pAt != nil {
			r.Preview = &InboxPreview{Text: strOr(pText), Author: strOr(pAuthor), Direction: strOr(pDir), At: *pAt}
		}
		if hasAI {
			s.ConversationID, s.AgentID, s.AgentName, s.State = strOr(sv), strOr(said), strOr(sname), strOr(sstate)
			s.PausedBy, s.TakenOverBy, s.Language, s.Outcome, s.HandoverReason, s.Summary =
				strOr(pb), strOr(tb), strOr(lang), strOr(oc), strOr(hr), strOr(sum)
			if sTurns != nil {
				s.Turns = *sTurns
			}
			if sTools != nil {
				s.ToolCalls = *sTools
			}
			if sStarted != nil {
				s.StartedAt = *sStarted
			}
			r.AI = &s
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	next := ""
	if len(out) > f.Limit {
		out = out[:f.Limit]
		last := out[len(out)-1].Conversation
		at := last.CreatedAt
		if last.LastMessageAt != nil {
			at = *last.LastMessageAt
		}
		next = encodeCursor(at, last.ID)
	}
	return out, next, nil
}

// InboxStats are the inbox header's numbers.
type InboxStats struct {
	Open            int      `json:"open"`
	NeedsPerson     int      `json:"needs_person"`
	Mine            int      `json:"mine"`
	WithAI          int      `json:"with_ai"`
	ClosedToday     int      `json:"closed_today"`
	AIResolvedToday int      `json:"ai_resolved_today"`
	AIResolvedPct   *float64 `json:"ai_resolved_pct"`
	// FirstReplySeconds: median time from a conversation's start to its first answer by the AI or a person,
	// for conversations started today.
	FirstReplySeconds *float64 `json:"first_reply_seconds"`
	DayStart          string   `json:"day_start"`
}

// InboxStats counts open, waiting and today's conversations. tz is an IANA time zone ("UTC" default).
func (t *Tx) InboxStats(ctx context.Context, me, tz string, sc Scope) (InboxStats, error) {
	var st InboxStats
	if tz == "" {
		tz = "UTC"
	}
	var day time.Time
	if err := t.tx.QueryRow(ctx, `SELECT date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1`, tz).Scan(&day); err != nil {
		var pe *pgconn.PgError
		if errors.As(err, &pe) && pe.Code == "22023" {
			return st, ErrBadTimeZone
		}
		return st, err
	}
	st.DayStart = day.UTC().Format(time.RFC3339)
	err := t.tx.QueryRow(ctx, `SELECT
	    count(*) FILTER (WHERE c.status <> 'closed'),
	    count(*) FILTER (WHERE `+needsPerson+`),
	    count(*) FILTER (WHERE `+mineFor("$2")+`),
	    count(*) FILTER (WHERE c.status = 'bot'),
	    count(*) FILTER (WHERE c.status = 'closed' AND c.closed_at >= $1),
	    count(*) FILTER (WHERE c.status = 'closed' AND c.closed_at >= $1 AND c.resolved_by = 'ai')
	  FROM chn_conversations c
	  WHERE (c.status <> 'closed' OR c.closed_at >= $1) AND `+scopeSQL("c.", "$3", "$4", "$5"), append([]any{day, me}, sc.args()...)...).
		Scan(&st.Open, &st.NeedsPerson, &st.Mine, &st.WithAI, &st.ClosedToday, &st.AIResolvedToday)
	if err != nil {
		return st, err
	}
	if st.ClosedToday > 0 {
		p := float64(st.AIResolvedToday) * 100 / float64(st.ClosedToday)
		st.AIResolvedPct = &p
	}
	// First answer: a person's message, or an AI agent's answer (content.ai). Greetings and automatic texts
	// do not count.
	err = t.tx.QueryRow(ctx, `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM fr.at - c.created_at))
	  FROM chn_conversations c
	  CROSS JOIN LATERAL (SELECT min(m.created_at) AS at FROM chn_messages m
	                       WHERE m.conversation_id = c.id AND m.direction = 'out'
	                         AND (m.author = 'agent' OR (m.author = 'bot' AND m.content ? 'ai'))) fr
	  WHERE c.created_at >= $1 AND fr.at IS NOT NULL AND `+scopeSQL("c.", "$2", "$3", "$4"), append([]any{day}, sc.args()...)...).Scan(&st.FirstReplySeconds)
	return st, err
}
