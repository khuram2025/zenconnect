package itest

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// TestQueueFollowups covers the channels side of migration 053: offers to several agents at
// once (first responder) and branded chat links.
func TestQueueFollowups(t *testing.T) {
	e := newEnv(t)
	run := func(name string, fn func(*testing.T, *env)) {
		t.Run(name, func(st *testing.T) {
			e.t = st
			e.acd.setT(st)
			defer func() { e.t = t; e.acd.setT(t) }()
			fn(st, e)
		})
	}
	run("first responder: first accept wins, one decline keeps the others", firstResponder)
	run("first responder: whole offer times out", firstResponderTimeout)
	run("chat links: admin API and validation", linkAdmin)
	run("chat links: hosted page asks name and e-mail and routes to the link queue", linkVisitor)
}

func groupOffers() []map[string]any {
	return []map[string]any{
		{"agent_id": acdA1, "user_id": agent1, "attempt": 1},
		{"agent_id": acdA2, "user_id": agent2, "attempt": 2},
	}
}

func firstResponder(t *testing.T, e *env) {
	key, _ := widget(t, e, tA, nil)
	_, conv := visitorStart(t, e, key, "first responder please", nil)
	eventually(t, "enqueue", func() bool { return len(e.acd.enqueued(conv)) == 1 })
	base := "/api/v1/tenants/" + tA + "/conversations/" + conv
	a1, a2 := e.token(tA, agent1, "agent"), e.token(tA, agent2, "agent")
	other := e.token(tA, "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b99", "agent")

	if rep := e.acd.offer(tA, conv, 1, acdA1, agent1, "offers", groupOffers()); rep["ok"] != true {
		t.Fatalf("offer: %v", rep)
	}
	// One offered event per agent, each with its own attempt.
	off := e.acd.wait("offered", conv, 2)
	got := map[string]string{}
	for _, o := range off {
		got[fmt.Sprint(o["agent_id"])] = fmt.Sprint(o["attempt"])
		if o["first_responder"] != true {
			t.Errorf("offered without first_responder: %v", o)
		}
	}
	if got[acdA1] != "1" || got[acdA2] != "2" {
		t.Fatalf("offered events: %v", off)
	}
	// Both agents see it (inbox and detail); someone else does not.
	for _, tok := range []string{a1, a2} {
		e.must(e.call("GET", base, tok, nil), 200)
		l := e.must(e.call("GET", "/api/v1/tenants/"+tA+"/conversations?status=offered", tok, nil), 200).m(t)
		found := false
		for _, it := range l["items"].([]any) {
			if it.(map[string]any)["id"] == conv {
				found = true
			}
		}
		if !found {
			t.Fatalf("candidate does not see the offer in the inbox: %s", l)
		}
	}
	e.must(e.call("GET", base, other, nil), 404)
	e.must(e.call("POST", base+"/accept", other, map[string]any{"attempt": 1}), 403)

	// Agent 1 declines: only their leg ends; it stays offered to agent 2.
	e.must(e.call("POST", base+"/decline", a1, map[string]any{"attempt": 1}), 204)
	d := e.acd.wait("offer_declined", conv, 1)[0]
	if d["agent_id"] != acdA1 || fmt.Sprint(d["attempt"]) != "1" || d["cause"] != "declined" {
		t.Fatalf("leg decline: %v", d)
	}
	c := e.must(e.call("GET", base, a2, nil), 200).m(t)
	if c["status"] != "offered" || len(c["offer_candidates"].([]any)) != 1 {
		t.Fatalf("after one decline: %v %v", c["status"], c["offer_candidates"])
	}
	e.must(e.call("POST", base+"/accept", a1, map[string]any{"attempt": 1}), 403)

	// Agent 2 accepts with the offer's base attempt (what the desktop shows): accepted carries
	// their own leg's attempt and agent.
	e.must(e.call("POST", base+"/accept", a2, map[string]any{"attempt": 1}), 200)
	acc := e.acd.wait("accepted", conv, 1)[0]
	if acc["agent_id"] != acdA2 || fmt.Sprint(acc["attempt"]) != "2" {
		t.Fatalf("accepted: %v", acc)
	}
	c = e.must(e.call("GET", base, a2, nil), 200).m(t)
	if c["status"] != "assigned" || c["user_id"] != agent2 || c["offer_candidates"] != nil {
		t.Fatalf("after accept: %v", c)
	}
	// A retried offer command for the same attempts is a no-op.
	if rep := e.acd.offer(tA, conv, 1, acdA1, agent1, "offers", groupOffers()); rep["ok"] != true {
		t.Fatalf("repeat offer: %v", rep)
	}
	if c := e.must(e.call("GET", base, a2, nil), 200).m(t); c["status"] != "assigned" {
		t.Fatalf("repeat offer changed the conversation: %v", c["status"])
	}
}

