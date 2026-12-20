package itest

// The digital AI agent and the Inbox (P4-03, P4-04, P4-05, P4-07; ADR 0030), end to end: a registry agent
// published on the ADR 0026 bucket answers web chat with tools, asks the customer before a write, records
// every source and action with an audit row, pauses within a second when a person types, can be taken over
// and released, drafts email replies for a person's approval, and the inbox lists it all with one chip rule.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/nats-io/nats.go/jetstream"

	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/email"
	"github.com/khuram2025/zenconnect/services/channels/internal/agents"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

func TestAIAgent(t *testing.T) {
	e := newEnv(t)
	e.svc.AIPause = 700 * time.Millisecond
	publishAgent(t, e, tA, "huda", 3, aiAgentDef())
	eventually(t, "registry has the agent", func() bool { _, ok := e.reg.Get(tA, "huda"); return ok })
	run := func(name string, fn func(*testing.T, *env)) {
		t.Run(name, func(st *testing.T) {
			e.t = st
			e.acd.setT(st)
			defer func() { e.t = t; e.acd.setT(t) }()
			fn(st, e)
		})
	}
	run("chat agent reads, confirms, acts and resolves", aiChatResolves)
	run("a person typing stops the AI within a second", aiPauseAndTakeOver)
	run("email replies wait for a person unless the mailbox allows", aiEmailDrafts)
	run("inbox list, chips, stats and live stream", aiInbox)
	run("registry archive and refused definitions", aiRegistryArchive)
}

func aiAgentDef() map[string]any {
	return map[string]any{
		"name": "Huda", "instructions": "Help customers move installation bookings.",
		"languages": []string{"en", "ar"}, "default_language": "en",
		"greeting": map[string]string{"en": "Hi, I am Huda, the virtual assistant.", "ar": "مرحبا، أنا هدى، المساعدة الافتراضية."},
		"tools": []map[string]any{
			{"name": "find_booking", "description": "Find the customer's installation booking.",
				"parameters": map[string]any{"type": "object", "properties": map[string]any{"customer": map[string]any{"type": "string"}}},
				"executor":   map[string]any{"type": "mock", "result": map[string]any{"booking_id": "INST-7741", "slot": "Wed 10:00"}}},
			{"name": "reschedule", "description": "Move a booking to a new slot.",
				"parameters":     map[string]any{"type": "object", "properties": map[string]any{"booking_id": map[string]any{"type": "string"}, "slot": map[string]any{"type": "string"}}},
				"executor":       map[string]any{"type": "integration", "tool": "create_booking"},
				"confirm_prompt": map[string]string{"en": "Move {booking_id} to {slot}?"}},
		},
		"handoff": map[string]any{"queue": "support", "topics": []string{"legal"}},
	}
}

func publishAgent(t *testing.T, e *env, tid, aid string, version int, def map[string]any) {
	t.Helper()
	kv, err := e.bus.JetStream().KeyValue(e.ctx, agents.Bucket)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(map[string]any{"tenant_id": tid, "agent_id": aid, "version": version,
		"published_at": time.Now().UTC().Format(time.RFC3339), "definition": def})
	if _, err := kv.Put(e.ctx, tid+"."+aid, b); err != nil {
		t.Fatal(err)
	}
}

// lastUser is the newest user message in a chat request ("" when the last message is a tool result).
func lastMsg(req map[string]any) (role, content string) {
	msgs, _ := req["messages"].([]any)
	if len(msgs) == 0 {
		return "", ""
	}
	m := msgs[len(msgs)-1].(map[string]any)
	role, _ = m["role"].(string)
	content, _ = m["content"].(string)
	if role == "tool" {
		content = fmt.Sprint(m["name"]) + ":" + content
	}
	return role, content
}

