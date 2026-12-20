package engine

import (
	"testing"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

func seg(seq int, speaker string, a, b int64, text string) store.Segment {
	return store.Segment{Seq: seq, Speaker: speaker, StartMS: a, EndMS: b, Text: text}
}

func TestTalkStats(t *testing.T) {
	segs := []store.Segment{
		seg(1, "agent", 0, 2000, "Hello, thanks for calling."),
		seg(2, "customer", 2500, 6000, "My bill is wrong."),
		seg(3, "agent", 5000, 7000, "Let me check that."), // starts 1 s before the customer stops
		seg(4, "system", 7000, 7000, "Transferred"),
		seg(5, "agent", 7500, 9000, "I have fixed it."), // 500 ms pause: same monologue
		seg(6, "customer", 12000, 13000, "Thanks."),
	}
	in := TalkStats(segs)
	if in.CustomerTalkMS != 4500 || in.AgentTalkMS != 5500 {
		t.Fatalf("talk %d/%d", in.CustomerTalkMS, in.AgentTalkMS)
	}
	if in.OvertalkMS != 1000 || in.Interruptions != 1 {
		t.Fatalf("overtalk %d interruptions %d", in.OvertalkMS, in.Interruptions)
	}
	// gaps between any speech: 2000-2500, 7000-7500, 9000-12000
	if in.SilenceMS != 4000 || in.LongestSilenceMS != 3000 {
		t.Fatalf("silence %d longest %d", in.SilenceMS, in.LongestSilenceMS)
	}
	if in.LongestAgentMonologueMS != 4000 { // 5000-9000 with the short pause joined
		t.Fatalf("monologue %d", in.LongestAgentMonologueMS)
	}
	if in.AgentTalkRatio == nil || *in.AgentTalkRatio != 0.55 {
		t.Fatalf("ratio %v", in.AgentTalkRatio)
	}

	mono := TalkStats([]store.Segment{seg(1, "unknown", 0, 1000, "a"), seg(2, "unknown", 3000, 4000, "b")})
	if mono.AgentTalkRatio != nil || mono.SilenceMS != 2000 || mono.CustomerTalkMS != 0 {
		t.Fatalf("mono %+v", mono)
	}
	if empty := TalkStats(nil); empty.SilenceMS != 0 || empty.AgentTalkRatio != nil {
		t.Fatalf("empty %+v", empty)
	}
}

func TestTrackerHits(t *testing.T) {
	trackers := []store.Tracker{
		{ID: "cancel", Name: "Cancellation", Kind: "risk", Speaker: "customer", Phrases: []string{"cancel", "إلغاء"}},
		{ID: "empathy", Name: "Empathy", Kind: "compliance", Speaker: "agent", Phrases: []string{"sorry"}},
		{ID: "never", Name: "Never", Kind: "topic", Speaker: "any", Phrases: []string{"zebra"}},
	}
	segs := []store.Segment{
		seg(1, "customer", 100, 900, "I want to CANCEL my contract."),
		seg(2, "agent", 1000, 1500, "Sorry to hear that, why cancel?"), // agent saying cancel does not count
		seg(3, "customer", 2000, 2500, "أريد إلغاء الاشتراك"),
	}
	hits := TrackerHits(segs, trackers)
	if len(hits) != 2 {
		t.Fatalf("hits %+v", hits)
	}
	c := hits[0]
	if c.TrackerID != "cancel" || c.Count != 2 || c.FirstMS != 100 || len(c.Seqs) != 2 || c.Seqs[1] != 3 || len(c.Speakers) != 1 {
		t.Fatalf("cancel %+v", c)
	}
	if e := hits[1]; e.TrackerID != "empathy" || e.Count != 1 || e.Speakers[0] != "agent" {
		t.Fatalf("empathy %+v", e)
	}
}

func TestRuleInsights(t *testing.T) {
	segs := []store.Segment{
		seg(1, "customer", 0, 1000, "Hi"),
		seg(2, "customer", 1000, 3000, "I was charged twice this month."),
		seg(3, "agent", 3000, 5000, "I will refund the second charge today."),
		seg(4, "agent", 5000, 6000, "OK."),
	}
	hits := []store.TrackerHit{{TrackerID: "billing", Name: "Billing", Kind: "topic"}, {TrackerID: "e", Name: "Empathy", Kind: "compliance"}}
	reason, topics, items := ruleInsights(segs, hits, nil, store.DefaultSettings())
	if reason != "I was charged twice this month." {
		t.Fatalf("reason %q", reason)
	}
	if len(topics) != 1 || topics[0] != "Billing" {
		t.Fatalf("topics %v", topics)
	}
	if len(items) != 1 || items[0].Owner != "agent" || items[0].Text != "I will refund the second charge today." {
		t.Fatalf("items %+v", items)
	}
}

func TestUseRecording(t *testing.T) {
	mixed := []store.Segment{seg(1, "unknown", 0, 1, "x")}
	labelled := []store.Segment{seg(1, "agent", 0, 1, "x")}
	cases := []struct {
		name     string
		mode     string
		pref     string
		segs     []store.Segment
		channels int
		want     bool
	}{
		{"no transcript yet", "post_call", "replace_mono", nil, 1, true},
		{"post-call already done", "post_call", "replace_mono", labelled, 2, false},
		{"mixed live, stereo file", "live", "replace_mono", mixed, 2, true},
		{"mixed live, mono file", "live", "replace_mono", mixed, 1, false},
		{"labelled live", "live", "replace_mono", labelled, 2, false},
		{"labelled live, always", "live", "always", labelled, 2, true},
		{"mixed live, never", "live", "never", mixed, 2, false},
	}
	for _, c := range cases {
		st := store.DefaultSettings()
		st.Mode, st.RecordingTranscripts = c.mode, c.pref
		if got := useRecording(st, c.segs, c.channels); got != c.want {
			t.Errorf("%s: got %v", c.name, got)
		}
	}
}

// Arabic spellings of the same words match a tracker phrase (P5-10): hamza forms, diacritics, tatweel,
// ta marbuta typed as ha, the article after a preposition, Arabic-Indic digits and presentation forms.
func TestTrackerHitsArabicSpellings(t *testing.T) {
	trackers := []store.Tracker{
		{ID: "delay", Name: "Delivery delay", Kind: "topic", Speaker: "customer", Phrases: []string{"تأخير التوصيل"}},
		{ID: "invoice", Name: "Invoice", Kind: "topic", Speaker: "customer", Phrases: []string{"الفاتورة"}},
		{ID: "code", Name: "Code 120", Kind: "topic", Speaker: "customer", Phrases: []string{"رمز 120"}},
	}
	for _, c := range []struct{ text, want string }{
		{"عندي تاخير التوصيل من أسبوع", "delay"},
		{"تأخيرُ التّوصيلِ مزعج", "delay"},
		{"تأخـــير التوصيل", "delay"},
		{"ابغى نسخة من الفاتوره", "invoice"},
		{"مشكلة بالفاتورة", "invoice"},
		{"وللفاتورة سؤال", "invoice"},
		{"ظهر رمز ١٢٠ على الشاشة", "code"},
		{"ﺗﺄﺧﻴﺮ ﺍﻟﺘﻮﺻﻴﻞ", "delay"}, // presentation forms, as copied from a PDF
	} {
		hits := TrackerHits([]store.Segment{seg(1, "customer", 0, 900, c.text)}, trackers)
		if len(hits) != 1 || hits[0].TrackerID != c.want {
			t.Errorf("%q: want %s, got %+v", c.text, c.want, hits)
		}
	}
	if hits := TrackerHits([]store.Segment{seg(1, "customer", 0, 900, "التوصيل وصل بدون تأخير")}, trackers); len(hits) != 0 {
		t.Errorf("words apart are not the phrase: %+v", hits)
	}
}
