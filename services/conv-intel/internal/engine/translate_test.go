package engine

import (
	"testing"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

func TestTranslationTarget(t *testing.T) {
	ar := "ar"
	lc := &liveConv{conv: store.Conversation{}}
	cases := []struct {
		speaker, text, lang string
		from, to            string
	}{
		{"agent", "Hello, how can I help?", "", "en", ""}, // no customer language yet
		{"customer", "مرحبا، عندي مشكلة", "", "ar", "en"},
		{"agent", "Sure, let me check.", "en-GB", "en", "ar"},
		{"customer", "ok thanks", "en", "en", ""},
		{"agent", "Anything else?", "", "en", ""}, // the customer now speaks English
		{"unknown", "شكرا", "", "ar", "en"},
	}
	for i, c := range cases {
		from, to := lc.translationTarget(store.Segment{Speaker: c.speaker, Text: c.text, Lang: c.lang}, "en")
		if from != c.from || to != c.to {
			t.Errorf("%d %s %q: %s->%s, want %s->%s", i, c.speaker, c.text, from, to, c.from, c.to)
		}
	}
	lc2 := &liveConv{conv: store.Conversation{Language: &ar}}
	if _, to := lc2.translationTarget(store.Segment{Speaker: "agent", Text: "Welcome"}, "en"); to != "ar" {
		t.Errorf("agent before the customer spoke on an Arabic call: %q", to)
	}
}

func TestParseTranslation(t *testing.T) {
	if s, err := parseTranslation("Here: {\"translation\": \" Hello \"} done"); err != nil || s != "Hello" {
		t.Errorf("%q %v", s, err)
	}
	if _, err := parseTranslation(`{"translation": ""}`); err == nil {
		t.Error("empty accepted")
	}
	if _, err := parseTranslation("not json"); err == nil {
		t.Error("text accepted")
	}
}

func TestSettingsTranslation(t *testing.T) {
	s := store.DefaultSettings()
	if on, to := s.Translation(); !on || to != "en" {
		t.Errorf("default %v %s", on, to)
	}
	off := false
	s.LiveTranslation, s.TranslateTo = &off, "ar"
	if on, to := s.Translation(); on || to != "ar" {
		t.Errorf("set %v %s", on, to)
	}
}
