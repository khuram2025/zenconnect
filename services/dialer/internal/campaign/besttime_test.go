package campaign

import (
	"fmt"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/compliance"
)

func gbRules(t *testing.T) (compliance.Rules, []*time.Location) {
	t.Helper()
	p, ok := compliance.Builtin("GB")
	if !ok {
		t.Fatal("no GB pack")
	}
	z, err := compliance.Zones(compliance.Callee{E164: "+447700900123"})
	if err != nil {
		t.Fatal(err)
	}
	return compliance.Merge(p, compliance.Restrictions{}), z
}

func TestRankedHoursSmoothsAndBreaksTies(t *testing.T) {
	var h [24]HourStat
	h[9] = HourStat{Dials: 1, Answers: 1}   // (1+1)/(1+2) = 0.667
	h[14] = HourStat{Dials: 6, Answers: 5}  // 6/8 = 0.75
	h[18] = HourStat{Dials: 10, Answers: 0} // never answered: not ranked
	h[11] = HourStat{Dials: 4, Answers: 2}  // 3/6 = 0.5
	h[12] = HourStat{Dials: 1, Answers: 0}
	h[16] = HourStat{Dials: 2, Answers: 1} // 2/4 = 0.5, fewer answers than 11
	got := fmt.Sprint(RankedHours(h))
	if got != "[14 9 11 16]" {
		t.Fatalf("ranked %s", got)
	}
}

func TestBestTimePlan(t *testing.T) {
	rules, zones := gbRules(t)
	s := BestTimeSettings{Enabled: true, MaxDelayHours: 24}
	monday10 := time.Date(2026, 12, 7, 10, 20, 0, 0, time.UTC) // London is UTC in December
	var none [24]HourStat

	if g, h, at := BestTimePlan(s, "r1", none, rules, zones, monday10); g != GroupNoHistory || h != -1 || !at.IsZero() {
		t.Fatalf("no history: %s %d %v", g, h, at)
	}

	var cur [24]HourStat
	cur[10] = HourStat{Dials: 3, Answers: 3}
	if g, h, at := BestTimePlan(s, "r1", cur, rules, zones, monday10); g != GroupBestTime || h != 10 || !at.IsZero() {
		t.Fatalf("current hour best: %s %d %v", g, h, at)
	}

	var later [24]HourStat
	later[17] = HourStat{Dials: 2, Answers: 2}
	later[10] = HourStat{Dials: 5, Answers: 1}
	g, h, at := BestTimePlan(s, "r1", later, rules, zones, monday10)
	if g != GroupBestTime || h != 17 {
		t.Fatalf("later hour: %s %d", g, h)
	}
	if at.Hour() != 17 || at.Day() != 7 || at.Minute() >= 45 {
		t.Fatalf("dial at %v, want 17:00-17:44 the same day", at)
	}

	// 06:00 UTC is outside GB calling hours (08:00-21:00): the next ranked hour inside them wins.
	var early [24]HourStat
	early[6] = HourStat{Dials: 4, Answers: 4}
	early[19] = HourStat{Dials: 4, Answers: 2}
	if g, h, _ := BestTimePlan(s, "r1", early, rules, zones, monday10); g != GroupBestTime || h != 19 {
		t.Fatalf("outside hours: %s %d", g, h)
	}

	// Too far away: a max delay of 2 hours rules out 17:00, so the next ranked hour (the current one) is used.
	short := BestTimeSettings{Enabled: true, MaxDelayHours: 2}
	if g, h, at := BestTimePlan(short, "r1", later, rules, zones, monday10); g != GroupBestTime || h != 10 || !at.IsZero() {
		t.Fatalf("max delay: %s %d %v", g, h, at)
	}
	// Nothing qualifies: default order.
	var only17 [24]HourStat
	only17[17] = HourStat{Dials: 1, Answers: 1}
	if g, h, at := BestTimePlan(short, "r1", only17, rules, zones, monday10); g != GroupBestTime || h != -1 || !at.IsZero() {
		t.Fatalf("none qualifies: %s %d %v", g, h, at)
	}
}

func TestBestTimeHoldoutIsStableAndProportional(t *testing.T) {
	rules, zones := gbRules(t)
	s := BestTimeSettings{Enabled: true, HoldoutPct: 20, MaxDelayHours: 24}
	var hist [24]HourStat
	hist[15] = HourStat{Dials: 2, Answers: 2}
	now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	control := 0
	for i := 0; i < 5000; i++ {
		id := fmt.Sprintf("rec-%d", i)
		g, h, at := BestTimePlan(s, id, hist, rules, zones, now)
		if g == GroupControl {
			control++
			if h != 15 || !at.IsZero() {
				t.Fatalf("control keeps the default order and reports its best hour: %d %v", h, at)
			}
		}
		if g2, _, _ := BestTimePlan(s, id, hist, rules, zones, now); g2 != g {
			t.Fatal("group must be stable for a record")
		}
	}
	if pct := float64(control) / 50; pct < 17 || pct > 23 {
		t.Fatalf("control share %.1f%%, want about 20%%", pct)
	}
}
