// Package store keeps conversation-intelligence data in PostgreSQL
// (migration 011_insight.sql). Every tenant query runs in a transaction that
// starts with set_config('app.tenant_id', ..., true) (ADR 0003 section 6),
// so row-level security scopes it.
package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/kbtext"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/qa"
)

// ErrNotFound is returned when a row does not exist (or is another tenant's).
var ErrNotFound = errors.New("not found")

// ErrConflict is a unique-constraint violation.
var ErrConflict = errors.New("conflict")

// Store wraps a pool connected as zen_app.
type Store struct {
	Pool *pgxpool.Pool
	// Embedder embeds knowledge search queries (nil: the deterministic mock, kbtext.HashEmbedder).
	Embedder kbtext.Embedder
}

// Open connects.
func Open(ctx context.Context, url string) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	cfg.MaxConns = 10
	p, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return &Store{Pool: p}, nil
}

// Ping checks the database.
func (s *Store) Ping(ctx context.Context) error { return s.Pool.Ping(ctx) }

// Tx runs fn in a tenant-scoped transaction.
func (s *Store) Tx(ctx context.Context, tid string, fn func(pgx.Tx) error) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, "SELECT set_config('app.tenant_id', $1, true)", tid); err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func mapErr(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		switch pe.Code {
		case "23505":
			return fmt.Errorf("%w: %s", ErrConflict, pe.ConstraintName)
		case "22P02", "23503":
			return ErrNotFound
		}
	}
	return err
}

// ---------- settings ----------

// Settings returns the tenant's settings with defaults filled in.
func (s *Store) Settings(ctx context.Context, tid string) (Settings, error) {
	var st Settings
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var raw []byte
		err := tx.QueryRow(ctx, `SELECT settings FROM insight_settings WHERE tenant_id = $1`, tid).Scan(&raw)
		if errors.Is(err, pgx.ErrNoRows) {
			st = DefaultSettings()
			return nil
		}
		if err != nil {
			return err
		}
		return json.Unmarshal(raw, &st)
	})
	st.Fill()
	return st, mapErr(err)
}

// PutSettings stores validated settings.
func (s *Store) PutSettings(ctx context.Context, tid string, st Settings) error {
	b, _ := json.Marshal(st)
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO insight_settings (tenant_id, settings) VALUES ($1, $2)
			ON CONFLICT (tenant_id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now()`, tid, b)
		return err
	}))
}

// ---------- conversations ----------

// Conversation is one handled call.
type Conversation struct {
	ID                string         `json:"id"`
	TenantID          string         `json:"tenant_id"`
	CallID            string         `json:"call_id"`
	Channel           string         `json:"channel"`
	Status            string         `json:"status"`
	AgentExtension    *string        `json:"agent_extension"`
	AgentID           *string        `json:"agent_id"`
	QueueID           *string        `json:"queue_id"`
	ContactID         *string        `json:"contact_id"`
	Direction         *string        `json:"direction"`
	Language          *string        `json:"language"`
	Source            string         `json:"source"`
	StartedAt         time.Time      `json:"started_at"`
	EndedAt           *time.Time     `json:"ended_at"`
	CustomerSentiment *float64       `json:"customer_sentiment"`
	Redactions        map[string]int `json:"redactions"`
	PostCallStatus    string         `json:"post_call_status"`
	AIAgentID         *string        `json:"ai_agent_id"` // registry id of the AI agent that handled it (100)
	AIFacts           *qa.Facts      `json:"ai_facts,omitempty"`
}

// HandledByAI is true for a conversation an AI agent handled with no person on it.
func (c Conversation) HandledByAI() bool {
	return c.AIAgentID != nil && c.AgentID == nil && c.AgentExtension == nil
}

const convCols = `id, tenant_id, call_id, channel, status, agent_extension, agent_id, queue_id, contact_id, direction,
	language, source, started_at, ended_at, customer_sentiment, redactions, post_call_status, ai_agent_id, ai_facts`

func scanConv(r pgx.Row) (Conversation, error) {
	var c Conversation
	var red, facts []byte
	err := r.Scan(&c.ID, &c.TenantID, &c.CallID, &c.Channel, &c.Status, &c.AgentExtension, &c.AgentID, &c.QueueID,
		&c.ContactID, &c.Direction, &c.Language, &c.Source, &c.StartedAt, &c.EndedAt, &c.CustomerSentiment, &red, &c.PostCallStatus,
		&c.AIAgentID, &facts)
	if err == nil {
		_ = json.Unmarshal(red, &c.Redactions)
		if len(facts) > 0 {
			var f qa.Facts
			if json.Unmarshal(facts, &f) == nil {
				c.AIFacts = &f
			}
		}
	}
	return c, err
}

// NewConversation is what starts a conversation.
type NewConversation struct {
	CallID, Channel, Source            string
	AgentExtension, QueueID, ContactID string
	AgentID                            string // acd_agents.id, when known without an extension (digital)
	AIAgentID                          string // the AI agent's registry id (AI-handled conversations)
	Language                           string
	Direction                          string
	StartedAt                          time.Time
}

func nullIf(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// UpsertConversation creates the conversation or fills in missing details
// (call.bridged can arrive after segments posted through the API).
func (s *Store) UpsertConversation(ctx context.Context, tid string, n NewConversation) (Conversation, error) {
	if n.Channel == "" {
		n.Channel = "voice"
	}
	if n.Source == "" {
		n.Source = "live"
	}
	if n.StartedAt.IsZero() {
		n.StartedAt = time.Now()
	}
	var c Conversation
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var agentID *string
		if n.AgentExtension != "" {
			agentID = agentForExtension(ctx, tx, n.AgentExtension)
		} else if n.AgentID != "" {
			agentID = &n.AgentID
			if ext := extensionForAgent(ctx, tx, n.AgentID); ext != nil {
				n.AgentExtension = *ext
			}
		}
		var err error
		c, err = scanConv(tx.QueryRow(ctx, `INSERT INTO insight_conversations
			(tenant_id, call_id, channel, source, agent_extension, agent_id, queue_id, contact_id, direction, started_at,
			 ai_agent_id, language)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
			ON CONFLICT (tenant_id, call_id) DO UPDATE SET
			  agent_extension = COALESCE(insight_conversations.agent_extension, EXCLUDED.agent_extension),
			  agent_id = COALESCE(insight_conversations.agent_id, EXCLUDED.agent_id),
			  ai_agent_id = COALESCE(insight_conversations.ai_agent_id, EXCLUDED.ai_agent_id),
			  language = COALESCE(insight_conversations.language, EXCLUDED.language),
			  queue_id = COALESCE(insight_conversations.queue_id, EXCLUDED.queue_id),
			  contact_id = COALESCE(insight_conversations.contact_id, EXCLUDED.contact_id),
			  direction = COALESCE(insight_conversations.direction, EXCLUDED.direction),
			  updated_at = now()
			RETURNING `+convCols,
			tid, n.CallID, n.Channel, n.Source, nullIf(n.AgentExtension), agentID, nullIf(n.QueueID), nullIf(n.ContactID),
			nullIf(n.Direction), n.StartedAt, nullIf(n.AIAgentID), nullIf(n.Language)))
		return err
	})
	return c, mapErr(err)
}

// agentForExtension maps an extension to the ACD agent id (acd_agents.id),
// nil when the ACD has no agent for it.
func agentForExtension(ctx context.Context, tx pgx.Tx, ext string) *string {
	var id string
	// A savepoint keeps a missing ACD schema from aborting the transaction.
	if _, err := tx.Exec(ctx, "SAVEPOINT agent_lookup"); err != nil {
		return nil
	}
	err := tx.QueryRow(ctx, `SELECT a.id::text FROM acd_agents a JOIN sip_subscribers s ON s.id = a.sip_subscriber_id
		WHERE s.username = $1 LIMIT 1`, ext).Scan(&id)
	if err != nil {
		_, _ = tx.Exec(ctx, "ROLLBACK TO SAVEPOINT agent_lookup")
		return nil
	}
	_, _ = tx.Exec(ctx, "RELEASE SAVEPOINT agent_lookup")
	return &id
}

// extensionForAgent maps an ACD agent id to the agent's extension, nil when
// there is none (agents see their own conversations by extension).
func extensionForAgent(ctx context.Context, tx pgx.Tx, agentID string) *string {
	var ext string
	if _, err := tx.Exec(ctx, "SAVEPOINT ext_lookup"); err != nil {
		return nil
	}
	err := tx.QueryRow(ctx, `SELECT s.username FROM acd_agents a JOIN sip_subscribers s ON s.id = a.sip_subscriber_id
		WHERE a.id::text = $1 LIMIT 1`, agentID).Scan(&ext)
	if err != nil {
		_, _ = tx.Exec(ctx, "ROLLBACK TO SAVEPOINT ext_lookup")
		return nil
	}
	_, _ = tx.Exec(ctx, "RELEASE SAVEPOINT ext_lookup")
	return &ext
}

// SetAgent records the agent now handling a digital conversation (the last
// agent to accept it is the one its QA evaluation is about).
func (s *Store) SetAgent(ctx context.Context, tid, convID, agentID string) (Conversation, error) {
	var c Conversation
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		ext := extensionForAgent(ctx, tx, agentID)
		var err error
		c, err = scanConv(tx.QueryRow(ctx, `UPDATE insight_conversations SET agent_id = $2, agent_extension = $3,
			updated_at = now() WHERE id = $1 RETURNING `+convCols, convID, agentID, ext))
		return err
	})
	return c, mapErr(err)
}

// ExtensionsForUser returns the extensions an ACD agent with this web user
// id answers on (an agent may only see their own conversations).
func (s *Store) ExtensionsForUser(ctx context.Context, tid, userID string) ([]string, error) {
	var out []string
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT s.username FROM acd_agents a JOIN sip_subscribers s ON s.id = a.sip_subscriber_id
			WHERE a.user_id::text = $1`, userID)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, pgx.RowTo[string])
		return err
	})
	return out, mapErr(err)
}

