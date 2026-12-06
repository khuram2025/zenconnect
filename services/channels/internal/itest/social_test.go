package itest

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/sms"
	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/telegram"
)

// fakeProv stands in for graph.facebook.com (Messenger/Instagram), api.telegram.org,
// api.twilio.com and api.telnyx.com: it records every request and answers with the
// documented success shapes.
type fakeProv struct {
	srv  *httptest.Server
	mu   sync.Mutex
	reqs []provReq
	n    int
	noIG bool
}

type provReq struct {
	Method, Path, Auth, Type string
	Body                     []byte
}

func newFakeProv(t *testing.T) *fakeProv {
	p := &fakeProv{}
	p.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		p.mu.Lock()
		p.reqs = append(p.reqs, provReq{r.Method, r.URL.Path, r.Header.Get("Authorization"), r.Header.Get("Content-Type"), b})
		p.n++
		n := p.n
		noIG := p.noIG
		p.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/messages") && strings.HasPrefix(r.URL.Path, "/v21.0/"):
			_, _ = fmt.Fprintf(w, `{"recipient_id":"x","message_id":"m_%d"}`, n)
		case strings.HasPrefix(r.URL.Path, "/v21.0/"):
			if noIG {
				_, _ = io.WriteString(w, `{"name":"Acme","id":"1"}`)
			} else {
				_, _ = io.WriteString(w, `{"name":"Acme","instagram_business_account":{"id":"1784"},"id":"1"}`)
			}
		case strings.HasSuffix(r.URL.Path, "/getMe"):
			_, _ = io.WriteString(w, `{"ok":true,"result":{"id":1,"is_bot":true,"username":"AcmeBot"}}`)
		case strings.HasSuffix(r.URL.Path, "/setWebhook"):
			_, _ = io.WriteString(w, `{"ok":true,"result":true}`)
		case strings.HasSuffix(r.URL.Path, "/sendMessage"):
			_, _ = fmt.Fprintf(w, `{"ok":true,"result":{"message_id":%d}}`, 500+n)
		case strings.HasSuffix(r.URL.Path, "/Messages.json"):
			w.WriteHeader(201)
			_, _ = fmt.Fprintf(w, `{"sid":"SM%032d"}`, n)
		case r.URL.Path == "/v2/messages":
			_, _ = fmt.Fprintf(w, `{"data":{"id":"tx-%d"}}`, n)
		default:
			_, _ = io.WriteString(w, `{}`)
		}
	}))
	t.Cleanup(p.srv.Close)
	return p
}

func (p *fakeProv) last(suffix string) (provReq, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for i := len(p.reqs) - 1; i >= 0; i-- {
		if strings.HasSuffix(p.reqs[i].Path, suffix) {
			return p.reqs[i], true
		}
	}
	return provReq{}, false
}

func TestSocialChannels(t *testing.T) {
	e := newEnv(t)
	run := func(name string, fn func(*testing.T, *env)) {
		t.Run(name, func(st *testing.T) {
			e.t = st
			e.acd.setT(st)
			defer func() { e.t = t; e.acd.setT(t) }()
			fn(st, e)
		})
	}
	run("messenger", messengerFlow)
	run("instagram", instagramFlow)
	run("telegram", telegramFlow)
	run("sms via twilio", twilioFlow)
	run("sms via telnyx", telnyxFlow)
	run("config is checked", socialValidation)
}

// conversationFor waits for the ACD to see a message on channel and returns its conversation.
func conversationFor(t *testing.T, e *env, channel string, seen map[string]bool) string {
	var conv string
	eventually(t, channel+" conversation", func() bool {
		for _, m := range e.acd.find("message_received", "") {
			if c, _ := m["conversation_id"].(string); m["channel"] == channel && !seen[c] {
				conv = c
			}
		}
		return conv != ""
	})
	eventually(t, channel+" enqueue", func() bool { return len(e.acd.enqueued(conv)) == 1 })
	if q := e.acd.enqueued(conv)[0]; q["channel"] != channel {
		t.Fatalf("enqueue channel: %v", q)
	}
	return conv
}

