package itest

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/email"
	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

func TestChannels(t *testing.T) {
	e := newEnv(t)
	// Sequential subtests: the env helpers fail the subtest that is running.
	run := func(name string, fn func(*testing.T, *env)) {
		t.Run(name, func(st *testing.T) {
			e.t = st
			e.acd.setT(st)
			defer func() { e.t = t; e.acd.setT(t) }()
			fn(st, e)
		})
	}
	run("web chat end to end", webChat)
	run("offer timeout, decline and auto accept", offers)
	run("acd down parks in backlog", backlog)
	run("transfer replaces the contact", transfer)
	run("whatsapp", whatsApp)
	run("email", emailFlow)
	run("bot answers then hands over", botFlow)
	run("customers, timeline and merge", customers)
	run("tenant isolation and access", isolation)
	run("accounts keep secrets write-only", accounts)
}

func widget(t *testing.T, e *env, tid string, cfg map[string]any) (key string, acctID string) {
	if cfg == nil {
		cfg = map[string]any{}
	}
	if _, ok := cfg["queue_name"]; !ok {
		cfg["queue_name"] = "support"
	}
	a := e.createAccount(tid, map[string]any{"kind": "chat", "name": fmt.Sprintf("Website %d", time.Now().UnixNano()), "config": cfg})
	return a["public_key"].(string), a["id"].(string)
}

// visitorStart opens a widget session and sends the first message.
func visitorStart(t *testing.T, e *env, key, text string, extra map[string]any) (tok, conv string) {
	s := e.must(e.call("POST", "/public/v1/widgets/"+key+"/sessions", "", map[string]any{}), 200).m(t)
	tok = s["token"].(string)
	body := map[string]any{"text": text}
	for k, v := range extra {
		body[k] = v
	}
	r := e.must(e.call("POST", "/public/v1/widgets/"+key+"/messages", tok, body), 201).m(t)
	return tok, r["conversation_id"].(string)
}

func webChat(t *testing.T, e *env) {
	key, _ := widget(t, e, tA, map[string]any{"greeting_text": "Welcome!", "queued_text": "An agent will be with you shortly.", "language_skills": true})
	// Widget config is public.
	cfg := e.must(e.call("GET", "/public/v1/widgets/"+key+"/config", "", nil), 200).m(t)
	if cfg["enabled"] != true {
		t.Fatalf("config: %v", cfg)
	}
	tok, conv := visitorStart(t, e, key, "مرحبا، أحتاج مساعدة في فاتورتي", map[string]any{"name": "Fatima", "email": "Fatima@Example.com", "language": "ar"})

	// The ACD is asked to queue it as a chat contact with the Arabic skill.
	var enq map[string]any
	eventually(t, "enqueue", func() bool {
		l := e.acd.enqueued(conv)
		if len(l) > 0 {
			enq = l[0]
		}
		return enq != nil
	})
	if enq["channel"] != "chat" || enq["queue_name"] != "support" || enq["caller_name"] != "Fatima" || enq["language"] != "ar" {
		t.Fatalf("enqueue: %v", enq)
	}
	if fmt.Sprint(enq["required_skills"]) != "[lang_ar]" {
		t.Fatalf("required skills: %v", enq["required_skills"])
	}
	e.acd.wait("created", conv, 1)
	e.acd.wait("message_received", conv, 1)

	// Visitor stream.
	stream, stop := e.stream("/public/v1/widgets/" + key + "/conversations/" + conv + "/stream?token=" + tok)
	defer stop()

	// The ACD offers it to agent 1.
	if rep := e.acd.offer(tA, conv, 1, acdA1, agent1); rep["ok"] != true {
		t.Fatalf("offer: %v", rep)
	}
	off := e.acd.wait("offered", conv, 1)[0]
	if off["user_id"] != agent1 || !strings.Contains(fmt.Sprint(off["preview"]), "فاتورتي") {
		t.Fatalf("offered: %v", off)
	}
	// Retried offer command is idempotent.
	if rep := e.acd.offer(tA, conv, 1, acdA1, agent1); rep["ok"] != true || len(e.acd.find("offered", conv)) != 1 {
		t.Fatalf("repeat offer: %v", rep)
	}
	a1 := e.token(tA, agent1, "agent")
	a2 := e.token(tA, agent2, "agent")
	base := "/api/v1/tenants/" + tA + "/conversations/" + conv
	// Agent 1's inbox shows the offer; agent 2 cannot accept it.
	inbox := e.must(e.call("GET", "/api/v1/tenants/"+tA+"/conversations?assigned_to=me", a1, nil), 200).m(t)
	if len(inbox["items"].([]any)) != 1 {
		t.Fatalf("inbox: %v", inbox)
	}
	e.must(e.call("POST", base+"/accept", a2, map[string]any{"attempt": 1}), 403)
	acc := e.must(e.call("POST", base+"/accept", a1, map[string]any{"attempt": 1}), 200).m(t)
	if acc["status"] != "assigned" || acc["agent_id"] != acdA1 {
		t.Fatalf("accept: %v", acc)
	}
	got := e.acd.wait("accepted", conv, 1)[0]
	if got["contact_id"] != e.acd.contact(conv) || got["agent_id"] != acdA1 || fmt.Sprint(got["attempt"]) != "1" {
		t.Fatalf("accepted event: %v", got)
	}
	if st := nextWhere(t, stream, "status", func(m map[string]any) bool { return m["status"] != "waiting" }); st["status"] != "connected" {
		t.Fatalf("visitor status: %v", st)
	}

	// Agent replies; the visitor sees it live.
	e.must(e.call("POST", base+"/messages", a2, map[string]any{"text": "not mine"}), 403)
	e.must(e.call("POST", base+"/typing", a1, nil), 204)
	next(t, stream, "typing")
	e.must(e.call("POST", base+"/messages", a1, map[string]any{"text": "Hello Fatima, let me check."}), 201)
	for {
		m := next(t, stream, "message")["message"].(map[string]any)
		if m["author"] == "agent" {
			if m["text"] != "Hello Fatima, let me check." || m["agent_id"] != nil {
				t.Fatalf("visitor got %v", m)
			}
			break
		}
	}
	eventually(t, "agent message sent", func() bool {
		st := e.acd.find("message_status", conv)
		return len(st) > 0 && st[len(st)-1]["status"] == "sent"
	})

	// Visitor answers; agent sees the full thread.
	e.must(e.call("POST", "/public/v1/widgets/"+key+"/messages", tok, map[string]any{"conversation_id": conv, "text": "Thank you"}), 201)
	msgs := e.must(e.call("GET", base+"/messages", a1, nil), 200).m(t)["items"].([]any)
	var authors []string
	for _, m := range msgs {
		authors = append(authors, m.(map[string]any)["author"].(string))
	}
	if strings.Join(authors, ",") != "customer,system,system,agent,customer" {
		t.Fatalf("thread authors: %v", authors)
	}
	// Visitor transcript has the same messages; another visitor cannot read it.
	vm := e.must(e.call("GET", "/public/v1/widgets/"+key+"/conversations/"+conv+"/messages", tok, nil), 200).m(t)
	if len(vm["items"].([]any)) != 5 || vm["status"] != "connected" {
		t.Fatalf("visitor transcript: %v", vm)
	}
	other := e.must(e.call("POST", "/public/v1/widgets/"+key+"/sessions", "", map[string]any{}), 200).m(t)["token"].(string)
	e.must(e.call("GET", "/public/v1/widgets/"+key+"/conversations/"+conv+"/messages", other, nil), 404)
	e.must(e.call("GET", "/public/v1/widgets/"+key+"/conversations/"+conv+"/messages", "forged.token", nil), 401)
	// Session resume returns the open conversation.
	s := e.must(e.call("POST", "/public/v1/widgets/"+key+"/sessions", "", map[string]any{"token": tok}), 200).m(t)
	if s["conversation_id"] != conv {
		t.Fatalf("resume: %v", s)
	}

	// Agent closes with a disposition: ended carries the ACD contact.
	cl := e.must(e.call("POST", base+"/close", a1, map[string]any{"disposition": "billing_resolved", "note": "explained invoice"}), 200).m(t)
	if cl["status"] != "closed" || cl["close_reason"] != "closed_by_agent" {
		t.Fatalf("close: %v", cl)
	}
	end := e.acd.wait("ended", conv, 1)[0]
	if end["reason"] != "closed_by_agent" || end["contact_id"] != e.acd.contact(conv) {
		t.Fatalf("ended: %v", end)
	}
	next(t, stream, "ended")
	// The email typed in the widget became an identity (lower-cased, unverified).
	c := e.must(e.call("GET", "/api/v1/tenants/"+tA+"/conversations/"+conv, a1, nil), 200).m(t)
	if !strings.Contains(fmt.Sprint(c["customer"]), "fatima@example.com") || c["first_response_at"] == nil {
		t.Fatalf("customer: %v", c["customer"])
	}
	// A new message within the reopen window reopens and re-queues it.
	e.must(e.call("POST", "/public/v1/widgets/"+key+"/messages", tok, map[string]any{"conversation_id": conv, "text": "One more thing"}), 201)
	eventually(t, "re-enqueue", func() bool { return len(e.acd.enqueued(conv)) == 2 })
	if p := e.acd.enqueued(conv)[1]; p["preferred_agent_id"] != acdA1 {
		t.Fatalf("reopen should prefer the last agent: %v", p)
	}
	// Customer ends the chat from the widget.
	e.must(e.call("POST", "/public/v1/widgets/"+key+"/conversations/"+conv+"/close", tok, nil), 204)
	if l := e.acd.wait("ended", conv, 2); l[1]["reason"] != "closed_by_customer" {
		t.Fatalf("customer close: %v", l[1])
	}
}