// SupervisorScope reports whether a supervisor is limited to their own queues (the company's "who
// supervisors see" rule, migration 115) and, if so, the queue ids and agent extensions they see. The
// database function is the one definition every service shares.
func (s *Store) SupervisorScope(ctx context.Context, tid, userID string) (limited bool, queues, exts []string, err error) {
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var qs []string
		e := tx.QueryRow(ctx, `SELECT scoped, coalesce(queue_ids::text[], '{}'), coalesce(extensions, '{}')
			FROM access_supervisor_scope($1::uuid)`, userID).Scan(&limited, &qs, &exts)
		queues = qs
		return e
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil, nil, nil
	}
	return limited, queues, exts, mapErr(err)
}

// ConversationByCall loads by call id.
func (s *Store) ConversationByCall(ctx context.Context, tid, callID string) (Conversation, error) {
	var c Conversation
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		c, err = scanConv(tx.QueryRow(ctx, `SELECT `+convCols+` FROM insight_conversations WHERE call_id = $1`, callID))
		return err
	})
	return c, mapErr(err)
}

// ConversationByID loads by id.
func (s *Store) ConversationByID(ctx context.Context, tid, id string) (Conversation, error) {
	var c Conversation
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		c, err = scanConv(tx.QueryRow(ctx, `SELECT `+convCols+` FROM insight_conversations WHERE id = $1`, id))
		return err
	})
	return c, mapErr(err)
}

// ConversationFilter lists conversations.
type ConversationFilter struct {
	AgentExtensions []string // empty = all
	OrQueues        []string // with AgentExtensions: also conversations through these queues
	QueueID         string
	Status          string
	Limit           int
	Before          *time.Time // cursor: started_at
	BeforeID        string
}

// ListConversations returns newest first.
func (s *Store) ListConversations(ctx context.Context, tid string, f ConversationFilter) ([]Conversation, error) {
	q := `SELECT ` + convCols + ` FROM insight_conversations WHERE true`
	args := []any{}
	add := func(cond string, v any) {
		args = append(args, v)
		q += fmt.Sprintf(" AND "+cond, len(args))
	}
	if f.AgentExtensions != nil && len(f.OrQueues) > 0 {
		args = append(args, f.AgentExtensions, f.OrQueues)
		q += fmt.Sprintf(" AND (agent_extension = ANY($%d) OR queue_id = ANY($%d))", len(args)-1, len(args))
	} else if f.AgentExtensions != nil {
		add("agent_extension = ANY($%d)", f.AgentExtensions)
	}
	if f.QueueID != "" {
		add("queue_id = $%d", f.QueueID)
	}
	if f.Status != "" {
		add("status = $%d", f.Status)
	}
	if f.Before != nil {
		args = append(args, *f.Before, f.BeforeID)
		q += fmt.Sprintf(" AND (started_at, id::text) < ($%d, $%d)", len(args)-1, len(args))
	}
	args = append(args, f.Limit)
	q += fmt.Sprintf(" ORDER BY started_at DESC, id::text DESC LIMIT $%d", len(args))
	var out []Conversation
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, q, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			c, err := scanConv(rows)
			if err != nil {
				return err
			}
			out = append(out, c)
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

// EndConversation marks a conversation ended and queues its post-call job
// (summary and QA) unless the tenant has the feature off.
// EndConversation closes a conversation and, with queuePostCall, queues its
// post-call job for runAt (zero: now).
func (s *Store) EndConversation(ctx context.Context, tid, id string, endedAt time.Time, sentiment *float64, redactions map[string]int, queuePostCall bool, runAt time.Time) error {
	red, _ := json.Marshal(redactions)
	var at *time.Time
	if !runAt.IsZero() {
		at = &runAt
	}
	status := "none"
	if queuePostCall {
		status = "pending"
	}
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE insight_conversations SET status = 'ended', ended_at = COALESCE(ended_at, $2),
			customer_sentiment = COALESCE($3, customer_sentiment), redactions = $4,
			post_call_status = CASE WHEN post_call_status = 'done' OR ($5 = 'none' AND post_call_status = 'pending')
			                        THEN post_call_status ELSE $5 END,
			post_call_next_at = CASE WHEN $5 = 'none' THEN post_call_next_at ELSE COALESCE($6::timestamptz, now()) END,
			post_call_attempts = 0, updated_at = now() WHERE id = $1`,
			id, endedAt, sentiment, red, status, at)
		return err
	}))
}

// SetMediaStream records the media stream serving a live call.
func (s *Store) SetMediaStream(ctx context.Context, tid, id, streamID string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE insight_conversations SET media_stream_id = $2, updated_at = now() WHERE id = $1`, id, streamID)
		return err
	}))
}

// SetLanguage records the main language heard.
func (s *Store) SetLanguage(ctx context.Context, tid, id, lang string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE insight_conversations SET language = $2 WHERE id = $1 AND language IS DISTINCT FROM $2`, id, lang)
		return err
	}))
}

// SetSentiment records the customer's current sentiment.
func (s *Store) SetSentiment(ctx context.Context, tid, id string, v float64) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE insight_conversations SET customer_sentiment = $2 WHERE id = $1`, id, v)
		return err
	}))
}

// DueJob is a conversation whose post-call work is due.
type DueJob struct{ TenantID, ConversationID string }

// DuePostCall lists due jobs across tenants (ids only).
func (s *Store) DuePostCall(ctx context.Context, limit int) ([]DueJob, error) {
	rows, err := s.Pool.Query(ctx, `SELECT tenant_id::text, id::text FROM insight_due_post_call($1)`, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (DueJob, error) {
		var j DueJob
		return j, r.Scan(&j.TenantID, &j.ConversationID)
	})
}

