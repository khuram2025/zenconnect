package engine

import (
	"reflect"
	"testing"
)

func TestBelowTargetNeedsEnoughContactsAndAGoal(t *testing.T) {
	st := func(sl, ab *float64, goal, limit *float64) QueueStats {
		return QueueStats{ServiceLevelPct: sl, AbandonRatePct: ab, ServiceLevelGoalPct: goal, AbandonLimitPct: limit}
	}
	day := func(answered, abandoned, short int) DayCounters {
		return DayCounters{Answered: answered, Abandoned: abandoned, ShortAbandoned: short}
	}
	cases := []struct {
		name string
		s    QueueStats
		d    DayCounters
		want []string
	}{
		{"no targets set: never below (80% is only a reference)", st(ptr(50.0), ptr(40.0), nil, nil), day(10, 10, 0), []string{}},
		{"too few contacts today", st(ptr(50.0), ptr(40.0), ptr(80.0), ptr(5.0)), day(5, 4, 0), []string{}},
		{"short abandons do not count towards the sample", st(ptr(50.0), nil, ptr(80.0), nil), day(9, 3, 3), []string{}},
		{"under the goal", st(ptr(79.9), ptr(2.0), ptr(80.0), ptr(5.0)), day(20, 1, 0), []string{TargetServiceLevel}},
		{"exactly on the goal and limit", st(ptr(80.0), ptr(5.0), ptr(80.0), ptr(5.0)), day(20, 1, 0), []string{}},
		{"both missed", st(ptr(60.0), ptr(12.5), ptr(80.0), ptr(5.0)), day(14, 2, 0), []string{TargetServiceLevel, TargetAbandon}},
		{"service level off (no figure) but abandon limit", st(nil, ptr(30.0), ptr(80.0), ptr(10.0)), day(7, 3, 0), []string{TargetAbandon}},
	}
	for _, c := range cases {
		if got := belowTarget(c.s, c.d); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

func TestTargetEventsOnlyOnChange(t *testing.T) {
	q := baseQueue("q1", "support")
	q.ServiceLevelGoalPct, q.AbandonLimitPct = ptr(90.0), ptr(5.0)
	q.SupervisorExtensions = []string{"2001"}
	e, clk, sink := setup(t, Config{Queues: []QueueConfig{q}})
	qq := e.queues["q1"]
	judge := func(answered, inSLA, abandoned int) {
		qq.day = DayCounters{Offered: answered + abandoned, Answered: answered, AnsweredWithinSLA: inSLA, Abandoned: abandoned}
		e.targetEvents(qq, e.stats(qq, clk.Now()))
	}
	judge(20, 20, 0) // 100%, no abandons: on target, nothing to say
	judge(20, 15, 0) // 75% < 90%: below
	judge(20, 14, 0) // still below on the same target: no new event
	judge(20, 14, 3) // abandon 13% > 5% as well: the set changed
	judge(20, 19, 0) // 95%, no abandons: back on target
	below, on := sink.eventsOf("queue.below_target"), sink.eventsOf("queue.on_target")
	if len(below) != 2 || len(on) != 1 {
		t.Fatalf("events: %d below, %d on target", len(below), len(on))
	}
	d := below[1].Data.(map[string]any)
	if !reflect.DeepEqual(d["below_target"], []string{TargetServiceLevel, TargetAbandon}) || !reflect.DeepEqual(d["previous"], []string{TargetServiceLevel}) {
		t.Fatalf("second below event: %+v", d)
	}
	if d["queue_id"] != "q1" || *(d["service_level_goal_pct"].(*float64)) != 90 || !reflect.DeepEqual(d["supervisor_extensions"], []string{"2001"}) {
		t.Fatalf("event data: %+v", d)
	}
	if below[0].CoreOnly || on[0].CoreOnly {
		t.Fatal("target events must be stored in JetStream (supervisor alerts after a console restart)")
	}
	st := e.stats(qq, clk.Now())
	if len(st.BelowTarget) != 0 || st.AbandonRatePct == nil || *st.AbandonRatePct != 0 || st.ServiceLevelGoalPct == nil {
		t.Fatalf("stats: %+v", st)
	}
}
