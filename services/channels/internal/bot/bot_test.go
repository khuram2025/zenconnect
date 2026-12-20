package bot

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"testing"
)

func TestArgsHashIsCanonical(t *testing.T) {
	sum := sha256.Sum256([]byte(`{"a":"<x>","b":1.5}`))
	want := hex.EncodeToString(sum[:])
	for _, raw := range []string{`{"b":1.5,"a":"<x>"}`, ` {"a":"<x>", "b":1.50} `} {
		if got := argsHash(json.RawMessage(raw)); got != want {
			t.Errorf("%s: %s want %s", raw, got, want)
		}
	}
	if argsHash(json.RawMessage(`{bad`)) != "" {
		t.Error("bad JSON hashed")
	}
}

func TestSummarize(t *testing.T) {
	got := summarize("reschedule", json.RawMessage(`{"slot":"Thu 13:00","booking_id":"INST-7741"}`),
		map[string]any{"status": "confirmed", "items": []any{1, 2}})
	if got != "reschedule(INST-7741, Thu 13:00) → items: 2 · status: confirmed" {
		t.Fatalf("summary: %q", got)
	}
	if s := summarize("x", nil, nil); s != "x()" {
		t.Fatalf("empty: %q", s)
	}
	if lowerFirst("Éclair") != "éclair" || truncate("abcdef", 4) != "abc…" {
		t.Fatal("helpers")
	}
}