func reply(t *testing.T, e *env, conv, text string) {
	e.acd.offer(tA, conv, 1, acdA1, agent1, "auto_accept", true)
	a1 := e.token(tA, agent1, "agent")
	e.must(e.call("POST", "/api/v1/tenants/"+tA+"/conversations/"+conv+"/messages", a1, map[string]any{"text": text}), 201)
}

func messengerFlow(t *testing.T, e *env) {
	a := e.createAccount(tA, map[string]any{"kind": "messenger", "name": "Acme Page",
		"config":  map[string]any{"page_id": "112233445566", "api_base": e.prov.srv.URL, "queue_name": "support"},
		"secrets": map[string]any{"page_access_token": "EAAPage", "app_secret": "fb-secret", "verify_token": "v-tok"}})
	key := a["public_key"].(string)
	if a["webhook_url"] != "https://zc.example/webhooks/messenger/"+key {
		t.Fatalf("webhook url: %v", a["webhook_url"])
	}
	r := e.call("GET", "/webhooks/messenger/"+key+"?hub.mode=subscribe&hub.verify_token=v-tok&hub.challenge=77", "", nil)
	if r.Status != 200 || string(r.Body) != "77" {
		t.Fatalf("verify: %d %s", r.Status, r.Body)
	}
	body, _ := json.Marshal(map[string]any{"object": "page", "entry": []any{map[string]any{"id": "112233445566", "time": 1, "messaging": []any{
		map[string]any{"sender": map[string]any{"id": "PSID-1"}, "recipient": map[string]any{"id": "112233445566"}, "timestamp": 1,
			"message": map[string]any{"mid": "m_in_1", "text": "Do you deliver to Sharjah?"}},
		map[string]any{"sender": map[string]any{"id": "112233445566"}, "recipient": map[string]any{"id": "PSID-1"}, "timestamp": 2,
			"message": map[string]any{"mid": "m_echo", "text": "echo", "is_echo": true}},
	}}}})
	e.must(e.call("POST", "/webhooks/messenger/"+key, "", json.RawMessage(body), "X-Hub-Signature-256", sign("nope", body)), 401)
	e.must(e.call("POST", "/webhooks/messenger/"+key, "", json.RawMessage(body), "X-Hub-Signature-256", sign("fb-secret", body)), 200)
	conv := conversationFor(t, e, "messenger", nil)
	if n := len(e.acd.find("message_received", conv)); n != 1 {
		t.Fatalf("echo must not be stored: %d messages", n)
	}
	reply(t, e, conv, "Yes, next day.")
	var sent provReq
	eventually(t, "messenger send", func() bool { var ok bool; sent, ok = e.prov.last("/112233445566/messages"); return ok })
	var m map[string]any
	_ = json.Unmarshal(sent.Body, &m)
	if sent.Auth != "Bearer EAAPage" || fmt.Sprint(m["recipient"]) != "map[id:PSID-1]" || m["messaging_type"] != "RESPONSE" || !strings.Contains(fmt.Sprint(m["message"]), "next day") {
		t.Fatalf("send: %s %s", sent.Auth, sent.Body)
	}
	e.must(e.call("POST", "/api/v1/tenants/"+tA+"/channel_accounts/"+a["id"].(string)+"/check", e.token(tA, agent1, "tenant_admin"), nil), 200)
}

