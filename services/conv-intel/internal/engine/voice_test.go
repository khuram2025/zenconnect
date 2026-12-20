package engine

import (
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/qa"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
	"testing"
)

func TestVoiceEvidence(t *testing.T) {
	sc := qa.Scorecard{Sections: []qa.Section{{Weight: 100, Criteria: []qa.Criterion{{ID: "test", Weight: 100}}}}}
	lines := []store.Segment{{Seq: 2, Text: "hello", StartMS: 1300}}
	n := 4
	m := []voiceMark{{ID: "test", Score: &n, Seq: 2, Why: "Greeting"}}
	a, err := buildMarks(sc, lines, m, true)
	if err != nil || a[0].Evidence[0].Quote != "hello" || a[0].Evidence[0].AtMS != 1300 || qa.Score(&sc, a, nil).ScorePct != 80 {
		t.Fatal(err, a)
	}
	m[0].Seq = 5
	if _, err = buildMarks(sc, lines, m, true); err == nil {
		t.Fatal("invented evidence")
	}
	if _, err = buildMarks(sc, lines, nil, true); err == nil {
		t.Fatal("missing answer")
	}
}
