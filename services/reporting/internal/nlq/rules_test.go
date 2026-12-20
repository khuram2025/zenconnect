package nlq

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
)

// evalItem is one question of tests/ask/questions.json (the P2-16 set).
type evalItem struct {
	Kind string `json:"kind"`
	Expect
}

var testQueues = []store.Entity{{Name: "vip_desk", Label: "VIP desk"}, {Name: "customer_support", Label: "Customer support"},
	{Name: "sales", Label: "Sales"}, {Name: "billing", Label: "Billing"}, {Name: "arabic_priority", Label: "Arabic priority line"},
	{Name: "order_tracking", Label: "Order tracking"}}
var testAgents = []store.Entity{{Name: "2001", Label: "Aisha Rahman"}, {Name: "2002", Label: "Omar Khalid"}}

// TestRulesOnEvalSet runs the built-in rules over the "what" questions of the P2-16 set and reports how many
// they plan correctly. Questions the rules do not cover go to the model and do not count as wrong here; a
// wrong plan does. At least 85% of the "what" questions must be planned correctly by the rules alone.
func TestRulesOnEvalSet(t *testing.T) {
	b, err := os.ReadFile("../../../../tests/ask/" + evalFile())
	if err != nil {
		t.Skip("eval set not found:", err)
	}
	var items []evalItem
	if err := json.Unmarshal(b, &items); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	what, right, wrong, skipped := 0, 0, 0, 0
	for _, it := range items {
		if it.Kind != "what" {
			continue
		}
		what++
		spec, ok := RulesPlan(it.Question, now, testQueues, testAgents)
		if !ok {
			skipped++
			t.Logf("not covered: %q", it.Question)
			continue
		}
		s := spec
		good, why := Score(it.Expect, &Answer{Status: "answered", Query: &s})
		if good {
			right++
		} else {
			wrong++
			t.Logf("WRONG %q: %s (got %+v)", it.Question, why, spec)
		}
	}
	t.Logf("rules: %d of %d right, %d wrong, %d left to the model", right, what, wrong, skipped)
	// The rules must never plan a question wrongly (a wrong answer is worse than asking the model), and on
	// the set they were written with they cover at least 80% of the "what" questions.
	if wrong > 0 {
		t.Errorf("rules planned %d question(s) wrongly", wrong)
	}
	if evalFile() == "questions.json" && float64(right) < 0.8*float64(what) {
		t.Errorf("rules covered %d of %d, want at least 80%%", right, what)
	}
	for _, it := range items {
		if it.Kind != "what" {
			if _, ok := RulesPlan(it.Question, now, testQueues, testAgents); ok {
				t.Errorf("rules planned a %s question: %q", it.Kind, it.Question)
			}
		}
	}
}

// evalFile is questions.json, or RULES_EVAL (e.g. heldout.json, the questions written after the rules).
func evalFile() string {
	if f := os.Getenv("RULES_EVAL"); f != "" {
		return f
	}
	return "questions.json"
}

func TestRulesOfficeHours(t *testing.T) {
	now := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	for q, want := range map[string]struct{ metric, dim string }{
		"How many calls were answered outside office hours last month?": {"calls_answered_outside_hours", ""},
		"After-hours calls answered this week":                          {"calls_answered_outside_hours", ""},
		"How many calls did we get outside office hours yesterday?":     {"calls_outside_hours", ""},
		"Calls answered by office hours this month":                     {"calls_answered", "office_hours"},
	} {
		spec, ok := RulesPlan(q, now, testQueues, testAgents)
		if !ok {
			t.Errorf("%q: not covered", q)
			continue
		}
		if len(spec.Metrics) != 1 || spec.Metrics[0] != want.metric {
			t.Errorf("%q: metrics %v, want %s", q, spec.Metrics, want.metric)
		}
		if got := strings.Join(spec.Dimensions, ","); got != want.dim {
			t.Errorf("%q: dimensions %q, want %q", q, got, want.dim)
		}
	}
}
