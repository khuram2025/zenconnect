package events

import (
	"encoding/json"
	"testing"
)

const tid = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"

func body(t *testing.T, typ, tenant string, data any) []byte {
	b, _ := json.Marshal(map[string]any{"specversion": "1.0", "id": UUIDv7(), "type": typ, "tenantid": tenant, "data": data})
	return b
}

func TestParseCallEvent(t *testing.T) {
	ev, ok := ParseCallEvent("zc."+tid+".call.bridged", body(t, "zc.call.bridged", tid, map[string]any{"call_id": "c1", "extension": "1001", "queue_id": "q"}))
	if !ok || ev.Name != "bridged" || ev.Data.Extension != "1001" || ev.TenantID != tid {
		t.Fatalf("%+v %v", ev, ok)
	}
	bad := [][2]string{
		{"zc." + tid + ".call.bridged", string(body(t, "zc.call.bridged", "11111111-2222-3333-4444-555555555555", map[string]any{"call_id": "c1"}))},
		{"zc." + tid + ".call.bridged", string(body(t, "zc.call.ended", tid, map[string]any{"call_id": "c1"}))},
		{"zc." + tid + ".call.bridged", string(body(t, "zc.call.bridged", tid, map[string]any{}))},
		{"zc.not-a-uuid.call.bridged", string(body(t, "zc.call.bridged", "not-a-uuid", map[string]any{"call_id": "c1"}))},
		{"zc." + tid + ".call.cmd.bridge", "{}"},
	}
	for i, b := range bad {
		if _, ok := ParseCallEvent(b[0], []byte(b[1])); ok {
			t.Fatalf("case %d accepted", i)
		}
	}
}

func TestParseConversationEvent(t *testing.T) {
	ev, ok := ParseConversationEvent("zc."+tid+".conversation.message_received", body(t, "zc.conversation.message_received", tid,
		map[string]any{"conversation_id": "cv1", "message_id": "m1", "channel": "email", "author": "customer", "text": "hi", "subject": "Bill"}))
	if !ok || ev.Name != "message_received" || ev.Data.Subject != "Bill" || ev.Data.Channel != "email" || ev.TenantID != tid {
		t.Fatalf("%+v %v", ev, ok)
	}
	bad := [][2]string{
		{"zc." + tid + ".conversation.ended", string(body(t, "zc.conversation.ended", tid, map[string]any{}))},
		{"zc." + tid + ".conversation.ended", string(body(t, "zc.call.ended", tid, map[string]any{"conversation_id": "cv1"}))},
		{"zc." + tid + ".call.ended", string(body(t, "zc.call.ended", tid, map[string]any{"conversation_id": "cv1"}))},
		{"zc." + tid + ".conversation.cmd.offer", "{}"},
	}
	for i, b := range bad {
		if _, ok := ParseConversationEvent(b[0], []byte(b[1])); ok {
			t.Fatalf("case %d accepted", i)
		}
	}
}

func TestEnvelope(t *testing.T) {
	e := Event{Name: "segment_transcribed", CallID: "c1", Data: map[string]any{"x": 1}}
	env, b, err := e.Envelope(tid)
	if err != nil || env.Type != "zc.insight.segment_transcribed" || env.DataSchema != "zc.insight.segment_transcribed/v1" ||
		env.Subject != "call/c1" || env.CorrelationID != "c1" || e.Subject(tid) != "zc."+tid+".insight.segment_transcribed" || len(b) == 0 {
		t.Fatalf("%+v", env)
	}
	if len(env.ID) != 36 || env.ID[14] != '7' {
		t.Fatalf("not a UUIDv7: %s", env.ID)
	}
}
