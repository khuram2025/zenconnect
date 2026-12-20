package agents

import (
	"encoding/json"
	"testing"
)

const tid = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"

func doc(version int, tools string) []byte {
	return []byte(`{"tenant_id":"` + tid + `","agent_id":"huda","version":` + string(rune('0'+version)) + `,
	  "definition":{"name":"Huda","instructions":"x","languages":["en","ar"],"default_language":"en",
	  "greeting":{"en":"Hi","ar":"مرحبا"},"tools":` + tools + `,"handoff":{"queue":"support"},"voice":{"tts":"ignored"}}}`)
}

func TestApply(t *testing.T) {
	r := &Registry{}
	ok := r.Apply(tid+".huda", doc(1, `[{"name":"find_booking","description":"d","parameters":{"type":"object"},"executor":{}}]`))
	if !ok {
		t.Fatal("valid definition refused")
	}
	a, found := r.Get(tid, "huda")
	if !found || a.Version != 1 || a.Def.Tools[0].Executor.Type != "mock" || a.Text(a.Def.Greeting, "ar") != "مرحبا" {
		t.Fatalf("agent: %+v", a)
	}
	for name, tools := range map[string]string{
		"shell executor":  `[{"name":"run","description":"d","parameters":{"type":"object"},"executor":{"type":"shell"}}]`,
		"bad schema":      `[{"name":"run","description":"d","parameters":{"type":"string"},"executor":{}}]`,
		"duplicate tools": `[{"name":"run","description":"d","parameters":{"type":"object"}},{"name":"run","description":"d","parameters":{"type":"object"}}]`,
	} {
		if r.Apply(tid+".huda", doc(2, tools)) {
			t.Errorf("%s accepted", name)
		}
	}
	if a, _ := r.Get(tid, "huda"); a.Version != 1 {
		t.Fatalf("refused version replaced the agent")
	}
	if r.Apply("other.huda", doc(2, `[]`)) || r.Apply(tid+".other", doc(2, `[]`)) {
		t.Fatal("key mismatch accepted")
	}
	r.Apply(tid+".huda", nil)
	if _, found := r.Get(tid, "huda"); found {
		t.Fatal("archived agent still served")
	}
	var d Definition
	if err := json.Unmarshal([]byte(`{"name":"n","languages":["en"],"default_language":"ar"}`), &d); err != nil || Validate(d) == nil {
		t.Fatal("default language outside languages accepted")
	}
}