// LiveConv is a conversation still marked live.
type LiveConv struct {
	TenantID, ID, CallID string
	UpdatedAt            time.Time
}

// LiveConversations lists live conversations across tenants (ids only).
func (s *Store) LiveConversations(ctx context.Context) ([]LiveConv, error) {
	rows, err := s.Pool.Query(ctx, `SELECT tenant_id::text, id::text, call_id, updated_at FROM insight_live_conversations()`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (LiveConv, error) {
		var l LiveConv
		return l, r.Scan(&l.TenantID, &l.ID, &l.CallID, &l.UpdatedAt)
	})
}

// FinishPostCall records the outcome of a post-call job; failures retry
// with backoff up to 6 attempts.
func (s *Store) FinishPostCall(ctx context.Context, tid, id string, jobErr error) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		if jobErr == nil {
			_, err := tx.Exec(ctx, `UPDATE insight_conversations SET post_call_status = 'done', post_call_error = NULL,
				post_call_attempts = post_call_attempts + 1, updated_at = now() WHERE id = $1`, id)
			return err
		}
		msg := jobErr.Error()
		if len(msg) > 500 {
			msg = msg[:500]
		}
		_, err := tx.Exec(ctx, `UPDATE insight_conversations SET post_call_attempts = post_call_attempts + 1,
			post_call_error = $2,
			post_call_status = CASE WHEN post_call_attempts + 1 >= 6 THEN 'failed' ELSE 'pending' END,
			post_call_next_at = now() + make_interval(secs => 30 * power(2, post_call_attempts)),
			updated_at = now() WHERE id = $1`, id, msg)
		return err
	}))
}

// Tenants lists tenants that have conversations (for retention).
func (s *Store) Tenants(ctx context.Context) ([]string, error) {
	rows, err := s.Pool.Query(ctx, `SELECT t::text FROM insight_tenants() t`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// Purge deletes conversations (and everything under them) that ended more
// than days ago.
func (s *Store) Purge(ctx context.Context, tid string, days int) (int64, error) {
	var n int64
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `DELETE FROM insight_conversations WHERE status = 'ended'
			AND ended_at < now() - make_interval(days => $1)`, days)
		n = ct.RowsAffected()
		return err
	})
	return n, mapErr(err)
}

// ---------- segments ----------

// Segment is one transcript line (text already redacted).
type Segment struct {
	VoiceSide  string    `json:"voice_side,omitempty"`
	Seq        int       `json:"seq"`
	Speaker    string    `json:"speaker"`
	Text       string    `json:"text"`
	Lang       string    `json:"lang,omitempty"`
	StartMS    int64     `json:"start_ms"`
	EndMS      int64     `json:"end_ms"`
	Confidence float32   `json:"confidence,omitempty"`
	CreatedAt  time.Time `json:"created_at"`
	// The live translation (P2-10): the segment in TranslationLang, ready TranslationMS after it arrived.
	Translation     string `json:"translation,omitempty"`
	TranslationLang string `json:"translation_lang,omitempty"`
	TranslationMS   int    `json:"translation_ms,omitempty"`
}

var longDigits = regexp.MustCompile(`[0-9]{13,}`)

// SafeText is the store's own last check, matching the table CHECK: no run
// of 13 or more ASCII digits is ever written.
func SafeText(s string) string { return longDigits.ReplaceAllString(s, "[digits]") }

// AddSegment appends a segment with the next sequence number.
func (s *Store) AddSegment(ctx context.Context, tid, convID string, seg Segment) (Segment, error) {
	seg.Text = SafeText(seg.Text)
	if len(seg.Text) > 8000 {
		seg.Text = seg.Text[:8000]
	}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		// Serialise appends per conversation.
		if _, err := tx.Exec(ctx, `SELECT 1 FROM insight_conversations WHERE id = $1 FOR UPDATE`, convID); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `INSERT INTO insight_segments (tenant_id, conversation_id, seq, speaker, text, lang, start_ms, end_ms, confidence)
			VALUES ($1, $2, (SELECT COALESCE(max(seq), 0) + 1 FROM insight_segments WHERE conversation_id = $2), $3, $4, $5, $6, $7, $8)
			RETURNING seq, created_at`,
			tid, convID, seg.Speaker, seg.Text, nullIf(seg.Lang), seg.StartMS, seg.EndMS, seg.Confidence).Scan(&seg.Seq, &seg.CreatedAt)
	})
	return seg, mapErr(err)
}

// Segments returns the transcript in order.
func (s *Store) Segments(ctx context.Context, tid, convID string) ([]Segment, error) {
	var out []Segment
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT seq, speaker, text, COALESCE(lang, ''), start_ms, end_ms, COALESCE(confidence, 0), created_at,
			COALESCE(translation, ''), COALESCE(translation_lang, ''), COALESCE(translation_ms, 0), COALESCE(voice_side,'')
			FROM insight_segments WHERE conversation_id = $1 ORDER BY seq`, convID)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Segment, error) {
			var g Segment
			return g, r.Scan(&g.Seq, &g.Speaker, &g.Text, &g.Lang, &g.StartMS, &g.EndMS, &g.Confidence, &g.CreatedAt,
				&g.Translation, &g.TranslationLang, &g.TranslationMS, &g.VoiceSide)
		})
		return err
	})
	return out, mapErr(err)
}

// SetTranslation stores a segment's live translation (P2-10).
func (s *Store) SetTranslation(ctx context.Context, tid, convID string, seq int, text, lang string, ms int) error {
	text = SafeText(text)
	if len(text) > 8000 {
		text = text[:8000]
	}
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE insight_segments SET translation = $3, translation_lang = $4, translation_ms = $5
			WHERE conversation_id = $1 AND seq = $2`, convID, seq, text, lang, ms)
		return err
	}))
}

// ---------- suggestions and alerts ----------

// Citation points at a knowledge article.
type Citation struct {
	ArticleID string `json:"article_id"`
	Title     string `json:"title"`
}

// Suggestion is a copilot card.
type Suggestion struct {
	ID        string     `json:"id"`
	Kind      string     `json:"kind"`
	Source    string     `json:"source"`
	Title     string     `json:"title"`
	Text      string     `json:"text"`
	Citations []Citation `json:"citations"`
	Useful    *bool      `json:"useful"`
	CreatedAt time.Time  `json:"created_at"`
	DedupeKey string     `json:"-"`
	// Action is the proposal of a kind "action" suggestion (P2-11).
	Action *ProposedAction `json:"action,omitempty"`
	// Language of a reply (the customer's) and, when that is not English, the same reply in English (P2-09).
	Language   string     `json:"language,omitempty"`
	English    string     `json:"english,omitempty"`
	RephraseOf string     `json:"rephrase_of,omitempty"`
	UsedAt     *time.Time `json:"used_at,omitempty"`
}

// ProposedAction is a catalogue action the copilot proposes, with draft
// arguments the agent can change before pressing Run.
type ProposedAction struct {
	Tool      string          `json:"tool"`
	Arguments json.RawMessage `json:"arguments"`
}

// AddSuggestion stores a suggestion; ok is false when the same dedupe key
// was already suggested on this conversation.
func (s *Store) AddSuggestion(ctx context.Context, tid, convID string, g Suggestion) (Suggestion, bool, error) {
	if g.Citations == nil {
		g.Citations = []Citation{}
	}
	cit, _ := json.Marshal(g.Citations)
	var act []byte
	if g.Action != nil {
		act, _ = json.Marshal(g.Action)
	}
	ok := false
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `INSERT INTO insight_suggestions (tenant_id, conversation_id, kind, source, title, text, citations, dedupe_key, action,
			  language, english, rephrase_of)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT (conversation_id, dedupe_key) DO NOTHING
			RETURNING id, created_at`, tid, convID, g.Kind, g.Source, trunc(g.Title, 200), trunc(SafeText(g.Text), 2000), cit, trunc(g.DedupeKey, 200), act,
			nullIf(g.Language), nullIf(trunc(SafeText(g.English), 2000)), nullIf(g.RephraseOf)).
			Scan(&g.ID, &g.CreatedAt)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		ok = err == nil
		return err
	})
	return g, ok, mapErr(err)
}