func firstResponderTimeout(t *testing.T, e *env) {
	key, _ := widget(t, e, tA, nil)
	_, conv := visitorStart(t, e, key, "anyone there?", nil)
	eventually(t, "enqueue", func() bool { return len(e.acd.enqueued(conv)) == 1 })
	base := "/api/v1/tenants/" + tA + "/conversations/" + conv
	e.acd.offer(tA, conv, 1, acdA1, agent1, "offers", groupOffers(), "offer_timeout_seconds", 1)
	time.Sleep(1100 * time.Millisecond)
	e.svc.TimersOnce(e.ctx)
	d := e.acd.wait("offer_declined", conv, 1)[0]
	// The whole offer ended: no agent_id, the base attempt (the ACD ends every leg).
	if d["agent_id"] != "" || fmt.Sprint(d["attempt"]) != "1" || d["cause"] != "timeout" {
		t.Fatalf("group timeout: %v", d)
	}
	c := e.must(e.call("GET", base, e.token(tA, agent1, "supervisor"), nil), 200).m(t)
	if c["status"] != "queued" || c["offer_candidates"] != nil {
		t.Fatalf("after timeout: %v %v", c["status"], c["offer_candidates"])
	}
	// A supervisor declining a group offer ends the whole offer too.
	e.acd.offer(tA, conv, 3, acdA1, agent1, "offers", []map[string]any{
		{"agent_id": acdA1, "user_id": agent1, "attempt": 3}, {"agent_id": acdA2, "user_id": agent2, "attempt": 4}})
	e.must(e.call("POST", base+"/decline", e.token(tA, "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b98", "supervisor"), map[string]any{}), 204)
	d = e.acd.wait("offer_declined", conv, 2)[1]
	if d["agent_id"] != "" || fmt.Sprint(d["attempt"]) != "3" {
		t.Fatalf("supervisor decline: %v", d)
	}
}

const deptA = "44444444-4444-4444-8444-444444444444"

