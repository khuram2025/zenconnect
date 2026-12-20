package store

import (
	"reflect"
	"testing"
)

func TestFoldTopic(t *testing.T) {
	for in, want := range map[string]string{
		"Delivery Delay": "delivery delay", "  delivery\t delay ": "delivery delay", "تأخير التوصيل": "تأخير التوصيل",
	} {
		if got := FoldTopic(in); got != want {
			t.Errorf("FoldTopic(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestPeriodSignal(t *testing.T) {
	cases := []struct {
		cur, prev int
		kind      string
		want      string
	}{
		{1284, 930, "normal", "rising"},   // +38%
		{962, 907, "normal", "steady"},    // +6%
		{771, 364, "normal", "new_spike"}, // +112%
		{640, 703, "normal", "steady"},    // -9%
		{388, 562, "normal", "falling"},   // -31%
		{512, 423, "opportunity", "opportunity"},
		{25, 0, "normal", "new_spike"}, // not seen before
		{6, 1, "normal", "steady"},     // too few to judge
		{15, 30, "normal", "falling"},
	}
	for _, c := range cases {
		if got, _ := PeriodSignal(c.cur, c.prev, c.kind); got != c.want {
			t.Errorf("PeriodSignal(%d, %d, %s) = %s, want %s", c.cur, c.prev, c.kind, got, c.want)
		}
	}
	if _, ch := PeriodSignal(25, 0, "normal"); ch != nil {
		t.Errorf("change without a previous count: %v", *ch)
	}
	if _, ch := PeriodSignal(1284, 930, "normal"); ch == nil || *ch != 38.1 {
		t.Errorf("change = %v, want 38.1", ch)
	}
}

func TestApplyTopics(t *testing.T) {
	s := func(v string) *string { return &v }
	raw := []RawTopicCount{
		{Key: "delivery delay", Label: "delivery delay", Count: 100, Prev: 60},
		{Key: "late delivery", Label: "Late Delivery", Count: 30, Prev: 10},
		{Key: "plan upgrade", Label: "Plan Upgrade", Count: 40, Prev: 38},
		{Key: "test call", Label: "test call", Count: 50, Prev: 50},
		{Key: "store hours", Label: "store hours", Count: 3, Prev: 2},
	}
	managed := []ManagedTopic{
		{Key: "late delivery", Kind: "normal", MergedInto: s("delivery delay")},
		{Key: "delivery delay", Kind: "normal", DisplayName: s("Delivery delay")},
		{Key: "plan upgrade", Kind: "opportunity"},
		{Key: "test call", Kind: "normal", Hidden: true},
	}
	rows, hidden := ApplyTopics(raw, managed, 400, true)
	if !reflect.DeepEqual(hidden, []string{"test call"}) {
		t.Fatalf("hidden = %v", hidden)
	}
	if len(rows) != 3 {
		t.Fatalf("rows = %+v", rows)
	}
	d := rows[0]
	if d.Key != "delivery delay" || d.Label != "Delivery delay" || d.Count != 130 || d.Previous != 70 || d.Signal != "rising" ||
		!reflect.DeepEqual(d.MergedFrom, []string{"late delivery"}) || d.SharePct == nil || *d.SharePct != 32.5 {
		t.Errorf("merged + renamed row = %+v", d)
	}
	if rows[1].Key != "plan upgrade" || rows[1].Kind != "opportunity" || rows[1].Signal != "opportunity" || rows[1].Label != "Plan Upgrade" {
		t.Errorf("opportunity row = %+v", rows[1])
	}
	if rows[2].Label != "Store hours" || rows[2].Signal != "steady" {
		t.Errorf("lower-case label is title-cased, few calls steady: %+v", rows[2])
	}
	// A topic merged into one that was never found on its own takes the merged label.
	rows, _ = ApplyTopics([]RawTopicCount{{Key: "late delivery", Label: "Late Delivery", Count: 12}},
		[]ManagedTopic{{Key: "late delivery", MergedInto: s("delivery delay")}}, 0, true)
	if rows[0].Key != "delivery delay" || rows[0].Label != "Late Delivery" || rows[0].SharePct != nil {
		t.Errorf("target only by merge: %+v", rows[0])
	}
	// No data for the previous period: nothing is judged new or rising.
	rows, _ = ApplyTopics(raw, managed, 400, false)
	for _, r := range rows {
		if r.ChangePct != nil || (r.Signal != "steady" && r.Signal != "opportunity") {
			t.Errorf("without a previous period: %+v", r)
		}
	}
}