// Suggestions lists a conversation's suggestions.
func (s *Store) Suggestions(ctx context.Context, tid, convID string) ([]Suggestion, error) {
	var out []Suggestion
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id, kind, source, title, text, citations, useful, created_at, action,
			  coalesce(language, ''), coalesce(english, ''), coalesce(rephrase_of::text, ''), used_at FROM insight_suggestions
			WHERE conversation_id = $1 ORDER BY created_at`, convID)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Suggestion, error) {
			var g Suggestion
			var cit, act []byte
			err := r.Scan(&g.ID, &g.Kind, &g.Source, &g.Title, &g.Text, &cit, &g.Useful, &g.CreatedAt, &act,
				&g.Language, &g.English, &g.RephraseOf, &g.UsedAt)
			_ = json.Unmarshal(cit, &g.Citations)
			if len(act) > 0 {
				g.Action = &ProposedAction{}
				_ = json.Unmarshal(act, g.Action)
			}
			return g, err
		})
		return err
	})
	return out, mapErr(err)
}

// SuggestionFeedback records whether the agent found a suggestion useful.
func (s *Store) SuggestionFeedback(ctx context.Context, tid, convID, id string, useful bool, by string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `UPDATE insight_suggestions SET useful = $3, feedback_by = $4 WHERE id = $1 AND conversation_id = $2`, id, convID, useful, by)
		if err == nil && ct.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	}))
}

// UseSuggestion records that the agent used a suggestion (Use reply, P2-09) and returns it.
func (s *Store) UseSuggestion(ctx context.Context, tid, convID, id, by string) (Suggestion, error) {
	var g Suggestion
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var cit []byte
		err := tx.QueryRow(ctx, `UPDATE insight_suggestions SET used_at = coalesce(used_at, now()), used_by = coalesce(used_by, $3)
			WHERE id = $1 AND conversation_id = $2
			RETURNING id, kind, source, title, text, citations, coalesce(language, ''), coalesce(english, ''), used_at, created_at`,
			id, convID, trunc(by, 200)).Scan(&g.ID, &g.Kind, &g.Source, &g.Title, &g.Text, &cit, &g.Language, &g.English, &g.UsedAt, &g.CreatedAt)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		_ = json.Unmarshal(cit, &g.Citations)
		return err
	})
	return g, mapErr(err)
}

// Suggestion returns one suggestion of a conversation.
func (s *Store) Suggestion(ctx context.Context, tid, convID, id string) (Suggestion, error) {
	all, err := s.Suggestions(ctx, tid, convID)
	if err != nil {
		return Suggestion{}, err
	}
	for _, g := range all {
		if g.ID == id {
			return g, nil
		}
	}
	return Suggestion{}, ErrNotFound
}

// Alert is a supervisor alert on a live call.
type Alert struct {
	ID         string     `json:"id"`
	Kind       string     `json:"kind"`
	Severity   string     `json:"severity"`
	Message    string     `json:"message"`
	RaisedAt   time.Time  `json:"raised_at"`
	ResolvedAt *time.Time `json:"resolved_at"`
}

// RaiseAlert creates or re-raises the conversation's alert of this kind
// (one per kind, so the id is stable). changed is false when an open alert
// already had the same severity.
func (s *Store) RaiseAlert(ctx context.Context, tid, convID, kind, severity, msg string) (Alert, bool, error) {
	var a Alert
	changed := false
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var prevSev *string
		var prevResolved *time.Time
		err := tx.QueryRow(ctx, `SELECT severity, resolved_at FROM insight_alerts WHERE conversation_id = $1 AND kind = $2`, convID, kind).Scan(&prevSev, &prevResolved)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		changed = prevSev == nil || prevResolved != nil || *prevSev != severity
		return tx.QueryRow(ctx, `INSERT INTO insight_alerts (tenant_id, conversation_id, kind, severity, message)
			VALUES ($1, $2, $3, $4, $5)
			ON CONFLICT (conversation_id, kind) DO UPDATE SET severity = EXCLUDED.severity, message = EXCLUDED.message,
			  raised_at = CASE WHEN insight_alerts.resolved_at IS NOT NULL OR insight_alerts.severity <> EXCLUDED.severity
			                   THEN now() ELSE insight_alerts.raised_at END,
			  resolved_at = NULL
			RETURNING id, kind, severity, message, raised_at, resolved_at`, tid, convID, kind, severity, trunc(SafeText(msg), 500)).
			Scan(&a.ID, &a.Kind, &a.Severity, &a.Message, &a.RaisedAt, &a.ResolvedAt)
	})
	return a, changed, mapErr(err)
}

// ResolveAlert closes an open alert; ok is false if none was open.
func (s *Store) ResolveAlert(ctx context.Context, tid, convID, kind string) (Alert, bool, error) {
	var a Alert
	ok := false
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `UPDATE insight_alerts SET resolved_at = now() WHERE conversation_id = $1 AND kind = $2 AND resolved_at IS NULL
			RETURNING id, kind, severity, message, raised_at, resolved_at`, convID, kind).
			Scan(&a.ID, &a.Kind, &a.Severity, &a.Message, &a.RaisedAt, &a.ResolvedAt)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		ok = err == nil
		return err
	})
	return a, ok, mapErr(err)
}

// Alerts lists a conversation's alerts.
func (s *Store) Alerts(ctx context.Context, tid, convID string) ([]Alert, error) {
	var out []Alert
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id, kind, severity, message, raised_at, resolved_at FROM insight_alerts
			WHERE conversation_id = $1 ORDER BY raised_at`, convID)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Alert, error) {
			var a Alert
			return a, r.Scan(&a.ID, &a.Kind, &a.Severity, &a.Message, &a.RaisedAt, &a.ResolvedAt)
		})
		return err
	})
	return out, mapErr(err)
}

// ---------- summaries ----------

// Summary is the after-call summary and wrap-up.
type Summary struct {
	Summary     string  `json:"summary"`
	Disposition *string `json:"disposition"`
	// Reason is a code from the company's contact reasons (settings.reasons).
	Reason      *string           `json:"reason"`
	Fields      map[string]string `json:"fields"`
	Method      string            `json:"method"`
	Model       *string           `json:"model"`
	Status      string            `json:"status"`
	ConfirmedBy *string           `json:"confirmed_by"`
	ConfirmedAt *time.Time        `json:"confirmed_at"`
	// GeneratedAt is when the draft was written; Edited is set on confirmation (null: no draft to compare).
	GeneratedAt *time.Time `json:"generated_at"`
	Edited      *bool      `json:"edited"`
	UpdatedAt   time.Time  `json:"updated_at"`
}

// SaveGeneratedSummary stores a generated draft, unless the agent already
// confirmed one (their words win).
func (s *Store) SaveGeneratedSummary(ctx context.Context, tid, convID string, sm Summary) (Summary, bool, error) {
	if sm.Fields == nil {
		sm.Fields = map[string]string{}
	}
	fields, _ := json.Marshal(sm.Fields)
	saved := false
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `INSERT INTO insight_summaries (conversation_id, tenant_id, summary, disposition, reason, fields, method,
			  model, generated_text, generated_disposition, generated_reason, generated_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $3, $4, $5, now())
			ON CONFLICT (conversation_id) DO UPDATE SET summary = EXCLUDED.summary, disposition = EXCLUDED.disposition,
			  reason = EXCLUDED.reason, fields = EXCLUDED.fields, method = EXCLUDED.method, model = EXCLUDED.model,
			  generated_text = EXCLUDED.generated_text, generated_disposition = EXCLUDED.generated_disposition,
			  generated_reason = EXCLUDED.generated_reason, generated_at = EXCLUDED.generated_at, updated_at = now()
			WHERE insight_summaries.status = 'draft'`,
			convID, tid, trunc(SafeText(sm.Summary), 4000), sm.Disposition, sm.Reason, fields, sm.Method, sm.Model)
		saved = err == nil && ct.RowsAffected() == 1
		return err
	})
	if err != nil {
		return Summary{}, false, mapErr(err)
	}
	out, err := s.Summary(ctx, tid, convID)
	return out, saved, err
}