func linkAdmin(t *testing.T, e *env) {
	_, acct := widget(t, e, tA, nil)
	admin := e.token(tA, agent1, "tenant_admin")
	p := "/api/v1/tenants/" + tA + "/chat_links"
	body := func(kv ...any) map[string]any {
		b := map[string]any{"account_id": acct, "alias": "acme-sales", "queue_name": "sales", "title": "Acme sales"}
		for i := 0; i+1 < len(kv); i += 2 {
			if kv[i+1] == nil {
				delete(b, kv[i].(string))
			} else {
				b[kv[i].(string)] = kv[i+1]
			}
		}
		return b
	}
	for _, c := range []struct {
		field string
		b     map[string]any
	}{
		{"alias", body("alias", "admin")},
		{"alias", body("alias", "a--b")},
		{"alias", body("alias", "-ab")},
		{"alias", body("alias", "x")},
		{"alias", body("alias", nil)},
		{"queue_name", body("queue_name", "Sales Team")},
		{"title", body("title", "<b>Acme</b>")},
		{"title", body("title", strings.Repeat("x", 81))},
		{"color", body("color", "red")},
		{"language", body("language", "english")},
		{"target_type", body("target_type", "extension")},
		{"department_id", body("target_type", "department")},
		{"department_id", body("target_type", "department", "department_id", "55555555-5555-4555-8555-555555555555")},
		{"account_id", body("account_id", "66666666-6666-4666-8666-666666666666")},
		{"expires_at", body("published", true, "expires_at", "2020-01-01T00:00:00Z")},
	} {
		r := e.must(e.call("POST", p, admin, c.b), 422).m(t)
		if errs, _ := r["errors"].([]any); len(errs) != 1 || errs[0].(map[string]any)["field"] != c.field {
			t.Errorf("%v: want field %s, got %v", c.b, c.field, r)
		}
	}
	// Agents and supervisors cannot create links.
	e.must(e.call("POST", p, e.token(tA, agent2, "supervisor"), body()), 403)

	l := e.must(e.call("POST", p, admin, body("alias", "Acme-Sales", "color", "#0F766E")), 201).m(t)
	if l["published"] != false || l["live"] != false || l["alias"] != "acme-sales" || l["color"] != "#0f766e" ||
		l["url"] != "https://zc.example/l/acme-sales" || l["created_by"] != agent1 {
		t.Fatalf("created: %v", l)
	}
	id := l["id"].(string)
	// Aliases are unique on the whole appliance, across tenants.
	_, acctB := widget(t, e, tB, nil)
	e.must(e.call("POST", "/api/v1/tenants/"+tB+"/chat_links", e.token(tB, agent1, "tenant_admin"),
		map[string]any{"account_id": acctB, "alias": "acme-sales", "queue_name": "sales", "title": "Not Acme"}), 409)
	// Another tenant cannot see it.
	e.must(e.call("GET", "/api/v1/tenants/"+tB+"/chat_links/"+id, e.token(tB, agent1, "tenant_admin"), nil), 404)
	// Supervisors can list.
	list := e.must(e.call("GET", p, e.token(tA, agent2, "supervisor"), nil), 200).m(t)
	if len(list["items"].([]any)) != 1 {
		t.Fatalf("list: %v", list)
	}
	// Department link.
	e.admin(`INSERT INTO departments (id, tenant_id, name) VALUES ($1, $2, 'Sales')`, deptA, tA)
	d := e.must(e.call("POST", p, admin, body("alias", "sales-desk", "target_type", "department", "department_id", deptA)), 201).m(t)
	if d["department_id"] != deptA || d["target_type"] != "department" {
		t.Fatalf("department link: %v", d)
	}
	// Switching it to a queue link drops the department.
	d = e.must(e.call("PATCH", p+"/"+d["id"].(string), admin, map[string]any{"target_type": "queue"}), 200).m(t)
	if d["department_id"] != nil {
		t.Fatalf("queue link kept its department: %v", d)
	}
	e.must(e.call("DELETE", p+"/"+d["id"].(string), admin, nil), 204)
	e.must(e.call("DELETE", p+"/"+d["id"].(string), admin, nil), 404)
}

