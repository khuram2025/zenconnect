package engine

import (
	"strings"
	"testing"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

func TestCustomerLanguage(t *testing.T) {
	ar := "ar"
	for _, tc := range []struct {
		seg  store.Segment
		conv *string
		want string
	}{
		{store.Segment{Text: "hello", Lang: "en-US"}, nil, "en"},
		{store.Segment{Text: "وين طلبي"}, nil, "ar"},
		{store.Segment{Text: "where is my order"}, nil, "en"},
		{store.Segment{Text: "ok"}, &ar, "ar"},
		{store.Segment{Text: "123"}, nil, "en"},
	} {
		if got := customerLanguage(tc.seg, store.Conversation{Language: tc.conv}); got != tc.want {
			t.Errorf("%q: %s, want %s", tc.seg.Text, got, tc.want)
		}
	}
}

func TestKBReplyAndRephrase(t *testing.T) {
	hits := []store.SearchHit{{ArticleID: "a1", Title: "Router", Score: 0.5,
		Snippet: "Restart the router for thirty seconds. Then wait two minutes please. A visit is free in warranty."}}
	g, ok := kbReply(hits, "en", nil)
	if !ok || g.Kind != "reply" || g.Source != "knowledge" || g.Text != "Restart the router for thirty seconds. Then wait two minutes please." ||
		len(g.Citations) != 1 || g.Language != "en" {
		t.Fatalf("reply %+v", g)
	}
	g.ID = "s1"
	r, ok := kbReply(hits, "en", &g)
	if !ok || r.Text == g.Text || r.RephraseOf != "s1" || r.Title != "Another way to say it" {
		t.Fatalf("rephrase %+v", r)
	}
	if _, ok := kbReply([]store.SearchHit{{Score: 0.001, Snippet: "Too weak a match here."}}, "en", nil); ok {
		t.Fatal("a weak match must not become a reply")
	}
}

func TestParseReply(t *testing.T) {
	g, err := parseReply(`Here: {"reply":"أعتذر، سأحجز زيارة","english":"Sorry, I will book a visit","citations":["a1","zzz"]}`, "ar",
		map[string]string{"a1": "Router"}, nil)
	if err != nil || g.Text != "أعتذر، سأحجز زيارة" || g.English != "Sorry, I will book a visit" || len(g.Citations) != 1 || g.Source != "model" {
		t.Fatalf("%+v %v", g, err)
	}
	g, _ = parseReply(`{"reply":"Sorry","english":"Sorry"}`, "en", nil, nil)
	if g.English != "" {
		t.Fatal("no English line under an English reply")
	}
	if _, err := parseReply(`{"reply":""}`, "en", nil, nil); err == nil {
		t.Fatal("empty reply accepted")
	}
}

func TestDetectedChips(t *testing.T) {
	lc := &liveConv{}
	if !lc.detect(store.Segment{Text: "order ORD-4411 and booking number 55123 please, email pat@example.test"}, "en", false) {
		t.Fatal("no change")
	}
	got := lc.detectedList()
	var vals []string
	for _, c := range got {
		vals = append(vals, c.Value)
	}
	s := strings.Join(vals, ",")
	if !strings.HasPrefix(s, "English,") || !strings.Contains(s, "ORD-4411") || !strings.Contains(s, "55123") || !strings.Contains(s, "pat@example.test") {
		t.Fatalf("chips %v", got)
	}
	if lc.detect(store.Segment{Text: "thanks"}, "en", false) {
		t.Fatal("nothing new, no change")
	}
	if !lc.detect(store.Segment{Text: "الطلب رقم 7788 ما وصل"}, "ar", true) || !strings.Contains(mustChips(lc), "7788") || !strings.Contains(mustChips(lc), "a person") {
		t.Fatalf("Arabic reference %v", lc.detectedList())
	}
}

func mustChips(lc *liveConv) string {
	var b strings.Builder
	for _, c := range lc.detectedList() {
		b.WriteString(c.Value + ",")
	}
	return b.String()
}
