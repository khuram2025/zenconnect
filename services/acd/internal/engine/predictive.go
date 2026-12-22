package engine

import (
	"hash/fnv"
	"time"
)

// Predictive routing (ADR 0005 section 14). When a new caller could go to more
// than one free agent, a model trained on the queue's own finished calls may pick
// the agent. It only ever chooses among agents the queue's normal rules allow
// (membership, skills, widening, same-agent), never changes which caller is next
// and never makes a caller wait for somebody. Anything out of the ordinary gives
// the queue's normal strategy: no model, an old one, one agent free, a second
// attempt, a callback, a chat.

// Predictive modes (acd_queues.predictive_mode).
const (
	PredictiveOff    = "off"    // the queue's strategy decides
	PredictiveShadow = "shadow" // the strategy decides; what the model would do is noted
	PredictiveOn     = "on"     // the model decides, except for a control share of callers
)

// Predictive goals (acd_queues.predictive_goal): what a good call is.
const (
	GoalResolution   = "resolution"   // the caller did not have to call again
	GoalSatisfaction = "satisfaction" // the caller's survey rating
)

// ValidPredictiveMode reports whether m is a known mode.
func ValidPredictiveMode(m string) bool {
	return m == PredictiveOff || m == PredictiveShadow || m == PredictiveOn
}

// ValidPredictiveGoal reports whether g is a known goal.
func ValidPredictiveGoal(g string) bool { return g == GoalResolution || g == GoalSatisfaction }

// Predictor estimates how well a caller would fare with an agent (0-1).
// Implementations must be fast and must not call back into the engine.
type Predictor interface {
	Predict(agentID, intent, language, callerNumber string) float64
	Expires() time.Time
}

// Arms of a routing decision.
const (
	ArmPredictive = "predictive" // the model's agent was offered the call
	ArmControl    = "control"    // mode on, but this caller got normal routing for comparison
	ArmShadow     = "shadow"     // mode shadow: normal routing
)

// RoutingDecision records one choice between free agents: what normal routing
// would do, what the model suggests and which of the two was followed. Suggested
// is worked out the same way in every arm, so the arms can be compared.
type RoutingDecision struct {
	ContactID      string
	QueueID        string
	At             time.Time
	Goal           string
	Arm            string
	NormalAgent    string
	SuggestedAgent string
	NormalScore    float64
	SuggestedScore float64
	Candidates     int
}

// minPredictedGain is how much better (in score, 0-1) the model must expect a call
// to go before it departs from normal routing.
const minPredictedGain = 0.01

// An agent well ahead of the others in calls answered today is not suggested, so
// the best agents do not end up with everybody's calls.
const (
	overloadFactor = 1.5
	overloadSlack  = 3
)

// SetPredictor gives a queue its model for goal, or takes it away (nil). It is
// ignored when the queue is gone or has another goal by now.
func (e *Engine) SetPredictor(queueID, goal string, p Predictor) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if q := e.queues[queueID]; q != nil && q.cfg.PredictiveGoal == goal {
		q.predictor = p
	}
}

// PredictiveQueues lists the queues whose mode is not off, with their goals.
func (e *Engine) PredictiveQueues() map[string]string {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := map[string]string{}
	for id, q := range e.queues {
		if !q.removed && q.cfg.PredictiveMode != PredictiveOff {
			out[id] = q.cfg.PredictiveGoal
		}
	}
	return out
}

// predictive returns the agent to offer c to: normal (the strategy's pick) or the
// model's suggestion.
func (e *Engine) predictive(c *contact, cands []candidate, normal *agent, now time.Time) *agent {
	q := c.q
	if q.cfg.PredictiveMode == PredictiveOff || q.predictor == nil || len(cands) < 2 ||
		c.digital() || c.callback || c.attempts > 0 || !now.Before(q.predictor.Expires()) {
		return normal
	}
	limit := e.overload(q)
	score := func(a *agent) float64 {
		return q.predictor.Predict(a.cfg.ID, c.intent, c.language, c.callerNumber)
	}
	normalScore := score(normal)
	best, bestScore := normal, normalScore
	for _, x := range cands {
		if x.a == normal || float64(x.a.answeredToday) > limit {
			continue
		}
		s := score(x.a)
		if s < normalScore+minPredictedGain {
			continue
		}
		if best == normal || s > bestScore || (s == bestScore && better(LongestIdle, x.a, 0, best, 0)) {
			best, bestScore = x.a, s
		}
	}
	arm := ArmPredictive
	switch {
	case q.cfg.PredictiveMode == PredictiveShadow:
		arm = ArmShadow
	case controlShare(c.id) < q.cfg.PredictiveControlPct:
		arm = ArmControl
	}
	if e.OnDecision != nil {
		e.OnDecision(RoutingDecision{
			ContactID: c.id, QueueID: q.cfg.ID, At: now, Goal: q.cfg.PredictiveGoal, Arm: arm,
			NormalAgent: normal.cfg.ID, SuggestedAgent: best.cfg.ID,
			NormalScore: normalScore, SuggestedScore: bestScore, Candidates: len(cands),
		})
	}
	if arm == ArmPredictive {
		return best
	}
	return normal
}

// overload is the number of calls answered today above which an agent is not
// suggested, from the average of the queue's agents who are logged in.
func (e *Engine) overload(q *queue) float64 {
	n, sum := 0, 0
	for id := range q.cfg.Members {
		if a := e.agents[id]; a != nil && a.state != LoggedOut {
			n++
			sum += a.answeredToday
		}
	}
	return overloadFactor*float64(sum)/float64(max(n, 1)) + overloadSlack
}

// controlShare places a contact at random, but always the same, on 0-99.
func controlShare(contactID string) int {
	h := fnv.New32a()
	_, _ = h.Write([]byte(contactID))
	return int(h.Sum32() % 100)
}
