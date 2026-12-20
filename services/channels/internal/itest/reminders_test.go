package itest

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/sms"
)

// Reminders (build plan P4-06): scheduled over SMS and a WhatsApp template, sent when due, quiet hours, opt-out
// by STOP that holds on every channel, the do-not-call list, cancel by booking, idempotency and isolation.
func TestReminders(t *testing.T) {
	e := newEnv(t)
	adm := e.token(tA, agent2, "tenant_admin")
	ag := e.token(tA, agent1, "agent")
	base := "/api/v1/tenants/" + tA
	sid := "AC" + strings.Repeat("b2", 16)
	smsAcct := e.createAccount(tA, map[string]any{"kind": "sms", "name": "Reminders SMS",
		"config":  map[string]any{"provider": "twilio", "account_sid": sid, "from_number": "+14155550100", "api_base": e.prov.srv.URL, "queue_name": "support"},
		"secrets": map[string]any{"auth_token": "tw-token"}})
	wa := e.createAccount(tA, map[string]any{"kind": "whatsapp", "name": "WhatsApp main",
		"config":  map[string]any{"phone_number_id": "1234567890", "api_base": e.graph.srv.URL, "queue_name": "support"},
		"secrets": map[string]any{"access_token": "EAAG-test-token", "app_secret": "app-secret", "verify_token": "verify-me"}})
	// No quiet hours to start with; the WhatsApp template takes the name and the text.
	set := e.must(e.call("PUT", base+"/reminder_settings", adm, map[string]any{"enabled": true, "time_zone": "Asia/Riyadh",
		"quiet_start": "00:00", "quiet_end": "00:00", "whatsapp_template": "appointment_reminder", "whatsapp_language": "en"}), 200).m(t)
	if set["time_zone"] != "Asia/Riyadh" || set["whatsapp_template"] != "appointment_reminder" {
		t.Fatalf("settings %v", set)
	}
	e.must(e.call("PUT", base+"/reminder_settings", ag, map[string]any{"enabled": true, "time_zone": "UTC", "quiet_start": "21:00", "quiet_end": "08:00"}), 403)
	e.must(e.call("PUT", base+"/reminder_settings", adm, map[string]any{"enabled": true, "time_zone": "Mars/Base", "quiet_start": "21:00", "quiet_end": "08:00"}), 422)

	now := time.Now().UTC()
	schedule := func(tok string, body map[string]any, status int) map[string]any {
		t.Helper()
		if _, ok := body["send_at"]; !ok {
			body["send_at"] = now.Format(time.RFC3339)
		}
		return e.must(e.call("POST", base+"/reminders", tok, body), status).m(t)
	}
	get := func(id string) map[string]any {
		t.Helper()
		for _, it := range e.must(e.call("GET", base+"/reminders?limit=200", adm, nil), 200).m(t)["items"].([]any) {
			if m := it.(map[string]any); m["id"] == id {
				return m
			}
		}
		t.Fatalf("reminder %s not listed", id)
		return nil
	}

	// SMS, due now: sent through the outbox as a closed conversation.
	r1 := schedule(ag, map[string]any{"channel": "sms", "to": "+1 415 555 0123", "customer_name": "Layla",
		"text": "Reminder: your router installation is tomorrow at 10:00.", "ref_object": "booking", "ref_id": "BK-1001", "idempotency_key": "k1"}, 201)
	if r1["to"] != "+14155550123" || r1["status"] != "scheduled" || r1["source"] != "person" {
		t.Fatalf("scheduled %v", r1)
	}
	// The same key again returns the first reminder.
	if again := schedule(ag, map[string]any{"channel": "sms", "to": "+14155550123", "text": "other", "idempotency_key": "k1"}, 200); again["id"] != r1["id"] {
		t.Fatalf("idempotency: %v", again)
	}
	e.svc.RemindersOnce(e.ctx)
	var sent provReq
	eventually(t, "reminder sms", func() bool {
		r, ok := e.prov.last("/Messages.json")
		if ok && strings.Contains(string(r.Body), "router+installation") {
			sent = r
			return true
		}
		return false
	})
	f, _ := url.ParseQuery(string(sent.Body))
	if f.Get("To") != "+14155550123" || f.Get("From") != "+14155550100" {
		t.Fatalf("sms %s", sent.Body)
	}
	got := get(r1["id"].(string))
	if got["status"] != "sent" || got["conversation_id"] == nil || got["sent_at"] == nil {
		t.Fatalf("after send %v", got)
	}
	conv := e.must(e.call("GET", base+"/conversations/"+got["conversation_id"].(string), adm, nil), 200).m(t)
	if conv["status"] != "closed" || conv["close_reason"] != "reminder" {
		t.Fatalf("conversation %v", conv)
	}

	// WhatsApp: the company's template with the name and the text.
	r2 := schedule(ag, map[string]any{"channel": "whatsapp", "to": "+971501112222", "customer_name": "Omar", "text": "Your booking is on Sunday at 09:30."}, 201)
	e.svc.RemindersOnce(e.ctx)
	eventually(t, "reminder template", func() bool {
		for _, s := range e.graph.sends() {
			if s["to"] == "971501112222" && s["type"] == "template" {
				tpl := fmt.Sprint(s["template"])
				return strings.Contains(tpl, "appointment_reminder") && strings.Contains(tpl, "Omar") && strings.Contains(tpl, "Sunday at 09:30")
			}
		}
		return false
	})
	if g := get(r2["id"].(string)); g["status"] != "sent" {
		t.Fatalf("whatsapp %v", g)
	}

	// STOP over SMS opts the customer out of every channel: SMS and WhatsApp reminders to the number are skipped.
	key := smsAcct["public_key"].(string)
	full := "https://zc.example/webhooks/sms/" + key
	stop := url.Values{"MessageSid": {"SMstop1"}, "From": {"+14155550123"}, "To": {"+14155550100"}, "Body": {"STOP"}, "NumMedia": {"0"}}
	req, _ := http.NewRequest("POST", e.api.URL+"/webhooks/sms/"+key, strings.NewReader(stop.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("X-Twilio-Signature", sms.TwilioSignature("tw-token", full, stop))
	if res, err := http.DefaultClient.Do(req); err != nil || res.StatusCode != 200 {
		t.Fatalf("stop: %v %v", res, err)
	} else {
		res.Body.Close()
	}
	r3 := schedule(ag, map[string]any{"channel": "sms", "to": "+14155550123", "text": "Second reminder."}, 201)
	r4 := schedule(ag, map[string]any{"channel": "whatsapp", "to": "+14155550123", "text": "Second reminder."}, 201)
	e.svc.RemindersOnce(e.ctx)
	for _, id := range []string{r3["id"].(string), r4["id"].(string)} {
		if g := get(id); g["status"] != "skipped" || !strings.HasPrefix(fmt.Sprint(g["reason"]), "opted_out") {
			t.Fatalf("after STOP %v", g)
		}
	}
	cust := e.must(e.call("GET", base+"/customers?q=4155550123", adm, nil), 200).m(t)["items"].([]any)
	if len(cust) != 1 {
		t.Fatalf("customers %v", cust)
	}
	cid := cust[0].(map[string]any)["id"].(string)
	if c := e.must(e.call("GET", base+"/customers/"+cid, adm, nil), 200).m(t); c["messages_opted_out_at"] == nil {
		t.Fatalf("opt-out not shown %v", c)
	}
	// Staff can clear it (the customer asked again); then reminders go out again.
	e.must(e.call("PATCH", base+"/customers/"+cid, adm, map[string]any{"messages_opt_out": false}), 200)
	r5 := schedule(ag, map[string]any{"channel": "sms", "to": "+14155550123", "text": "Third reminder."}, 201)
	e.svc.RemindersOnce(e.ctx)
	if g := get(r5["id"].(string)); g["status"] != "sent" {
		t.Fatalf("after opt-in %v", g)
	}

	// A number on the internal do-not-call list gets no reminder.
	e.admin(`INSERT INTO dialer_dnc (tenant_id, list, phone_e164, source) VALUES ($1, 'internal', '+14155550999', 'api')`, tA)
	r6 := schedule(ag, map[string]any{"channel": "sms", "to": "+14155550999", "text": "Hello."}, 201)
	e.svc.RemindersOnce(e.ctx)
	if g := get(r6["id"].(string)); g["status"] != "skipped" || !strings.HasPrefix(fmt.Sprint(g["reason"]), "do_not_call") {
		t.Fatalf("dnc %v", g)
	}

	// Quiet hours around now (Riyadh): a reminder waits for their end, or is refused when that is after not_after.
	loc, _ := time.LoadLocation("Asia/Riyadh")
	ln := now.In(loc)
	qs, qe := ln.Add(-time.Hour).Format("15:04"), ln.Add(time.Hour).Format("15:04")
	e.must(e.call("PUT", base+"/reminder_settings", adm, map[string]any{"enabled": true, "time_zone": "Asia/Riyadh",
		"quiet_start": qs, "quiet_end": qe, "whatsapp_template": "appointment_reminder", "whatsapp_language": "en"}), 200)
	r7 := schedule(ag, map[string]any{"channel": "sms", "to": "+14155550124", "text": "Quiet.", "ref_object": "booking", "ref_id": "BK-2002"}, 201)
	due, _ := time.Parse(time.RFC3339, r7["due_at"].(string))
	if d := due.Sub(now); d < 55*time.Minute || d > 65*time.Minute {
		t.Fatalf("due after quiet hours: %v (%v)", r7["due_at"], d)
	}
	schedule(ag, map[string]any{"channel": "sms", "to": "+14155550124", "text": "Too late.", "not_after": now.Add(30 * time.Minute).Format(time.RFC3339)}, 422)

	// The booking changed: its reminders are cancelled; a sent one is untouched.
	e.must(e.call("POST", base+"/reminders/"+r7["id"].(string)+"/cancel", ag, nil), 200)
	e.must(e.call("POST", base+"/reminders/"+r7["id"].(string)+"/cancel", ag, nil), 409)
	if g := get(r7["id"].(string)); g["status"] != "cancelled" {
		t.Fatalf("cancel %v", g)
	}
	if out, err := e.svc.CancelReminders(e.ctx, tA, "", "booking", "BK-1001", "booking changed"); err != nil || len(out) != 0 {
		t.Fatalf("a sent reminder was cancelled: %v %v", out, err)
	}

	// Validation, roles and other companies.
	schedule(ag, map[string]any{"channel": "fax", "to": "+14155550123", "text": "x"}, 422)
	schedule(ag, map[string]any{"channel": "sms", "to": "0501234567", "text": "x"}, 422)
	schedule(ag, map[string]any{"channel": "sms", "to": "+14155550123", "text": "card 4111111111111111"}, 422)
	schedule(ag, map[string]any{"channel": "sms", "to": "+14155550123", "text": "x", "send_at": now.Add(-time.Hour).Format(time.RFC3339)}, 422)
	e.must(e.call("GET", base+"/reminders", ag, nil), 403)
	other := e.must(e.call("GET", "/api/v1/tenants/"+tB+"/reminders", e.token(tB, agent2, "tenant_admin"), nil), 200).m(t)
	if len(other["items"].([]any)) != 0 {
		t.Fatalf("tenant B sees %v", other)
	}
	e.must(e.call("POST", "/api/v1/tenants/"+tB+"/reminders/"+r1["id"].(string)+"/cancel", e.token(tB, agent2, "tenant_admin"), nil), 409)
	_ = wa
}