func offers(t *testing.T, e *env) {
	key, _ := widget(t, e, tA, nil)
	_, conv := visitorStart(t, e, key, "hello", nil)
	eventually(t, "enqueue", func() bool { return len(e.acd.enqueued(conv)) == 1 })
	a1 := e.token(tA, agent1, "agent")
	base := "/api/v1/tenants/" + tA + "/conversations/" + conv

	// Decline.
	e.acd.offer(tA, conv, 1, acdA1, agent1)
	e.must(e.call("POST", base+"/decline", a1, map[string]any{"attempt": 1}), 204)
	if d := e.acd.wait("offer_declined", conv, 1)[0]; d["cause"] != "declined" || d["agent_id"] != acdA1 {
		t.Fatalf("declined: %v", d)
	}
	// Late accept of the old attempt fails.
	e.must(e.call("POST", base+"/accept", a1, map[string]any{"attempt": 1}), 409)

	// Timeout: offer with a 1 s timeout, then the timer loop expires it.
	e.acd.offer(tA, conv, 2, acdA2, agent2, "offer_timeout_seconds", 1)
	time.Sleep(1100 * time.Millisecond)
	e.svc.TimersOnce(e.ctx)
	if d := e.acd.wait("offer_declined", conv, 2)[1]; d["cause"] != "timeout" || d["agent_id"] != acdA2 {
		t.Fatalf("timeout: %v", d)
	}
	// ACD's own cancel_offer for an attempt that is no longer current is a no-op.
	if rep := e.acd.command(tA, "cancel_offer", map[string]any{"conversation_id": conv, "contact_id": e.acd.contact(conv), "attempt": 2}); rep["ok"] != true {
		t.Fatalf("cancel_offer: %v", rep)
	}
	// cancel_offer of the current attempt puts it back to queued.
	e.acd.offer(tA, conv, 3, acdA1, agent1)
	e.acd.command(tA, "cancel_offer", map[string]any{"conversation_id": conv, "contact_id": e.acd.contact(conv), "attempt": 3})
	c := e.must(e.call("GET", base, e.token(tA, agent1, "supervisor"), nil), 200).m(t)
	if c["status"] != "queued" {
		t.Fatalf("after cancel_offer: %v", c["status"])
	}
	// Auto accept assigns at once.
	e.acd.offer(tA, conv, 4, acdA1, agent1, "auto_accept", true)
	if a := e.acd.wait("accepted", conv, 1)[0]; fmt.Sprint(a["attempt"]) != "4" {
		t.Fatalf("auto accept: %v", a)
	}
	// Unknown conversation: conversation_gone.
	if rep := e.acd.command(tA, "offer", map[string]any{"conversation_id": "0193a1f2-0000-7000-8000-000000000000", "contact_id": "x", "attempt": 1, "agent_id": acdA1}); rep["code"] != "conversation_gone" {
		t.Fatalf("gone: %v", rep)
	}
	// Tenant mismatch between subject and envelope.
	env := map[string]any{"specversion": "1.0", "id": "x", "type": "zc.conversation.cmd.offer", "tenantid": tB, "data": map[string]any{"conversation_id": conv}}
	b, _ := json.Marshal(env)
	m, err := e.nc.Request("zc."+tA+".conversation.cmd.offer", b, 2*time.Second)
	if err != nil || !bytes.Contains(m.Data, []byte("tenant_mismatch")) {
		t.Fatalf("tenant mismatch: %v %s", err, m.Data)
	}
}

