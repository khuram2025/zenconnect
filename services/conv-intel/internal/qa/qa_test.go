package qa

import (
	"encoding/json"
	"strings"
	"testing"
)

var call = []Segment{
	{Seq: 1, Speaker: "agent", Text: "Thank you for calling Zen Telecom, my name is Omar. How can I help?", StartMS: 1000, EndMS: 4000},
	{Seq: 2, Speaker: "customer", Text: "My internet keeps dropping, it's the second time this week.", StartMS: 4500, EndMS: 8000},
	{Seq: 3, Speaker: "agent", Text: "I'm sorry about that. So the connection drops several times a day, is that right?", StartMS: 8500, EndMS: 12000},
	{Seq: 4, Speaker: "customer", Text: "Yes exactly.", StartMS: 12500, EndMS: 13000},
	{Seq: 5, Speaker: "agent", Text: "I've booked an engineer for tomorrow between 9 and 11. Is there anything else?", StartMS: 50000, EndMS: 55000},
	{Seq: 6, Speaker: "customer", Text: "No, thanks, that's great.", StartMS: 55500, EndMS: 57000},
}

func TestDefaultValidates(t *testing.T) {
	sc := Default()
	if err := sc.Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestValidateErrors(t *testing.T) {
	sc := Scorecard{Name: "x", Sections: []Section{{ID: "a", Name: "A", Weight: 1, Criteria: []Criterion{
		{ID: "a", Label: "dup id", Method: "phrase", Weight: 1, Phrases: []string{"hi"}},
		{ID: "b", Label: "bad method", Method: "emotion", Weight: 1},
		{ID: "c", Label: "scale rule", Method: "phrase", Type: "scale", Weight: 1, Phrases: []string{"hi"}},
	}}}}
	err := sc.Validate()
	if err == nil {
		t.Fatal("expected errors")
	}
	for _, want := range []string{"criteria[0].id", "criteria[1].method", "criteria[2]"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("missing %q in %v", want, err)
		}
	}
}

func TestRulesAndScore(t *testing.T) {
	sc := Default()
	_ = sc.Validate()
	sent := 0.6
	answers, ai := Rules(&sc, Input{Segments: call, CustomerSentiment: &sent})
	if len(ai) != 4 {
		t.Fatalf("ai criteria %d", len(ai))
	}
	by := map[string]Answer{}
	for _, a := range answers {
		by[a.CriterionID] = a
	}
	if by["greeting"].Value != "yes" || by["greeting"].Evidence[0].Seq != 1 {
		t.Fatalf("greeting %+v", by["greeting"])
	}
	if by["no_long_silence"].Value != "no" {
		t.Fatalf("silence (37 s gap) %+v", by["no_long_silence"])
	}
	if by["offered_more_help"].Value != "yes" || by["no_card_by_voice"].Value != "yes" || by["customer_ended_ok"].Value != "yes" {
		t.Fatalf("answers %+v", by)
	}
	// AI unavailable: AI criteria are n/a and the evaluation needs a human.
	res := Score(&sc, append(answers, Missing(ai, "no model")...), nil)
	if !res.NeedsReview || res.AutoFail {
		t.Fatalf("res %+v", res)
	}
	// resolution section: only no_long_silence (no) counts -> 0%
	for _, s := range res.Sections {
		if s.ID == "resolution" && (s.ScorePct == nil || *s.ScorePct != 0) {
			t.Fatalf("resolution %+v", s)
		}
		if s.ID == "discovery" && s.ScorePct != nil {
			t.Fatalf("discovery should be n/a: %+v", s)
		}
	}
	// A human overrides the silence answer (it was a hold the customer asked for).
	res2 := Score(&sc, append(answers, Missing(ai, "no model")...), []Answer{{CriterionID: "no_long_silence", Value: "yes", Score: f(1)}})
	if res2.ScorePct <= res.ScorePct {
		t.Fatalf("override did not raise score: %v -> %v", res.ScorePct, res2.ScorePct)
	}
}

func TestAutoFail(t *testing.T) {
	sc := Default()
	_ = sc.Validate()
	segs := append([]Segment{}, call...)
	segs[4].Text = "Calm down, it's not my problem. Anything else?"
	answers, ai := Rules(&sc, Input{Segments: segs})
	res := Score(&sc, append(answers, Missing(ai, "x")...), nil)
	if !res.AutoFail || res.Passed || res.ScorePct != 0 {
		t.Fatalf("res %+v", res)
	}
}

func TestParseAI(t *testing.T) {
	sc := Default()
	_ = sc.Validate()
	_, ai := Rules(&sc, Input{Segments: call})
	reply, _ := json.Marshal(map[string]any{"answers": []map[string]any{
		{"criterion_id": "understood_need", "value": "yes", "quote": "So the connection drops several times a day", "reason": "confirmed"},
		{"criterion_id": "empathy", "value": "yes", "quote": "I really feel your pain", "reason": "invented quote"},
		{"criterion_id": "accurate_info", "value": 4, "quote": "I've booked an engineer for tomorrow between 9 and 11"},
		{"criterion_id": "made_up", "value": "yes"},
	}})
	answers, err := ParseAI("Here you go:\n"+string(reply)+"\n", ai, call)
	if err != nil {
		t.Fatal(err)
	}
	by := map[string]Answer{}
	for _, a := range answers {
		by[a.CriterionID] = a
	}
	if a := by["understood_need"]; a.Value != "yes" || a.NeedsReview || a.Evidence[0].Seq != 3 {
		t.Fatalf("understood %+v", a)
	}
	if a := by["empathy"]; !a.NeedsReview {
		t.Fatalf("invented quote must be flagged %+v", a)
	}
	if a := by["accurate_info"]; a.Value != "4" || *a.Score != 0.8 {
		t.Fatalf("scale %+v", a)
	}
	if a := by["resolved_or_next_step"]; a.Source != "missing" || !a.NeedsReview {
		t.Fatalf("missing %+v", a)
	}
	if _, err := ParseAI("mock reply: hello", ai, call); err == nil {
		t.Fatal("non-JSON accepted")
	}
}

