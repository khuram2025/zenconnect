package store

import (
	"context"
	"encoding/json"
	"math"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
)

// Build plan P2-13 (every conversation scored): how many ended conversations were scored, how fast,
// why the others were not, and how close AI scores are to the scores people gave after review.

// ScoreWithin is the time an ended conversation should be scored in.
const ScoreWithin = 10 * time.Minute

// AgreementPoints is how close an AI score must be to the reviewed score to count as agreeing.
const AgreementPoints = 10.0

// CoverageRow is scoring coverage for one language (or all, with Language "").
type CoverageRow struct {
	Language     string   `json:"language"`
	Ended        int      `json:"ended"`
	Scorable     int      `json:"scorable"`
	Scored       int      `json:"scored"`
	ScoredPct    *float64 `json:"scored_pct"`
	Within       int      `json:"within_target"`
	WithinPct    *float64 `json:"within_target_pct"`
	P50Seconds   *float64 `json:"p50_seconds"`
	P95Seconds   *float64 `json:"p95_seconds"`
	NoTranscript int      `json:"no_transcript"`
	Waiting      int      `json:"waiting"`
	Failed       int      `json:"failed"`
	PostCallOff  int      `json:"post_call_off"`
	NoScorecard  int      `json:"no_scorecard"`
}

// Coverage counts conversations that ended in [from, to): scorable ones have a transcript (or were scored
// anyway); scored ones have at least one evaluation, the first of which is timed from the end of the call.
// Unscored conversations get one reason each: no transcript, waiting for the post-call job, the job failed
// after its retries, post-call processing off for the company, or no active scorecard applied.
func (s *Store) Coverage(ctx context.Context, tid string, from, to time.Time) (CoverageRow, []CoverageRow, error) {
	var by []CoverageRow
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			WITH c AS (
			  SELECT coalesce(nullif(c.language, ''), 'unknown') AS language, c.ended_at, c.post_call_status,
			         EXISTS (SELECT 1 FROM insight_segments s WHERE s.tenant_id = c.tenant_id AND s.conversation_id = c.id) AS has_transcript,
			         (SELECT min(e.evaluated_at) FROM insight_evaluations e WHERE e.conversation_id = c.id) AS first_eval
			    FROM insight_conversations c
			   WHERE c.status = 'ended' AND c.ended_at >= $1 AND c.ended_at < $2),
			d AS (SELECT *, extract(epoch FROM greatest(first_eval - ended_at, interval '0')) AS lag FROM c)
			SELECT language, count(*)::int,
			       count(*) FILTER (WHERE has_transcript OR first_eval IS NOT NULL)::int,
			       count(first_eval)::int,
			       count(*) FILTER (WHERE first_eval IS NOT NULL AND first_eval <= ended_at + make_interval(secs => $3))::int,
			       percentile_cont(0.5) WITHIN GROUP (ORDER BY lag) FILTER (WHERE first_eval IS NOT NULL),
			       percentile_cont(0.95) WITHIN GROUP (ORDER BY lag) FILTER (WHERE first_eval IS NOT NULL),
			       count(*) FILTER (WHERE first_eval IS NULL AND NOT has_transcript)::int,
			       count(*) FILTER (WHERE first_eval IS NULL AND has_transcript AND post_call_status = 'pending')::int,
			       count(*) FILTER (WHERE first_eval IS NULL AND has_transcript AND post_call_status = 'failed')::int,
			       count(*) FILTER (WHERE first_eval IS NULL AND has_transcript AND post_call_status = 'none')::int,
			       count(*) FILTER (WHERE first_eval IS NULL AND has_transcript AND post_call_status = 'done')::int
			  FROM d GROUP BY language ORDER BY count(*) DESC, language`, from, to, ScoreWithin.Seconds())
		if err != nil {
			return err
		}
		by, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (CoverageRow, error) {
			var c CoverageRow
			err := r.Scan(&c.Language, &c.Ended, &c.Scorable, &c.Scored, &c.Within, &c.P50Seconds, &c.P95Seconds,
				&c.NoTranscript, &c.Waiting, &c.Failed, &c.PostCallOff, &c.NoScorecard)
			return c, err
		})
		return err
	})
	if err != nil {
		return CoverageRow{}, nil, mapErr(err)
	}
	var all CoverageRow
	for i := range by {
		c := &by[i]
		c.ScoredPct, c.WithinPct = pct(c.Scored, c.Scorable), pct(c.Within, c.Scored)
		c.P50Seconds, c.P95Seconds = round1(c.P50Seconds), round1(c.P95Seconds)
		all.Ended += c.Ended
		all.Scorable += c.Scorable
		all.Scored += c.Scored
		all.Within += c.Within
		all.NoTranscript += c.NoTranscript
		all.Waiting += c.Waiting
		all.Failed += c.Failed
		all.PostCallOff += c.PostCallOff
		all.NoScorecard += c.NoScorecard
	}
	all.ScoredPct, all.WithinPct = pct(all.Scored, all.Scorable), pct(all.Within, all.Scored)
	if all.Scored > 0 { // percentiles over every language, from the same rows
		err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
			return tx.QueryRow(ctx, `
				SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY lag), percentile_cont(0.95) WITHIN GROUP (ORDER BY lag)
				  FROM (SELECT extract(epoch FROM greatest(min(e.evaluated_at) - c.ended_at, interval '0')) AS lag
				          FROM insight_conversations c JOIN insight_evaluations e ON e.conversation_id = c.id
				         WHERE c.status = 'ended' AND c.ended_at >= $1 AND c.ended_at < $2
				         GROUP BY c.id, c.ended_at) x`, from, to).Scan(&all.P50Seconds, &all.P95Seconds)
		})
		if err != nil {
			return CoverageRow{}, nil, mapErr(err)
		}
		all.P50Seconds, all.P95Seconds = round1(all.P50Seconds), round1(all.P95Seconds)
	}
	if by == nil {
		by = []CoverageRow{}
	}
	return all, by, nil
}

// AgreementRow compares AI scores with the scores people gave after reviewing them.
type AgreementRow struct {
	Language     string   `json:"language"`
	Reviewed     int      `json:"reviewed"`
	Within       int      `json:"within_points"`
	WithinPct    *float64 `json:"within_points_pct"`
	MeanAbsDiff  *float64 `json:"mean_abs_diff"`
	MeanDiff     *float64 `json:"mean_diff"`
	LargestDiffs []Diff   `json:"largest_diffs,omitempty"`
}

// Diff is one reviewed evaluation's AI and human scores.
type Diff struct {
	EvaluationID string  `json:"evaluation_id"`
	AI           float64 `json:"ai_score"`
	Human        float64 `json:"human_score"`
}

// AgreementPair is the input of Agreement: one reviewed evaluation.
type AgreementPair struct {
	EvaluationID, Language string
	AI, Human              float64
}

// Agreement compares the AI's score of each evaluation reviewed in [from, to) with the score after the
// person's review (the last review or resolution): the AI score is the last one the AI gave before the
// first human action, so a rescore after the review does not count as agreement.
func (s *Store) Agreement(ctx context.Context, tid string, from, to time.Time) (AgreementRow, []AgreementRow, error) {
	var pairs []AgreementPair
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			WITH h AS (
			  SELECT evaluation_id, min(id) AS first_id, max(id) AS last_id
			    FROM insight_evaluation_events
			   WHERE kind IN ('reviewed', 'resolved') AND score_pct IS NOT NULL AND created_at >= $1 AND created_at < $2
			   GROUP BY evaluation_id)
			SELECT h.evaluation_id::text, coalesce(nullif(c.language, ''), 'unknown'),
			       (SELECT a.score_pct FROM insight_evaluation_events a
			         WHERE a.evaluation_id = h.evaluation_id AND a.kind IN ('scored', 'rescored') AND a.id < h.first_id
			           AND a.score_pct IS NOT NULL ORDER BY a.id DESC LIMIT 1),
			       (SELECT l.score_pct FROM insight_evaluation_events l WHERE l.id = h.last_id)
			  FROM h JOIN insight_evaluations e ON e.id = h.evaluation_id
			  JOIN insight_conversations c ON c.id = e.conversation_id`, from, to)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var p AgreementPair
			var ai *float64
			if err := rows.Scan(&p.EvaluationID, &p.Language, &ai, &p.Human); err != nil {
				return err
			}
			if ai == nil {
				continue // scored by a person only
			}
			p.AI = *ai
			pairs = append(pairs, p)
		}
		return rows.Err()
	})
	if err != nil {
		return AgreementRow{}, nil, mapErr(err)
	}
	all, by := AgreementOf(pairs)
	return all, by, nil
}

