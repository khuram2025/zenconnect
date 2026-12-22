package natsio

import "testing"

func TestDecodeCallsAlive(t *testing.T) {
	for _, bad := range []string{
		``, `x`, `[]`, `{}`, `{"ok":true}`, `{"ok":true,"alive":null}`, `{"ok":true,"alive":"c1"}`, `{"ok":true,"alive":[1]}`,
		`{"alive":[]}`, `{"ok":false,"alive":[]}`, `{"ok":false,"code":"internal","message":"no ESL"}`,
	} {
		if alive, ok := decodeCallsAlive([]byte(bad)); ok || alive != nil {
			t.Errorf("%q taken as an answer: %v", bad, alive)
		}
	}
	if alive, ok := decodeCallsAlive([]byte(`{"ok":true,"alive":[]}`)); !ok || len(alive) != 0 {
		t.Errorf("empty list = %v %v, want a clear answer", alive, ok)
	}
	if alive, ok := decodeCallsAlive([]byte(`{"ok":true,"alive":["c1","c2"]}`)); !ok || len(alive) != 2 || alive[1] != "c2" {
		t.Errorf("list = %v %v", alive, ok)
	}
}
