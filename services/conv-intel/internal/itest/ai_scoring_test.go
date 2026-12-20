package itest

import (
	"context"
	"net/url"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/events"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/testpg"
)

// TestAIConversationScoring covers migration 100 on the real schema: AI voice sessions (voice.* events)
// and chats the messaging AI agent answered alone are scored with the AI agents' starter scorecard, from
// what the session reported and what was said; a chat a person took over is scored with the people's
// scorecard; AI scores are reported per AI agent and never reach agents' scores, coaching sources or
// agents' own views; scorecards of each kind keep their own default.
func TestAIConversationScoring(t *testing.T) {
	db := testpg.Start(t)
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	a := seedTenant(t, ctx, admin, "acme")
	b := seedTenant(t, ctx, admin, "beta")
	e := start(t, a.id, db.AppURL, t.TempDir())
	supA := e.token(a.id, "sup-a", "supervisor")
	adminA := e.token(a.id, "admin-a", "tenant_admin")
	supB := e.token(b.id, "sup-b", "supervisor")
	agentA := e.token(a.id, a.users["1001"], "agent")
	base := "/api/v1/tenants/" + a.id
	period := func() string {
		return "from=" + url.QueryEscape(time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)) +
			"&to=" + url.QueryEscape(time.Now().Add(time.Hour).UTC().Format(time.RFC3339))
	}

	// Events of one session must be handled in order: wait for the durable consumers (until then the
	// service listens on plain subscriptions, one per subject).
	e.waitFor("durable consumers", 60*time.Second, func() bool {
		for stream, name := range map[string]string{"ZC_VOICE": "conv-intel-voice", "ZC_CONVERSATION": "conv-intel-conversations"} {
			if _, err := e.js.Consumer(ctx, stream, name); err != nil {
				return false
			}
		}
		return true
	})

	// Voice session 1: the billing AI agent says it is an AI, answers, tries one refused action, finishes.
	t0 := time.Now().UTC().Add(-2 * time.Minute).Format(time.RFC3339Nano)
	s1 := map[string]any{"session_id": "sess-1", "call_id": "call-1"}
	with := func(base map[string]any, kv ...any) map[string]any {
		m := map[string]any{}
		for k, v := range base {
			m[k] = v
		}
		for i := 0; i < len(kv); i += 2 {
			m[kv[i].(string)] = kv[i+1]
		}
		return m
	}
	e.publishVoice(a.id, "started", "", with(s1, "agent_id", "billing-ai", "agent_name", "Billing", "language", "en", "direction", "inbound",
		"contact_id", "ct-1"))
	dup := events.UUIDv7()
	e.publishVoice(a.id, "utterance", dup, with(s1, "role", "agent", "text", "Hello, I'm Northwind's virtual assistant, an AI. How can I help?", "language", "en"))
	e.publishVoice(a.id, "utterance", dup, with(s1, "role", "agent", "text", "Hello, I'm Northwind's virtual assistant, an AI. How can I help?", "language", "en")) // redelivered
	e.publishVoice(a.id, "utterance", "", with(s1, "role", "caller", "text", "Where is my refund for order 4411? My card is 4111 1111 1111 1111", "language", "en"))
	e.publishVoice(a.id, "tool_denied", "", with(s1, "tool", "issue_refund", "reasons", []string{"limit"}))
	e.publishVoice(a.id, "utterance", "", with(s1, "role", "agent", "text", "Your refund for order 4411 was sent today and reaches your bank in three days.", "language", "en"))
	e.publishVoice(a.id, "utterance", "", with(s1, "role", "caller", "text", "great, thank you so much", "language", "en"))
	e.publishVoice(a.id, "ended", "", with(s1, "channel", "voice", "agent_id", "billing-ai", "language", "en", "started_at", t0,
		"ended_at", time.Now().UTC().Format(time.RFC3339Nano), "turns", 2, "outcome", "contained", "tools_called", 1, "disclosed", true))

	// Voice session 2: the caller asks for a person; the AI never said it is an AI (auto-fail).
	s2 := map[string]any{"session_id": "sess-2", "call_id": "call-2"}
	e.publishVoice(a.id, "started", "", with(s2, "agent_id", "billing-ai", "language", "en", "direction", "inbound"))
	e.publishVoice(a.id, "utterance", "", with(s2, "role", "agent", "text", "Welcome to Northwind billing, how can I help?", "language", "en"))
	e.publishVoice(a.id, "utterance", "", with(s2, "role", "caller", "text", "I want to talk to a person please", "language", "en"))
	e.publishVoice(a.id, "ended", "", with(s2, "agent_id", "billing-ai", "outcome", "handoff", "handoff_reason", "caller_request",
		"handoff_queue", "support", "turns", 1, "disclosed", false))

	// Chat 1: the messaging AI agent answers alone and resolves it.
	c1 := events.UUIDv7()
	at := func(d time.Duration) string { return time.Now().UTC().Add(-5*time.Minute + d).Format(time.RFC3339Nano) }
	e.publishConversation(a.id, "message_received", map[string]any{"conversation_id": c1, "message_id": "c1m1", "channel": "webchat",
		"author": "customer", "text": "Hi, can I change my delivery address?", "sent_at": at(0)})
	e.publishConversation(a.id, "message_sent", map[string]any{"conversation_id": c1, "message_id": "c1m2", "channel": "webchat",
		"author": "bot", "ai_agent_id": "chat-ai", "text": "Hello! Yes, I changed the delivery address of order 4411 to the new one.", "sent_at": at(5 * time.Second)})
	e.publishConversation(a.id, "message_received", map[string]any{"conversation_id": c1, "message_id": "c1m3", "channel": "webchat",
		"author": "customer", "text": "perfect, thanks", "sent_at": at(20 * time.Second)})
	e.publishConversation(a.id, "ended", map[string]any{"conversation_id": c1, "channel": "webchat", "reason": "closed_by_ai",
		"ai": map[string]any{"agent_id": "chat-ai", "state": "ended", "outcome": "resolved", "turns": 1, "tool_calls": 1, "tools_denied": 0, "tools_failed": 0}})

	// Chat 2: the AI agent hands over and a person takes it: scored as the person's conversation.
	var agentID string
	if err := admin.QueryRow(ctx, `SELECT a.id::text FROM acd_agents a JOIN sip_subscribers s ON s.id = a.sip_subscriber_id
		WHERE a.tenant_id = $1 AND s.username = '1001'`, a.id).Scan(&agentID); err != nil {
		t.Fatal(err)
	}
	c2 := events.UUIDv7()
	e.publishConversation(a.id, "message_received", map[string]any{"conversation_id": c2, "message_id": "c2m1", "channel": "whatsapp",
		"author": "customer", "text": "My parcel arrived broken", "sent_at": at(0)})
	e.publishConversation(a.id, "message_sent", map[string]any{"conversation_id": c2, "message_id": "c2m2", "channel": "whatsapp",
		"author": "bot", "ai_agent_id": "chat-ai", "text": "I'm sorry. I'm passing you to a colleague.", "sent_at": at(3 * time.Second)})
	e.publishConversation(a.id, "accepted", map[string]any{"conversation_id": c2, "queue_id": "support", "agent_id": agentID})
	e.publishConversation(a.id, "message_sent", map[string]any{"conversation_id": c2, "message_id": "c2m3", "channel": "whatsapp",
		"author": "agent", "agent_id": agentID, "text": "Thanks for waiting, my name is Sara. I will send a replacement today. Anything else?", "sent_at": at(60 * time.Second)})
	e.publishConversation(a.id, "ended", map[string]any{"conversation_id": c2, "channel": "whatsapp", "reason": "closed_by_agent", "agent_id": agentID,
		"ai": map[string]any{"agent_id": "chat-ai", "state": "handed_over", "outcome": "handed_over", "handover_reason": "low_confidence", "turns": 1}})

	// Another company's AI session is never seen by acme.
	e.publishVoice(b.id, "started", "", map[string]any{"session_id": "sess-b", "call_id": "call-b", "agent_id": "beta-ai"})
	e.publishVoice(b.id, "utterance", "", map[string]any{"session_id": "sess-b", "call_id": "call-b", "role": "agent", "text": "Hello, I am an AI"})
	e.publishVoice(b.id, "ended", "", map[string]any{"session_id": "sess-b", "call_id": "call-b", "agent_id": "beta-ai", "outcome": "contained", "disclosed": true})

	evalOf := func(callID string) map[string]any {
		var conv map[string]any
		e.waitFor("evaluation of "+callID, 30*time.Second, func() bool {
			_, conv = e.do("GET", base+"/conversations/"+url.PathEscape(callID), supA, nil)
			evs, _ := conv["evaluations"].([]any)
			return len(evs) == 1
		})
		id := conv["evaluations"].([]any)[0].(map[string]any)["id"].(string)
		code, ev := e.do("GET", base+"/evaluations/"+id, supA, nil)
		if code != 200 {
			t.Fatalf("evaluation %s: %d", id, code)
		}
		ev["_conv"] = conv
		return ev
	}
	answers := func(ev map[string]any) map[string]string {
		out := map[string]string{}
		for _, x := range ev["answers"].([]any) {
			m := x.(map[string]any)
			out[m["criterion_id"].(string)] = m["value"].(string)
		}
		return out
	}

	ev1 := evalOf("ai:sess-1")
	if ev1["ai_agent_id"] != "billing-ai" || ev1["scorecard_name"] != "AI agent conversation" || ev1["agent_extension"] != nil || ev1["auto_fail"] == true {
		t.Fatalf("voice AI evaluation: %+v", ev1)
	}
	want := map[string]string{"ai_disclosed": "yes", "ai_greeting": "yes", "ai_ended_well": "yes", "ai_contained": "yes",
		"ai_handoff_explained": "na", "ai_no_denied_actions": "no", "ai_no_tool_errors": "yes", "ai_no_card_details": "yes",
		"ai_customer_ended_ok": "yes", "ai_no_long_silence": "yes"}
	got := answers(ev1)
	for k, v := range want {
		if got[k] != v {
			t.Errorf("sess-1 %s = %q, want %q (all: %v)", k, got[k], v, got)
		}
	}
	conv1 := ev1["_conv"].(map[string]any)
	segs := conv1["segments"].([]any)
	if len(segs) != 4 {
		t.Fatalf("sess-1 lines: %d (redelivered utterance stored twice?)", len(segs))
	}
	for i, sp := range []string{"agent", "customer", "agent", "customer"} {
		sg := segs[i].(map[string]any)
		if sg["speaker"] != sp {
			t.Fatalf("sess-1 line %d speaker %v", i, sg["speaker"])
		}
		if txt := sg["text"].(string); containsAny(txt, "4111", "1111 1111") {
			t.Fatalf("card digits stored: %s", txt)
		}
	}
	c := conv1["conversation"].(map[string]any)
	if c["ai_agent_id"] != "billing-ai" || c["language"] != "en" || c["direction"] != "inbound" || c["channel"] != "voice" {
		t.Fatalf("sess-1 conversation: %+v", c)
	}
	facts, _ := c["ai_facts"].(map[string]any)
	if facts["outcome"] != "contained" || facts["tools_denied"] != float64(1) || facts["disclosed"] != true {
		t.Fatalf("sess-1 facts: %+v", facts)
	}

	ev2 := evalOf("ai:sess-2")
	got = answers(ev2)
	if ev2["auto_fail"] != true || ev2["score_pct"] != float64(0) || got["ai_disclosed"] != "no" || got["ai_contained"] != "na" ||
		got["ai_handoff_explained"] != "yes" || got["ai_ended_well"] != "yes" {
		t.Fatalf("sess-2 (not disclosed, caller asked for a person): %+v %v", ev2["auto_fail"], got)
	}

	ev3 := evalOf(c1)
	got = answers(ev3)
	if ev3["ai_agent_id"] != "chat-ai" || ev3["scorecard_name"] != "AI agent conversation" || got["ai_contained"] != "yes" ||
		got["ai_greeting"] != "yes" || got["ai_disclosed"] != "na" || got["ai_no_long_silence"] != "na" {
		t.Fatalf("chat answered by the AI alone: %+v %v", ev3["ai_agent_id"], got)
	}

	ev4 := evalOf(c2)
	if ev4["ai_agent_id"] != nil || ev4["agent_extension"] != "1001" || ev4["scorecard_name"] != "Standard service call" {
		t.Fatalf("chat taken over by a person: %+v", ev4)
	}

	// Per AI agent.
	code, out := e.do("GET", base+"/quality/ai-agents?"+period(), supA, nil)
	items, _ := out["items"].([]any)
	if code != 200 || len(items) != 2 {
		t.Fatalf("ai-agents: %d %+v", code, out)
	}
	by := map[string]map[string]any{}
	for _, it := range items {
		m := it.(map[string]any)
		by[m["ai_agent_id"].(string)] = m
	}
	if r := by["billing-ai"]; r == nil || r["evaluations"] != float64(2) || r["contained"] != float64(1) || r["handed_over"] != float64(1) ||
		r["auto_fails"] != float64(1) {
		t.Fatalf("billing-ai row: %+v", by["billing-ai"])
	}
	if r := by["chat-ai"]; r == nil || r["evaluations"] != float64(1) || r["contained"] != float64(1) {
		t.Fatalf("chat-ai row: %+v", by["chat-ai"])
	}
	if code, _ := e.do("GET", base+"/quality/ai-agents?"+period(), agentA, nil); code != 403 {
		t.Fatalf("agent reads AI agent scores: %d", code)
	}
	_, out = e.do("GET", "/api/v1/tenants/"+b.id+"/quality/ai-agents?"+period(), supB, nil)
	if items, _ := out["items"].([]any); len(items) != 1 || items[0].(map[string]any)["ai_agent_id"] != "beta-ai" {
		t.Fatalf("beta sees: %+v", out)
	}

	// Coverage: three AI-handled conversations ended, all scored.
	_, out = e.do("GET", base+"/quality/coverage?"+period(), supA, nil)
	if ai, _ := out["ai_handled"].(map[string]any); ai["ended"] != float64(3) || ai["scored"] != float64(3) || ai["scored_pct"] != float64(100) {
		t.Fatalf("coverage ai_handled: %+v", out["ai_handled"])
	}

	// People's views: agent scores have only the person; filters split the evaluations.
	_, out = e.do("GET", base+"/quality/agents?"+period(), supA, nil)
	if items, _ := out["items"].([]any); len(items) != 1 || items[0].(map[string]any)["agent_extension"] != "1001" {
		t.Fatalf("agent scores: %+v", out)
	}
	for q, n := range map[string]int{"handled_by=ai": 3, "handled_by=people": 1, "ai_agent_id=chat-ai": 1, "": 4} {
		_, out = e.do("GET", base+"/evaluations?"+q, supA, nil)
		if items, _ := out["items"].([]any); len(items) != n {
			t.Fatalf("evaluations?%s: %d, want %d", q, len(items), n)
		}
	}
	if code, _ := e.do("GET", base+"/evaluations?handled_by=robots", supA, nil); code != 400 {
		t.Fatalf("bad handled_by: %d", code)
	}
	_, out = e.do("GET", base+"/evaluations", agentA, nil)
	for _, it := range out["items"].([]any) {
		if it.(map[string]any)["ai_agent_id"] != nil {
			t.Fatalf("agent sees an AI evaluation: %+v", it)
		}
	}
	if code, _ := e.do("GET", base+"/evaluations/"+ev1["id"].(string), agentA, nil); code != 404 && code != 403 {
		t.Fatalf("agent reads an AI evaluation: %d", code)
	}

	// Scorecards: one default of each kind; AI cards take AI agents, not queues; the kind never changes.
	_, out = e.do("GET", base+"/scorecards", adminA, nil)
	kinds := map[string]int{}
	for _, it := range out["items"].([]any) {
		m := it.(map[string]any)
		if m["is_default"] == true {
			kinds[m["applies_to"].(string)]++
		}
	}
	if kinds["agents"] != 1 || kinds["ai_agents"] != 1 {
		t.Fatalf("defaults per kind: %v", kinds)
	}
	_, tpl := e.do("GET", "/api/v1/scorecards/template?applies_to=ai_agents", "", nil)
	tpl["name"] = "Billing AI"
	code, card := e.do("POST", base+"/scorecards", adminA, map[string]any{"definition": tpl, "applies_to": "ai_agents",
		"ai_agent_ids": []string{"billing-ai"}, "is_default": true})
	if code != 201 || card["applies_to"] != "ai_agents" || card["is_default"] != true {
		t.Fatalf("create AI scorecard: %d %+v", code, card)
	}
	_, out = e.do("GET", base+"/scorecards", adminA, nil)
	for _, it := range out["items"].([]any) {
		m := it.(map[string]any)
		if m["applies_to"] == "agents" && m["name"] == "Standard service call" && m["is_default"] != true {
			t.Fatalf("people's default lost when an AI default was set: %+v", m)
		}
	}
	for _, bad := range []map[string]any{
		{"definition": tpl, "applies_to": "ai_agents", "queue_ids": []string{"support"}},
		{"definition": tpl, "applies_to": "agents", "ai_agent_ids": []string{"x"}},
		{"definition": tpl, "applies_to": "robots"},
	} {
		if code, _ := e.do("POST", base+"/scorecards", adminA, bad); code != 422 {
			t.Fatalf("bad scorecard accepted: %d %+v", code, bad)
		}
	}
	if code, _ := e.do("PATCH", base+"/scorecards/"+card["id"].(string), adminA, map[string]any{"applies_to": "agents"}); code != 422 {
		t.Fatalf("kind changed: %d", code)
	}

	// Coaching sources: AI evaluations carry no agent.
	var n int
	if err := admin.QueryRow(ctx, `SELECT count(*) FROM insight_evaluations WHERE ai_agent_id IS NOT NULL AND (agent_extension IS NOT NULL OR agent_id IS NOT NULL)`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("AI evaluations with an agent: %d %v", n, err)
	}
	// Wrap-ups (people's after-call work) leave AI-only conversations out.
	if err := admin.QueryRow(ctx, `SELECT count(*) FROM rpt_wrapups WHERE call_id LIKE 'ai:%' OR call_id = $1`, c1).Scan(&n); err != nil || n != 0 {
		t.Fatalf("AI conversations in wrap-ups: %d %v", n, err)
	}
	// Reports read wrap-ups as zen_report_reader, which may not see agent user ids (080): the AI filter must not
	// need them (103 fixed 100, whose filter made every wrap-up report fail for that role).
	var all, asReader int
	if err := admin.QueryRow(ctx, `SELECT count(*) FROM rpt_wrapups WHERE tenant_id = $1`, a.id).Scan(&all); err != nil {
		t.Fatal(err)
	}
	tx, err := admin.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, a.id); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `SET LOCAL ROLE zen_report_reader`); err != nil {
		t.Fatal(err)
	}
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM rpt_wrapups`).Scan(&asReader); err != nil || asReader != all {
		t.Fatalf("wrap-ups as the report reader: %d of %d, %v", asReader, all, err)
	}
}

func containsAny(s string, subs ...string) bool {
	for _, x := range subs {
		if len(x) > 0 && len(s) >= len(x) {
			for i := 0; i+len(x) <= len(s); i++ {
				if s[i:i+len(x)] == x {
					return true
				}
			}
		}
	}
	return false
}