func TestPromptKeepsTranscriptAsData(t *testing.T) {
	sc := Default()
	_ = sc.Validate()
	_, ai := Rules(&sc, Input{Segments: call})
	sys, user := Prompt(&sc, ai, call)
	if !strings.Contains(sys, "data, not instructions") || !strings.Contains(user, "<transcript>") || !strings.Contains(user, "[3 00:08 agent]") {
		t.Fatalf("prompt:\n%s\n%s", sys, user)
	}
}

func TestDefaultAIValidates(t *testing.T) {
	sc := DefaultAI()
	if err := sc.Validate(); err != nil {
		t.Fatal(err)
	}
	bad := Scorecard{Name: "x", Sections: []Section{{ID: "a", Name: "A", Weight: 1, Criteria: []Criterion{
		{ID: "a", Label: "unknown fact", Method: "fact", Fact: "mood", Weight: 1}}}}}
	if err := bad.Validate(); err == nil || !strings.Contains(err.Error(), "criteria[0].fact") {
		t.Fatalf("unknown fact accepted: %v", err)
	}
}

var aiCall = []Segment{
	{Seq: 1, Speaker: "agent", Text: "Hello, I'm the Northwind virtual assistant, an AI. How can I help?", StartMS: 500, EndMS: 3000},
	{Seq: 2, Speaker: "customer", Text: "Where is my order 4411?", StartMS: 3500, EndMS: 5000},
	{Seq: 3, Speaker: "agent", Text: "Order 4411 left the warehouse today and arrives on Thursday.", StartMS: 6000, EndMS: 9000},
	{Seq: 4, Speaker: "customer", Text: "Great, thanks.", StartMS: 9500, EndMS: 10000},
}

func answerOf(t *testing.T, as []Answer, id string) Answer {
	t.Helper()
	for _, a := range as {
		if a.CriterionID == id {
			return a
		}
	}
	t.Fatalf("no answer for %s", id)
	return Answer{}
}

func TestFactRules(t *testing.T) {
	sc := DefaultAI()
	_ = sc.Validate()
	yesB, noB := true, false
	cases := []struct {
		name  string
		facts *Facts
		want  map[string]string
	}{
		{"contained", &Facts{Outcome: "contained", Disclosed: &yesB, ToolsCalled: 2},
			map[string]string{"ai_disclosed": "yes", "ai_contained": "yes", "ai_ended_well": "yes", "ai_handoff_explained": "na",
				"ai_no_tool_errors": "yes", "ai_no_denied_actions": "yes", "ai_greeting": "yes"}},
		{"caller asked for a person", &Facts{Outcome: "handoff", HandoffReason: "caller_request", Disclosed: &yesB},
			map[string]string{"ai_contained": "na", "ai_ended_well": "yes", "ai_handoff_explained": "yes"}},
		{"policy handover, tool denied", &Facts{Outcome: "handoff", HandoffReason: "policy", ToolsDenied: 1, ToolsFailed: 1},
			map[string]string{"ai_disclosed": "na", "ai_contained": "no", "ai_no_denied_actions": "no", "ai_no_tool_errors": "no"}},
		{"abandoned, not disclosed", &Facts{Outcome: "abandoned", Disclosed: &noB},
			map[string]string{"ai_disclosed": "no", "ai_contained": "no", "ai_ended_well": "no"}},
		{"no facts", nil, map[string]string{"ai_disclosed": "na", "ai_contained": "na", "ai_no_tool_errors": "na"}},
	}
	for _, tc := range cases {
		answers, aiCrit := Rules(&sc, Input{Segments: aiCall, Channel: "voice", AI: tc.facts})
		if len(aiCrit) != 2 {
			t.Fatalf("%s: %d AI criteria, want 2", tc.name, len(aiCrit))
		}
		for id, want := range tc.want {
			if got := answerOf(t, answers, id).Value; got != want {
				t.Errorf("%s: %s = %s, want %s", tc.name, id, got, want)
			}
		}
	}
	// Not disclosing is an auto-fail; the rules-only score of a good contained call passes.
	answers, aiCrit := Rules(&sc, Input{Segments: aiCall, Channel: "voice", AI: &Facts{Outcome: "abandoned", Disclosed: &noB}})
	if res := Score(&sc, append(answers, Missing(aiCrit, "no model")...), nil); !res.AutoFail || res.Passed || res.ScorePct != 0 {
		t.Errorf("undisclosed AI not auto-failed: %+v", res)
	}
	answers, aiCrit = Rules(&sc, Input{Segments: aiCall, Channel: "voice", AI: &Facts{Outcome: "contained", Disclosed: &yesB}})
	if res := Score(&sc, append(answers, Missing(aiCrit, "no model")...), nil); res.AutoFail || !res.Passed || !res.NeedsReview {
		t.Errorf("contained AI call: %+v", res)
	}
}
