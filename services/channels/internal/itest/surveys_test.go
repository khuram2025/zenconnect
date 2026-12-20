package itest

import (
	"fmt"
	"strings"
	"testing"
)

// Satisfaction surveys (build plan P1-03): the question after a chat closes, a score reply that does not
// reopen the chat, STOP that is respected on the next conversation, and the voice agent's API for
// AI-handled calls.
func TestSurveys(t *testing.T) {
	e := newEnv(t)
	key, _ := widget(t, e, tA, map[string]any{"survey": map[string]any{"enabled": true}})
	a1 := e.token(tA, agent1, "agent")
	sup := e.token(tA, agent2, "supervisor")
	svc := e.token(tA, "service:voice-agent")
	surveys := func() []map[string]any {
		r := e.must(e.call("GET", "/api/v1/tenants/"+tA+"/surveys", sup, nil), 200).m(t)
		var out []map[string]any
		for _, it := range r["items"].([]any) {
			out = append(out, it.(map[string]any))
		}
		return out
	}
	surveyOf := func(conv string) map[string]any {
		for _, s := range surveys() {
			if s["conversation_id"] == conv {
				return s
			}
		}
		return nil
	}
	// A chat answered by agent 1 in queue support, then closed by the agent.
	chat := func(text string) (tok, conv string, attempt int) {
		tok, conv = visitorStart(t, e, key, text, nil)
		eventually(t, "enqueue", func() bool { return len(e.acd.enqueued(conv)) > 0 })
		return tok, conv, 1
	}
	answerAndClose := func(conv string, attempt int) {
		if rep := e.acd.offer(tA, conv, attempt, acdA1, agent1); rep["ok"] != true {
			t.Fatalf("offer: %v", rep)
		}
		base := "/api/v1/tenants/" + tA + "/conversations/" + conv
		e.must(e.call("POST", base+"/accept", a1, map[string]any{"attempt": attempt}), 200)
		e.must(e.call("POST", base+"/messages", a1, map[string]any{"text": "Done, your refund is on its way."}), 201)
		e.must(e.call("POST", base+"/close", a1, map[string]any{"disposition": "resolved"}), 200)
	}

	tok, conv, att := chat("Where is my refund?")
	stream, stop := e.stream("/public/v1/widgets/" + key + "/conversations/" + conv + "/stream?token=" + tok)
	defer stop()
	answerAndClose(conv, att)
	q := nextWhere(t, stream, "message", func(m map[string]any) bool {
		return strings.Contains(fmt.Sprint(m["message"].(map[string]any)["text"]), "number from 1")
	})
	if q["message"].(map[string]any)["author"] != "system" {
		t.Fatalf("survey question: %v", q)
	}
	sv := surveyOf(conv)
	if sv == nil || sv["status"] != "sent" || sv["handled_by"] != "agent" || sv["agent_id"] != acdA1 || sv["queue_name"] != "support" || sv["user_id"] != agent1 {
		t.Fatalf("survey row: %v", sv)
	}

	// "٤" (Arabic four) answers it: stored, thanked, and the chat stays closed (no new ACD contact).
	e.must(e.call("POST", "/public/v1/widgets/"+key+"/messages", tok, map[string]any{"conversation_id": conv, "text": "٤"}), 201)
	nextWhere(t, stream, "message", func(m map[string]any) bool {
		return m["message"].(map[string]any)["text"] == "Thank you for your feedback."
	})
	if sv := surveyOf(conv); sv["status"] != "answered" || fmt.Sprint(sv["score"]) != "4" || sv["answered_at"] == nil {
		t.Fatalf("answered: %v", sv)
	}
	c := e.must(e.call("GET", "/api/v1/tenants/"+tA+"/conversations/"+conv, sup, nil), 200).m(t)
	if c["status"] != "closed" || len(e.acd.enqueued(conv)) != 1 {
		t.Fatalf("a score reopened the chat: %v, %d enqueues", c["status"], len(e.acd.enqueued(conv)))
	}
	if len(e.acd.find("survey_answered", conv)) == 0 {
		eventually(t, "survey_answered event", func() bool { return len(e.acd.find("survey_answered", conv)) > 0 })
	}
	if ev := e.acd.find("survey_answered", conv)[0]; fmt.Sprint(ev["score"]) != "4" || ev["agent_id"] != acdA1 {
		t.Fatalf("event: %v", ev)
	}
	// A second score is an ordinary message now (the survey is answered): it reopens the chat.
	e.must(e.call("POST", "/public/v1/widgets/"+key+"/messages", tok, map[string]any{"conversation_id": conv, "text": "5"}), 201)
	eventually(t, "reopen after answered survey", func() bool { return len(e.acd.enqueued(conv)) == 2 })
	if sv := surveyOf(conv); fmt.Sprint(sv["score"]) != "4" {
		t.Fatalf("first answer must stand: %v", sv)
	}

	// Another customer: a sentence with a number is not an answer; STOP opts out on the next close.
	tok2, conv2, att2 := chat("My router is broken")
	answerAndClose(conv2, att2)
	eventually(t, "second survey", func() bool { s := surveyOf(conv2); return s != nil && s["status"] == "sent" })
	e.must(e.call("POST", "/public/v1/widgets/"+key+"/messages", tok2, map[string]any{"conversation_id": conv2, "text": "STOP"}), 201)
	if sv := surveyOf(conv2); sv["status"] != "declined" || sv["score"] != nil {
		t.Fatalf("stop: %v", sv)
	}
	// The same customer writes again: the chat reopens; closing it asks nothing (opted out).
	e.must(e.call("POST", "/public/v1/widgets/"+key+"/messages", tok2, map[string]any{"conversation_id": conv2, "text": "Router still broken, 5 lights blink"}), 201)
	eventually(t, "reopen", func() bool { return len(e.acd.enqueued(conv2)) == 2 })
	answerAndClose(conv2, 2)
	n := 0
	for _, s := range surveys() {
		if s["conversation_id"] == conv2 {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("opted-out customer surveyed again: %d", n)
	}

	// A chat nobody answered (closed by a supervisor while queued) is not surveyed.
	_, conv3, _ := chat("hello?")
	e.must(e.call("POST", "/api/v1/tenants/"+tA+"/conversations/"+conv3+"/close", sup, map[string]any{}), 200)
	if surveyOf(conv3) != nil {
		t.Fatal("unanswered chat surveyed")
	}

	// Voice agent: may it ask, record a score, replay keeps the first, opt-out sticks.
	vbase := "/api/v1/tenants/" + tA + "/surveys/voice"
	if r := e.must(e.call("GET", vbase+"/check?caller=%2B971501112233&call_id=call-1", svc, nil), 200).m(t); r["ask"] != true {
		t.Fatalf("check: %v", r)
	}
	e.must(e.call("GET", vbase+"/check?caller=%2B971501112233", a1, nil), 403)
	five, three := 5, 3
	r := e.must(e.call("POST", vbase, svc, map[string]any{"call_id": "call-1", "caller": "+971501112233", "ai_agent_id": "billing-assistant",
		"queue_name": "billing", "language": "en", "score": five}), 201).m(t)
	if r["handled_by"] != "ai_agent" || r["channel"] != "voice" || fmt.Sprint(r["score"]) != "5" || r["ai_agent_id"] != "billing-assistant" {
		t.Fatalf("voice survey: %v", r)
	}
	if r := e.must(e.call("POST", vbase, svc, map[string]any{"call_id": "call-1", "ai_agent_id": "billing-assistant", "score": three}), 200).m(t); fmt.Sprint(r["score"]) != "5" {
		t.Fatalf("replay: %v", r)
	}
	if r := e.must(e.call("GET", vbase+"/check?caller=%2B971501112233&call_id=call-1", svc, nil), 200).m(t); r["ask"] != false {
		t.Fatalf("same call asked twice: %v", r)
	}
	e.must(e.call("POST", vbase, svc, map[string]any{"call_id": "call-2", "ai_agent_id": "billing-assistant", "score": 7}), 422)
	e.must(e.call("POST", vbase, svc, map[string]any{"call_id": "call-2", "ai_agent_id": "billing-assistant", "score": five, "declined": true}), 422)
	e.must(e.call("POST", vbase, svc, map[string]any{"call_id": "call-2", "caller": "+971509998877", "ai_agent_id": "billing-assistant", "opt_out": true}), 201)
	if r := e.must(e.call("GET", vbase+"/check?caller=00971509998877&call_id=call-3", svc, nil), 200).m(t); r["ask"] != false {
		t.Fatalf("opted-out caller may be asked: %v", r)
	}
	e.must(e.call("POST", vbase, svc, map[string]any{"call_id": "call-3", "caller": "+971509998877", "ai_agent_id": "billing-assistant", "score": five}), 422)
	// Isolation: the other company sees none of it.
	other := e.must(e.call("GET", "/api/v1/tenants/"+tB+"/surveys", e.token(tB, agent2, "supervisor"), nil), 200).m(t)
	if len(other["items"].([]any)) != 0 {
		t.Fatalf("tenant B sees surveys: %v", other)
	}
	e.must(e.call("GET", "/api/v1/tenants/"+tA+"/surveys", a1, nil), 403)
}