// bookingAI plays the model and the gateway's binding check for the booking story.
func bookingAI(n int, req map[string]any) (int, string) {
	if strings.HasSuffix(fmt.Sprint(req["_path"]), "/ai/tool_authorizations") {
		ctx, _ := req["context"].(map[string]any)
		tc, _ := req["tool_call"].(map[string]any)
		if tc["name"] == "reschedule" && ctx["caller_confirmed"] != true {
			return 200, `{"policy":{"decision":"needs_confirmation","reasons":["write needs the customer's yes"]}}`
		}
		return 200, `{"policy":{"decision":"allow","reasons":[]},"grant":"grant-token","grant_id":"g-` + fmt.Sprint(tc["name"]) + `"}`
	}
	role, last := lastMsg(req)
	switch {
	case role == "user" && strings.Contains(last, "Thursday"):
		return 200, `{"output_text":"","tool_calls":[{"id":"c1","name":"find_booking","arguments":{"customer":"me"},"policy":{"decision":"allow"}}],"stop_reason":"tool_use"}`
	case role == "tool" && strings.HasPrefix(last, "find_booking:"):
		return 200, `{"output_text":"","tool_calls":[{"id":"c2","name":"reschedule","arguments":{"slot":"Thu 13:00","booking_id":"INST-7741"},"policy":{"decision":"needs_confirmation","arguments":{"booking_id":"INST-7741","slot":"Thu 13:00"}}}],"stop_reason":"tool_use"}`
	case role == "tool" && strings.HasPrefix(last, "reschedule:"):
		return 200, `{"output_text":"Done. Your installation INST-7741 is now Thursday at 13:00.","stop_reason":"end_turn"}`
	case role == "user" && strings.Contains(strings.ToLower(last), "thanks"):
		return 200, `{"output_text":"You are welcome, goodbye!","tool_calls":[{"id":"c3","name":"end_conversation","arguments":{"outcome":"resolved","summary":"Moved INST-7741 to Thursday 13:00."},"policy":{"decision":"allow"}}],"stop_reason":"tool_use"}`
	case role == "user" && strings.Contains(last, "مرحبا"):
		return 200, `{"output_text":"أهلاً! كيف أساعدك؟","stop_reason":"end_turn"}`
	}
	return 200, `{"output_text":"How can I help?","stop_reason":"end_turn"}`
}

func (e *env) setAI(fn func(int, map[string]any) (int, string)) {
	e.ai.mu.Lock()
	e.ai.answer = fn
	e.ai.mu.Unlock()
}

func botTexts(e *env, conv string) []string {
	var out []string
	for _, m := range e.acd.find("message_sent", conv) {
		if m["author"] == "bot" {
			out = append(out, fmt.Sprint(m["text"]))
		}
	}
	return out
}

func hasText(list []string, sub string) bool {
	for _, s := range list {
		if strings.Contains(s, sub) {
			return true
		}
	}
	return false
}

type panelStep struct {
	ID       string `json:"id"`
	Kind     string `json:"kind"`
	Tool     string `json:"tool"`
	System   string `json:"system"`
	Status   string `json:"status"`
	Summary  string `json:"summary"`
	GrantID  string `json:"grant_id"`
	RunID    string `json:"run_id"`
	AuditID  int64  `json:"audit_id"`
	ArgsHash string `json:"args_sha256"`
}

type panel struct {
	ResolvedBy string                 `json:"resolved_by"`
	Session    map[string]any         `json:"session"`
	Steps      []panelStep            `json:"steps"`
	Drafts     []map[string]any       `json:"drafts"`
	Chip       map[string]any         `json:"chip"`
	Extra      map[string]interface{} `json:"-"`
}

func (e *env) panel(t *testing.T, tid, conv, tok string) panel {
	t.Helper()
	var p panel
	e.must(e.call("GET", "/api/v1/tenants/"+tid+"/conversations/"+conv+"/ai", tok, nil), 200).json(t, &p)
	return p
}

func stepOf(p panel, tool, status string) (panelStep, bool) {
	for _, s := range p.Steps {
		if s.Tool == tool && (status == "" || s.Status == status) {
			return s, true
		}
	}
	return panelStep{}, false
}