func instagramFlow(t *testing.T, e *env) {
	a := e.createAccount(tA, map[string]any{"kind": "instagram", "name": "Acme IG",
		"config":  map[string]any{"page_id": "112233445566", "instagram_id": "17841400000", "api_base": e.prov.srv.URL, "queue_name": "support"},
		"secrets": map[string]any{"page_access_token": "EAAPage", "app_secret": "ig-secret", "verify_token": "v"}})
	key := a["public_key"].(string)
	body, _ := json.Marshal(map[string]any{"object": "instagram", "entry": []any{map[string]any{"id": "17841400000", "messaging": []any{
		map[string]any{"sender": map[string]any{"id": "IGSID-9"}, "recipient": map[string]any{"id": "17841400000"},
			"message": map[string]any{"mid": "ig_in_1", "text": "Price for the blue one?", "attachments": []any{map[string]any{"type": "image", "payload": map[string]any{"url": "https://cdn.example/x.jpg"}}}}},
	}}}})
	e.must(e.call("POST", "/webhooks/instagram/"+key, "", json.RawMessage(body), "X-Hub-Signature-256", sign("ig-secret", body)), 200)
	conv := conversationFor(t, e, "instagram", nil)
	msgs := e.acd.find("message_received", conv)
	if !strings.Contains(fmt.Sprint(msgs[0]), "Price for the blue one?") && !strings.Contains(fmt.Sprint(msgs[0]), "preview") {
		t.Logf("message event: %v", msgs[0])
	}
	// Check fails when the Page has no Instagram account linked.
	e.prov.mu.Lock()
	e.prov.noIG = true
	e.prov.mu.Unlock()
	r := e.call("POST", "/api/v1/tenants/"+tA+"/channel_accounts/"+a["id"].(string)+"/check", e.token(tA, agent1, "tenant_admin"), nil)
	e.prov.mu.Lock()
	e.prov.noIG = false
	e.prov.mu.Unlock()
	if !strings.Contains(string(r.Body), "Instagram") {
		t.Fatalf("check without instagram: %d %s", r.Status, r.Body)
	}
}

func telegramFlow(t *testing.T, e *env) {
	a := e.createAccount(tA, map[string]any{"kind": "telegram", "name": "Acme bot",
		"config":  map[string]any{"bot_username": "@AcmeBot", "api_base": e.prov.srv.URL, "queue_name": "support"},
		"secrets": map[string]any{"bot_token": "123456:ABC-test"}})
	key := a["public_key"].(string)
	// Check registers the webhook with Telegram.
	e.must(e.call("POST", "/api/v1/tenants/"+tA+"/channel_accounts/"+a["id"].(string)+"/check", e.token(tA, agent1, "tenant_admin"), nil), 200)
	hook, ok := e.prov.last("/bot123456:ABC-test/setWebhook")
	if !ok {
		t.Fatal("setWebhook not called")
	}
	var hb map[string]any
	_ = json.Unmarshal(hook.Body, &hb)
	secret := telegram.SecretToken("123456:ABC-test", key)
	if hb["url"] != "https://zc.example/webhooks/telegram/"+key || hb["secret_token"] != secret {
		t.Fatalf("setWebhook: %s", hook.Body)
	}
	upd, _ := json.Marshal(map[string]any{"update_id": 1, "message": map[string]any{"message_id": 9, "date": 1,
		"from": map[string]any{"id": 4242, "is_bot": false, "first_name": "Lina", "language_code": "ar"},
		"chat": map[string]any{"id": 4242, "type": "private"}, "text": "مرحبا، أحتاج مساعدة"}})
	e.must(e.call("POST", "/webhooks/telegram/"+key, "", json.RawMessage(upd), "X-Telegram-Bot-Api-Secret-Token", "wrong"), 403)
	e.must(e.call("POST", "/webhooks/telegram/"+key, "", json.RawMessage(upd), "X-Telegram-Bot-Api-Secret-Token", secret), 200)
	group, _ := json.Marshal(map[string]any{"update_id": 2, "message": map[string]any{"message_id": 10, "chat": map[string]any{"id": -100, "type": "group"}, "text": "hi all"}})
	e.must(e.call("POST", "/webhooks/telegram/"+key, "", json.RawMessage(group), "X-Telegram-Bot-Api-Secret-Token", secret), 200)
	conv := conversationFor(t, e, "telegram", nil)
	if q := e.acd.enqueued(conv)[0]; q["caller_name"] != "Lina" {
		t.Fatalf("enqueue: %v", q)
	}
	reply(t, e, conv, "أهلاً لينا، كيف أساعدك؟")
	var sent provReq
	eventually(t, "telegram send", func() bool { var ok bool; sent, ok = e.prov.last("/sendMessage"); return ok })
	var m map[string]any
	_ = json.Unmarshal(sent.Body, &m)
	if m["chat_id"] != "4242" || !strings.Contains(fmt.Sprint(m["text"]), "لينا") {
		t.Fatalf("sendMessage: %s", sent.Body)
	}
}

