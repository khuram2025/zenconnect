package server

import (
	"testing"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/sandbox"
)

// Look-ups are cached for 60 s. Adding, changing or deleting a connection drops the company's cached
// look-ups, so the card and screen-pops never show a record from a system that is gone or switched off
// (seen on ZCC: a second phase3c run got the deleted sandbox's customer from the cache).
func TestConnectionChangesDropCachedLookups(t *testing.T) {
	e := setup(t)
	sandbox.Register(e.s.Engine.Registry())
	admin, agent := e.token("u-admin", tA, "tenant_admin"), e.token("u-ag", tA, "agent")
	create := func() string {
		s, m, raw := e.do("POST", base(tA)+"/connections", admin, map[string]any{"connector": "sandbox", "name": "Sandbox", "config": map[string]any{"seed": true}})
		if s != 201 {
			t.Fatalf("create: %d %s", s, raw)
		}
		return m["id"].(string)
	}
	lookup := func() (from []string, cached bool) {
		s, m, raw := e.do("GET", base(tA)+"/lookup?phone=%2B15550100", agent, nil)
		if s != 200 {
			t.Fatalf("lookup: %d %s", s, raw)
		}
		for _, x := range m["matches"].([]any) {
			from = append(from, x.(map[string]any)["connection_id"].(string))
		}
		return from, m["cached"] == true
	}
	first := create()
	if from, _ := lookup(); len(from) != 1 || from[0] != first {
		t.Fatalf("first look-up: %v", from)
	}
	if _, cached := lookup(); !cached {
		t.Fatal("second look-up not cached")
	}
	// Switched off: no record from it, at once.
	if s, _, raw := e.do("PATCH", base(tA)+"/connections/"+first, admin, map[string]any{"enabled": false}); s != 200 {
		t.Fatalf("disable: %d %s", s, raw)
	}
	if from, cached := lookup(); len(from) != 0 || cached {
		t.Fatalf("after switching off: %v cached=%v", from, cached)
	}
	// Deleted and replaced: the new connection answers, never the deleted one.
	if s, _, _ := e.do("DELETE", base(tA)+"/connections/"+first, admin, nil); s != 204 {
		t.Fatalf("delete: %d", s)
	}
	second := create()
	if from, _ := lookup(); len(from) != 1 || from[0] != second {
		t.Fatalf("after replacing: %v (deleted %s)", from, first)
	}
}