// AgreementOf summarises pairs overall and per language (most reviewed first).
func AgreementOf(pairs []AgreementPair) (AgreementRow, []AgreementRow) {
	sum := func(lang string, ps []AgreementPair) AgreementRow {
		r := AgreementRow{Language: lang, Reviewed: len(ps)}
		if len(ps) == 0 {
			return r
		}
		var abs, diff float64
		for _, p := range ps {
			d := p.AI - p.Human
			abs += math.Abs(d)
			diff += d
			if math.Abs(d) <= AgreementPoints {
				r.Within++
			}
		}
		r.WithinPct = pct(r.Within, r.Reviewed)
		ma, md := abs/float64(len(ps)), diff/float64(len(ps))
		r.MeanAbsDiff, r.MeanDiff = round1(&ma), round1(&md)
		sorted := append([]AgreementPair(nil), ps...)
		sort.SliceStable(sorted, func(i, j int) bool {
			return math.Abs(sorted[i].AI-sorted[i].Human) > math.Abs(sorted[j].AI-sorted[j].Human)
		})
		for _, p := range sorted {
			if len(r.LargestDiffs) == 5 || math.Abs(p.AI-p.Human) <= AgreementPoints {
				break
			}
			r.LargestDiffs = append(r.LargestDiffs, Diff{EvaluationID: p.EvaluationID, AI: p.AI, Human: p.Human})
		}
		return r
	}
	groups := map[string][]AgreementPair{}
	for _, p := range pairs {
		groups[p.Language] = append(groups[p.Language], p)
	}
	by := []AgreementRow{}
	for lang, ps := range groups {
		by = append(by, sum(lang, ps))
	}
	sort.Slice(by, func(i, j int) bool {
		if by[i].Reviewed != by[j].Reviewed {
			return by[i].Reviewed > by[j].Reviewed
		}
		return by[i].Language < by[j].Language
	})
	all := sum("", pairs)
	all.LargestDiffs = nil
	return all, by
}

