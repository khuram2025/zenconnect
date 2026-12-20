package engine

import (
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

func TestParseSuggestions(t *testing.T) {
	offered := map[string]string{"a1": "Router restart"}
	got := parseSuggestions("Sure! "+`{"suggestions":[
		{"kind":"reply","title":"Offer restart","text":"Ask them to restart the router.","citations":["a1","zzz"]},
		{"kind":"refund","title":"Give refund","text":"x"},
		{"kind":"next_action","title":"","text":"no title"},
		{"kind":"next_action","title":"Book engineer","text":"Book a visit."},
		{"kind":"reply","title":"Third","text":"capped"}]}`, offered, nil)
	if len(got) != 2 || got[0].Citations[0].ArticleID != "a1" || len(got[0].Citations) != 1 || got[1].Title != "Book engineer" {
		t.Fatalf("%+v", got)
	}
	if parseSuggestions("mock reply: hello", offered, nil) != nil {
		t.Fatal("non-JSON accepted")
	}
}

func TestExtractiveSummary(t *testing.T) {
	segs := []store.Segment{
		{Speaker: "agent", Text: "Hello, how can I help?"},
		{Speaker: "customer", Text: "My invoice is wrong this month"},
		{Speaker: "agent", Text: "I'll escalate it and we will call you back within 24 hours"},
		{Speaker: "agent", Text: "Anything else I can do today?"},
	}
	s := extractiveSummary(segs, store.DefaultSettings())
	if s.Method != "extractive" || *s.Disposition != "follow_up" || !strings.Contains(s.Summary, "invoice is wrong") ||
		s.Fields["follow_up"] != "I'll escalate it and we will call you back within 24 hours" {
		t.Fatalf("%+v %s", s, *s.Disposition)
	}
}

func TestMediaToken(t *testing.T) {
	e := &Engine{TokenKey: []byte("k")}
	tok := e.MediaToken("t1", "c1", time.Now().Add(time.Minute))
	if !e.CheckMediaToken("t1", "c1", tok) || e.CheckMediaToken("t1", "c2", tok) || e.CheckMediaToken("t2", "c1", tok) {
		t.Fatal("token check")
	}
	if e.CheckMediaToken("t1", "c1", e.MediaToken("t1", "c1", time.Now().Add(-time.Second))) {
		t.Fatal("expired token accepted")
	}
	if (&Engine{}).CheckMediaToken("t1", "c1", tok) {
		t.Fatal("no key must reject")
	}
}

func TestMatchPhrase(t *testing.T) {
	if _, ok := matchPhrase("I want to CANCEL my contract!", []string{"cancel my contract"}); !ok {
		t.Fatal("english")
	}
	if _, ok := matchPhrase("أبغى ألغي الاشتراك", []string{"ابغى الغي"}); !ok {
		t.Fatal("arabic normalisation")
	}
	if _, ok := matchPhrase("cancellation fee", []string{"cancel"}); ok {
		t.Fatal("whole words only")
	}
}