func linkVisitor(t *testing.T, e *env) {
	key, acct := widget(t, e, tA, map[string]any{"greeting_text": "Account greeting"})
	admin := e.token(tA, agent1, "tenant_admin")
	l := e.must(e.call("POST", "/api/v1/tenants/"+tA+"/chat_links", admin, map[string]any{
		"account_id": acct, "alias": "acme-billing", "queue_name": "billing", "title": "Acme billing",
		"subtitle": "We reply within minutes", "greeting_text": "Hi! Tell us about your invoice.", "color": "#7c3aed",
	}), 201).m(t)
	id := l["id"].(string)
	lp := "/public/v1/links/acme-billing"

	// Unpublished: exactly like an unknown alias.
	unknownPage := e.call("GET", "/l/no-such-link", "", nil)
	page := e.call("GET", "/l/acme-billing", "", nil)
	if unknownPage.Status != 404 || page.Status != 404 || string(page.Body) != string(unknownPage.Body) {
		t.Fatalf("unpublished page: %d %q vs %d %q", page.Status, page.Body, unknownPage.Status, unknownPage.Body)
	}
	unknownCfg := e.call("GET", "/public/v1/links/no-such-link/config", "", nil)
	cfg := e.call("GET", lp+"/config", "", nil)
	if cfg.Status != 404 || string(cfg.Body) != string(unknownCfg.Body) {
		t.Fatalf("unpublished config: %d %s", cfg.Status, cfg.Body)
	}
	e.must(e.call("GET", "/l/Bad_Alias", "", nil), 404)

	// Publish.
	l = e.must(e.call("PATCH", "/api/v1/tenants/"+tA+"/chat_links/"+id, admin, map[string]any{"published": true}), 200).m(t)
	if l["live"] != true || l["published_at"] == nil {
		t.Fatalf("published: %v", l)
	}
	page = e.must(e.call("GET", "/l/acme-billing", "", nil), 200)
	h := page.Header
	if !strings.Contains(h.Get("Content-Security-Policy"), "frame-ancestors 'none'") || !strings.Contains(h.Get("Content-Security-Policy"), "script-src 'self'") ||
		h.Get("X-Robots-Tag") != "noindex, nofollow" || h.Get("Referrer-Policy") != "no-referrer" || h.Get("X-Frame-Options") != "DENY" {
		t.Fatalf("page headers: %v", h)
	}
	if strings.Contains(string(page.Body), "Acme billing") {
		t.Fatal("branding must not be templated into the HTML")
	}
	e.must(e.call("GET", "/l/_/link.js", "", nil), 200)
	c := e.must(e.call("GET", lp+"/config", "", nil), 200).m(t)
	if c["title"] != "Acme billing" || c["color"] != "#7c3aed" || c["require_email"] != true || c["require_name"] != true {
		t.Fatalf("config: %v", c)
	}
	// Cross-site use is refused (no CORS on link endpoints).
	e.must(e.call("GET", lp+"/config", "", nil, "Origin", "https://evil.example"), 403)

	s := e.must(e.call("POST", lp+"/sessions", "", map[string]any{}), 200).m(t)
	tok := s["token"].(string)
	// A widget token is not valid on the link, nor the other way round.
	wtok := e.must(e.call("POST", "/public/v1/widgets/"+key+"/sessions", "", map[string]any{}), 200).m(t)["token"].(string)
	e.must(e.call("POST", lp+"/messages", wtok, map[string]any{"text": "hi", "name": "Omar", "email": "omar@example.com"}), 401)
	e.must(e.call("POST", "/public/v1/widgets/"+key+"/messages", tok, map[string]any{"text": "hi"}), 401)

	// Name and e-mail are required before the first message.
	if r := e.must(e.call("POST", lp+"/messages", tok, map[string]any{"text": "hi", "email": "omar@example.com"}), 400).m(t); r["error"] != "name_required" {
		t.Fatalf("no name: %v", r)
	}
	if r := e.must(e.call("POST", lp+"/messages", tok, map[string]any{"text": "hi", "name": "Omar", "email": "not-an-email"}), 400).m(t); r["error"] != "email_required" {
		t.Fatalf("bad email: %v", r)
	}
	r := e.must(e.call("POST", lp+"/messages", tok, map[string]any{"text": "My invoice is wrong", "name": "Omar Synthetic", "email": "omar.synthetic@example.com"}), 201).m(t)
	conv := r["conversation_id"].(string)
	var enq map[string]any
	eventually(t, "enqueue", func() bool {
		if l := e.acd.enqueued(conv); len(l) > 0 {
			enq = l[0]
		}
		return enq != nil
	})
	if enq["queue_name"] != "billing" || enq["channel"] != "chat" {
		t.Fatalf("enqueue: %v", enq)
	}
	sup := e.token(tA, agent2, "supervisor")
	cv := e.must(e.call("GET", "/api/v1/tenants/"+tA+"/conversations/"+conv, sup, nil), 200).m(t)
	if cv["link_id"] != id || cv["queue_name"] != "billing" {
		t.Fatalf("conversation: %v", cv)
	}
	cust := cv["customer"].(map[string]any)
	if cust["display_name"] != "Omar Synthetic" || !strings.Contains(fmt.Sprint(cust), "omar.synthetic@example.com") {
		t.Fatalf("customer: %v", cust)
	}
	// The link's greeting replaces the account's.
	msgs := e.must(e.call("GET", lp+"/conversations/"+conv+"/messages", tok, nil), 200).m(t)
	texts := fmt.Sprint(msgs["items"])
	eventually(t, "greeting", func() bool {
		texts = fmt.Sprint(e.must(e.call("GET", lp+"/conversations/"+conv+"/messages", tok, nil), 200).m(t)["items"])
		return strings.Contains(texts, "Tell us about your invoice")
	})
	if strings.Contains(texts, "Account greeting") {
		t.Fatalf("account greeting on a link chat: %s", texts)
	}
	// A follow-up needs no name; the session resumes the conversation.
	e.must(e.call("POST", lp+"/messages", tok, map[string]any{"conversation_id": conv, "text": "Invoice 123"}), 201)
	if s := e.must(e.call("POST", lp+"/sessions", "", map[string]any{"token": tok}), 200).m(t); s["conversation_id"] != conv {
		t.Fatalf("resume: %v", s)
	}
	// The widget cannot read the link conversation with its own token.
	e.must(e.call("GET", "/public/v1/widgets/"+key+"/conversations/"+conv+"/messages", wtok, nil), 404)

	// A second visitor claiming the same unverified address must be able to
	// chat, without inheriting the first visitor's identity or transcript.
	other := e.must(e.call("POST", lp+"/sessions", "", map[string]any{}), 200).m(t)["token"].(string)
	next := e.must(e.call("POST", lp+"/messages", other, map[string]any{
		"text": "Separate session", "name": "Another visitor", "email": "OMAR.synthetic@example.com",
	}), 201).m(t)["conversation_id"].(string)
	if next == conv {
		t.Fatal("unverified email resumed an unrelated conversation")
	}
	second := e.must(e.call("GET", "/api/v1/tenants/"+tA+"/conversations/"+next, sup, nil), 200).m(t)
	if second["customer_id"] == cv["customer_id"] || strings.Contains(fmt.Sprint(second["customer"]), "omar.synthetic@example.com") {
		t.Fatal("unverified email reassigned the first visitor's identity")
	}
	e.must(e.call("GET", lp+"/conversations/"+conv+"/messages", other, nil), 404)
	e.must(e.call("GET", lp+"/conversations/"+next+"/messages", tok, nil), 404)

	// Expired: gone again, same 404.
	e.admin(`UPDATE chn_chat_links SET expires_at = now() - interval '1 minute' WHERE id = $1`, id)
	if p := e.call("GET", "/l/acme-billing", "", nil); p.Status != 404 || string(p.Body) != string(unknownPage.Body) {
		t.Fatalf("expired page: %d", p.Status)
	}
	e.must(e.call("POST", lp+"/messages", tok, map[string]any{"conversation_id": conv, "text": "still there?"}), 404)
	// Disabled account: gone too.
	e.admin(`UPDATE chn_chat_links SET expires_at = NULL WHERE id = $1`, id)
	e.must(e.call("GET", "/l/acme-billing", "", nil), 200)
	e.must(e.call("PATCH", "/api/v1/tenants/"+tA+"/channel_accounts/"+acct, admin, map[string]any{"enabled": false}), 200)
	e.must(e.call("GET", "/l/acme-billing", "", nil), 404)
}