func pct(n, of int) *float64 {
	if of == 0 {
		return nil
	}
	v := math.Round(float64(n)*1000/float64(of)) / 10
	return &v
}

func round1(v *float64) *float64 {
	if v == nil {
		return nil
	}
	r := math.Round(*v*10) / 10
	return &r
}

// AIAgentScore is one AI agent's quality over a period (migration 100: AI-handled conversations scored).
type AIAgentScore struct {
	AIAgentID       string             `json:"ai_agent_id"`
	Evaluations     int                `json:"evaluations"`
	Conversations   int                `json:"conversations"`
	AvgScorePct     float64            `json:"avg_score_pct"`
	PassRate        float64            `json:"pass_rate"`
	AutoFails       int                `json:"auto_fails"`
	NeedsReview     int                `json:"needs_review"`
	Contained       int                `json:"contained"`   // finished by the AI agent
	HandedOver      int                `json:"handed_over"` // to a person
	Abandoned       int                `json:"abandoned"`   // customer left, or the session failed
	AvgCustomerSent *float64           `json:"avg_customer_sentiment"`
	Sections        map[string]float64 `json:"sections"`
	PrevAvgScorePct *float64           `json:"prev_avg_score_pct"` // the same length of time just before
}

// AIAgentScores aggregates AI agents' evaluations between from and to, per AI agent. lang ("" for all)
// keeps conversations in that language.
func (s *Store) AIAgentScores(ctx context.Context, tid string, from, to time.Time, lang string) ([]AIAgentScore, error) {
	out := []AIAgentScore{}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			WITH ev AS (
			  SELECT e.ai_agent_id, e.conversation_id, e.score_pct, e.passed, e.auto_fail, e.needs_review, e.sections,
			         e.customer_sentiment, c.ai_facts->>'outcome' AS outcome
			    FROM insight_evaluations e JOIN insight_conversations c ON c.id = e.conversation_id
			   WHERE e.ai_agent_id IS NOT NULL AND e.evaluated_at >= $1 AND e.evaluated_at < $2
			     AND ($3::text = '' OR c.language = $3)),
			prev AS (
			  SELECT p.ai_agent_id, avg(p.score_pct) AS p FROM insight_evaluations p
			   WHERE p.ai_agent_id IS NOT NULL AND p.evaluated_at >= $1 - ($2 - $1) AND p.evaluated_at < $1
			     AND ($3::text = '' OR EXISTS (SELECT 1 FROM insight_conversations c WHERE c.id = p.conversation_id AND c.language = $3))
			   GROUP BY p.ai_agent_id),
			conv AS (SELECT DISTINCT ON (conversation_id) ai_agent_id, conversation_id, outcome FROM ev),
			sec AS (
			  SELECT ev.ai_agent_id, s->>'name' AS name, avg((s->>'score_pct')::float8) AS pct
			    FROM ev, jsonb_array_elements(ev.sections) s
			   WHERE s->>'score_pct' IS NOT NULL GROUP BY 1, 2)
			SELECT ev.ai_agent_id, count(*), count(DISTINCT ev.conversation_id), avg(score_pct), avg(passed::int),
			       sum(auto_fail::int), sum(needs_review::int),
			       (SELECT count(*) FROM conv WHERE conv.ai_agent_id = ev.ai_agent_id AND outcome IN ('contained', 'resolved')),
			       (SELECT count(*) FROM conv WHERE conv.ai_agent_id = ev.ai_agent_id AND outcome = 'handoff'),
			       (SELECT count(*) FROM conv WHERE conv.ai_agent_id = ev.ai_agent_id AND outcome IN ('abandoned', 'error')),
			       avg(customer_sentiment),
			       (SELECT coalesce(jsonb_object_agg(name, round(pct::numeric, 1)), '{}') FROM sec WHERE sec.ai_agent_id = ev.ai_agent_id),
			       (SELECT p FROM prev WHERE prev.ai_agent_id = ev.ai_agent_id)
			  FROM ev GROUP BY ev.ai_agent_id ORDER BY avg(score_pct) DESC, ev.ai_agent_id`, from, to, lang)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var a AIAgentScore
			var secs []byte
			if err := rows.Scan(&a.AIAgentID, &a.Evaluations, &a.Conversations, &a.AvgScorePct, &a.PassRate, &a.AutoFails,
				&a.NeedsReview, &a.Contained, &a.HandedOver, &a.Abandoned, &a.AvgCustomerSent, &secs, &a.PrevAvgScorePct); err != nil {
				return err
			}
			_ = json.Unmarshal(secs, &a.Sections)
			a.AvgScorePct, a.PassRate = math.Round(a.AvgScorePct*10)/10, math.Round(a.PassRate*1000)/1000
			out = append(out, a)
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

// AICoverage is scoring coverage of the AI-handled conversations that ended in [from, to).
type AICoverage struct {
	Ended     int      `json:"ended"`
	Scored    int      `json:"scored"`
	ScoredPct *float64 `json:"scored_pct"`
	Within    int      `json:"within_target"`
	WithinPct *float64 `json:"within_target_pct"`
}

// AIHandledCoverage counts AI-handled conversations (an AI agent, no person) that ended in [from, to).
func (s *Store) AIHandledCoverage(ctx context.Context, tid string, from, to time.Time) (AICoverage, error) {
	var c AICoverage
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `
			WITH c AS (
			  SELECT c.ended_at, (SELECT min(e.evaluated_at) FROM insight_evaluations e WHERE e.conversation_id = c.id) AS first_eval
			    FROM insight_conversations c
			   WHERE c.status = 'ended' AND c.ended_at >= $1 AND c.ended_at < $2
			     AND c.ai_agent_id IS NOT NULL AND c.agent_id IS NULL AND c.agent_extension IS NULL)
			SELECT count(*)::int, count(first_eval)::int,
			       count(*) FILTER (WHERE first_eval IS NOT NULL AND first_eval <= ended_at + make_interval(secs => $3))::int
			  FROM c`, from, to, ScoreWithin.Seconds()).Scan(&c.Ended, &c.Scored, &c.Within)
	})
	if err != nil {
		return AICoverage{}, mapErr(err)
	}
	c.ScoredPct, c.WithinPct = pct(c.Scored, c.Ended), pct(c.Within, c.Scored)
	return c, nil
}
