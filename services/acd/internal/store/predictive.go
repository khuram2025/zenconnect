package store

import (
	"context"
	"errors"
	"math"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/acd/internal/engine"
	"github.com/khuram2025/zenconnect/services/acd/internal/predict"
)

// Predictive routing (ADR 0005 section 14): the calls a model learns from, its
// latest training run and the comparison with normal routing.

// History a model learns from: the newest calls of the last half year.
const (
	trainingDays  = 180
	trainingCalls = 100000
)

// goalScore is a finished conversation's result from 0 to 1 for a goal, as SQL
// over rpt_conversations v (NULL: not known, or not yet). First-contact
// resolution stays provisional until the company's repeat window has passed.
var goalScore = map[string]string{
	engine.GoalResolution: `CASE WHEN v.started_at < now() - make_interval(days =>
	    coalesce((SELECT s.fcr_days FROM rpt_settings s WHERE s.tenant_id = v.tenant_id), 7)::int)
	  THEN v.first_contact_resolution::int::float8 END`,
	engine.GoalSatisfaction: `(v.csat - 1) / 4.0::float8`,
}

// TrainingSamples reads a queue's finished inbound calls with a known result.
func (s *Store) TrainingSamples(ctx context.Context, tid, queueID, goal string) ([]predict.Sample, error) {
	score, ok := goalScore[goal]
	if !ok {
		return nil, errors.New("unknown goal " + goal)
	}
	var out []predict.Sample
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT x.at, x.agent, x.intent, x.language, x.caller, x.score FROM (
		    SELECT k.enqueued_at AS at, k.agent_id::text AS agent, coalesce(k.intent, '') AS intent,
		           coalesce(k.language, '') AS language, coalesce(v.contact_key, '') AS caller, `+score+` AS score
		      FROM acd_contacts k JOIN rpt_conversations v ON v.tenant_id = k.tenant_id AND v.call_id = k.call_id
		     WHERE k.queue_id = $1 AND k.channel = 'voice' AND k.outcome = 'completed' AND k.agent_id IS NOT NULL
		       AND v.direction = 'inbound' AND k.enqueued_at > now() - make_interval(days => $2)) x
		  WHERE x.score IS NOT NULL ORDER BY x.at DESC LIMIT $3`, queueID, trainingDays, trainingCalls)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (predict.Sample, error) {
			var p predict.Sample
			err := r.Scan(&p.At, &p.Agent, &p.Intent, &p.Language, &p.Caller, &p.Score)
			return p, err
		})
		return err
	})
	return out, err
}

// ModelRun is a queue's latest training run.
type ModelRun struct {
	predict.Summary
	Goal      string    `json:"goal"`
	TrainedAt time.Time `json:"trained_at"`
}

// SaveModelRun keeps a queue's latest training run.
func (s *Store) SaveModelRun(ctx context.Context, tid, queueID string, r ModelRun) error {
	return s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO acd_predictive_models (tenant_id, queue_id, goal, trained_at, ready, reason,
		    samples, agents, mean, gain, gain_z)
		  SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11 WHERE EXISTS (SELECT 1 FROM acd_queues WHERE id = $2)
		  ON CONFLICT (queue_id) DO UPDATE SET goal = EXCLUDED.goal, trained_at = EXCLUDED.trained_at,
		    ready = EXCLUDED.ready, reason = EXCLUDED.reason, samples = EXCLUDED.samples, agents = EXCLUDED.agents,
		    mean = EXCLUDED.mean, gain = EXCLUDED.gain, gain_z = EXCLUDED.gain_z`,
			tid, queueID, r.Goal, r.TrainedAt, r.Ready, r.Reason, r.Samples, r.Agents, r.Mean, r.Gain, r.GainZ)
		return err
	})
}

