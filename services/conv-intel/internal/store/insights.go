package store

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// ---------- transcript replacement (stereo recordings) ----------

// ReplaceTranscript deletes a conversation's transcript lines and sets its
// source, so a speaker-labelled transcript from the stereo recording can
// take the place of the live (mono) one.
func (s *Store) ReplaceTranscript(ctx context.Context, tid, convID, source string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT 1 FROM insight_conversations WHERE id = $1 FOR UPDATE`, convID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM insight_segments WHERE conversation_id = $1`, convID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE insight_conversations SET source = $2, updated_at = now() WHERE id = $1`, convID, source)
		return err
	}))
}

// ---------- per-call insights ----------

// ActionItem is a follow-up someone promised on the call.
type ActionItem struct {
	Owner string `json:"owner"` // agent, customer, company
	Text  string `json:"text"`
	Due   string `json:"due,omitempty"`
}

// TrackerHit is how often a tracker's phrases were said.
type TrackerHit struct {
	TrackerID string   `json:"tracker_id"`
	Name      string   `json:"name"`
	Kind      string   `json:"kind"`
	Count     int      `json:"count"`
	FirstMS   int64    `json:"first_ms"`
	Speakers  []string `json:"speakers"`
	Seqs      []int    `json:"seqs"`
}

// Insights are the analytics of one call.
type Insights struct {
	CustomerTalkMS          int64        `json:"customer_talk_ms"`
	AgentTalkMS             int64        `json:"agent_talk_ms"`
	SilenceMS               int64        `json:"silence_ms"`
	OvertalkMS              int64        `json:"overtalk_ms"`
	LongestSilenceMS        int64        `json:"longest_silence_ms"`
	LongestAgentMonologueMS int64        `json:"longest_agent_monologue_ms"`
	AgentTalkRatio          *float64     `json:"agent_talk_ratio"`
	Interruptions           int          `json:"interruptions"`
	Reason                  string       `json:"reason"`
	Topics                  []string     `json:"topics"`
	ActionItems             []ActionItem `json:"action_items"`
	TrackerHits             []TrackerHit `json:"tracker_hits"`
	Method                  string       `json:"method"`
	Model                   *string      `json:"model"`
	ComputedAt              time.Time    `json:"computed_at"`
}

// SaveInsights stores (or replaces) a call's insights.
func (s *Store) SaveInsights(ctx context.Context, tid, convID string, in Insights) error {
	if in.Topics == nil {
		in.Topics = []string{}
	}
	if in.ActionItems == nil {
		in.ActionItems = []ActionItem{}
	}
	if in.TrackerHits == nil {
		in.TrackerHits = []TrackerHit{}
	}
	ai, _ := json.Marshal(in.ActionItems)
	th, _ := json.Marshal(in.TrackerHits)
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO insight_call_insights (tenant_id, conversation_id, customer_talk_ms, agent_talk_ms, silence_ms,
				overtalk_ms, longest_silence_ms, longest_agent_monologue_ms, agent_talk_ratio, interruptions, reason, topics, action_items,
				tracker_hits, method, model, computed_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, now())
			ON CONFLICT (tenant_id, conversation_id) DO UPDATE SET customer_talk_ms = EXCLUDED.customer_talk_ms,
				agent_talk_ms = EXCLUDED.agent_talk_ms, silence_ms = EXCLUDED.silence_ms, overtalk_ms = EXCLUDED.overtalk_ms,
				longest_silence_ms = EXCLUDED.longest_silence_ms, longest_agent_monologue_ms = EXCLUDED.longest_agent_monologue_ms,
				agent_talk_ratio = EXCLUDED.agent_talk_ratio, interruptions = EXCLUDED.interruptions, reason = EXCLUDED.reason,
				topics = EXCLUDED.topics, action_items = EXCLUDED.action_items, tracker_hits = EXCLUDED.tracker_hits,
				method = EXCLUDED.method, model = EXCLUDED.model, computed_at = now()`,
			tid, convID, in.CustomerTalkMS, in.AgentTalkMS, in.SilenceMS, in.OvertalkMS, in.LongestSilenceMS, in.LongestAgentMonologueMS,
			in.AgentTalkRatio, in.Interruptions, nullIf(SafeText(clipStr(in.Reason, 300))), in.Topics, ai, th, in.Method, in.Model)
		return err
	}))
}

