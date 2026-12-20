package forecast

import (
	"math"
	"testing"
	"time"
)

var wed = time.Date(2026, 12, 16, 0, 0, 0, 0, time.UTC) // a Wednesday

// history fills days before day (and day itself) with f(date, hour).
func history(day time.Time, days int, f func(d time.Time, h int) float64) Counts {
	c := Counts{}
	for i := days; i >= 0; i-- {
		d := day.AddDate(0, 0, -i)
		var v [24]float64
		for h := 0; h < 24; h++ {
			v[h] = f(d, h)
		}
		c[d.Format(time.DateOnly)] = &v
	}
	return c
}

func TestMeanOfTheLastEightSameWeekdays(t *testing.T) {
	// Hour 9 on Wednesdays grows by 2 a week: weeks back 1..10 have 30, 28, ... 12.
	c := history(wed, 70, func(d time.Time, h int) float64 {
		if h != 9 {
			return 0
		}
		weeksBack := int(wed.Sub(d).Hours()/24) / 7
		if d.Weekday() != time.Wednesday {
			return 1
		}
		return float64(32 - 2*weeksBack)
	})
	r := Build(c, wed, wed.AddDate(0, 0, -70), wed.Add(10*time.Hour+30*time.Minute), "Asia/Dubai")
	if !r.Available || r.WeeksUsed != 8 || r.HistoryWeeks != 10 {
		t.Fatalf("available %v weeks %d history %d (%s)", r.Available, r.WeeksUsed, r.HistoryWeeks, r.Reason)
	}
	h9 := r.Hours[9]
	// mean of 30, 28, ..., 16 = 23
	if h9.Forecast != 23 || h9.Low != 16 || h9.High != 30 || h9.Start != "2026-12-16T09:00:00" {
		t.Fatalf("hour 9: %+v", h9)
	}
	if h9.Actual == nil || *h9.Actual != 32 {
		t.Fatalf("hour 9 actual: %v", h9.Actual)
	}
	if r.Hours[10].Actual == nil || r.Hours[11].Actual != nil {
		t.Fatalf("actuals only for hours that have started: 10 %v 11 %v", r.Hours[10].Actual, r.Hours[11].Actual)
	}
	// 10:30: all of hour 9 and half of hour 10 (forecast 0) are due.
	if r.Total != 23 || r.SoFar != 23 || r.ActualSoFar != 32 {
		t.Fatalf("totals %v %v %v", r.Total, r.SoFar, r.ActualSoFar)
	}
	if r.Accuracy == nil || r.Accuracy.DaysTested != 28 || r.Accuracy.From != "2026-11-18" || r.Accuracy.To != "2026-12-15" {
		t.Fatalf("accuracy %+v", r.Accuracy)
	}
	// A growing series: the mean of the past is always below, so the bias is negative.
	if r.Accuracy.BiasPct >= 0 {
		t.Fatalf("bias %v", r.Accuracy.BiasPct)
	}
}

func TestSteadyTrafficHasNoError(t *testing.T) {
	c := history(wed, 120, func(d time.Time, h int) float64 {
		if h < 8 || h > 17 {
			return 0
		}
		return float64(int(d.Weekday())*3 + h)
	})
	r := Build(c, wed, wed.AddDate(0, 0, -120), wed.Add(23*time.Hour), "UTC")
	if r.Accuracy == nil || r.Accuracy.WAPEPct != 0 || r.Accuracy.DailyErrorPct != 0 || r.Accuracy.BiasPct != 0 || r.Accuracy.DaysTested != 28 {
		t.Fatalf("accuracy %+v", r.Accuracy)
	}
	if r.Hours[12].Forecast != float64(3*3+12) || r.Hours[3].Forecast != 0 {
		t.Fatalf("hours %+v %+v", r.Hours[12], r.Hours[3])
	}
	// At 12:15 the forecast so far is hours 8-11 in full and a quarter of hour 12.
	r = Build(c, wed, wed.AddDate(0, 0, -120), wed.Add(12*time.Hour+15*time.Minute), "UTC")
	if want := round1(17 + 18 + 19 + 20 + 21.0/4); r.SoFar != want {
		t.Fatalf("so far %v want %v", r.SoFar, want)
	}
}

func TestKnownErrorOnAlternatingWeeks(t *testing.T) {
	// One busy hour a day, 10 on even ISO weeks and 20 on odd ones: every forecast (8 weeks) is 15, each
	// tested day is 5 off of 10 or 20; WAPE = sum 5 / sum actual.
	c := history(wed, 140, func(d time.Time, h int) float64 {
		if h != 10 {
			return 0
		}
		_, w := d.ISOWeek()
		return float64(10 + 10*(w%2))
	})
	r := Build(c, wed, wed.AddDate(0, 0, -140), wed, "UTC")
	var act float64
	for i := 1; i <= TestDays; i++ {
		act += (*c[wed.AddDate(0, 0, -i).Format(time.DateOnly)])[10]
	}
	want := math.Round(1000*5*TestDays/act) / 10
	if r.Accuracy == nil || r.Accuracy.WAPEPct != want {
		t.Fatalf("wape %+v want %v", r.Accuracy, want)
	}
}

func TestNoForecastUnderFourWeeks(t *testing.T) {
	c := history(wed, 25, func(_ time.Time, _ int) float64 { return 5 })
	r := Build(c, wed, wed.AddDate(0, 0, -25), wed, "UTC")
	if r.Available || r.WeeksUsed != 0 || len(r.Hours) != 0 || r.Accuracy != nil || r.Reason != "A forecast needs 4 weeks of history; there are 3." {
		t.Fatalf("%+v", r)
	}
	// Exactly four weeks back is enough.
	c = history(wed, 28, func(_ time.Time, _ int) float64 { return 5 })
	r = Build(c, wed, wed.AddDate(0, 0, -28), wed, "UTC")
	if !r.Available || r.WeeksUsed != 4 || r.Hours[0].Forecast != 5 || r.Accuracy != nil {
		t.Fatalf("four weeks: %+v", r)
	}
	// No history at all.
	r = Build(Counts{}, wed, time.Time{}, wed, "UTC")
	if r.Available || r.Reason == "" {
		t.Fatalf("empty: %+v", r)
	}
}