// ConfirmSummary saves the agent's (possibly edited) wrap-up.
func (s *Store) ConfirmSummary(ctx context.Context, tid, convID string, sm Summary, by string, confirm bool) (Summary, error) {
	if sm.Fields == nil {
		sm.Fields = map[string]string{}
	}
	fields, _ := json.Marshal(sm.Fields)
	status := "draft"
	if confirm {
		status = "confirmed"
	}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		// edited compares with what the draft proposed (no draft: null); it is only set on confirmation.
		_, err := tx.Exec(ctx, `INSERT INTO insight_summaries (conversation_id, tenant_id, summary, disposition, reason, fields, method, status,
			  confirmed_by, confirmed_at)
			VALUES ($1, $2, $3, $4, $5, $6, 'human', $7, CASE WHEN $7 = 'confirmed' THEN $8 END, CASE WHEN $7 = 'confirmed' THEN now() END)
			ON CONFLICT (conversation_id) DO UPDATE SET summary = EXCLUDED.summary, disposition = EXCLUDED.disposition,
			  reason = EXCLUDED.reason, fields = EXCLUDED.fields, status = EXCLUDED.status,
			  method = CASE WHEN insight_summaries.generated_text IS NOT DISTINCT FROM EXCLUDED.summary THEN insight_summaries.method ELSE 'human' END,
			  edited = CASE WHEN EXCLUDED.status <> 'confirmed' OR insight_summaries.generated_at IS NULL THEN NULL
			                ELSE insight_summaries.generated_text IS DISTINCT FROM EXCLUDED.summary
			                  OR insight_summaries.generated_disposition IS DISTINCT FROM EXCLUDED.disposition
			                  OR insight_summaries.generated_reason IS DISTINCT FROM EXCLUDED.reason END,
			  confirmed_by = EXCLUDED.confirmed_by, confirmed_at = EXCLUDED.confirmed_at, updated_at = now()`,
			convID, tid, trunc(SafeText(sm.Summary), 4000), sm.Disposition, sm.Reason, fields, status, by)
		return err
	})
	if err != nil {
		return Summary{}, mapErr(err)
	}
	return s.Summary(ctx, tid, convID)
}

// Summary loads a conversation's summary.
func (s *Store) Summary(ctx context.Context, tid, convID string) (Summary, error) {
	var sm Summary
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var fields []byte
		err := tx.QueryRow(ctx, `SELECT summary, disposition, reason, fields, method, model, status, confirmed_by, confirmed_at,
			  generated_at, edited, updated_at
			FROM insight_summaries WHERE conversation_id = $1`, convID).
			Scan(&sm.Summary, &sm.Disposition, &sm.Reason, &fields, &sm.Method, &sm.Model, &sm.Status, &sm.ConfirmedBy, &sm.ConfirmedAt,
				&sm.GeneratedAt, &sm.Edited, &sm.UpdatedAt)
		if err == nil {
			_ = json.Unmarshal(fields, &sm.Fields)
		}
		return err
	})
	return sm, mapErr(err)
}

// ---------- knowledge ----------

// Article is a knowledge-base article.
type Article struct {
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	Body      string    `json:"body"`
	Lang      string    `json:"lang"`
	Tags      []string  `json:"tags"`
	SourceURL *string   `json:"source_url"`
	Enabled   bool      `json:"enabled"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

const artCols = `id, title, body, lang, tags, source_url, enabled, created_at, updated_at`

func scanArt(r pgx.Row) (Article, error) {
	var a Article
	err := r.Scan(&a.ID, &a.Title, &a.Body, &a.Lang, &a.Tags, &a.SourceURL, &a.Enabled, &a.CreatedAt, &a.UpdatedAt)
	return a, err
}

// SaveArticle creates (empty ID) or replaces an article.
func (s *Store) SaveArticle(ctx context.Context, tid string, a Article) (Article, error) {
	if a.Tags == nil {
		a.Tags = []string{}
	}
	var out Article
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		if a.ID == "" {
			out, err = scanArt(tx.QueryRow(ctx, `INSERT INTO insight_knowledge_articles (tenant_id, title, body, lang, tags, source_url, enabled)
				VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING `+artCols, tid, a.Title, a.Body, a.Lang, a.Tags, a.SourceURL, a.Enabled))
		} else {
			out, err = scanArt(tx.QueryRow(ctx, `UPDATE insight_knowledge_articles SET title = $2, body = $3, lang = $4, tags = $5,
				source_url = $6, enabled = $7, updated_at = now() WHERE id = $1 RETURNING `+artCols,
				a.ID, a.Title, a.Body, a.Lang, a.Tags, a.SourceURL, a.Enabled))
		}
		return err
	})
	return out, mapErr(err)
}

// Article loads one article.
func (s *Store) Article(ctx context.Context, tid, id string) (Article, error) {
	var a Article
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		a, err = scanArt(tx.QueryRow(ctx, `SELECT `+artCols+` FROM insight_knowledge_articles WHERE id = $1`, id))
		return err
	})
	return a, mapErr(err)
}

// DeleteArticle removes an article.
func (s *Store) DeleteArticle(ctx context.Context, tid, id string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `DELETE FROM insight_knowledge_articles WHERE id = $1`, id)
		if err == nil && ct.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	}))
}

// ListArticles lists articles, newest first, optionally filtered by text.
func (s *Store) ListArticles(ctx context.Context, tid, q string, limit, offset int) ([]Article, error) {
	var out []Article
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+artCols+` FROM insight_knowledge_articles
			WHERE ($1 = '' OR title ILIKE '%' || $1 || '%') ORDER BY updated_at DESC, id LIMIT $2 OFFSET $3`, q, limit, offset)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			a, err := scanArt(rows)
			if err != nil {
				return err
			}
			out = append(out, a)
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

// Knowledge search (SearchHit, Search) is in knowledge.go.

// ---------- scorecards ----------

// ScorecardRow is a scorecard with its current definition.
type ScorecardRow struct {
	ID             string       `json:"id"`
	Name           string       `json:"name"`
	Active         bool         `json:"active"`
	IsDefault      bool         `json:"is_default"`
	CurrentVersion int          `json:"current_version"`
	QueueIDs       []string     `json:"queue_ids"`
	AppliesTo      string       `json:"applies_to"`   // agents (people) or ai_agents (100)
	AIAgentIDs     []string     `json:"ai_agent_ids"` // ai_agents cards: the AI agents it is for (empty: default decides)
	Definition     qa.Scorecard `json:"definition"`
	CreatedAt      time.Time    `json:"created_at"`
	UpdatedAt      time.Time    `json:"updated_at"`
}

const scCols = `s.id, s.name, s.active, s.is_default, s.current_version, s.queue_ids, s.applies_to, s.ai_agent_ids, v.definition,
	s.created_at, s.updated_at`
const scFrom = ` FROM insight_scorecards s JOIN insight_scorecard_versions v ON v.scorecard_id = s.id AND v.version = s.current_version`

func scanSC(r pgx.Row) (ScorecardRow, error) {
	var sc ScorecardRow
	var def []byte
	err := r.Scan(&sc.ID, &sc.Name, &sc.Active, &sc.IsDefault, &sc.CurrentVersion, &sc.QueueIDs, &sc.AppliesTo, &sc.AIAgentIDs, &def,
		&sc.CreatedAt, &sc.UpdatedAt)
	if err == nil {
		err = json.Unmarshal(def, &sc.Definition)
	}
	return sc, err
}

// Scorecard kinds (applies_to, migration 100).
const (
	ForAgents   = "agents"
	ForAIAgents = "ai_agents"
)

// Scope is who a scorecard scores: people (queues) or AI agents.
type Scope struct {
	AppliesTo  string   // ForAgents (default) or ForAIAgents
	AIAgentIDs []string // ForAIAgents only
}

// CreateScorecard stores version 1.
func (s *Store) CreateScorecard(ctx context.Context, tid string, def qa.Scorecard, active, isDefault bool, queues []string, scope Scope, by string) (ScorecardRow, error) {
	if queues == nil {
		queues = []string{}
	}
	if scope.AppliesTo == "" {
		scope.AppliesTo = ForAgents
	}
	if scope.AIAgentIDs == nil {
		scope.AIAgentIDs = []string{}
	}
	b, _ := json.Marshal(def)
	var id string
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		if isDefault {
			if _, err := tx.Exec(ctx, `UPDATE insight_scorecards SET is_default = false WHERE is_default AND applies_to = $1`, scope.AppliesTo); err != nil {
				return err
			}
		}
		if err := tx.QueryRow(ctx, `INSERT INTO insight_scorecards (tenant_id, name, active, is_default, queue_ids, applies_to, ai_agent_ids)
			VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, tid, def.Name, active, isDefault, queues, scope.AppliesTo,
			scope.AIAgentIDs).Scan(&id); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO insight_scorecard_versions (tenant_id, scorecard_id, version, definition, created_by)
			VALUES ($1, $2, 1, $3, $4)`, tid, id, b, by)
		return err
	})
	if err != nil {
		return ScorecardRow{}, mapErr(err)
	}
	return s.Scorecard(ctx, tid, id)
}

// UpdateScorecard writes a new version when def is non-nil, and updates flags.
// aiAgents, when non-nil, replaces the AI agents of an ai_agents scorecard. The kind never changes.
func (s *Store) UpdateScorecard(ctx context.Context, tid, id string, def *qa.Scorecard, active, isDefault *bool, queues, aiAgents []string, by string) (ScorecardRow, error) {
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var cur int
		if err := tx.QueryRow(ctx, `SELECT current_version FROM insight_scorecards WHERE id = $1 FOR UPDATE`, id).Scan(&cur); err != nil {
			return err
		}
		if def != nil {
			b, _ := json.Marshal(def)
			if _, err := tx.Exec(ctx, `INSERT INTO insight_scorecard_versions (tenant_id, scorecard_id, version, definition, created_by)
				VALUES ($1, $2, $3, $4, $5)`, tid, id, cur+1, b, by); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE insight_scorecards SET current_version = $2, name = $3, updated_at = now() WHERE id = $1`, id, cur+1, def.Name); err != nil {
				return err
			}
		}
		if isDefault != nil && *isDefault {
			if _, err := tx.Exec(ctx, `UPDATE insight_scorecards SET is_default = false WHERE is_default AND id <> $1
				AND applies_to = (SELECT applies_to FROM insight_scorecards WHERE id = $1)`, id); err != nil {
				return err
			}
		}
		_, err := tx.Exec(ctx, `UPDATE insight_scorecards SET active = COALESCE($2, active), is_default = COALESCE($3, is_default),
			queue_ids = COALESCE($4, queue_ids), ai_agent_ids = COALESCE($5, ai_agent_ids), updated_at = now() WHERE id = $1`,
			id, active, isDefault, queues, aiAgents)
		return err
	})
	if err != nil {
		return ScorecardRow{}, mapErr(err)
	}
	return s.Scorecard(ctx, tid, id)
}

