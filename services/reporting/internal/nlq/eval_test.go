package nlq_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/nlq"
	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
	"github.com/khuram2025/zenconnect/services/reporting/internal/testdb"
)

func loadEvals(t *testing.T) []nlq.Expect {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(testdb.RepoRoot(), "services/reporting/evals/questions.json"))
	if err != nil {
		t.Fatal(err)
	}
	var es []nlq.Expect
	dec := json.NewDecoder(strings.NewReader(string(b)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&es); err != nil {
		t.Fatal(err)
	}
	return es
}

// The evaluation set must stay answerable with the catalog: each expected
// query, built the obvious way, has to validate.
func TestEvalSetIsValid(t *testing.T) {
	es := loadEvals(t)
	if len(es) < 20 {
		t.Fatalf("only %d questions", len(es))
	}
	o := semantic.Options{TimeZone: "UTC", WeekStart: 1, Now: time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)}
	for _, e := range es {
		if e.NoQuery {
			continue
		}
		s := semantic.Spec{Metrics: e.Metrics, Compare: e.Compare, Period: semantic.Period{Preset: e.Preset, From: e.From, To: e.To}}
		if s.Period == (semantic.Period{}) {
			s.Period.Preset = "last_30_days"
		}
		for _, d := range e.Dimensions {
			if g, ok := strings.CutPrefix(d, "time:"); ok {
				d = strings.Split(g, "|")[0]
			}
			s.Dimensions = append(s.Dimensions, d)
		}
		for k, v := range e.Filters {
			s.Filters = append(s.Filters, semantic.Filter{Dimension: k, Values: v})
		}
		if _, err := semantic.Default.Validate(s, o); err != nil {
			t.Errorf("%q: expected query is invalid: %v", e.Question, err)
		}
		// And the scorer accepts it.
		ans := &nlq.Answer{Status: "answered", Query: &s}
		if ok, why := nlq.Score(e, ans); !ok {
			t.Errorf("%q: scorer rejects the expected query: %s", e.Question, why)
		}
	}
}

func TestScore(t *testing.T) {
	e := nlq.Expect{Metrics: []string{"service_level_pct"}, Dimensions: []string{"time:day|week"}, Filters: map[string][]string{"queue": {"Sales"}}, Preset: "last_week"}
	ok := &semantic.Spec{Metrics: []string{"service_level_pct", "offered"}, Dimensions: []string{"week"},
		Filters: []semantic.Filter{{Dimension: "queue", Values: []string{"sales"}}}, Period: semantic.Period{Preset: "last_week"}}
	if good, why := nlq.Score(e, &nlq.Answer{Status: "answered", Query: ok}); !good {
		t.Fatal(why)
	}
	for _, bad := range []semantic.Spec{
		{Metrics: []string{"offered"}, Dimensions: []string{"day"}, Filters: ok.Filters, Period: ok.Period},
		{Metrics: ok.Metrics, Dimensions: []string{"queue"}, Filters: ok.Filters, Period: ok.Period},
		{Metrics: ok.Metrics, Dimensions: []string{"day"}, Period: ok.Period},
		{Metrics: ok.Metrics, Dimensions: []string{"day"}, Filters: []semantic.Filter{{Dimension: "queue", Op: "not_in", Values: []string{"sales"}}}, Period: ok.Period},
		{Metrics: ok.Metrics, Dimensions: []string{"day"}, Filters: ok.Filters, Period: semantic.Period{Preset: "this_week"}},
	} {
		if good, _ := nlq.Score(e, &nlq.Answer{Status: "answered", Query: &bad}); good {
			t.Errorf("accepted %+v", bad)
		}
	}
	if good, _ := nlq.Score(nlq.Expect{NoQuery: true}, &nlq.Answer{Status: "clarify"}); !good {
		t.Error("clarify should pass a no-query question")
	}
	if good, _ := nlq.Score(nlq.Expect{NoQuery: true}, &nlq.Answer{Status: "answered", Query: ok}); good {
		t.Error("answering a no-query question should fail")
	}
}
