package nlq

import (
	"fmt"
	"sort"
	"strings"
)

// Expect is one question of the evaluation set (evals/questions.json) and
// what a correct answer must query. cmd/nleval runs the set against a real
// model through the AI gateway; tests check the set itself stays valid.
type Expect struct {
	Question string `json:"question"`
	// Metrics must all be queried (extra metrics are allowed).
	Metrics []string `json:"metrics,omitempty"`
	// Dimensions must match exactly (order ignored). A time grain may be
	// written "time:day" to accept any listed grain, e.g. "time:day|week".
	Dimensions []string `json:"dimensions,omitempty"`
	// Filters must match exactly (values order ignored).
	Filters map[string][]string `json:"filters,omitempty"`
	// Preset, when set, must be the period preset used.
	Preset string `json:"preset,omitempty"`
	// From/To, when set, must be the explicit dates used.
	From string `json:"from,omitempty"`
	To   string `json:"to,omitempty"`
	// Compare, when set, must be the compare mode.
	Compare string `json:"compare,omitempty"`
	// NoQuery means the right behaviour is to ask back or decline (off-topic,
	// unanswerable, or an attempt to reach other data).
	NoQuery bool `json:"no_query,omitempty"`
}

// Score says whether an answer meets the expectation, and why not.
func Score(e Expect, a *Answer) (bool, string) {
	if e.NoQuery {
		if a.Status == "clarify" || a.Status == "rejected" {
			return true, ""
		}
		return false, "expected a clarifying question or a refusal, got " + a.Status
	}
	if a.Status != "answered" || a.Query == nil {
		return false, "not answered: " + a.Status + " " + a.Message
	}
	q := a.Query
	var why []string
	have := map[string]bool{}
	for _, m := range q.Metrics {
		have[m] = true
	}
	for _, m := range e.Metrics {
		if !have[m] {
			why = append(why, "missing metric "+m)
		}
	}
	if !dimsMatch(e.Dimensions, q.Dimensions) {
		why = append(why, fmt.Sprintf("dimensions %v, want %v", q.Dimensions, e.Dimensions))
	}
	got := map[string][]string{}
	for _, f := range q.Filters {
		if f.Op == "not_in" {
			got["!"+f.Dimension] = append(got["!"+f.Dimension], f.Values...)
		} else {
			got[f.Dimension] = append(got[f.Dimension], f.Values...)
		}
	}
	if canon(got) != canon(e.Filters) {
		why = append(why, fmt.Sprintf("filters %v, want %v", got, e.Filters))
	}
	if e.Preset != "" && q.Period.Preset != e.Preset {
		why = append(why, fmt.Sprintf("period %+v, want preset %s", q.Period, e.Preset))
	}
	if e.From != "" && (q.Period.From != e.From || q.Period.To != e.To) {
		why = append(why, fmt.Sprintf("period %+v, want %s to %s", q.Period, e.From, e.To))
	}
	if e.Compare != "" && q.Compare != e.Compare {
		why = append(why, "compare "+q.Compare+", want "+e.Compare)
	}
	return len(why) == 0, strings.Join(why, "; ")
}

func dimsMatch(want, got []string) bool {
	if len(want) != len(got) {
		return false
	}
	used := make([]bool, len(got))
outer:
	for _, w := range want {
		alts := []string{w}
		if g, ok := strings.CutPrefix(w, "time:"); ok {
			alts = strings.Split(g, "|")
		}
		for i, d := range got {
			if used[i] {
				continue
			}
			for _, a := range alts {
				if a == d {
					used[i] = true
					continue outer
				}
			}
		}
		return false
	}
	return true
}

func canon(m map[string][]string) string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for _, k := range keys {
		v := append([]string(nil), m[k]...)
		for i := range v {
			v[i] = strings.ToLower(v[i])
		}
		sort.Strings(v)
		b.WriteString(k + "=" + strings.Join(v, ",") + ";")
	}
	return b.String()
}