// Scorecard loads the current version.
func (s *Store) Scorecard(ctx context.Context, tid, id string) (ScorecardRow, error) {
	var sc ScorecardRow
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		sc, err = scanSC(tx.QueryRow(ctx, `SELECT `+scCols+scFrom+` WHERE s.id = $1`, id))
		return err
	})
	return sc, mapErr(err)
}

// ScorecardVersion loads a specific version's definition.
func (s *Store) ScorecardVersion(ctx context.Context, tid, id string, version int) (qa.Scorecard, error) {
	var def qa.Scorecard
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var b []byte
		if err := tx.QueryRow(ctx, `SELECT definition FROM insight_scorecard_versions WHERE scorecard_id = $1 AND version = $2`, id, version).Scan(&b); err != nil {
			return err
		}
		return json.Unmarshal(b, &def)
	})
	return def, mapErr(err)
}

// ListScorecards lists all scorecards.
func (s *Store) ListScorecards(ctx context.Context, tid string) ([]ScorecardRow, error) {
	var out []ScorecardRow
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+scCols+scFrom+` ORDER BY s.is_default DESC, s.name`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			sc, err := scanSC(rows)
			if err != nil {
				return err
			}
			out = append(out, sc)
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

// ScorecardsFor returns the active scorecards that apply to a queue: those
// listing the queue, else the default. With none, the built-in starter
// scorecard is created as the default.
func (s *Store) ScorecardsFor(ctx context.Context, tid, queueID string) ([]ScorecardRow, error) {
	all, err := s.scorecardsOf(ctx, tid, ForAgents)
	if err != nil {
		return nil, err
	}
	if len(all) == 0 {
		def := qa.Default()
		_ = def.Validate()
		sc, err := s.CreateScorecard(ctx, tid, def, true, true, nil, Scope{AppliesTo: ForAgents}, "system")
		if errors.Is(err, ErrConflict) { // created concurrently
			return s.ScorecardsFor(ctx, tid, queueID)
		}
		if err != nil {
			return nil, err
		}
		return []ScorecardRow{sc}, nil
	}
	var forQueue, dflt []ScorecardRow
	for _, sc := range all {
		if !sc.Active {
			continue
		}
		for _, q := range sc.QueueIDs {
			if queueID != "" && q == queueID {
				forQueue = append(forQueue, sc)
			}
		}
		if sc.IsDefault {
			dflt = append(dflt, sc)
		}
	}
	if len(forQueue) > 0 {
		return forQueue, nil
	}
	return dflt, nil
}

// scorecardsOf lists the scorecards of one kind.
func (s *Store) scorecardsOf(ctx context.Context, tid, kind string) ([]ScorecardRow, error) {
	all, err := s.ListScorecards(ctx, tid)
	if err != nil {
		return nil, err
	}
	var out []ScorecardRow
	for _, sc := range all {
		if sc.AppliesTo == kind {
			out = append(out, sc)
		}
	}
	return out, nil
}

// ScorecardsForAI returns the active AI-agent scorecards for one AI agent: those naming it, else the
// default one. A company with no AI-agent scorecard gets the starter one (qa.DefaultAI) as its default.
func (s *Store) ScorecardsForAI(ctx context.Context, tid, aiAgentID string) ([]ScorecardRow, error) {
	all, err := s.scorecardsOf(ctx, tid, ForAIAgents)
	if err != nil {
		return nil, err
	}
	if len(all) == 0 {
		def := qa.DefaultAI()
		_ = def.Validate()
		sc, err := s.CreateScorecard(ctx, tid, def, true, true, nil, Scope{AppliesTo: ForAIAgents}, "system")
		if errors.Is(err, ErrConflict) {
			return s.ScorecardsForAI(ctx, tid, aiAgentID)
		}
		if err != nil {
			return nil, err
		}
		return []ScorecardRow{sc}, nil
	}
	var forAgent, dflt []ScorecardRow
	for _, sc := range all {
		if !sc.Active {
			continue
		}
		for _, a := range sc.AIAgentIDs {
			if a == aiAgentID {
				forAgent = append(forAgent, sc)
				break
			}
		}
		if sc.IsDefault {
			dflt = append(dflt, sc)
		}
	}
	if len(forAgent) > 0 {
		return forAgent, nil
	}
	return dflt, nil
}

// MergeAIFacts adds what an AI agent's session reported to its conversation (set keys replace, others stay).
func (s *Store) MergeAIFacts(ctx context.Context, tid, convID string, facts map[string]any) error {
	b, _ := json.Marshal(facts)
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE insight_conversations SET ai_facts = coalesce(ai_facts, '{}') || $2::jsonb, updated_at = now()
			WHERE id = $1`, convID, b)
		return err
	}))
}

// CountAIFact adds one to a counter in the conversation's AI facts (tools_failed, tools_denied, provider_failures).
func (s *Store) CountAIFact(ctx context.Context, tid, convID, name string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE insight_conversations
			SET ai_facts = jsonb_set(coalesce(ai_facts, '{}'), ARRAY[$2::text], to_jsonb(coalesce((ai_facts->>$2)::int, 0) + 1)),
			    updated_at = now()
			WHERE id = $1`, convID, name)
		return err
	}))
}

