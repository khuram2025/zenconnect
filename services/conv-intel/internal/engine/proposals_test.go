package engine

import (
	"encoding/json"
	"testing"
)

func TestRuleProposals(t *testing.T) {
	all := map[string]bool{"get_record": true, "create_ticket": true}
	cases := []struct {
		text string
		have map[string]bool
		want []string // tool:key
	}{
		{"Hi, where is my order number ORD-10042 please?", all, []string{"get_record:order:ORD-10042"}},
		{"my order #55321 never came", all, []string{"get_record:order:55321"}},
		{"أين الطلب رقم 77123", all, []string{"get_record:order:77123"}},
		{"I'm calling about case CS-2001 again", all, []string{"get_record:case:CS-2001"}},
		{"I want to make a complaint, the router is still broken", all, []string{"create_ticket:ticket"}},
		{"I want to make a complaint", map[string]bool{"get_record": true}, nil},
		{"I ordered 3 things", all, nil},
		{"the border 12345", all, nil},
	}
	for _, c := range cases {
		var got []string
		for _, p := range ruleProposals(c.text, c.have) {
			got = append(got, p.tool+":"+p.key)
		}
		if len(got) != len(c.want) {
			t.Errorf("%q: got %v, want %v", c.text, got, c.want)
			continue
		}
		for i := range got {
			if got[i] != c.want[i] {
				t.Errorf("%q: got %v, want %v", c.text, got, c.want)
			}
		}
	}
	p := ruleProposals("This is a complaint about my bill", all)
	var args map[string]any
	b, _ := json.Marshal(p[0].args)
	_ = json.Unmarshal(b, &args)
	if args["subject"] != "This is a complaint about my bill" || args["priority"] != "normal" {
		t.Fatalf("ticket args: %v", args)
	}
}

func TestParseActionProposals(t *testing.T) {
	tools := map[string]bool{"create_ticket": true}
	got := parseSuggestions(`{"suggestions":[
		{"kind":"action","title":"Open a ticket","text":"Router keeps failing.","tool":"create_ticket","arguments":{"subject":"Router fails"}},
		{"kind":"action","title":"Refund","text":"x","tool":"issue_refund","arguments":{"amount":5}}]}`, nil, tools)
	if len(got) != 1 || got[0].Kind != "action" || got[0].Action.Tool != "create_ticket" || string(got[0].Action.Arguments) != `{"subject":"Router fails"}` {
		t.Fatalf("%+v", got)
	}
	if got := parseSuggestions(`{"suggestions":[{"kind":"action","title":"T","text":"x","tool":"create_ticket","arguments":"no"}]}`, nil, tools); len(got) != 0 {
		t.Fatalf("non-object arguments accepted: %+v", got)
	}
	if got := parseSuggestions(`{"suggestions":[{"kind":"action","title":"T","text":"x","tool":"create_ticket","arguments":{}}]}`, nil, nil); len(got) != 0 {
		t.Fatalf("action without a catalogue accepted: %+v", got)
	}
}
