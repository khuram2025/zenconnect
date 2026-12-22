package forecast

import (
	"testing"
	"time"
)

func TestStaffingMatchesPublishedErlangCExample(t *testing.T) {
	// The textbook case: 100 calls in half an hour, 180 s each (10 erlangs), 80% in 20 s needs 14 agents.
	s := Staffing{TargetPct: 80, SLASeconds: 20, MaxOccupancyPct: 100}
	if n, sched := s.Agents(100, 180); n != 14 || sched != 14 {
		t.Fatalf("agents %d scheduled %d", n, sched)
	}
	if sl := serviceLevel(14, 10, 180, 20); sl < 0.887 || sl > 0.889 {
		t.Fatalf("service level %v, want 88.8%%", sl)
	}
	if sl := serviceLevel(13, 10, 180, 20); sl >= 0.8 {
		t.Fatalf("13 agents must miss the target: %v", sl)
	}
	// 10 erlangs over 14 agents is 71% busy: a 65% limit asks for 16, and 20% shrinkage for 20 on the schedule.
	s.MaxOccupancyPct, s.ShrinkagePct = 65, 20
	if n, sched := s.Agents(100, 180); n != 16 || sched != 20 {
		t.Fatalf("agents %d scheduled %d", n, sched)
	}
	if n, sched := s.Agents(MinCalls/2, 180); n != 0 || sched != 0 {
		t.Fatalf("almost no calls: %d %d", n, sched)
	}
	if n, _ := s.Agents(1, 180); n < 1 {
		t.Fatalf("one call needs somebody: %d", n)
	}
	// A very large queue stays finite and sane.
	if n, _ := s.Agents(20000, 300); n < 3334 || n > 5200 {
		t.Fatalf("large queue: %d", n)
	}
}

func queueHistory(until time.Time, days int, f func(d time.Time, slot int) float64) *History {
	h := &History{ID: "q", Name: "Sales", SLASeconds: 20, Calls: map[string]*[Slots]float64{}, First: civil(until).AddDate(0, 0, -days)}
	for i := 0; i <= days; i++ {
		d := civil(until).AddDate(0, 0, -i)
		var v [Slots]float64
		for s := range v {
			v[s] = f(d, s)
		}
		h.Calls[d.Format(time.DateOnly)] = &v
	}
	return h
}

var rules = PlanSettings{TargetPct: 80, MaxOccupancyPct: 100, ShrinkagePct: 0}

func TestPlanWeekAhead(t *testing.T) {
	dubai, err := time.LoadLocation("Asia/Dubai")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 16, 10, 40, 0, 0, dubai) // a Wednesday
	h := queueHistory(now, 100, func(d time.Time, slot int) float64 {
		if d.Weekday() == time.Friday || slot < 16 || slot > 35 { // 08:00 to 18:00, closed on Fridays
			return 0
		}
		return 100
	})
	h.answered[10], h.talk[10], h.answered[11], h.talk[11], h.wrap = 100, 100*150, 10, 10*600, 110*30
	p := h.Plan(now, 7, now, rules, map[string]Adjustment{"2026-12-17": {Pct: -50, Note: "National day"}})
	if !p.Available || len(p.Days) != 7 || p.WeeksUsed != 8 || !p.AHTMeasured {
		t.Fatalf("plan %+v", p)
	}
	wed, thu, fri := p.Days[0], p.Days[1], p.Days[2]
	// 10:00: 150 s talk and 30 s wrap-up is the textbook case again.
	ten := wed.Slots[20]
	if ten.Start.Format(time.RFC3339) != "2026-12-16T06:00:00Z" || ten.Calls != 100 || ten.AHT != 180 || ten.Answering != 14 {
		t.Fatalf("10:00 %+v", ten)
	}
	// 11:00 has too few answered calls for its own handling time: the queue's average applies, (15000+6000)/110 + 30.
	if wed.Slots[22].AHT != 221 {
		t.Fatalf("11:00 %+v", wed.Slots[22])
	}
	if ten.Actual == nil || *ten.Actual != 100 || wed.Slots[21].Actual != nil {
		t.Fatalf("actuals only for half hours that are over: %+v %+v", ten, wed.Slots[21])
	}
	if thu.AdjustmentPct != -50 || thu.Note != "National day" || thu.Slots[20].Calls != 50 || thu.Calls != 1000 || thu.Slots[20].Answering >= 14 {
		t.Fatalf("adjusted day %+v %+v", thu.Calls, thu.Slots[20])
	}
	if fri.Calls != 0 || fri.Slots[20].Scheduled != 0 {
		t.Fatalf("closed day %+v", fri.Slots[20])
	}
	if a := p.Accuracy; a == nil || a.DaysTested != 28 || a.WAPEPct != 0 || a.DailyErrorPct != 0 {
		t.Fatalf("accuracy %+v", p.Accuracy)
	}
}

func TestPlanUsesOnlyWhatWasKnown(t *testing.T) {
	now := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	// Calls grow by one a week: 2 weeks ahead the newest known week is 2 weeks old.
	h := queueHistory(now, 100, func(d time.Time, slot int) float64 {
		return 100 - float64(int(now.Sub(d).Hours()/24)/7)
	})
	p := h.Plan(now.AddDate(0, 0, 14), 1, now, rules, nil)
	// Last eight Wednesdays before today: 99 down to 92.
	if got := p.Days[0].Slots[0].Calls; got != 95.5 {
		t.Fatalf("two weeks ahead: %v", got)
	}
	// The error is measured a week ahead, so growth shows as a forecast that is too low.
	if p.Accuracy.BiasPct >= 0 {
		t.Fatalf("bias %v", p.Accuracy.BiasPct)
	}
	h.First = civil(now).AddDate(0, 0, -21)
	if p = h.Plan(now, 7, now, rules, nil); p.Available || len(p.Days) != 0 || p.Reason != "A forecast needs 4 weeks of calls in this queue; there are 3." {
		t.Fatalf("short history %+v", p)
	}
	if p = (&History{ID: "new"}).Plan(now, 7, now, rules, nil); p.Available || p.Accuracy != nil {
		t.Fatalf("no history %+v", p)
	}
}

func TestPlanOnTheDayClocksChange(t *testing.T) {
	london, err := time.LoadLocation("Europe/London")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2027, 3, 24, 9, 0, 0, 0, london)
	h := queueHistory(now, 100, func(time.Time, int) float64 { return 2 })
	p := h.Plan(time.Date(2027, 3, 28, 0, 0, 0, 0, time.UTC), 1, now, rules, nil)
	if n := len(p.Days[0].Slots); n != 46 { // 01:00 to 02:00 does not exist
		t.Fatalf("%d half hours", n)
	}
	seen := map[time.Time]bool{}
	for _, s := range p.Days[0].Slots {
		if seen[s.Start] {
			t.Fatalf("%v twice", s.Start)
		}
		seen[s.Start] = true
	}
}