// ---------- evaluations ----------

// Evaluation is a QA evaluation of one conversation.
type Evaluation struct {
	ID                string            `json:"id"`
	ConversationID    string            `json:"conversation_id"`
	CallID            string            `json:"call_id"`
	ScorecardID       string            `json:"scorecard_id"`
	ScorecardName     string            `json:"scorecard_name"`
	ScorecardVersion  int               `json:"scorecard_version"`
	AgentExtension    *string           `json:"agent_extension"`
	AgentID           *string           `json:"agent_id"`
	AIAgentID         *string           `json:"ai_agent_id"` // an AI agent's conversation (100)
	QueueID           *string           `json:"queue_id"`
	ContactID         *string           `json:"contact_id"`
	Status            string            `json:"status"`
	Evaluator         string            `json:"evaluator"`
	ScorePct          float64           `json:"score_pct"`
	Passed            bool              `json:"passed"`
	AutoFail          bool              `json:"auto_fail"`
	NeedsReview       bool              `json:"needs_review"`
	Answers           []qa.Answer       `json:"answers"`
	Overrides         []qa.Answer       `json:"overrides"`
	Sections          []qa.SectionScore `json:"sections"`
	Model             *string           `json:"model"`
	CustomerSentiment *float64          `json:"customer_sentiment"`
	EvaluatedAt       time.Time         `json:"evaluated_at"`
	History           []EvalEvent       `json:"history,omitempty"`
}

// EvalEvent is one entry of the human-oversight trail.
type EvalEvent struct {
	Kind      string      `json:"kind"`
	ByUser    *string     `json:"by_user"`
	ByRole    *string     `json:"by_role"`
	Comment   *string     `json:"comment"`
	Overrides []qa.Answer `json:"overrides"`
	ScorePct  *float64    `json:"score_pct"`
	CreatedAt time.Time   `json:"created_at"`
}

const evCols = `e.id, e.conversation_id, c.call_id, e.scorecard_id, s.name, e.scorecard_version, e.agent_extension, e.agent_id,
	e.queue_id, c.contact_id, e.status, e.evaluator, e.score_pct, e.passed, e.auto_fail, e.needs_review, e.answers, e.overrides,
	e.sections, e.model, e.customer_sentiment, e.evaluated_at, e.ai_agent_id`
const evFrom = ` FROM insight_evaluations e JOIN insight_conversations c ON c.id = e.conversation_id
	JOIN insight_scorecards s ON s.id = e.scorecard_id`

func scanEval(r pgx.Row) (Evaluation, error) {
	var e Evaluation
	var ans, ov, sec []byte
	err := r.Scan(&e.ID, &e.ConversationID, &e.CallID, &e.ScorecardID, &e.ScorecardName, &e.ScorecardVersion, &e.AgentExtension,
		&e.AgentID, &e.QueueID, &e.ContactID, &e.Status, &e.Evaluator, &e.ScorePct, &e.Passed, &e.AutoFail, &e.NeedsReview,
		&ans, &ov, &sec, &e.Model, &e.CustomerSentiment, &e.EvaluatedAt, &e.AIAgentID)
	if err == nil {
		_ = json.Unmarshal(ans, &e.Answers)
		_ = json.Unmarshal(ov, &e.Overrides)
		_ = json.Unmarshal(sec, &e.Sections)
	}
	return e, err
}

// SaveEvaluation inserts or re-scores the evaluation of (conversation,
// scorecard version). A re-score keeps human overrides and re-applies them.
func (s *Store) SaveEvaluation(ctx context.Context, tid string, conv Conversation, sc ScorecardRow, res qa.Result, answers []qa.Answer, model string) (Evaluation, error) {
	ans, _ := json.Marshal(answers)
	sec, _ := json.Marshal(res.Sections)
	var id string
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var existed bool
		err := tx.QueryRow(ctx, `INSERT INTO insight_evaluations (tenant_id, conversation_id, scorecard_id, scorecard_version,
			  agent_extension, agent_id, queue_id, score_pct, passed, auto_fail, needs_review, answers, sections, model, customer_sentiment,
			  ai_agent_id)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
			ON CONFLICT (conversation_id, scorecard_id, scorecard_version) DO UPDATE SET answers = EXCLUDED.answers,
			  model = EXCLUDED.model, customer_sentiment = EXCLUDED.customer_sentiment, updated_at = now()
			RETURNING id, (xmax <> 0)`,
			tid, conv.ID, sc.ID, sc.CurrentVersion, conv.AgentExtension, conv.AgentID, conv.QueueID, res.ScorePct, res.Passed,
			res.AutoFail, res.NeedsReview, ans, sec, nullIf(model), conv.CustomerSentiment, aiAgentOf(conv)).Scan(&id, &existed)
		if err != nil {
			return err
		}
		kind := "scored"
		if existed {
			kind = "rescored"
		}
		_, err = tx.Exec(ctx, `INSERT INTO insight_evaluation_events (tenant_id, evaluation_id, kind, by_user, by_role, score_pct)
			VALUES ($1, $2, $3, 'service:conv-intel', 'ai', $4)`, tid, id, kind, res.ScorePct)
		return err
	})
	if err != nil {
		return Evaluation{}, mapErr(err)
	}
	if err := s.Rescore(ctx, tid, id); err != nil {
		return Evaluation{}, err
	}
	return s.Evaluation(ctx, tid, id)
}

func aiAgentOf(c Conversation) *string {
	if c.HandledByAI() {
		return c.AIAgentID
	}
	return nil
}

// Rescore recomputes an evaluation from its answers and overrides.
func (s *Store) Rescore(ctx context.Context, tid, id string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return rescoreTx(ctx, tx, id)
	}))
}

func rescoreTx(ctx context.Context, tx pgx.Tx, id string) error {
	var def, ans, ov []byte
	if err := tx.QueryRow(ctx, `SELECT v.definition, e.answers, e.overrides FROM insight_evaluations e
		JOIN insight_scorecard_versions v ON v.scorecard_id = e.scorecard_id AND v.version = e.scorecard_version
		WHERE e.id = $1 FOR UPDATE OF e`, id).Scan(&def, &ans, &ov); err != nil {
		return err
	}
	var sc qa.Scorecard
	var answers, overrides []qa.Answer
	if err := json.Unmarshal(def, &sc); err != nil {
		return err
	}
	_ = json.Unmarshal(ans, &answers)
	_ = json.Unmarshal(ov, &overrides)
	res := qa.Score(&sc, answers, overrides)
	sec, _ := json.Marshal(res.Sections)
	_, err := tx.Exec(ctx, `UPDATE insight_evaluations SET score_pct = $2, passed = $3, auto_fail = $4,
		needs_review = $5 AND status = 'auto', sections = $6, evaluator = CASE WHEN jsonb_array_length(overrides) > 0 THEN 'human' ELSE evaluator END,
		evaluated_at = now(), updated_at = now() WHERE id = $1`, id, res.ScorePct, res.Passed, res.AutoFail, res.NeedsReview, sec)
	return err
}

