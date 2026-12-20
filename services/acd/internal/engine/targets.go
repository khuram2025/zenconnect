package engine

import "strings"

// Queue targets (build plan P1-10). A queue may have a service level goal (share answered within
// sla_seconds) and an abandon limit (share of callers who hang up waiting, short abandons left out).
// Today's figures are judged against them once enough contacts have counted, so the first calls of
// the day do not raise an alarm. Crossing into or out of "below target" is published once as
// zc.<tid>.queue.below_target / queue.on_target (stored in JetStream), which the console turns into
// a supervisor alert.

// TargetMinContacts is how many of today's contacts (answered + abandoned - short abandons) a queue
// needs before its targets are judged.
const TargetMinContacts = 10

// Target names in QueueStats.BelowTarget and the events.
const (
	TargetServiceLevel = "service_level"
	TargetAbandon      = "abandon"
)

func belowTarget(s QueueStats, d DayCounters) []string {
	out := []string{}
	if d.Answered+d.Abandoned-d.ShortAbandoned < TargetMinContacts {
		return out
	}
	if g := s.ServiceLevelGoalPct; g != nil && s.ServiceLevelPct != nil && *s.ServiceLevelPct < *g {
		out = append(out, TargetServiceLevel)
	}
	if l := s.AbandonLimitPct; l != nil && s.AbandonRatePct != nil && *s.AbandonRatePct > *l {
		out = append(out, TargetAbandon)
	}
	return out
}

// targetEvents publishes a change in the targets a queue misses.
func (e *Engine) targetEvents(q *queue, s QueueStats) {
	now := strings.Join(s.BelowTarget, ",")
	if now == q.below {
		return
	}
	was := q.below
	q.below = now
	typ := "queue.below_target"
	if now == "" {
		typ = "queue.on_target"
	}
	before := []string{}
	if was != "" {
		before = strings.Split(was, ",")
	}
	e.sink.Event(e.tenantID, Event{Type: typ, Subject: "queue/" + q.cfg.ID, Data: map[string]any{
		"queue_id": q.cfg.ID, "name": q.cfg.Name, "display_name": q.cfg.DisplayName,
		"below_target": s.BelowTarget, "previous": before,
		"service_level_pct": s.ServiceLevelPct, "service_level_goal_pct": s.ServiceLevelGoalPct, "sla_seconds": s.SLASeconds,
		"abandon_rate_pct": s.AbandonRatePct, "abandon_limit_pct": s.AbandonLimitPct,
		"supervisor_extensions": nonNil(q.cfg.SupervisorExtensions), "at": s.At,
	}})
}