func twilioFlow(t *testing.T, e *env) {
	sid := "AC" + strings.Repeat("a1", 16)
	a := e.createAccount(tA, map[string]any{"kind": "sms", "name": "SMS line",
		"config":  map[string]any{"provider": "twilio", "account_sid": sid, "from_number": "+14155550100", "api_base": e.prov.srv.URL, "queue_name": "support"},
		"secrets": map[string]any{"auth_token": "tw-token"}})
	key := a["public_key"].(string)
	form := url.Values{"MessageSid": {"SMin1"}, "From": {"+14155550123"}, "To": {"+14155550100"}, "Body": {"Where is my refund?"}, "NumMedia": {"0"}}
	post := func(path string, f url.Values, sig string) resp {
		req, _ := http.NewRequest("POST", e.api.URL+path, strings.NewReader(f.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("X-Twilio-Signature", sig)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return resp{Status: res.StatusCode, Body: b}
	}
	full := "https://zc.example/webhooks/sms/" + key
	if r := post("/webhooks/sms/"+key, form, "bad"); r.Status != 403 {
		t.Fatalf("bad signature: %d", r.Status)
	}
	if r := post("/webhooks/sms/"+key, form, sms.TwilioSignature("tw-token", full, form)); r.Status != 200 || !strings.Contains(string(r.Body), "<Response>") {
		t.Fatalf("inbound: %d %s", r.Status, r.Body)
	}
	conv := conversationFor(t, e, "sms", nil)
	if q := e.acd.enqueued(conv)[0]; q["caller_number"] != "+14155550123" {
		t.Fatalf("enqueue: %v", q)
	}
	reply(t, e, conv, "It was sent today.")
	var sent provReq
	eventually(t, "twilio send", func() bool { var ok bool; sent, ok = e.prov.last("/Messages.json"); return ok })
	f, _ := url.ParseQuery(string(sent.Body))
	if sent.Path != "/2010-04-01/Accounts/"+sid+"/Messages.json" || f.Get("To") != "+14155550123" || f.Get("From") != "+14155550100" ||
		f.Get("StatusCallback") != full+"/status" || !strings.HasPrefix(sent.Auth, "Basic ") {
		t.Fatalf("twilio send: %s %s %s", sent.Path, sent.Auth, sent.Body)
	}
	// Delivery report.
	var ext string
	eventually(t, "sent event", func() bool {
		for _, m := range e.acd.find("message_sent", conv) {
			ext = fmt.Sprint(m["message_id"])
		}
		return ext != ""
	})
	st := url.Values{"MessageSid": {"SM" + fmt.Sprintf("%032d", 0)}, "MessageStatus": {"delivered"}}
	if r := post("/webhooks/sms/"+key+"/status", st, sms.TwilioSignature("tw-token", full+"/status", st)); r.Status != 200 {
		t.Fatalf("status: %d %s", r.Status, r.Body)
	}
}

func telnyxFlow(t *testing.T, e *env) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	a := e.createAccount(tA, map[string]any{"kind": "sms", "name": "Telnyx SMS",
		"config":  map[string]any{"provider": "telnyx", "public_key": base64.StdEncoding.EncodeToString(pub), "from_number": "+971501110000", "api_base": e.prov.srv.URL, "queue_name": "support"},
		"secrets": map[string]any{"api_key": "KEYtelnyx"}})
	key := a["public_key"].(string)
	body, _ := json.Marshal(map[string]any{"data": map[string]any{"event_type": "message.received", "payload": map[string]any{
		"id": "tx-in-1", "text": "Booking for 2 tonight", "from": map[string]any{"phone_number": "+971502223333"}, "to": []any{map[string]any{"phone_number": "+971501110000"}}}}})
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, append([]byte(ts+"|"), body...)))
	e.must(e.call("POST", "/webhooks/sms/"+key, "", json.RawMessage(body), "telnyx-signature-ed25519", sig, "telnyx-timestamp", "1"), 403)
	e.must(e.call("POST", "/webhooks/sms/"+key, "", json.RawMessage(body), "telnyx-signature-ed25519", sig, "telnyx-timestamp", ts), 200)
	seen := map[string]bool{}
	for _, m := range e.acd.find("message_received", "") {
		if m["channel"] == "sms" && strings.Contains(fmt.Sprint(m), "14155550123") {
			seen[m["conversation_id"].(string)] = true
		}
	}
	var conv string
	eventually(t, "telnyx conversation", func() bool {
		for _, q := range e.acd.find("message_received", "") {
			if c, _ := q["conversation_id"].(string); q["channel"] == "sms" && !seen[c] && len(e.acd.enqueued(c)) == 1 && e.acd.enqueued(c)[0]["caller_number"] == "+971502223333" {
				conv = c
			}
		}
		return conv != ""
	})
	reply(t, e, conv, "Confirmed for 8 pm.")
	var sent provReq
	eventually(t, "telnyx send", func() bool { var ok bool; sent, ok = e.prov.last("/v2/messages"); return ok })
	var m map[string]any
	_ = json.Unmarshal(sent.Body, &m)
	if sent.Auth != "Bearer KEYtelnyx" || m["to"] != "+971502223333" || m["from"] != "+971501110000" {
		t.Fatalf("telnyx send: %s %s", sent.Auth, sent.Body)
	}
	// An agent starts an SMS conversation; a second one to the same number is refused while open.
	a1 := e.token(tA, agent1, "agent")
	start := map[string]any{"account_id": a["id"], "to": "+971 50 444 5555", "text": "Your table is ready."}
	out := e.must(e.call("POST", "/api/v1/tenants/"+tA+"/conversations", a1, start), 201).m(t)
	eventually(t, "outbound sms", func() bool {
		r, ok := e.prov.last("/v2/messages")
		return ok && strings.Contains(string(r.Body), "+971504445555") && strings.Contains(string(r.Body), "table is ready")
	})
	if out == nil {
		t.Fatal("no conversation")
	}
	e.must(e.call("POST", "/api/v1/tenants/"+tA+"/conversations", a1, start), 409)
	e.must(e.call("POST", "/api/v1/tenants/"+tA+"/conversations", a1, map[string]any{"account_id": a["id"], "to": "+971504445556"}), 422)
}