// Evaluation loads one evaluation with its oversight trail.
func (s *Store) Evaluation(ctx context.Context, tid, id string) (Evaluation, error) {
	var e Evaluation
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		if e, err = scanEval(tx.QueryRow(ctx, `SELECT `+evCols+evFrom+` WHERE e.id = $1`, id)); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT kind, by_user, by_role, comment, overrides, score_pct, created_at
			FROM insight_evaluation_events WHERE evaluation_id = $1 ORDER BY id`, id)
		if err != nil {
			return err
		}
		e.History, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (EvalEvent, error) {
			var ev EvalEvent
			var ov []byte
			err := r.Scan(&ev.Kind, &ev.ByUser, &ev.ByRole, &ev.Comment, &ov, &ev.ScorePct, &ev.CreatedAt)
			_ = json.Unmarshal(ov, &ev.Overrides)
			return ev, err
		})
		return err
	})
	return e, mapErr(err)
}

// EvaluationFilter lists evaluations.
type EvaluationFilter struct {
	AgentExtensions []string
	OrQueues        []string // with AgentExtensions: also evaluations of calls through these queues
	CallID          string
	Status          string
	ScorecardID     string
	AIAgentID       string // one AI agent's evaluations
	HandledBy       string // "ai" (AI agents' evaluations) or "people"; "" for both
	NeedsReview     *bool
	Limit, Offset   int
}

// ListEvaluations returns newest first.
func (s *Store) ListEvaluations(ctx context.Context, tid string, f EvaluationFilter) ([]Evaluation, error) {
	q := `SELECT ` + evCols + evFrom + ` WHERE true`
	args := []any{}
	add := func(cond string, v any) {
		args = append(args, v)
		q += fmt.Sprintf(" AND "+cond, len(args))
	}
	if f.AgentExtensions != nil && len(f.OrQueues) > 0 {
		args = append(args, f.AgentExtensions, f.OrQueues)
		q += fmt.Sprintf(" AND (e.agent_extension = ANY($%d) OR e.queue_id = ANY($%d))", len(args)-1, len(args))
	} else if f.AgentExtensions != nil {
		add("e.agent_extension = ANY($%d)", f.AgentExtensions)
	}
	if f.CallID != "" {
		add("c.call_id = $%d", f.CallID)
	}
	if f.Status != "" {
		add("e.status = $%d", f.Status)
	}
	if f.ScorecardID != "" {
		add("e.scorecard_id::text = $%d", f.ScorecardID)
	}
	if f.NeedsReview != nil {
		add("e.needs_review = $%d", *f.NeedsReview)
	}
	if f.AIAgentID != "" {
		add("e.ai_agent_id = $%d", f.AIAgentID)
	}
	switch f.HandledBy {
	case "ai":
		q += " AND e.ai_agent_id IS NOT NULL"
	case "people":
		q += " AND e.ai_agent_id IS NULL"
	}
	args = append(args, f.Limit, f.Offset)
	q += fmt.Sprintf(" ORDER BY e.evaluated_at DESC, e.id LIMIT $%d OFFSET $%d", len(args)-1, len(args))
	var out []Evaluation
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, q, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			e, err := scanEval(rows)
			if err != nil {
				return err
			}
			out = append(out, e)
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

// ErrState is an action not allowed in the evaluation's current state.
var ErrState = errors.New("not allowed in this state")

// HumanAction records a review, dispute or resolution. Overrides (reviews
// and resolutions only) replace answers per criterion.
func (s *Store) HumanAction(ctx context.Context, tid, id, kind, byUser, byRole, comment string, overrides []qa.Answer) error {
	ov, _ := json.Marshal(overrides)
	if overrides == nil {
		ov = []byte("[]")
	}
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var status string
		var cur []byte
		if err := tx.QueryRow(ctx, `SELECT status, overrides FROM insight_evaluations WHERE id = $1 FOR UPDATE`, id).Scan(&status, &cur); err != nil {
			return err
		}
		next := ""
		switch kind {
		case "reviewed":
			if status == "disputed" {
				return fmt.Errorf("%w: a disputed evaluation is closed with a resolution", ErrState)
			}
			next = "reviewed"
		case "disputed":
			if status == "disputed" {
				return fmt.Errorf("%w: already disputed", ErrState)
			}
			next = "disputed"
		case "resolved":
			if status != "disputed" {
				return fmt.Errorf("%w: only a disputed evaluation can be resolved", ErrState)
			}
			next = "resolved"
		default:
			return fmt.Errorf("%w: unknown action", ErrState)
		}
		merged := mergeOverrides(cur, overrides)
		mb, _ := json.Marshal(merged)
		if _, err := tx.Exec(ctx, `UPDATE insight_evaluations SET status = $2, overrides = $3, updated_at = now() WHERE id = $1`, id, next, mb); err != nil {
			return err
		}
		if err := rescoreTx(ctx, tx, id); err != nil {
			return err
		}
		var score float64
		if err := tx.QueryRow(ctx, `SELECT score_pct FROM insight_evaluations WHERE id = $1`, id).Scan(&score); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO insight_evaluation_events (tenant_id, evaluation_id, kind, by_user, by_role, comment, overrides, score_pct)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, tid, id, kind, byUser, byRole, nullIf(comment), ov, score)
		return err
	}))
}

func mergeOverrides(cur []byte, add []qa.Answer) []qa.Answer {
	var existing []qa.Answer
	_ = json.Unmarshal(cur, &existing)
	by := map[string]int{}
	for i, a := range existing {
		by[a.CriterionID] = i
	}
	for _, a := range add {
		a.Source = "human"
		if i, ok := by[a.CriterionID]; ok {
			existing[i] = a
		} else {
			by[a.CriterionID] = len(existing)
			existing = append(existing, a)
		}
	}
	if existing == nil {
		existing = []qa.Answer{}
	}
	return existing
}

// Calibration compares AI answers with human overrides per criterion.
type Calibration struct {
	CriterionID string  `json:"criterion_id"`
	Reviewed    int     `json:"reviewed"`
	Changed     int     `json:"changed"`
	Agreement   float64 `json:"agreement_pct"`
}

// CalibrationFor summarises how often reviewers changed each criterion's
// automatic answer on reviewed or resolved evaluations of a scorecard.
func (s *Store) CalibrationFor(ctx context.Context, tid, scorecardID string) ([]Calibration, int, error) {
	var out []Calibration
	total := 0
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT answers, overrides FROM insight_evaluations
			WHERE scorecard_id::text = $1 AND status IN ('reviewed', 'resolved')`, scorecardID)
		if err != nil {
			return err
		}
		defer rows.Close()
		stats := map[string]*Calibration{}
		var order []string
		for rows.Next() {
			var ab, ob []byte
			if err := rows.Scan(&ab, &ob); err != nil {
				return err
			}
			total++
			var ans, ov []qa.Answer
			_ = json.Unmarshal(ab, &ans)
			_ = json.Unmarshal(ob, &ov)
			ovBy := map[string]qa.Answer{}
			for _, o := range ov {
				ovBy[o.CriterionID] = o
			}
			for _, a := range ans {
				c := stats[a.CriterionID]
				if c == nil {
					c = &Calibration{CriterionID: a.CriterionID}
					stats[a.CriterionID] = c
					order = append(order, a.CriterionID)
				}
				c.Reviewed++
				if o, ok := ovBy[a.CriterionID]; ok && o.Value != a.Value {
					c.Changed++
				}
			}
		}
		for _, id := range order {
			c := stats[id]
			c.Agreement = float64(int((1-float64(c.Changed)/float64(c.Reviewed))*1000)) / 10
			out = append(out, *c)
		}
		return rows.Err()
	})
	return out, total, mapErr(err)
}

func trunc(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && s[n]&0xC0 == 0x80 {
		n--
	}
	return s[:n]
}
