package store

import "testing"

func TestAgreementOf(t *testing.T) {
	all, by := AgreementOf(nil)
	if all.Reviewed != 0 || all.WithinPct != nil || len(by) != 0 {
		t.Fatalf("empty = %+v %+v", all, by)
	}
	pairs := []AgreementPair{
		{"e1", "en", 80, 80}, {"e2", "en", 90, 79}, {"e3", "en", 70, 75}, {"e4", "ar", 60, 85}, {"e5", "ar", 88, 78},
	}
	all, by = AgreementOf(pairs)
	if all.Reviewed != 5 || all.Within != 3 || *all.WithinPct != 60 || all.LargestDiffs != nil {
		t.Errorf("overall = %+v", all)
	}
	// mean abs (0+11+5+25+10)/5 = 10.2; mean signed (0+11-5-25+10)/5 = -1.8
	if *all.MeanAbsDiff != 10.2 || *all.MeanDiff != -1.8 {
		t.Errorf("means = %v %v", *all.MeanAbsDiff, *all.MeanDiff)
	}
	if len(by) != 2 || by[0].Language != "en" || by[0].Reviewed != 3 || by[1].Language != "ar" || by[1].Within != 1 {
		t.Fatalf("by language = %+v", by)
	}
	if d := by[1].LargestDiffs; len(d) != 1 || d[0].EvaluationID != "e4" {
		t.Errorf("largest arabic diffs = %+v (only those beyond 10 points)", d)
	}
	if d := by[0].LargestDiffs; len(d) != 1 || d[0].EvaluationID != "e2" {
		t.Errorf("largest english diffs = %+v", d)
	}
}

func TestPct(t *testing.T) {
	if pct(1, 0) != nil || *pct(2, 3) != 66.7 || *pct(99, 100) != 99 {
		t.Error("pct")
	}
}