func backlog(t *testing.T, e *env) {
	key, _ := widget(t, e, tA, map[string]any{"offline_text": "We are offline; we will reply soon."})
	e.acd.setOff(true)
	tok, conv := visitorStart(t, e, key, "anyone there?", nil)
	base := "/api/v1/tenants/" + tA + "/conversations/" + conv
	sup := e.token(tA, agent1, "supervisor")
	eventually(t, "backlog", func() bool {
		return e.must(e.call("GET", base, sup, nil), 200).m(t)["status"] == "backlog"
	})
	vm := e.must(e.call("GET", "/public/v1/widgets/"+key+"/conversations/"+conv+"/messages", tok, nil), 200).m(t)["items"].([]any)
	if last := vm[len(vm)-1].(map[string]any); last["text"] != "We are offline; we will reply soon." {
		t.Fatalf("offline reply: %v", last)
	}
	// ACD comes back: the timer loop re-offers the backlog.
	e.acd.setOff(false)
	old := core.BacklogRetry
	core.BacklogRetry = 0
	defer func() { core.BacklogRetry = old }()
	e.admin(`UPDATE chn_conversations SET updated_at = now() - interval '2 minutes' WHERE id = $1`, conv)
	e.svc.TimersOnce(e.ctx)
	eventually(t, "re-enqueue", func() bool { return len(e.acd.enqueued(conv)) == 1 })
	if s := e.must(e.call("GET", base, sup, nil), 200).m(t); s["status"] != "queued" || s["contact_id"] == nil {
		t.Fatalf("after retry: %v", s)
	}
}

func transfer(t *testing.T, e *env) {
	key, _ := widget(t, e, tA, nil)
	_, conv := visitorStart(t, e, key, "I need sales", nil)
	eventually(t, "enqueue", func() bool { return len(e.acd.enqueued(conv)) == 1 })
	first := e.acd.contact(conv)
	e.acd.offer(tA, conv, 1, acdA1, agent1)
	a1 := e.token(tA, agent1, "agent")
	base := "/api/v1/tenants/" + tA + "/conversations/" + conv
	e.must(e.call("POST", base+"/accept", a1, nil), 200)
	e.must(e.call("POST", base+"/transfer", a1, map[string]any{"queue_name": "sales"}), 200)
	end := e.acd.wait("ended", conv, 1)[0]
	if end["reason"] != "transferred" || end["contact_id"] != first {
		t.Fatalf("ended: %v", end)
	}
	eventually(t, "transfer enqueue", func() bool { return len(e.acd.enqueued(conv)) == 2 })
	req := e.acd.enqueued(conv)[1]
	if req["queue_name"] != "sales" || req["replaces_contact_id"] != first {
		t.Fatalf("transfer enqueue: %v", req)
	}
	// The agent no longer owns it.
	e.must(e.call("POST", base+"/messages", a1, map[string]any{"text": "still here?"}), 403)
}