// CallInsights returns a call's insights.
func (s *Store) CallInsights(ctx context.Context, tid, convID string) (Insights, error) {
	var in Insights
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var reason *string
		var ai, th []byte
		err := tx.QueryRow(ctx, `SELECT customer_talk_ms, agent_talk_ms, silence_ms, overtalk_ms, longest_silence_ms,
				longest_agent_monologue_ms, agent_talk_ratio, interruptions, reason, topics, action_items, tracker_hits, method, model, computed_at
			FROM insight_call_insights WHERE conversation_id = $1`, convID).Scan(&in.CustomerTalkMS, &in.AgentTalkMS, &in.SilenceMS,
			&in.OvertalkMS, &in.LongestSilenceMS, &in.LongestAgentMonologueMS, &in.AgentTalkRatio, &in.Interruptions, &reason, &in.Topics,
			&ai, &th, &in.Method, &in.Model, &in.ComputedAt)
		if err != nil {
			return err
		}
		if reason != nil {
			in.Reason = *reason
		}
		_ = json.Unmarshal(ai, &in.ActionItems)
		_ = json.Unmarshal(th, &in.TrackerHits)
		return nil
	})
	if in.Topics == nil {
		in.Topics = []string{}
	}
	return in, mapErr(err)
}

func clipStr(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && (s[n]&0xC0) == 0x80 {
		n--
	}
	return s[:n]
}

// ---------- transcript search ----------

// TranscriptHit is one conversation matching a search.
type TranscriptHit struct {
	ConversationID string    `json:"conversation_id"`
	CallID         string    `json:"call_id"`
	Channel        string    `json:"channel"`
	AgentExtension *string   `json:"agent_extension"`
	QueueID        *string   `json:"queue_id"`
	Direction      *string   `json:"direction"`
	StartedAt      time.Time `json:"started_at"`
	Matches        int       `json:"matches"`
	Snippets       []Snippet `json:"snippets"`
}

// Snippet is a matching line.
type Snippet struct {
	Seq     int    `json:"seq"`
	Speaker string `json:"speaker"`
	StartMS int64  `json:"start_ms"`
	Text    string `json:"text"` // with the match wrapped in « »
}

// SearchFilter narrows a transcript search.
type SearchFilter struct {
	Query           string
	Speaker         string
	From, To        *time.Time
	AgentExtensions []string // nil = all
	OrQueues        []string // with AgentExtensions: also conversations through these queues
	Limit           int
}

// SearchTranscripts finds conversations whose transcript contains all the
// query's words, newest first, with up to three lines each. Text and query go
// through kb_normalize and the kb_text configuration (Arabic and English
// stemmers, migration 086), so Arabic spellings of a word find each other
// (P5-10; the line's vector is stored, 102). The highlighted lines are the
// transcript as spoken.
func (s *Store) SearchTranscripts(ctx context.Context, tid string, f SearchFilter) ([]TranscriptHit, error) {
	limit := f.Limit
	if limit <= 0 || limit > 100 {
		limit = 25
	}
	where := []string{"g.tenant_id = $1", "g.search_tsv @@ plainto_tsquery('kb_text'::regconfig, kb_normalize($2))"}
	args := []any{tid, f.Query}
	add := func(cond string, v any) {
		args = append(args, v)
		where = append(where, fmt.Sprintf(cond, len(args)))
	}
	if f.Speaker != "" {
		add("g.speaker = $%d", f.Speaker)
	}
	if f.From != nil {
		add("c.started_at >= $%d", *f.From)
	}
	if f.To != nil {
		add("c.started_at < $%d", *f.To)
	}
	if f.AgentExtensions != nil && len(f.OrQueues) > 0 {
		args = append(args, f.AgentExtensions, f.OrQueues)
		where = append(where, fmt.Sprintf("(c.agent_extension = ANY($%d) OR c.queue_id = ANY($%d))", len(args)-1, len(args)))
	} else if f.AgentExtensions != nil {
		add("c.agent_extension = ANY($%d)", f.AgentExtensions)
	}
	q := `SELECT c.id, c.call_id, c.channel, c.agent_extension, c.queue_id, c.direction, c.started_at, count(*) OVER (PARTITION BY c.id),
			g.seq, g.speaker, g.start_ms, ts_headline('kb_text'::regconfig, g.text, plainto_tsquery('kb_text'::regconfig, kb_normalize($2)), 'StartSel=«,StopSel=»,MaxWords=30,MinWords=12'),
			row_number() OVER (PARTITION BY c.id ORDER BY g.seq)
		FROM insight_segments g JOIN insight_conversations c ON c.id = g.conversation_id
		WHERE ` + strings.Join(where, " AND ")
	q = `SELECT * FROM (` + q + `) x WHERE x.row_number <= 3 ORDER BY x.started_at DESC, x.id, x.seq`
	var out []TranscriptHit
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, q, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		idx := map[string]int{}
		for rows.Next() {
			var h TranscriptHit
			var sn Snippet
			var rn int64
			var n int64
			if err := rows.Scan(&h.ConversationID, &h.CallID, &h.Channel, &h.AgentExtension, &h.QueueID, &h.Direction, &h.StartedAt, &n,
				&sn.Seq, &sn.Speaker, &sn.StartMS, &sn.Text, &rn); err != nil {
				return err
			}
			i, ok := idx[h.ConversationID]
			if !ok {
				if len(out) == limit {
					continue
				}
				h.Matches = int(n)
				out = append(out, h)
				i = len(out) - 1
				idx[h.ConversationID] = i
			}
			out[i].Snippets = append(out[i].Snippets, sn)
		}
		return rows.Err()
	})
	if out == nil {
		out = []TranscriptHit{}
	}
	return out, mapErr(err)
}