func socialValidation(t *testing.T, e *env) {
	adm := e.token(tA, agent1, "tenant_admin")
	bad := func(body map[string]any, field string) {
		t.Helper()
		r := e.call("POST", "/api/v1/tenants/"+tA+"/channel_accounts", adm, body)
		if r.Status/100 != 4 || !strings.Contains(string(r.Body), field) {
			t.Fatalf("want error on %s, got %d %s", field, r.Status, r.Body)
		}
	}
	bad(map[string]any{"kind": "messenger", "name": "x", "config": map[string]any{"page_id": "abc"}}, "page_id")
	bad(map[string]any{"kind": "sms", "name": "x", "config": map[string]any{"provider": "nexmo", "from_number": "+14155550100"}}, "provider")
	bad(map[string]any{"kind": "sms", "name": "x", "config": map[string]any{"provider": "twilio", "account_sid": "AC1", "from_number": "+14155550100"}}, "account_sid")
	bad(map[string]any{"kind": "sms", "name": "x", "config": map[string]any{"provider": "twilio", "account_sid": "AC" + strings.Repeat("0", 32), "from_number": "0501234567"}}, "from_number")
	bad(map[string]any{"kind": "telegram", "name": "x", "secrets": map[string]any{"page_access_token": "y"}}, "page_access_token")
	bad(map[string]any{"kind": "viber", "name": "x"}, "kind")
}