// SaveDecision records a choice predictive routing looked at.
func (s *Store) SaveDecision(ctx context.Context, tid string, d engine.RoutingDecision) error {
	return s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO acd_routing_decisions (contact_id, tenant_id, queue_id, decided_at, goal, arm,
		    normal_agent_id, suggested_agent_id, normal_score, suggested_score, candidates)
		  SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11 WHERE EXISTS (SELECT 1 FROM acd_contacts WHERE id = $1)
		  ON CONFLICT (contact_id) DO NOTHING`,
			d.ContactID, tid, d.QueueID, d.At, d.Goal, d.Arm, d.NormalAgent, d.SuggestedAgent, d.NormalScore,
			d.SuggestedScore, min(d.Candidates, math.MaxInt16))
		return err
	})
}

// SaveDecision queues a decision write (after the contact's own).
func (w *Writer) SaveDecision(tid string, d engine.RoutingDecision) {
	w.push(func(ctx context.Context) error { return w.s.SaveDecision(ctx, tid, d) })
}

// ArmResult is how the calls of one arm went.
type ArmResult struct {
	Calls          int      `json:"calls"`  // decisions where the model disagreed with normal routing
	Scored         int      `json:"scored"` // of those, calls whose result is known
	ScorePct       *float64 `json:"score_pct"`
	AvgTalkSeconds *float64 `json:"avg_talk_seconds"`
	variance       float64
}

// PredictiveReport is the state of predictive routing on a queue.
type PredictiveReport struct {
	Mode       string    `json:"mode"`
	Goal       string    `json:"goal"`
	ControlPct int       `json:"control_pct"`
	Model      *ModelRun `json:"model"` // null: not trained yet for this goal
	Days       int       `json:"days"`
	Decisions  int       `json:"decisions"` // calls with more than one free agent
	// Predictive and Control compare only calls where the model wanted another agent than
	// normal routing: in all others both would have done the same.
	Predictive ArmResult `json:"predictive"`
	Control    ArmResult `json:"control"`
	// DifferencePct is predictive minus control in points, with its 95% interval; null until
	// both arms have MinArmCalls calls with a known result.
	DifferencePct *float64 `json:"difference_pct"`
	LowPct        *float64 `json:"low_pct"`
	HighPct       *float64 `json:"high_pct"`
	Verdict       string   `json:"verdict"` // collecting, better, worse, no_difference
}

// MinArmCalls is how many calls with a known result each arm needs before the two are compared.
const MinArmCalls = 100

// reportDays is how far back the comparison looks.
const reportDays = 90

// Predictive reports on a queue's predictive routing.
func (s *Store) Predictive(ctx context.Context, tid, queueID string) (PredictiveReport, error) {
	out := PredictiveReport{Days: reportDays, Verdict: "collecting"}
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `SELECT predictive_mode, predictive_goal, predictive_control_pct FROM acd_queues WHERE id = $1`,
			queueID).Scan(&out.Mode, &out.Goal, &out.ControlPct)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		m := ModelRun{}
		err = tx.QueryRow(ctx, `SELECT goal, trained_at, ready, reason, samples, agents, mean, gain, gain_z
		  FROM acd_predictive_models WHERE queue_id = $1 AND goal = $2`, queueID, out.Goal).
			Scan(&m.Goal, &m.TrainedAt, &m.Ready, &m.Reason, &m.Samples, &m.Agents, &m.Mean, &m.Gain, &m.GainZ)
		if err == nil {
			out.Model = &m
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT arm, count(*)::int, count(*) FILTER (WHERE differs)::int,
		      count(score) FILTER (WHERE differs)::int, avg(score) FILTER (WHERE differs),
		      coalesce(var_samp(score) FILTER (WHERE differs), 0), avg(talk) FILTER (WHERE differs)
		    FROM (SELECT d.arm, d.normal_agent_id <> d.suggested_agent_id AS differs, k.talk_seconds AS talk,
		                 (`+goalScore[out.Goal]+`)::float8 AS score
		            FROM acd_routing_decisions d JOIN acd_contacts k ON k.id = d.contact_id
		            LEFT JOIN rpt_conversations v ON v.tenant_id = k.tenant_id AND v.call_id = k.call_id
		           WHERE d.queue_id = $1 AND d.goal = $2 AND d.decided_at > now() - make_interval(days => $3)) x
		   GROUP BY arm`, queueID, out.Goal, reportDays)
		if err != nil {
			return err
		}
		for rows.Next() {
			var arm string
			var all int
			var r ArmResult
			var score *float64
			if err := rows.Scan(&arm, &all, &r.Calls, &r.Scored, &score, &r.variance, &r.AvgTalkSeconds); err != nil {
				return err
			}
			r.ScorePct = pct(score)
			out.Decisions += all
			switch arm {
			case engine.ArmPredictive:
				out.Predictive = r
			case engine.ArmControl:
				out.Control = r
			}
		}
		return rows.Err()
	})
	out.compare()
	return out, err
}

func pct(v *float64) *float64 {
	if v == nil {
		return nil
	}
	p := math.Round(*v*1000) / 10
	return &p
}

// compare fills the difference between the arms (Welch, normal approximation).
func (r *PredictiveReport) compare() {
	a, b := r.Predictive, r.Control
	if a.Scored < MinArmCalls || b.Scored < MinArmCalls || a.ScorePct == nil || b.ScorePct == nil {
		return
	}
	d := *a.ScorePct - *b.ScorePct
	half := 1.96 * 100 * math.Sqrt(a.variance/float64(a.Scored)+b.variance/float64(b.Scored))
	round := func(v float64) *float64 { v = math.Round(v*10) / 10; return &v }
	r.DifferencePct, r.LowPct, r.HighPct = round(d), round(d-half), round(d+half)
	switch {
	case d-half > 0:
		r.Verdict = "better"
	case d+half < 0:
		r.Verdict = "worse"
	default:
		r.Verdict = "no_difference"
	}
}