func whatsApp(t *testing.T, e *env) {
	a := e.createAccount(tA, map[string]any{"kind": "whatsapp", "name": "WhatsApp main",
		"config":  map[string]any{"phone_number_id": "1234567890", "api_base": e.graph.srv.URL, "queue_name": "support"},
		"secrets": map[string]any{"access_token": "EAAG-test-token", "app_secret": "app-secret", "verify_token": "verify-me"}})
	key := a["public_key"].(string)
	if a["webhook_url"] != "https://zc.example/webhooks/whatsapp/"+key {
		t.Fatalf("webhook url: %v", a["webhook_url"])
	}
	// Subscription handshake.
	r := e.call("GET", "/webhooks/whatsapp/"+key+"?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42", "", nil)
	if r.Status != 200 || string(r.Body) != "42" {
		t.Fatalf("verify: %d %s", r.Status, r.Body)
	}
	e.must(e.call("GET", "/webhooks/whatsapp/"+key+"?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=42", "", nil), 403)

	payload := func(id, text string) []byte {
		b, _ := json.Marshal(map[string]any{"object": "whatsapp_business_account", "entry": []any{map[string]any{"id": "WABA", "changes": []any{
			map[string]any{"field": "messages", "value": map[string]any{
				"messaging_product": "whatsapp", "metadata": map[string]any{"display_phone_number": "97140000000", "phone_number_id": "1234567890"},
				"contacts": []any{map[string]any{"profile": map[string]any{"name": "Omar"}, "wa_id": "971501234567"}},
				"messages": []any{map[string]any{"from": "971501234567", "id": id, "timestamp": "1764700000", "type": "text", "text": map[string]any{"body": text}}},
			}}}}}})
		return b
	}
	post := func(body []byte, sig string) resp {
		return e.call("POST", "/webhooks/whatsapp/"+key, "", json.RawMessage(body), "X-Hub-Signature-256", sig)
	}
	body := payload("wamid.in1", "Is my order shipped?")
	e.must(post(body, sign("wrong", body)), 401)
	e.must(post(body, sign("app-secret", body)), 200)
	e.must(post(body, sign("app-secret", body)), 200) // Meta retries: no duplicate
	var conv string
	eventually(t, "whatsapp conversation", func() bool {
		l := e.acd.find("message_received", "")
		for _, m := range l {
			if m["channel"] == "whatsapp" {
				conv = m["conversation_id"].(string)
			}
		}
		return conv != ""
	})
	if n := len(e.acd.find("message_received", conv)); n != 1 {
		t.Fatalf("duplicate delivery stored %d messages", n)
	}
	eventually(t, "enqueue", func() bool { return len(e.acd.enqueued(conv)) == 1 })
	if q := e.acd.enqueued(conv)[0]; q["caller_number"] != "+971501234567" || q["caller_name"] != "Omar" || q["channel"] != "whatsapp" {
		t.Fatalf("enqueue: %v", q)
	}
	e.acd.offer(tA, conv, 1, acdA1, agent1, "auto_accept", true)
	a1 := e.token(tA, agent1, "agent")
	base := "/api/v1/tenants/" + tA + "/conversations/" + conv
	c := e.must(e.call("GET", base, a1, nil), 200).m(t)
	if c["reply_window_open"] != true {
		t.Fatalf("window: %v", c)
	}
	// Reply: Graph gets a text message with the token; first try fails (503) and is retried.
	e.graph.mu.Lock()
	e.graph.fail = 1
	e.graph.mu.Unlock()
	msg := e.must(e.call("POST", base+"/messages", a1, map[string]any{"text": "Yes, it ships today."}), 201).m(t)
	eventually(t, "first attempt", func() bool {
		e.graph.mu.Lock()
		defer e.graph.mu.Unlock()
		return len(e.acd.find("message_sent", conv)) == 1 && e.graph.fail == 0
	})
	e.admin(`UPDATE chn_messages SET next_attempt_at = now() WHERE id = $1`, msg["id"])
	e.svc.OutboxOnce(e.ctx)
	eventually(t, "sent", func() bool { return len(e.graph.sends()) == 1 })
	s := e.graph.sends()[0]
	if s["to"] != "971501234567" || s["type"] != "text" || !strings.Contains(fmt.Sprint(s["text"]), "ships today") || s["_path"] != "/v21.0/1234567890/messages" {
		t.Fatalf("graph send: %v", s)
	}
	if e.graph.auth[len(e.graph.auth)-1] != "Bearer EAAG-test-token" {
		t.Fatalf("auth header: %v", e.graph.auth)
	}
	// Delivery status from Meta.
	st, _ := json.Marshal(map[string]any{"object": "whatsapp_business_account", "entry": []any{map[string]any{"changes": []any{map[string]any{
		"field": "messages", "value": map[string]any{"metadata": map[string]any{"phone_number_id": "1234567890"},
			"statuses": []any{map[string]any{"id": "wamid.out1", "status": "read", "timestamp": "1764700100", "recipient_id": "971501234567"}}}}}}}})
	e.must(post(st, sign("app-secret", st)), 200)
	eventually(t, "read status", func() bool {
		for _, m := range e.acd.find("message_status", conv) {
			if m["status"] == "read" {
				return true
			}
		}
		return false
	})
	// Outside the 24-hour window only templates go out.
	e.admin(`UPDATE chn_conversations SET last_customer_message_at = now() - interval '25 hours' WHERE id = $1`, conv)
	r = e.must(e.call("POST", base+"/messages", a1, map[string]any{"text": "Any update?"}), 409)
	if !bytes.Contains(r.Body, []byte("template_required")) {
		t.Fatalf("window closed: %s", r.Body)
	}
	e.must(e.call("POST", base+"/messages", a1, map[string]any{"template": map[string]any{"name": "order_update", "language": "en", "params": []string{"A-1001"}}}), 201)
	eventually(t, "template", func() bool { return len(e.graph.sends()) == 2 })
	tpl := e.graph.sends()[1]
	if tpl["type"] != "template" || !strings.Contains(fmt.Sprint(tpl["template"]), "order_update") || !strings.Contains(fmt.Sprint(tpl["template"]), "A-1001") {
		t.Fatalf("template send: %v", tpl)
	}
	// Media: a photo is stored as a reference and fetched from Graph on first view.
	img, _ := json.Marshal(map[string]any{"object": "whatsapp_business_account", "entry": []any{map[string]any{"changes": []any{map[string]any{
		"field": "messages", "value": map[string]any{"metadata": map[string]any{"phone_number_id": "1234567890"},
			"contacts": []any{map[string]any{"profile": map[string]any{"name": "Omar"}, "wa_id": "971501234567"}},
			"messages": []any{map[string]any{"from": "971501234567", "id": "wamid.in2", "type": "image", "image": map[string]any{"id": "media-1", "mime_type": "image/jpeg", "caption": "the box"}}}}}}}}})
	e.must(post(img, sign("app-secret", img)), 200)
	msgs := e.must(e.call("GET", base+"/messages", a1, nil), 200).m(t)["items"].([]any)
	last := msgs[len(msgs)-1].(map[string]any)
	atts := last["attachments"].([]any)
	if last["text"] != "the box" || len(atts) != 1 {
		t.Fatalf("image message: %v", last)
	}
	f := e.must(e.call("GET", base+"/attachments/"+atts[0].(map[string]any)["id"].(string), a1, nil), 200)
	if string(f.Body) != "JPEGDATA" || f.Header.Get("Content-Type") != "image/jpeg" {
		t.Fatalf("media: %s %v", f.Body, f.Header)
	}
	// Health check against the stand-in.
	chk := e.must(e.call("POST", "/api/v1/tenants/"+tA+"/channel_accounts/"+a["id"].(string)+"/check", e.token(tA, agent1, "tenant_admin"), nil), 200).m(t)
	if chk["status"] != "ok" {
		t.Fatalf("check: %v", chk)
	}
	// An account with history cannot be deleted; an unused one can.
	adm := e.token(tA, agent1, "tenant_admin")
	if r := e.must(e.call("DELETE", "/api/v1/tenants/"+tA+"/channel_accounts/"+a["id"].(string), adm, nil), 409); !bytes.Contains(r.Body, []byte("account_in_use")) {
		t.Fatalf("delete in use: %s", r.Body)
	}
	_, unused := widget(t, e, tA, nil)
	e.must(e.call("DELETE", "/api/v1/tenants/"+tA+"/channel_accounts/"+unused, adm, nil), 204)
	// Permanent Graph errors fail the message without retries.
	e.admin(`UPDATE chn_conversations SET last_customer_message_at = now() WHERE id = $1`, conv)
	pm := e.must(e.call("POST", base+"/messages", a1, map[string]any{"text": "trigger-131047"}), 201).m(t)
	eventually(t, "failed", func() bool {
		for _, m := range e.acd.find("message_status", conv) {
			if m["message_id"] == pm["id"] && m["status"] == "failed" {
				return true
			}
		}
		return false
	})
}