// auditRow reads an audit row as the database owner.
func (e *env) auditRow(t *testing.T, id int64) (action, target string, detail map[string]any) {
	t.Helper()
	c, err := pgxConnect(e, e.db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(e.ctx)
	var raw []byte
	if err := c.QueryRow(e.ctx, `SELECT action, target, detail FROM audit_log WHERE id = $1`, id).Scan(&action, &target, &raw); err != nil {
		t.Fatalf("audit row %d: %v", id, err)
	}
	_ = json.Unmarshal(raw, &detail)
	return
}

func aiChatResolves(t *testing.T, e *env) {
	e.setAI(bookingAI)
	key, _ := widget(t, e, tA, map[string]any{"bot": map[string]any{"enabled": true, "agent_id": "huda"}})
	tok, conv := visitorStart(t, e, key, "Hi, can I move my installation to Thursday?", nil)
	sup := e.token(tA, agent1, "supervisor")

	// The agent reads (find_booking), then asks before the write.
	eventually(t, "confirmation question", func() bool { return hasText(botTexts(e, conv), "Move INST-7741 to Thu 13:00? Reply YES") })
	if got := botTexts(e, conv); !hasText(got, "Hi, I am Huda") {
		t.Fatalf("registry greeting missing: %v", got)
	}
	p := e.panel(t, tA, conv, sup)
	if s, ok := stepOf(p, "find_booking", "done"); !ok || s.Kind != "source" || s.System != "test_data" || s.AuditID == 0 {
		t.Fatalf("find_booking step: %+v", p.Steps)
	}
	if s, ok := stepOf(p, "reschedule", "needs_confirmation"); !ok || s.Kind != "action" || s.ArgsHash == "" {
		t.Fatalf("pending write: %+v", p.Steps)
	}
	if len(e.integ.calls()) != 0 {
		t.Fatalf("write ran before the customer said yes")
	}
	// The model request named the registry agent and its language.
	e.ai.mu.Lock()
	first := e.ai.requests[0]
	e.ai.mu.Unlock()
	if c, _ := first["context"].(map[string]any); c["agent_id"] != "huda" || first["route"] != "default" ||
		!strings.Contains(fmt.Sprint(first["system"]), "Always answer in English") || fmt.Sprint(first["deny_topics"]) != "[legal]" {
		t.Fatalf("chat request: %v", first)
	}

	// YES runs the write with the customer's confirmation, through integrations with the grant.
	e.must(e.call("POST", "/public/v1/widgets/"+key+"/messages", tok, map[string]any{"conversation_id": conv, "text": "yes please"}), 201)
	eventually(t, "write done", func() bool { return hasText(botTexts(e, conv), "now Thursday at 13:00") })
	calls := e.integ.calls()
	if len(calls) != 1 || calls[0]["grant"] != "grant-token" || calls[0]["conversation_id"] != conv ||
		!strings.HasSuffix(fmt.Sprint(calls[0]["_path"]), "/integrations/tools/create_booking/invoke") || calls[0]["_auth"] != "Bearer svc-integrations" {
		t.Fatalf("integrations invoke: %v", calls)
	}
	p = e.panel(t, tA, conv, sup)
	done, ok := stepOf(p, "reschedule", "done")
	if !ok || done.RunID != "run-1" || done.GrantID == "" || done.System != "records" || !strings.Contains(done.Summary, "INST-7741") {
		t.Fatalf("write step: %+v", p.Steps)
	}
	if _, ok := stepOf(p, "reschedule", "confirmed"); !ok {
		t.Fatalf("pending step not marked confirmed: %+v", p.Steps)
	}
	// Every step shown is backed by an audit row of this conversation.
	for _, s := range p.Steps {
		action, target, detail := e.auditRow(t, s.AuditID)
		if !strings.HasPrefix(action, "ai.chat.") || target != "conversation/"+conv || detail["step_id"] != s.ID {
			t.Fatalf("audit for step %s: %s %s %v", s.Tool, action, target, detail)
		}
	}
	// AI messages say which agent wrote them.
	msgs := e.must(e.call("GET", "/api/v1/tenants/"+tA+"/conversations/"+conv+"/messages", sup, nil), 200).m(t)["items"].([]any)
	aiMarked := false
	for _, m := range msgs {
		mm := m.(map[string]any)
		if c, _ := mm["content"].(map[string]any); c != nil && mm["author"] == "bot" {
			if ai, _ := c["ai"].(map[string]any); ai["agent_id"] == "huda" && ai["agent_name"] == "Huda" {
				aiMarked = true
			}
		}
	}
	if !aiMarked {
		t.Fatalf("no AI marker on bot messages: %v", msgs)
	}

	// "thanks" -> the agent ends the conversation as resolved: resolved by AI.
	e.must(e.call("POST", "/public/v1/widgets/"+key+"/messages", tok, map[string]any{"conversation_id": conv, "text": "Great, thanks!"}), 201)
	eventually(t, "closed by the AI", func() bool { return len(e.acd.find("ended", conv)) == 1 })
	ended := e.acd.find("ended", conv)[0]
	if ended["reason"] != model.ClosedBot || ended["resolved_by"] != "ai" {
		t.Fatalf("ended: %v", ended)
	}
	// For conversation scoring (conv-intel, migration 100): the AI session's summary on ended, counts only,
	// and the AI agent on its messages.
	if ai, _ := ended["ai"].(map[string]any); ai["agent_id"] != "huda" || ai["outcome"] != "resolved" || ai["tools_denied"] != float64(0) ||
		ai["tool_calls"] == nil || ai["arguments"] != nil {
		t.Fatalf("ended ai summary: %v", ended["ai"])
	}
	aiSent := 0
	for _, m := range e.acd.find("message_sent", conv) {
		if m["author"] == "bot" && m["ai_agent_id"] == "huda" {
			aiSent++
		}
	}
	if aiSent == 0 {
		t.Fatalf("message_sent events carry no ai_agent_id")
	}
	c := e.must(e.call("GET", "/api/v1/tenants/"+tA+"/conversations/"+conv, sup, nil), 200).m(t)
	if c["resolved_by"] != "ai" {
		t.Fatalf("resolved_by: %v", c["resolved_by"])
	}
	p = e.panel(t, tA, conv, sup)
	if p.Session["outcome"] != "resolved" || p.Session["state"] != "ended" || p.Chip["kind"] != "ai_resolved" || p.ResolvedBy != "ai" {
		t.Fatalf("panel after close: %+v", p)
	}
	if len(e.acd.enqueued(conv)) != 0 {
		t.Fatalf("a resolved conversation was queued")
	}

	// Arabic in, Arabic out.
	_, conv2 := visitorStart(t, e, key, "مرحبا", nil)
	eventually(t, "arabic answer", func() bool { return hasText(botTexts(e, conv2), "كيف أساعدك") })
	if got := botTexts(e, conv2); !hasText(got, "أنا هدى") {
		t.Fatalf("arabic greeting: %v", got)
	}
	e.ai.mu.Lock()
	last := e.ai.requests[len(e.ai.requests)-1]
	e.ai.mu.Unlock()
	if !strings.Contains(fmt.Sprint(last["system"]), "Always answer in Arabic") {
		t.Fatalf("arabic system prompt: %v", last["system"])
	}
	// An agent who is not serving the conversation cannot see the panel.
	e.must(e.call("GET", "/api/v1/tenants/"+tA+"/conversations/"+conv2+"/ai", e.token(tA, agent2, "agent"), nil), 404)
	// Another company cannot either.
	e.must(e.call("GET", "/api/v1/tenants/"+tB+"/conversations/"+conv2+"/ai", e.token(tB, agent1, "supervisor"), nil), 404)
}

func aiPauseAndTakeOver(t *testing.T, e *env) {
	slow := make(chan struct{})
	e.setAI(func(n int, req map[string]any) (int, string) {
		if strings.HasSuffix(fmt.Sprint(req["_path"]), "/ai/chat") {
			if _, last := lastMsg(req); strings.Contains(last, "slow") {
				select {
				case <-slow:
				case <-time.After(3 * time.Second):
				}
				return 200, `{"output_text":"This reply comes too late.","stop_reason":"end_turn"}`
			}
		}
		return bookingAI(n, req)
	})
	key, _ := widget(t, e, tA, map[string]any{"bot": map[string]any{"enabled": true, "agent_id": "huda"}})
	tok, conv := visitorStart(t, e, key, "hello", nil)
	eventually(t, "first answer", func() bool { return hasText(botTexts(e, conv), "How can I help?") })
	sup := e.token(tA, agent1, "supervisor")
	base := "/api/v1/tenants/" + tA + "/conversations/" + conv

	// The customer asks something slow; a supervisor starts typing while the model is busy.
	e.must(e.call("POST", "/public/v1/widgets/"+key+"/messages", tok, map[string]any{"conversation_id": conv, "text": "a slow question"}), 201)
	eventually(t, "turn in flight", func() bool {
		e.ai.mu.Lock()
		defer e.ai.mu.Unlock()
		_, last := lastMsg(e.ai.requests[len(e.ai.requests)-1])
		return strings.Contains(last, "slow")
	})
	t0 := time.Now()
	e.must(e.call("POST", base+"/typing", sup, nil), 204)
	var p panel
	eventually(t, "turn stopped", func() bool {
		p = e.panel(t, tA, conv, sup)
		_, ok := stepOf(p, "reply_withheld", "discarded")
		return ok
	})
	if d := time.Since(t0); d > time.Second {
		t.Fatalf("AI stopped after %s, want within 1 s", d)
	}
	if p.Session["state"] != model.AIPaused || p.Chip["kind"] != "ai_paused" {
		t.Fatalf("paused session: %+v", p)
	}
	if _, ok := stepOf(p, "pause", "done"); !ok {
		t.Fatalf("pause step: %+v", p.Steps)
	}
	close(slow)
	time.Sleep(200 * time.Millisecond)
	if hasText(botTexts(e, conv), "too late") {
		t.Fatalf("the stopped turn's reply was sent")
	}

	// Nobody wrote: after the pause the AI answers the waiting customer message.
	time.Sleep(800 * time.Millisecond)
	e.setAI(bookingAI)
	e.svc.TimersOnce(e.ctx)
	eventually(t, "resumed answer", func() bool { return len(botTexts(e, conv)) >= 3 })
	p = e.panel(t, tA, conv, sup)
	if p.Session["state"] != model.AIActive {
		t.Fatalf("not resumed: %v", p.Session)
	}

	// Agents cannot take over; supervisors can.
	e.must(e.call("POST", base+"/takeover", e.token(tA, agent2, "agent"), nil), 403)
	c := e.must(e.call("POST", base+"/takeover", sup, nil), 200).m(t)
	if c["status"] != model.StatusAssigned || c["user_id"] != agent1 {
		t.Fatalf("take over: %v", c)
	}
	p = e.panel(t, tA, conv, sup)
	if p.Session["state"] != model.AITakenOver || p.Session["taken_over_by"] != agent1 {
		t.Fatalf("taken over: %v", p.Session)
	}
	e.must(e.call("POST", base+"/takeover", sup, nil), 409)
	e.must(e.call("POST", base+"/messages", sup, map[string]any{"text": "Hi, Omar here."}), 201)

	// Release to the AI: it answers the customer's next message again.
	c = e.must(e.call("POST", base+"/release", sup, nil), 200).m(t)
	if c["status"] != model.StatusBot {
		t.Fatalf("release: %v", c)
	}
	e.must(e.call("POST", "/public/v1/widgets/"+key+"/messages", tok, map[string]any{"conversation_id": conv, "text": "one more question"}), 201)
	n := len(botTexts(e, conv))
	eventually(t, "AI answers after release", func() bool { return len(botTexts(e, conv)) > n })

	// A person writing into an AI conversation takes it over by writing (supervisor).
	e.must(e.call("POST", base+"/messages", sup, map[string]any{"text": "Let me check that for you."}), 201)
	c = e.must(e.call("GET", base, sup, nil), 200).m(t)
	if c["status"] != model.StatusAssigned {
		t.Fatalf("writing did not take over: %v", c["status"])
	}
	// A person wrote, so the conversation is resolved by a person.
	e.must(e.call("POST", base+"/close", sup, map[string]any{}), 200)
	eventually(t, "ended", func() bool { return len(e.acd.find("ended", conv)) == 1 })
	if r := e.acd.find("ended", conv)[0]["resolved_by"]; r != "agent" {
		t.Fatalf("resolved_by after a person wrote: %v", r)
	}
}

func aiEmailDrafts(t *testing.T, e *env) {
	e.setAI(func(n int, req map[string]any) (int, string) {
		return 200, `{"output_text":"Dear customer, we corrected invoice INV-20418.","stop_reason":"end_turn"}`
	})
	host, port, _ := strings.Cut(e.imap, ":")
	shost, sport, _ := strings.Cut(e.smtp.addr, ":")
	mailbox := func(addr string, autoSend bool) (string, func()) {
		a := e.createAccount(tA, map[string]any{"kind": "email", "name": "AI mailbox " + addr, "config": map[string]any{
			"address": addr, "imap_host": host, "imap_port": atoi(port), "imap_tls": "none",
			"imap_username": "username", "smtp_host": shost, "smtp_port": atoi(sport), "smtp_tls": "none", "queue_name": "email_support",
			"bot": map[string]any{"enabled": true, "agent_id": "huda", "email_auto_send": autoSend},
		}, "secrets": map[string]any{"imap_password": "password", "smtp_password": "smtp-secret"}})
		return a["id"].(string), func() {
			var acct model.Account
			if err := e.svc.Store.InTenant(e.ctx, tA, func(tx *store.Tx) error {
				var err error
				acct, err = tx.Account(e.ctx, a["id"].(string))
				return err
			}); err != nil {
				t.Fatal(err)
			}
			if err := (&email.Poller{Svc: e.svc, Log: e.svc.Log}).PollOnce(e.ctx, acct); err != nil {
				t.Fatal(err)
			}
		}
	}
	_, poll := mailbox("billing@acme.example", false)
	sentBefore := len(e.smtp.all())
	e.appendMail("From: James Carter <james@customer.example>\nTo: billing@acme.example\nSubject: Invoice INV-20418 address\n" +
		"Message-ID: <ai-1@customer.example>\nContent-Type: text/plain; charset=utf-8\n\nThe invoice shows the wrong address.\n")
	poll()
	var conv string
	eventually(t, "email conversation", func() bool {
		for _, m := range e.acd.find("message_received", "") {
			if m["channel"] == "email" && strings.Contains(fmt.Sprint(m["text"]), "wrong address") {
				conv = m["conversation_id"].(string)
			}
		}
		return conv != ""
	})
	eventually(t, "draft hands to a person", func() bool { return len(e.acd.enqueued(conv)) == 1 })
	sup := e.token(tA, agent1, "supervisor")
	p := e.panel(t, tA, conv, sup)
	if len(p.Drafts) != 1 || p.Drafts[0]["status"] != "ready" || p.Chip["kind"] != "draft_ready" ||
		!strings.HasPrefix(fmt.Sprint(p.Drafts[0]["subject"]), "Re: Invoice INV-20418") {
		t.Fatalf("draft: %+v", p)
	}
	time.Sleep(200 * time.Millisecond)
	if len(e.smtp.all()) != sentBefore || len(botTexts(e, conv)) != 0 {
		t.Fatalf("an AI email left without approval")
	}
	did := p.Drafts[0]["id"].(string)
	base := "/api/v1/tenants/" + tA + "/conversations/" + conv
	// An agent who does not hold the conversation cannot approve it.
	e.must(e.call("POST", base+"/drafts/"+did+"/approve", e.token(tA, agent2, "agent"), map[string]any{}), 403)
	e.acd.offer(tA, conv, 1, acdA2, agent2, "auto_accept", true)
	a2 := e.token(tA, agent2, "agent")
	edited := "Dear James, we corrected the address on INV-20418."
	r := e.must(e.call("POST", base+"/drafts/"+did+"/approve", a2, map[string]any{"text": edited}), 200).m(t)
	if d := r["draft"].(map[string]any); d["status"] != "sent" || d["edited"] != true || d["decided_by"] != agent2 {
		t.Fatalf("approved draft: %v", r)
	}
	eventually(t, "smtp", func() bool { return len(e.smtp.all()) == sentBefore+1 })
	if raw := string(e.smtp.all()[sentBefore].Data); !strings.Contains(raw, edited) || !strings.Contains(raw, "In-Reply-To: <ai-1@customer.example>") {
		t.Fatalf("sent mail:\n%s", raw)
	}
	e.must(e.call("POST", base+"/drafts/"+did+"/approve", a2, map[string]any{}), 409)
	e.must(e.call("POST", base+"/drafts/"+did+"/discard", a2, nil), 409)
	e.must(e.call("POST", base+"/drafts/not-a-uuid/discard", a2, nil), 404)
	// The approval is in the audit log.
	var n int
	c, err := pgxConnect(e, e.db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(e.ctx)
	if err := c.QueryRow(e.ctx, `SELECT count(*) FROM audit_log WHERE action = 'ai.chat.draft_sent' AND target = $1`, "conversation/"+conv).Scan(&n); err != nil || n != 1 {
		t.Fatalf("draft audit: %d %v", n, err)
	}
	e.must(e.call("POST", base+"/close", a2, map[string]any{}), 200)
	eventually(t, "ended", func() bool { return len(e.acd.find("ended", conv)) == 1 })
	if rb := e.acd.find("ended", conv)[0]["resolved_by"]; rb != "agent" {
		t.Fatalf("approved draft counts as a person: %v", rb)
	}

	// A mailbox whose administrator allows auto-send: the AI's reply goes out without a person.
	_, poll2 := mailbox("auto@acme.example", true)
	sentBefore = len(e.smtp.all())
	e.appendMail("From: dana@customer.example\nTo: auto@acme.example\nSubject: Opening hours\n" +
		"Message-ID: <ai-2@customer.example>\nContent-Type: text/plain\n\nWhen are you open?\n")
	poll2()
	eventually(t, "auto-sent", func() bool { return len(e.smtp.all()) == sentBefore+1 })
	if raw := string(e.smtp.all()[sentBefore].Data); !strings.Contains(raw, "we corrected invoice INV-20418") {
		t.Fatalf("auto-sent mail:\n%s", raw)
	}
}

func aiInbox(t *testing.T, e *env) {
	e.setAI(bookingAI)
	sup := e.token(tA, agent1, "supervisor")
	in := "/api/v1/tenants/" + tA + "/inbox"
	// Live feed: a new message shows within a second.
	ch, stop := e.authedStream(in+"/stream", sup)
	defer stop()
	key, _ := widget(t, e, tA, map[string]any{"bot": map[string]any{"enabled": true, "agent_id": "huda"}})
	t0 := time.Now()
	_, conv := visitorStart(t, e, key, "hello inbox", nil)
	ev := nextWhere(t, ch, "message_received", func(m map[string]any) bool { return m["conversation_id"] == conv })
	if d := time.Since(t0); d > time.Second || ev["channel"] != "chat" {
		t.Fatalf("live event after %s: %v", d, ev)
	}
	eventually(t, "answer", func() bool { return hasText(botTexts(e, conv), "How can I help?") })

	type item struct {
		ID         string                 `json:"id"`
		Status     string                 `json:"status"`
		Channel    string                 `json:"channel"`
		Chip       map[string]any         `json:"chip"`
		Preview    map[string]any         `json:"preview"`
		AI         map[string]any         `json:"ai"`
		DraftReady bool                   `json:"draft_ready"`
		Mine       bool                   `json:"mine"`
		Rest       map[string]interface{} `json:"-"`
	}
	list := func(q, tok string) []item {
		var out struct {
			Items []item `json:"items"`
		}
		e.must(e.call("GET", in+q, tok, nil), 200).json(t, &out)
		return out.Items
	}
	find := func(items []item, id string) (item, bool) {
		for _, it := range items {
			if it.ID == id {
				return it, true
			}
		}
		return item{}, false
	}
	all := list("?view=all", sup)
	it, ok := find(all, conv)
	if !ok || it.Chip["kind"] != "ai_handling" || it.AI["agent_name"] != "Huda" || it.Preview["text"] != "How can I help?" {
		t.Fatalf("inbox row: %+v", it)
	}
	if _, ok := find(list("?view=needs_person", sup), conv); ok {
		t.Fatalf("AI conversation listed as needing a person")
	}
	// Closed today with the AI's resolution shows "AI resolved".
	var resolvedID string
	for _, x := range list("?view=closed&limit=200", sup) {
		if x.Chip["kind"] == "ai_resolved" {
			resolvedID = x.ID
		}
	}
	if resolvedID == "" {
		t.Fatalf("no AI-resolved row in closed view")
	}
	// Agents only see their own conversations; bad parameters are refused.
	for _, x := range list("?view=all", e.token(tA, agent2, "agent")) {
		if x.Status == model.StatusBot {
			t.Fatalf("agent sees an AI conversation: %+v", x)
		}
	}
	e.must(e.call("GET", in+"?view=bogus", sup, nil), 400)
	e.must(e.call("GET", in+"?channel=fax", sup, nil), 400)
	// Paging.
	page := e.must(e.call("GET", in+"?view=closed&limit=1", sup, nil), 200).m(t)
	if page["next_cursor"] == nil {
		t.Fatalf("no cursor: %v", page)
	}
	e.must(e.call("GET", in+"?view=closed&limit=1&cursor="+fmt.Sprint(page["next_cursor"]), sup, nil), 200)

	st := e.must(e.call("GET", in+"/stats?tz=Asia/Dubai", sup, nil), 200).m(t)
	if st["open"].(float64) < 1 || st["with_ai"].(float64) < 1 || st["ai_resolved_today"].(float64) < 1 || st["ai_resolved_pct"] == nil ||
		st["first_reply_seconds"] == nil {
		t.Fatalf("stats: %v", st)
	}
	e.must(e.call("GET", in+"/stats?tz=Mars/Olympus", sup, nil), 400)
	// Another company's inbox is its own.
	if b := e.must(e.call("GET", "/api/v1/tenants/"+tB+"/inbox?view=all", e.token(tB, agent1, "supervisor"), nil), 200).Body; strings.Contains(string(b), conv) {
		t.Fatalf("tenant leak")
	}
	e.must(e.call("GET", "/api/v1/tenants/"+tB+"/inbox", sup, nil), 403)
	// Agents' stream gets hints only, never conversation ids.
	ach, astop := e.authedStream(in+"/stream", e.token(tA, agent2, "agent"))
	defer astop()
	_, conv3 := visitorStart(t, e, key, "another hello", nil)
	_ = conv3
	h := next(t, ach, "refresh")
	if _, leaked := h["conversation_id"]; leaked {
		t.Fatalf("agent stream leaked an id: %v", h)
	}
}

func aiRegistryArchive(t *testing.T, e *env) {
	// A refused definition keeps the previous version; deleting the key archives the agent.
	bad := aiAgentDef()
	bad["tools"] = []map[string]any{{"name": "x", "description": "bad", "parameters": map[string]any{"type": "object"}, "executor": map[string]any{"type": "shell"}}}
	publishAgent(t, e, tA, "huda", 4, bad)
	time.Sleep(200 * time.Millisecond)
	if a, ok := e.reg.Get(tA, "huda"); !ok || a.Version != 3 {
		t.Fatalf("refused definition replaced the agent: %+v", a)
	}
	kv, err := e.bus.JetStream().KeyValue(e.ctx, agents.Bucket)
	if err != nil {
		t.Fatal(err)
	}
	if err := kv.Delete(e.ctx, tA+".huda"); err != nil && err != jetstream.ErrKeyNotFound {
		t.Fatal(err)
	}
	eventually(t, "archived", func() bool { _, ok := e.reg.Get(tA, "huda"); return !ok })
	// An account naming an archived agent hands customers to people.
	key, _ := widget(t, e, tA, map[string]any{"bot": map[string]any{"enabled": true, "agent_id": "huda"}})
	_, conv := visitorStart(t, e, key, "anyone there?", nil)
	eventually(t, "hand over", func() bool { return len(e.acd.enqueued(conv)) == 1 })
	// Account config refuses a malformed agent id.
	r := e.call("POST", "/api/v1/tenants/"+tA+"/channel_accounts", e.token(tA, agent1, "tenant_admin"),
		map[string]any{"kind": "chat", "name": "Bad agent", "config": map[string]any{"bot": map[string]any{"enabled": true, "agent_id": "Bad Agent!"}}})
	if r.Status != 422 {
		t.Fatalf("bad agent id: %d %s", r.Status, r.Body)
	}
}

// authedStream reads an SSE stream with a bearer token.
func (e *env) authedStream(path, tok string) (<-chan map[string]any, func()) {
	ctx, cancel := context.WithCancel(e.ctx)
	req, _ := http.NewRequestWithContext(ctx, "GET", e.api.URL+path, nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	if res.StatusCode != 200 {
		e.t.Fatalf("stream %s: %d", path, res.StatusCode)
	}
	return readSSE(res), func() { cancel(); _ = res.Body.Close() }
}