// ---------- agent scorecards and the insights overview ----------

// AgentScore is one agent's quality over a period.
type AgentScore struct {
	AgentExtension    string             `json:"agent_extension"`
	Evaluations       int                `json:"evaluations"`
	AvgScorePct       float64            `json:"avg_score_pct"`
	PassRate          float64            `json:"pass_rate"`
	AutoFails         int                `json:"auto_fails"`
	NeedsReview       int                `json:"needs_review"`
	Disputed          int                `json:"disputed"`
	AvgCustomerSent   *float64           `json:"avg_customer_sentiment"`
	AvgAgentTalkRatio *float64           `json:"avg_agent_talk_ratio"`
	Sections          map[string]float64 `json:"sections"`
	PrevAvgScorePct   *float64           `json:"prev_avg_score_pct"` // the same length of time just before
}

// AgentScores aggregates evaluations per agent extension between from and to.
// lang ("" for all) keeps evaluations of conversations in that language.
func (s *Store) AgentScores(ctx context.Context, tid string, from, to time.Time, exts []string, lang string) ([]AgentScore, error) {
	out := []AgentScore{}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			WITH ev AS (
			  SELECT e.agent_extension, e.score_pct, e.passed, e.auto_fail, e.needs_review, e.status, e.sections,
			         e.customer_sentiment, i.agent_talk_ratio
			    FROM insight_evaluations e
			    LEFT JOIN insight_call_insights i ON i.conversation_id = e.conversation_id
			   WHERE e.agent_extension IS NOT NULL AND e.evaluated_at >= $1 AND e.evaluated_at < $2
			     AND ($3::text[] IS NULL OR e.agent_extension = ANY($3))
			     AND ($4::text = '' OR EXISTS (SELECT 1 FROM insight_conversations c WHERE c.id = e.conversation_id AND c.language = $4))),
			prev AS (
			  SELECT agent_extension, avg(score_pct) AS p FROM insight_evaluations p
			   WHERE agent_extension IS NOT NULL AND evaluated_at >= $1 - ($2 - $1) AND evaluated_at < $1
			     AND ($4::text = '' OR EXISTS (SELECT 1 FROM insight_conversations c WHERE c.id = p.conversation_id AND c.language = $4))
			   GROUP BY agent_extension),
			sec AS (
			  SELECT ev.agent_extension, s->>'name' AS name, avg((s->>'score_pct')::float8) AS pct
			    FROM ev, jsonb_array_elements(ev.sections) s
			   WHERE s->>'score_pct' IS NOT NULL GROUP BY 1, 2)
			SELECT ev.agent_extension, count(*), avg(score_pct), avg(passed::int), sum(auto_fail::int), sum(needs_review::int),
			       sum((status = 'disputed')::int), avg(customer_sentiment), avg(agent_talk_ratio),
			       (SELECT coalesce(jsonb_object_agg(name, round(pct::numeric, 1)), '{}') FROM sec WHERE sec.agent_extension = ev.agent_extension),
			       (SELECT p FROM prev WHERE prev.agent_extension = ev.agent_extension)
			  FROM ev GROUP BY ev.agent_extension ORDER BY avg(score_pct) DESC`, from, to, exts, lang)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var a AgentScore
			var secs []byte
			if err := rows.Scan(&a.AgentExtension, &a.Evaluations, &a.AvgScorePct, &a.PassRate, &a.AutoFails, &a.NeedsReview, &a.Disputed,
				&a.AvgCustomerSent, &a.AvgAgentTalkRatio, &secs, &a.PrevAvgScorePct); err != nil {
				return err
			}
			_ = json.Unmarshal(secs, &a.Sections)
			out = append(out, a)
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

// Count is a label and how often it occurred.
type Count struct {
	Label string `json:"label"`
	Count int    `json:"count"`
}

// Overview summarises calls' insights over a period.
type Overview struct {
	Calls             int      `json:"calls"`
	WithTranscript    int      `json:"with_transcript"`
	AvgAgentTalkRatio *float64 `json:"avg_agent_talk_ratio"`
	AvgSilencePct     *float64 `json:"avg_silence_pct"`
	AvgCustomerSent   *float64 `json:"avg_customer_sentiment"`
	NegativeCalls     int      `json:"negative_calls"`
	AvgScorePct       *float64 `json:"avg_score_pct"`
	Evaluations       int      `json:"evaluations"`
	NeedsReview       int      `json:"needs_review"`
	Topics            []Count  `json:"topics"`
	Reasons           []Count  `json:"reasons"`
	Trackers          []Count  `json:"trackers"`
	Dispositions      []Count  `json:"dispositions"`
}

// InsightsOverview aggregates conversations started between from and to.
func (s *Store) InsightsOverview(ctx context.Context, tid string, from, to time.Time) (Overview, error) {
	var o Overview
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `
			SELECT count(*), count(*) FILTER (WHERE EXISTS (SELECT 1 FROM insight_segments g WHERE g.conversation_id = c.id)),
			       avg(i.agent_talk_ratio),
			       avg(CASE WHEN i.customer_talk_ms + i.agent_talk_ms + i.silence_ms > 0
			                THEN i.silence_ms::float8 / (i.customer_talk_ms + i.agent_talk_ms + i.silence_ms) END),
			       avg(c.customer_sentiment), count(*) FILTER (WHERE c.customer_sentiment <= -0.25)
			  FROM insight_conversations c LEFT JOIN insight_call_insights i ON i.conversation_id = c.id
			 WHERE c.started_at >= $1 AND c.started_at < $2`, from, to).Scan(&o.Calls, &o.WithTranscript, &o.AvgAgentTalkRatio,
			&o.AvgSilencePct, &o.AvgCustomerSent, &o.NegativeCalls)
		if err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `SELECT avg(e.score_pct), count(*), count(*) FILTER (WHERE e.needs_review)
			  FROM insight_evaluations e JOIN insight_conversations c ON c.id = e.conversation_id
			 WHERE c.started_at >= $1 AND c.started_at < $2`, from, to).Scan(&o.AvgScorePct, &o.Evaluations, &o.NeedsReview); err != nil {
			return err
		}
		counts := func(q string) ([]Count, error) {
			rows, err := tx.Query(ctx, q, from, to)
			if err != nil {
				return nil, err
			}
			return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Count, error) {
				var c Count
				return c, r.Scan(&c.Label, &c.Count)
			})
		}
		const conv = ` FROM insight_conversations c JOIN insight_call_insights i ON i.conversation_id = c.id`
		const within = ` WHERE c.started_at >= $1 AND c.started_at < $2`
		if o.Topics, err = counts(`SELECT t, count(*)` + conv + ` CROSS JOIN LATERAL unnest(i.topics) t` + within + ` GROUP BY t ORDER BY 2 DESC, 1 LIMIT 15`); err != nil {
			return err
		}
		if o.Reasons, err = counts(`SELECT i.reason, count(*)` + conv + within + ` AND i.reason IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 10`); err != nil {
			return err
		}
		if o.Trackers, err = counts(`SELECT h->>'name', count(*)` + conv + ` CROSS JOIN LATERAL jsonb_array_elements(i.tracker_hits) h` + within + ` GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 20`); err != nil {
			return err
		}
		o.Dispositions, err = counts(`SELECT m.disposition, count(*) FROM insight_conversations c JOIN insight_summaries m ON m.conversation_id = c.id
			WHERE c.started_at >= $1 AND c.started_at < $2 AND m.disposition IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 15`)
		return err
	})
	for _, p := range []*[]Count{&o.Topics, &o.Reasons, &o.Trackers, &o.Dispositions} {
		if *p == nil {
			*p = []Count{}
		}
	}
	return o, mapErr(err)
}