func emailFlow(t *testing.T, e *env) {
	host, port, _ := strings.Cut(e.imap, ":")
	shost, sport, _ := strings.Cut(e.smtp.addr, ":")
	a := e.createAccount(tA, map[string]any{"kind": "email", "name": "Support mailbox", "config": map[string]any{
		"address": "support@acme.example", "display_name": "Acme Support", "imap_host": host, "imap_port": atoi(port), "imap_tls": "none",
		"imap_username": "username", "smtp_host": shost, "smtp_port": atoi(sport), "smtp_tls": "none", "queue_name": "email_support",
	}, "secrets": map[string]any{"imap_password": "password", "smtp_password": "smtp-secret"}})
	var acct model.Account
	load := func() {
		if err := e.svc.Store.InTenant(e.ctx, tA, func(tx *store.Tx) error {
			var err error
			acct, err = tx.Account(e.ctx, a["id"].(string))
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	poller := &email.Poller{Svc: e.svc, Log: e.svc.Log}
	e.appendMail("From: Layla Hassan <layla@customer.example>\nTo: support@acme.example\nSubject: Invoice question\n" +
		"Message-ID: <first-1@customer.example>\nDate: Wed, 02 Dec 2026 10:00:00 +0000\nContent-Type: text/plain; charset=utf-8\n\nHello, my invoice is wrong.\n")
	e.appendMail("From: mailer-daemon@customer.example\nTo: support@acme.example\nSubject: Out of office\nAuto-Submitted: auto-replied\n" +
		"Message-ID: <ooo-1@customer.example>\nContent-Type: text/plain\n\nI am away.\n")
	load()
	if err := poller.PollOnce(e.ctx, acct); err != nil {
		t.Fatal(err)
	}
	var conv string
	eventually(t, "email conversation", func() bool {
		for _, m := range e.acd.find("message_received", "") {
			if m["channel"] == "email" {
				conv = m["conversation_id"].(string)
			}
		}
		return conv != ""
	})
	if n := len(e.acd.find("message_received", conv)); n != 1 {
		t.Fatalf("auto-reply should be skipped, got %d messages", n)
	}
	eventually(t, "enqueue", func() bool { return len(e.acd.enqueued(conv)) == 1 })
	if q := e.acd.enqueued(conv)[0]; q["caller_number"] != "layla@customer.example" || q["queue_name"] != "email_support" {
		t.Fatalf("enqueue: %v", q)
	}
	// Polling again imports nothing new.
	load()
	if err := poller.PollOnce(e.ctx, acct); err != nil {
		t.Fatal(err)
	}
	if n := len(e.acd.find("message_received", conv)); n != 1 {
		t.Fatalf("re-poll duplicated: %d", n)
	}
	e.acd.offer(tA, conv, 1, acdA2, agent2, "auto_accept", true)
	a2 := e.token(tA, agent2, "agent")
	base := "/api/v1/tenants/" + tA + "/conversations/" + conv
	e.must(e.call("POST", base+"/messages", a2, map[string]any{"text": "Hi Layla, we corrected it."}), 201)
	eventually(t, "smtp", func() bool { return len(e.smtp.all()) == 1 })
	sent := e.smtp.all()[0]
	raw := string(sent.Data)
	tag := email.ShortTag(conv)
	if sent.User != "username" || sent.To[0] != "layla@customer.example" || !strings.Contains(raw, "In-Reply-To: <first-1@customer.example>") ||
		!strings.Contains(raw, "Subject: Re: Invoice question "+tag) || !strings.Contains(raw, "Hi Layla, we corrected it.") {
		t.Fatalf("sent mail:\n%s", raw)
	}
	// Customer replies to our mail (threads by In-Reply-To) in Arabic with a legacy charset.
	var ourID string
	for _, l := range strings.Split(raw, "\r\n") {
		if v, ok := strings.CutPrefix(l, "Message-Id: "); ok {
			ourID = v
		}
		if v, ok := strings.CutPrefix(l, "Message-ID: "); ok {
			ourID = v
		}
	}
	if ourID == "" {
		t.Fatalf("no Message-ID in:\n%s", raw)
	}
	e.appendMail("From: layla@customer.example\nTo: support@acme.example\nSubject: Re: Invoice question " + tag + "\n" +
		"Message-ID: <second-2@customer.example>\nIn-Reply-To: " + ourID + "\nContent-Type: text/plain; charset=windows-1256\n" +
		"Content-Transfer-Encoding: quoted-printable\n\n=D4=DF=D1=C7=F0\n\nOn Wed, 2 Dec 2026, Acme Support wrote:\n> Hi Layla\n")
	load()
	if err := poller.PollOnce(e.ctx, acct); err != nil {
		t.Fatal(err)
	}
	recv := e.acd.wait("message_received", conv, 2)
	if txt := recv[1]["text"]; !strings.HasPrefix(fmt.Sprint(txt), "شكرا") || strings.Contains(fmt.Sprint(txt), "Hi Layla") {
		t.Fatalf("threaded reply text: %q", txt)
	}
	// A mail with only the subject tag (no headers) threads too.
	e.appendMail("From: layla@customer.example\nTo: support@acme.example\nSubject: about " + tag + "\nMessage-ID: <third-3@customer.example>\nContent-Type: text/plain\n\nattached receipt\n")
	load()
	if err := poller.PollOnce(e.ctx, acct); err != nil {
		t.Fatal(err)
	}
	e.acd.wait("message_received", conv, 3)
	// Wrong SMTP password: retried, not failed, and the error is recorded.
	e.must(e.call("PATCH", "/api/v1/tenants/"+tA+"/channel_accounts/"+a["id"].(string), e.token(tA, agent1, "tenant_admin"),
		map[string]any{"secrets": map[string]any{"smtp_password": "wrong"}}), 200)
	m := e.must(e.call("POST", base+"/messages", a2, map[string]any{"text": "second reply"}), 201).m(t)
	time.Sleep(300 * time.Millisecond)
	var status, errText string
	_ = e.svc.Store.InTenant(e.ctx, tA, func(tx *store.Tx) error {
		mm, err := tx.Message(e.ctx, m["id"].(string))
		status, errText = mm.Status, mm.Error
		return err
	})
	if status != "queued" || !strings.Contains(errText, "auth") {
		t.Fatalf("smtp auth failure: %s %s", status, errText)
	}
}

func atoi(s string) int {
	var n int
	fmt.Sscan(s, &n)
	return n
}

func botFlow(t *testing.T, e *env) {
	key, _ := widget(t, e, tA, map[string]any{"bot": map[string]any{"enabled": true, "route": "chat-fast"}})
	e.ai.mu.Lock()
	e.ai.answer = func(n int, req map[string]any) (int, string) {
		msgs := req["messages"].([]any)
		last := msgs[len(msgs)-1].(map[string]any)["content"]
		if strings.Contains(fmt.Sprint(last), "refund") {
			return 200, `{"output_text":"Let me get a colleague.","tool_calls":[{"id":"t1","name":"transfer_to_agent","arguments":{"summary":"refund"},"policy":{"decision":"allow"}}],"stop_reason":"tool_use"}`
		}
		return 200, `{"output_text":"Our opening hours are 9 to 5.","stop_reason":"end_turn"}`
	}
	e.ai.mu.Unlock()
	tok, conv := visitorStart(t, e, key, "What are your hours?", nil)
	sup := e.token(tA, agent1, "supervisor")
	base := "/api/v1/tenants/" + tA + "/conversations/" + conv
	eventually(t, "bot reply", func() bool {
		for _, m := range e.acd.find("message_sent", conv) {
			if m["author"] == "bot" && m["text"] == "Our opening hours are 9 to 5." {
				return true
			}
		}
		return false
	})
	if c := e.must(e.call("GET", base, sup, nil), 200).m(t); c["status"] != "bot" || len(e.acd.enqueued(conv)) != 0 {
		t.Fatalf("still with the bot: %v", c["status"])
	}
	e.ai.mu.Lock()
	req := e.ai.requests[len(e.ai.requests)-1]
	e.ai.mu.Unlock()
	if req["route"] != "chat-fast" || req["_auth"] != "Bearer svc-token" || req["_path"] != "/api/v1/tenants/"+tA+"/ai/chat" {
		t.Fatalf("gateway request: %v", req)
	}
	e.must(e.call("POST", "/public/v1/widgets/"+key+"/messages", tok, map[string]any{"conversation_id": conv, "text": "I want a refund"}), 201)
	eventually(t, "hand over", func() bool { return len(e.acd.enqueued(conv)) == 1 })
	// Asking for a person hands over without a model call.
	key2, _ := widget(t, e, tA, map[string]any{"bot": map[string]any{"enabled": true}})
	before := e.ai.count()
	_, conv2 := visitorStart(t, e, key2, "اريد التحدث مع موظف", nil)
	eventually(t, "keyword hand over", func() bool { return len(e.acd.enqueued(conv2)) == 1 })
	if e.ai.count() != before {
		t.Fatalf("model was called for a hand-over request")
	}
	// Gateway down: hand over.
	e.ai.mu.Lock()
	e.ai.answer = func(int, map[string]any) (int, string) {
		return 503, `{"code":"providers_unavailable","fallback":{"action":"human_queue"}}`
	}
	e.ai.mu.Unlock()
	_, conv3 := visitorStart(t, e, key2, "hello?", nil)
	eventually(t, "fallback hand over", func() bool { return len(e.acd.enqueued(conv3)) == 1 })
}

func customers(t *testing.T, e *env) {
	sup := e.token(tA, agent1, "supervisor")
	base := "/api/v1/tenants/" + tA
	list := e.must(e.call("GET", base+"/customers?q=omar", sup, nil), 200).m(t)["items"].([]any)
	if len(list) != 1 {
		t.Fatalf("search: %v", list)
	}
	omar := list[0].(map[string]any)["id"].(string)
	// A call from the same number shows on the timeline.
	e.admin(`INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, answer_stamp, end_stamp, duration, billsec)
	  VALUES ($1, gen_random_uuid(), '971501234567', '8000', now() - interval '1 hour', now() - interval '59 minutes', now() - interval '50 minutes', 600, 540)`, tA)
	tl := e.must(e.call("GET", base+"/customers/"+omar+"/timeline", sup, nil), 200).m(t)["items"].([]any)
	kinds := map[string]bool{}
	for _, it := range tl {
		kinds[it.(map[string]any)["kind"].(string)+"/"+it.(map[string]any)["channel"].(string)] = true
	}
	if !kinds["call/voice"] || !kinds["conversation/whatsapp"] {
		t.Fatalf("timeline: %v", tl)
	}
	// Merge Layla (email) into Omar.
	layla := e.must(e.call("GET", base+"/customers?q=layla", sup, nil), 200).m(t)["items"].([]any)[0].(map[string]any)["id"].(string)
	e.must(e.call("POST", base+"/customers/"+omar+"/merge", e.token(tA, agent1, "agent"), map[string]any{"customer_id": layla}), 403)
	m := e.must(e.call("POST", base+"/customers/"+omar+"/merge", sup, map[string]any{"customer_id": layla}), 200).m(t)
	if !strings.Contains(fmt.Sprint(m["identities"]), "layla@customer.example") {
		t.Fatalf("merged identities: %v", m)
	}
	e.must(e.call("POST", base+"/customers/"+omar+"/merge", sup, map[string]any{"customer_id": layla}), 409)
	tl = e.must(e.call("GET", base+"/customers/"+omar+"/timeline", sup, nil), 200).m(t)["items"].([]any)
	found := false
	for _, it := range tl {
		if it.(map[string]any)["channel"] == "email" {
			found = true
		}
	}
	if !found {
		t.Fatal("merged email conversation missing from the timeline")
	}
	// Adding an identity someone else holds is refused.
	r := e.call("PATCH", base+"/customers/"+omar, sup, map[string]any{"add_identity": map[string]any{"kind": "phone", "value": "+971 50 123 4567"}})
	if r.Status != 409 && r.Status != 422 {
		t.Fatalf("duplicate identity: %d %s", r.Status, r.Body)
	}
	e.must(e.call("PATCH", base+"/customers/"+omar, sup, map[string]any{"display_name": "Omar K", "add_identity": map[string]any{"kind": "phone", "value": "00966 55 000 1111"}}), 200)
	c := e.must(e.call("GET", base+"/customers/"+omar, sup, nil), 200).m(t)
	if c["display_name"] != "Omar K" || !strings.Contains(fmt.Sprint(c["identities"]), "+966550001111") {
		t.Fatalf("patched: %v", c)
	}
	customerCard(t, e, omar, layla)
}

// customerCard: the Customer 360 card (P1-08) by number and by e-mail, satisfaction, the AI agent on a call,
// then undoing the merge (P1-02, 079) with its audit rows.
func customerCard(t *testing.T, e *env, omar, layla string) {
	sup := e.token(tA, agent1, "supervisor")
	a1 := e.token(tA, agent1, "agent")
	base := "/api/v1/tenants/" + tA + "/customers"
	callID := "c1d2e3f4-0000-4000-8000-00000000c360"
	e.admin(`INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, answer_stamp, end_stamp, duration, billsec)
	  VALUES ($1, $2, '+971501234567', '8000', now(), now(), now(), 300, 240)`, tA, callID) // the newest contact
	e.admin(`INSERT INTO rpt_ai_sessions (tenant_id, session_id, call_id, agent_name, started_at, outcome)
	  VALUES ($1, 's-c360', $2, 'Noor', now(), 'contained')`, tA, callID)
	e.admin(`INSERT INTO chn_surveys (tenant_id, channel, conversation_id, customer_id, handled_by, status, score, answered_at)
	  VALUES ($1, 'voice', $2, $3, 'ai_agent', 'answered', 4, now() - interval '4 minutes')`, tA, callID, omar)

	// An agent asks with the caller's number as the call rings, written as the phone system gives it.
	r := e.must(e.call("GET", base+"/card?phone=00971%2050%20123%204567", a1, nil), 200)
	card := r.m(t)
	cust := card["customer"].(map[string]any)
	if cust["id"] != omar || !strings.Contains(fmt.Sprint(cust["identities"]), "layla@customer.example") {
		t.Fatalf("card customer: %v", cust)
	}
	if !strings.HasPrefix(r.Header.Get("Server-Timing"), "card;dur=") {
		t.Fatalf("no Server-Timing: %v", r.Header)
	}
	sat := card["satisfaction"].(map[string]any)
	if fmt.Sprint(sat["answers"]) != "1" || fmt.Sprint(sat["average"]) != "4" || fmt.Sprint(sat["last_score"]) != "4" || sat["last_channel"] != "voice" {
		t.Fatalf("satisfaction: %v", sat)
	}
	lc := card["last_contact"].(map[string]any)
	if lc["kind"] != "call" || lc["ai_agent"] != "Noor" || lc["call_id"] != callID {
		t.Fatalf("last contact: %v", lc)
	}
	counts := card["counts_90d"].(map[string]any)
	if fmt.Sprint(counts["calls"]) != "2" || fmt.Sprint(counts["conversations"]) == "0" || fmt.Sprint(card["merges"]) != "1" {
		t.Fatalf("counts %v merges %v", counts, card["merges"])
	}
	if len(card["open_conversations"].([]any)) == 0 || len(card["timeline"].([]any)) == 0 {
		t.Fatalf("open %v timeline %v", card["open_conversations"], card["timeline"])
	}
	// The same profile by e-mail and by id; a merged-away id gives the customer it was merged into.
	if c := e.must(e.call("GET", base+"/card?email=Layla@Customer.example", a1, nil), 200).m(t); c["customer"].(map[string]any)["id"] != omar {
		t.Fatalf("card by e-mail: %v", c["customer"])
	}
	if c := e.must(e.call("GET", base+"/"+layla+"/card?timeline=0", a1, nil), 200).m(t); c["customer"].(map[string]any)["id"] != omar || len(c["timeline"].([]any)) != 0 {
		t.Fatalf("card by merged id: %v", c)
	}
	e.must(e.call("GET", base+"/card?phone=%2B15550000000", a1, nil), 404)
	// Somebody who called before and hung up while waiting is not a new caller, and is made a customer once.
	e.admin(`INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, end_stamp, duration, billsec)
	  VALUES ($1, 'c1d2e3f4-0000-4000-8000-00000000c361', '+15550000001', '8000', now(), now(), 30, 0)`, tA)
	early := e.must(e.call("GET", base+"/card?phone=%2B15550000001", a1, nil), 200).m(t)
	if fmt.Sprint(early["counts_90d"].(map[string]any)["calls"]) != "1" || len(early["timeline"].([]any)) != 1 {
		t.Fatalf("card of an earlier caller: %v", early)
	}
	again := e.must(e.call("GET", base+"/card?phone=%2B15550000001", a1, nil), 200).m(t)
	if again["customer"].(map[string]any)["id"] != early["customer"].(map[string]any)["id"] {
		t.Fatalf("a second customer was made: %v %v", early["customer"], again["customer"])
	}
	e.must(e.call("GET", base+"/card?phone=abc", a1, nil), 400)
	e.must(e.call("GET", base+"/card?phone=%2B971501234567", e.token(tB, agent1, "tenant_admin"), nil), 403)
	e.must(e.call("GET", "/api/v1/tenants/"+tB+"/customers/card?phone=%2B971501234567", e.token(tB, agent1, "tenant_admin"), nil), 404)

	// Undo the merge: supervisors only; Layla gets her e-mail and conversation back, once.
	e.must(e.call("GET", base+"/"+omar+"/merges", a1, nil), 403)
	ms := e.must(e.call("GET", base+"/"+omar+"/merges", sup, nil), 200).m(t)["items"].([]any)
	if len(ms) != 1 || ms[0].(map[string]any)["merged_id"] != layla || ms[0].(map[string]any)["unmerged_at"] != nil {
		t.Fatalf("merges: %v", ms)
	}
	mid := ms[0].(map[string]any)["id"].(string)
	e.must(e.call("POST", base+"/"+omar+"/unmerge", a1, map[string]any{"merge_id": mid}), 403)
	u := e.must(e.call("POST", base+"/"+omar+"/unmerge", sup, map[string]any{"merge_id": mid}), 200).m(t)
	if strings.Contains(fmt.Sprint(u["customer"]), "layla@") || !strings.Contains(fmt.Sprint(u["restored"]), "layla@customer.example") ||
		u["restored"].(map[string]any)["merged_into"] != nil {
		t.Fatalf("unmerge: %v", u)
	}
	e.must(e.call("POST", base+"/"+omar+"/unmerge", sup, map[string]any{"merge_id": mid}), 409)
	if c := e.must(e.call("GET", base+"/card?email=layla@customer.example", a1, nil), 200).m(t); c["customer"].(map[string]any)["id"] != layla {
		t.Fatalf("after unmerge the e-mail is Layla's again: %v", c["customer"])
	}
	tl := e.must(e.call("GET", base+"/"+layla+"/timeline", sup, nil), 200).m(t)["items"].([]any)
	if len(tl) == 0 || tl[0].(map[string]any)["channel"] != "email" {
		t.Fatalf("Layla's timeline after unmerge: %v", tl)
	}
	// Both steps are in the audit log, by the supervisor.
	c, err := pgxConnect(e, e.db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(e.ctx)
	var acts string
	if err := c.QueryRow(e.ctx, `SELECT string_agg(action || ':' || coalesce(actor_user_id::text, '-'), ',' ORDER BY id) FROM audit_log
	  WHERE tenant_id = $1 AND target = $2`, tA, "customer:"+omar).Scan(&acts); err != nil {
		t.Fatal(err)
	}
	if acts != "customer.merged:"+agent1+",customer.unmerged:"+agent1 {
		t.Fatalf("audit rows: %s", acts)
	}
	// Merging again works and can be undone again.
	m := e.must(e.call("POST", base+"/"+omar+"/merge", sup, map[string]any{"customer_id": layla}), 200).m(t)
	if m["merge_id"] == nil || m["merge_id"] == mid {
		t.Fatalf("second merge: %v", m)
	}
}

func isolation(t *testing.T, e *env) {
	key, _ := widget(t, e, tA, nil)
	_, conv := visitorStart(t, e, key, "private", nil)
	// Tenant B's admin cannot read tenant A's data, neither by path nor by id.
	bAdmin := e.token(tB, agent1, "tenant_admin")
	e.must(e.call("GET", "/api/v1/tenants/"+tA+"/conversations/"+conv, bAdmin, nil), 403)
	e.must(e.call("GET", "/api/v1/tenants/"+tB+"/conversations/"+conv, bAdmin, nil), 404)
	if l := e.must(e.call("GET", "/api/v1/tenants/"+tB+"/conversations", bAdmin, nil), 200).m(t)["items"].([]any); len(l) != 0 {
		t.Fatalf("tenant B sees %d conversations", len(l))
	}
	// An agent sees only their own conversations.
	other := e.token(tA, "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b99", "agent")
	e.must(e.call("GET", "/api/v1/tenants/"+tA+"/conversations/"+conv, other, nil), 404)
	if l := e.must(e.call("GET", "/api/v1/tenants/"+tA+"/conversations", other, nil), 200).m(t)["items"].([]any); len(l) != 0 {
		t.Fatalf("agent sees %d conversations that are not theirs", len(l))
	}
	// Agents cannot manage accounts; no token, no access.
	e.must(e.call("GET", "/api/v1/tenants/"+tA+"/channel_accounts", other, nil), 403)
	e.must(e.call("GET", "/api/v1/tenants/"+tA+"/conversations", "", nil), 401)
	// RLS in SQL: without a tenant setting the app role sees nothing.
	var n int
	c, err := pgxConnect(e, e.db.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(e.ctx)
	if err := c.QueryRow(e.ctx, `SELECT count(*) FROM chn_conversations`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("app role without tenant sees %d rows (%v)", n, err)
	}
	// Unknown widget key.
	e.must(e.call("GET", "/public/v1/widgets/AAAAAAAAAAAAAAAAAAAAAAAA/config", "", nil), 404)
	// Allowed origins are enforced.
	key2, _ := widget(t, e, tA, map[string]any{"allowed_origins": []string{"https://www.acme.example"}})
	e.must(e.call("GET", "/public/v1/widgets/"+key2+"/config", "", nil, "Origin", "https://evil.example"), 403)
	r := e.must(e.call("GET", "/public/v1/widgets/"+key2+"/config", "", nil, "Origin", "https://www.acme.example"), 200)
	if r.Header.Get("Access-Control-Allow-Origin") != "https://www.acme.example" {
		t.Fatalf("CORS header: %v", r.Header)
	}
	// Widget script is served.
	js := e.must(e.call("GET", "/widget.js", "", nil), 200)
	if !bytes.Contains(js.Body, []byte("attachShadow")) {
		t.Fatal("widget.js")
	}
	_ = http.StatusOK
}

func accounts(t *testing.T, e *env) {
	adm := e.token(tA, agent1, "tenant_admin")
	base := "/api/v1/tenants/" + tA + "/channel_accounts"
	r := e.call("POST", base, adm, map[string]any{"kind": "whatsapp", "name": "bad", "config": map[string]any{"phone_number_id": "abc"}})
	if r.Status != 422 || !bytes.Contains(r.Body, []byte("config.phone_number_id")) {
		t.Fatalf("validation: %d %s", r.Status, r.Body)
	}
	r = e.call("POST", base, adm, map[string]any{"kind": "email", "name": "x", "config": map[string]any{"address": "a@b.example", "imap_host": "imap", "smtp_host": "smtp"}, "secrets": map[string]any{"token": "x"}})
	if r.Status != 422 {
		t.Fatalf("unknown secret field: %d %s", r.Status, r.Body)
	}
	list := e.must(e.call("GET", base, adm, nil), 200)
	for _, s := range []string{"EAAG-test-token", "app-secret", "verify-me", "smtp-secret", "\"password\""} {
		if bytes.Contains(list.Body, []byte(s)) {
			t.Fatalf("secret %q returned by the API", s)
		}
	}
	if !bytes.Contains(list.Body, []byte(`"secret_fields":["access_token","app_secret","verify_token"]`)) {
		t.Fatalf("secret_fields: %s", list.Body)
	}
	// Ciphertext in the database, not the token.
	var ct []byte
	c, err := pgxConnect(e, e.db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(e.ctx)
	if err := c.QueryRow(e.ctx, `SELECT secret_ciphertext FROM chn_accounts WHERE kind = 'whatsapp' LIMIT 1`).Scan(&ct); err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(ct, []byte("EAAG")) {
		t.Fatal("secret stored in clear")
	}
	// Channel health events (core NATS) were published by the check.
	if len(e.acd.find("channel_health", "")) == 0 {
		t.Fatal("no channel_health event")
	}
}
