// Package itest runs the channels service end to end: real PostgreSQL with the
// repository's migrations (row-level security as deployed), an embedded NATS
// server with JetStream, a fake ACD on the ADR 0009 subjects, and local
// stand-ins for the WhatsApp Graph API, an IMAP mailbox, an SMTP server and
// ai-gateway. It is skipped when PostgreSQL binaries are not installed.
package itest

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	imapbackend "github.com/emersion/go-imap/backend/memory"
	imapclient "github.com/emersion/go-imap/client"
	imapserver "github.com/emersion/go-imap/server"
	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"
	"github.com/jackc/pgx/v5"
	natsserver "github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"

	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/email"
	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/meta"
	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/sms"
	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/telegram"
	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/webchat"
	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/whatsapp"
	"github.com/khuram2025/zenconnect/services/channels/internal/agents"
	"github.com/khuram2025/zenconnect/services/channels/internal/auth"
	"github.com/khuram2025/zenconnect/services/channels/internal/bot"
	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/events"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/secrets"
	"github.com/khuram2025/zenconnect/services/channels/internal/server"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
	"github.com/khuram2025/zenconnect/services/channels/internal/testpg"
)

const (
	tA     = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"
	tB     = "7a2d1c9f-3e4b-4c6d-9eaf-1b2c3d4e5f60"
	agent1 = "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b10" // web user (JWT sub)
	agent2 = "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b11"
	acdA1  = "11111111-1111-4111-8111-111111111111" // ACD agent ids
	acdA2  = "22222222-2222-4222-8222-222222222222"
)

type env struct {
	t     *testing.T
	ctx   context.Context
	db    testpg.DB
	svc   *core.Service
	bus   *events.NATSBus
	nc    *nats.Conn
	api   *httptest.Server
	priv  ed25519.PrivateKey
	acd   *fakeACD
	graph *fakeGraph
	smtp  *smtpSink
	imap  string // host:port
	ai    *fakeAI
	hub   *webchat.Hub
	prov  *fakeProv // Messenger/Instagram Graph, Telegram, Twilio and Telnyx stand-in (029)
	smsA  *sms.Adapter
	reg   *agents.Registry // AI agents (ADR 0026 bucket, followed from the embedded JetStream)
	integ *fakeInteg       // integrations tool catalogue and invoke stand-in
	inbox *server.InboxHub
}

func newEnv(t *testing.T) *env {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	e := &env{t: t, ctx: ctx}
	e.db = testpg.Start(t)
	e.seed()

	// NATS with JetStream.
	ns, err := natsserver.NewServer(&natsserver.Options{Host: "127.0.0.1", Port: -1, JetStream: true, StoreDir: t.TempDir(), NoLog: true, NoSigs: true})
	if err != nil {
		t.Fatal(err)
	}
	go ns.Start()
	if !ns.ReadyForConnections(10 * time.Second) {
		t.Fatal("nats did not start")
	}
	t.Cleanup(ns.Shutdown)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	if os.Getenv("CHANNELS_TEST_LOG") != "" {
		log = slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelDebug}))
	}
	e.bus, err = events.Connect(ctx, ns.ClientURL(), "", "", log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.bus.Close)
	e.nc, err = nats.Connect(ns.ClientURL())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.nc.Close)

	st, err := store.Open(ctx, e.db.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	box, err := secrets.Parse("k1:" + base64.StdEncoding.EncodeToString(key))
	if err != nil {
		t.Fatal(err)
	}

	e.graph = newFakeGraph(t)
	e.smtp = newSMTPSink(t)
	e.imap = newIMAP(t)
	e.ai = newFakeAI(t)
	e.integ = newFakeInteg(t)
	e.reg = &agents.Registry{Log: log}

	wa := &whatsapp.Adapter{Client: &whatsapp.Client{}}
	e.prov = newFakeProv(t)
	fb := &meta.Adapter{}
	tg := &telegram.Adapter{PublicURL: "https://zc.example"}
	e.smsA = &sms.Adapter{PublicURL: "https://zc.example"}
	e.svc = &core.Service{
		Store: st, Bus: e.bus, Box: box, Log: log, ACDTimeout: time.Second,
		Adapters: map[string]core.Adapter{model.ChannelChat: webchat.Adapter{}, model.ChannelWhatsApp: wa, model.ChannelEmail: &email.Sender{},
			model.ChannelMessenger: fb, model.ChannelInstagram: fb, model.ChannelTelegram: tg, model.ChannelSMS: e.smsA},
		Bot: &bot.Client{BaseURL: e.ai.srv.URL, Token: func(context.Context, string) (string, error) { return "svc-token", nil },
			IntegrationsURL: e.integ.srv.URL, IntegrationsToken: func(context.Context, string) (string, error) { return "svc-integrations", nil }},
		Agents: e.reg,
	}
	if err := e.reg.Follow(ctx, e.bus.JetStream()); err != nil {
		t.Fatal(err)
	}
	e.svc.Background(ctx)
	e.hub = &webchat.Hub{}
	if err := e.bus.Watch(ctx, e.hub.Feed); err != nil {
		t.Fatal(err)
	}
	e.inbox = &server.InboxHub{}
	if err := e.bus.Watch(ctx, e.inbox.Feed); err != nil {
		t.Fatal(err)
	}
	go func() { _ = e.bus.Serve(ctx, e.svc.HandleCommand) }()

	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	e.priv = priv
	keys, _ := auth.ParseJWKS(auth.JWKSFor(pub, "k1"))
	srv := &server.Server{
		Svc: e.svc, Log: log, PublicURL: "https://zc.example", Inbox: e.inbox,
		Verifier: &auth.Verifier{Keys: auth.StaticKeys(keys), Issuer: "zenconnect", Audience: "channels"},
		Webchat:  &webchat.Handler{Svc: e.svc, Tokens: webchat.NewTokens(nil), Hub: e.hub, Log: log},
		WhatsApp: &whatsapp.Handler{Svc: e.svc, Log: log},
		Checkers: map[string]server.Checker{model.ChannelWhatsApp: wa.Check, model.ChannelMessenger: fb.Check, model.ChannelInstagram: fb.Check,
			model.ChannelTelegram: tg.Check, model.ChannelSMS: e.smsA.Check},
		Hooks: map[string]http.HandlerFunc{
			"GET /webhooks/messenger/{key}":   (&meta.Handler{Svc: e.svc, Log: log, Channel: model.ChannelMessenger}).Verify,
			"POST /webhooks/messenger/{key}":  (&meta.Handler{Svc: e.svc, Log: log, Channel: model.ChannelMessenger}).Receive,
			"POST /webhooks/instagram/{key}":  (&meta.Handler{Svc: e.svc, Log: log, Channel: model.ChannelInstagram}).Receive,
			"POST /webhooks/telegram/{key}":   (&telegram.Handler{Svc: e.svc, Log: log}).Receive,
			"POST /webhooks/sms/{key}":        (&sms.Handler{Svc: e.svc, Log: log, Adapter: e.smsA}).Inbound,
			"POST /webhooks/sms/{key}/status": (&sms.Handler{Svc: e.svc, Log: log, Adapter: e.smsA}).Status,
		},
		Media: func(ctx context.Context, a model.Account, s map[string]string, ref string) ([]byte, string, error) {
			return wa.FetchMedia(ctx, a, s, ref)
		},
	}
	e.api = httptest.NewServer(srv.Handler())
	t.Cleanup(e.api.Close)
	e.acd = newFakeACD(t, e.nc)
	time.Sleep(50 * time.Millisecond) // let subscriptions settle
	t.Cleanup(e.svc.Wait)
	return e
}

func (e *env) seed() {
	c, err := pgx.Connect(e.ctx, e.db.AdminURL)
	if err != nil {
		e.t.Fatal(err)
	}
	defer c.Close(e.ctx)
	_, err = c.Exec(e.ctx, `
		INSERT INTO tenants (id, slug, name, sip_domain) VALUES
		  ('`+tA+`', 'acme', 'Acme', 'acme.local'), ('`+tB+`', 'globex', 'Globex', 'globex.local');`)
	if err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) admin(sql string, args ...any) {
	e.t.Helper()
	c, err := pgx.Connect(e.ctx, e.db.AdminURL)
	if err != nil {
		e.t.Fatal(err)
	}
	defer c.Close(e.ctx)
	if _, err := c.Exec(e.ctx, sql, args...); err != nil {
		e.t.Fatal(err)
	}
}

// token mints a web-admin style JWT.
func (e *env) token(tid, sub string, roles ...string) string {
	now := time.Now().Unix()
	claims := map[string]any{"iss": "zenconnect", "sub": sub, "aud": "channels", "tid": tid, "roles": roles,
		"iat": now, "exp": now + 300, "jti": events.UUIDv7()}
	tok, err := auth.Mint(e.priv, "k1", claims)
	if err != nil {
		e.t.Fatal(err)
	}
	return tok
}

type resp struct {
	Status int
	Body   []byte
	Header http.Header
}

func (r resp) json(t *testing.T, v any) {
	t.Helper()
	if err := json.Unmarshal(r.Body, v); err != nil {
		t.Fatalf("decode %s: %v", r.Body, err)
	}
}

func (r resp) m(t *testing.T) map[string]any {
	var m map[string]any
	r.json(t, &m)
	return m
}

func (e *env) call(method, path, tok string, body any, hdr ...string) resp {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequestWithContext(e.ctx, method, e.api.URL+path, rd)
	if tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return resp{Status: res.StatusCode, Body: b, Header: res.Header}
}

func (e *env) must(r resp, status int) resp {
	e.t.Helper()
	if r.Status != status {
		e.t.Fatalf("want %d, got %d: %s", status, r.Status, r.Body)
	}
	return r
}

// createAccount makes a channel account as a tenant admin.
func (e *env) createAccount(tid string, body map[string]any) map[string]any {
	e.t.Helper()
	return e.must(e.call("POST", "/api/v1/tenants/"+tid+"/channel_accounts", e.token(tid, agent1, "tenant_admin"), body), 201).m(e.t)
}

// eventually polls until fn returns true.
func eventually(t *testing.T, what string, fn func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// ---------------------------------------------------------------------------
// Fake ACD
// ---------------------------------------------------------------------------

type fakeACD struct {
	t        *testing.T
	nc       *nats.Conn
	mu       sync.Mutex
	enqueues []map[string]any
	events   []events.Envelope
	reply    func(req map[string]any) map[string]any
	contacts map[string]string // conversation -> contact
	off      bool
}

func newFakeACD(t *testing.T, nc *nats.Conn) *fakeACD {
	a := &fakeACD{t: t, nc: nc, contacts: map[string]string{}}
	sub, err := nc.Subscribe("zc.*.queue.cmd.enqueue", func(m *nats.Msg) {
		a.mu.Lock()
		off := a.off
		a.mu.Unlock()
		if off {
			return // no reply: the ACD looks down
		}
		var env events.Envelope
		_ = json.Unmarshal(m.Data, &env)
		var req map[string]any
		_ = json.Unmarshal(env.Data, &req)
		a.mu.Lock()
		a.enqueues = append(a.enqueues, req)
		conv, _ := req["conversation_id"].(string)
		cid := a.contacts[conv]
		if cid == "" || req["replaces_contact_id"] != nil {
			cid = events.UUIDv7()
			a.contacts[conv] = cid
		}
		rep := map[string]any{"ok": true, "contact_id": cid, "queue_id": "33333333-3333-4333-8333-333333333333", "position": 1}
		if a.reply != nil {
			rep = a.reply(req)
		}
		a.mu.Unlock()
		b, _ := json.Marshal(rep)
		_ = m.Respond(b)
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sub.Unsubscribe() })
	es, err := nc.Subscribe("zc.*.conversation.*", func(m *nats.Msg) {
		var env events.Envelope
		if json.Unmarshal(m.Data, &env) == nil {
			a.mu.Lock()
			a.events = append(a.events, env)
			a.mu.Unlock()
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = es.Unsubscribe() })
	return a
}

func (a *fakeACD) setOff(off bool) {
	a.mu.Lock()
	a.off = off
	a.mu.Unlock()
}

func (a *fakeACD) enqueued(conv string) []map[string]any {
	a.mu.Lock()
	defer a.mu.Unlock()
	var out []map[string]any
	for _, e := range a.enqueues {
		if e["conversation_id"] == conv {
			out = append(out, e)
		}
	}
	return out
}

func (a *fakeACD) contact(conv string) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.contacts[conv]
}

// find returns events of a type (zc.conversation.<typ>) for a conversation.
func (a *fakeACD) find(typ, conv string) []map[string]any {
	a.mu.Lock()
	defer a.mu.Unlock()
	var out []map[string]any
	for _, e := range a.events {
		if e.Type != "zc.conversation."+typ {
			continue
		}
		var d map[string]any
		_ = json.Unmarshal(e.Data, &d)
		if conv == "" || d["conversation_id"] == conv {
			if e.CorrelationID != fmt.Sprint(d["conversation_id"]) && typ != "channel_health" {
				a.t.Errorf("event %s correlationid %q is not the conversation id", e.Type, e.CorrelationID)
			}
			out = append(out, d)
		}
	}
	return out
}

func (a *fakeACD) setT(t *testing.T) {
	a.mu.Lock()
	a.t = t
	a.mu.Unlock()
}

func (a *fakeACD) wait(typ, conv string, n int) []map[string]any {
	a.mu.Lock()
	t := a.t
	a.mu.Unlock()
	t.Helper()
	var got []map[string]any
	eventually(t, fmt.Sprintf("%d %s event(s)", n, typ), func() bool {
		got = a.find(typ, conv)
		return len(got) >= n
	})
	return got
}

// command sends a conversation command as the ACD does (CloudEvents request).
func (a *fakeACD) command(tid, action string, data map[string]any) map[string]any {
	a.t.Helper()
	env, _ := events.New(tid, "conversation.cmd."+action, "", "", data)
	env.Source = "service/acd"
	b, _ := json.Marshal(env)
	m, err := a.nc.Request("zc."+tid+".conversation.cmd."+action, b, 3*time.Second)
	if err != nil {
		a.t.Fatal(err)
	}
	var rep map[string]any
	_ = json.Unmarshal(m.Data, &rep)
	return rep
}

func (a *fakeACD) offer(tid, conv string, attempt int, agentID, userID string, extra ...any) map[string]any {
	d := map[string]any{"conversation_id": conv, "contact_id": a.contact(conv), "queue_id": "33333333-3333-4333-8333-333333333333",
		"attempt": attempt, "agent_id": agentID, "user_id": userID, "offer_timeout_seconds": 30}
	for i := 0; i+1 < len(extra); i += 2 {
		d[extra[i].(string)] = extra[i+1]
	}
	return a.command(tid, "offer", d)
}

// ---------------------------------------------------------------------------
// Fake WhatsApp Graph API
// ---------------------------------------------------------------------------

type fakeGraph struct {
	srv  *httptest.Server
	mu   sync.Mutex
	sent []map[string]any
	auth []string
	fail int // next N sends fail with 503
}

func newFakeGraph(t *testing.T) *fakeGraph {
	g := &fakeGraph{}
	g.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.auth = append(g.auth, r.Header.Get("Authorization"))
		switch {
		case r.Method == "POST" && strings.HasSuffix(r.URL.Path, "/messages"):
			if g.fail > 0 {
				g.fail--
				w.WriteHeader(503)
				_, _ = io.WriteString(w, `{"error":{"message":"Service temporarily unavailable","code":2}}`)
				return
			}
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			body["_path"] = r.URL.Path
			g.sent = append(g.sent, body)
			if body["type"] == "text" && strings.Contains(fmt.Sprint(body["text"]), "trigger-131047") {
				w.WriteHeader(400)
				_, _ = io.WriteString(w, `{"error":{"message":"Re-engagement message","code":131047}}`)
				return
			}
			_, _ = fmt.Fprintf(w, `{"messaging_product":"whatsapp","contacts":[{"input":"%v","wa_id":"%v"}],"messages":[{"id":"wamid.out%d"}]}`, body["to"], body["to"], len(g.sent))
		case r.Method == "GET" && r.URL.Path == "/download/media-1":
			w.Header().Set("Content-Type", "image/jpeg")
			_, _ = w.Write([]byte("JPEGDATA"))
		case r.Method == "GET" && strings.HasSuffix(r.URL.Path, "/media-1"):
			_, _ = fmt.Fprintf(w, `{"url":"%s/download/media-1","mime_type":"image/jpeg","id":"media-1"}`, g.srv.URL)
		case r.Method == "GET":
			_, _ = io.WriteString(w, `{"display_phone_number":"+971 4 000 0000","verified_name":"Acme","id":"1234567890"}`)
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(g.srv.Close)
	return g
}

func (g *fakeGraph) sends() []map[string]any {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]map[string]any(nil), g.sent...)
}

func sign(secret string, body []byte) string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write(body)
	return "sha256=" + hex.EncodeToString(m.Sum(nil))
}

// ---------------------------------------------------------------------------
// SMTP sink and IMAP mailbox
// ---------------------------------------------------------------------------

type smtpSink struct {
	addr string
	mu   sync.Mutex
	msgs []sentMail
}

type sentMail struct {
	From string
	To   []string
	Data []byte
	User string
}

type smtpSession struct {
	s    *smtpSink
	cur  sentMail
	user string
}

func (s *smtpSession) AuthMechanisms() []string { return []string{sasl.Plain} }
func (s *smtpSession) Auth(string) (sasl.Server, error) {
	return sasl.NewPlainServer(func(_, user, pass string) error {
		if pass != "smtp-secret" {
			return errors.New("bad password")
		}
		s.user = user
		return nil
	}), nil
}
func (s *smtpSession) Mail(from string, _ *smtp.MailOptions) error { s.cur.From = from; return nil }
func (s *smtpSession) Rcpt(to string, _ *smtp.RcptOptions) error {
	s.cur.To = append(s.cur.To, to)
	return nil
}
func (s *smtpSession) Data(r io.Reader) error {
	b, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	s.cur.Data, s.cur.User = b, s.user
	s.s.mu.Lock()
	s.s.msgs = append(s.s.msgs, s.cur)
	s.s.mu.Unlock()
	s.cur = sentMail{}
	return nil
}
func (s *smtpSession) Reset()        { s.cur = sentMail{} }
func (s *smtpSession) Logout() error { return nil }

func newSMTPSink(t *testing.T) *smtpSink {
	sink := &smtpSink{}
	srv := smtp.NewServer(smtp.BackendFunc(func(*smtp.Conn) (smtp.Session, error) { return &smtpSession{s: sink}, nil }))
	srv.Domain = "localhost"
	srv.AllowInsecureAuth = true
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	sink.addr = l.Addr().String()
	go func() { _ = srv.Serve(l) }()
	t.Cleanup(func() { _ = srv.Close() })
	return sink
}

func (s *smtpSink) all() []sentMail {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]sentMail(nil), s.msgs...)
}

// newIMAP starts an in-memory IMAP server (user "username", password "password").
func newIMAP(t *testing.T) string {
	srv := imapserver.New(imapbackend.New())
	srv.AllowInsecureAuth = true
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = srv.Serve(l) }()
	t.Cleanup(func() { _ = srv.Close() })
	return l.Addr().String()
}

// appendMail puts a message into the IMAP INBOX, as if a customer sent it.
func (e *env) appendMail(raw string) {
	e.t.Helper()
	c, err := imapclient.Dial(e.imap)
	if err != nil {
		e.t.Fatal(err)
	}
	defer c.Logout()
	if err := c.Login("username", "password"); err != nil {
		e.t.Fatal(err)
	}
	if err := c.Append("INBOX", nil, time.Now(), bytes.NewBufferString(strings.ReplaceAll(raw, "\n", "\r\n"))); err != nil {
		e.t.Fatal(err)
	}
}

// ---------------------------------------------------------------------------
// Fake ai-gateway
// ---------------------------------------------------------------------------

type fakeAI struct {
	srv      *httptest.Server
	mu       sync.Mutex
	requests []map[string]any
	answer   func(n int, req map[string]any) (int, string)
}

func newFakeAI(t *testing.T) *fakeAI {
	f := &fakeAI{}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		req["_auth"] = r.Header.Get("Authorization")
		req["_path"] = r.URL.Path
		f.mu.Lock()
		f.requests = append(f.requests, req)
		n := len(f.requests)
		ans := f.answer
		f.mu.Unlock()
		status, body := 200, `{"output_text":"Hello! How can I help?","stop_reason":"end_turn"}`
		if ans != nil {
			status, body = ans(n, req)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(f.srv.Close)
	return f
}

// ---------------------------------------------------------------------------
// Fake integrations (tool catalogue + invoke, ADR 0023)
// ---------------------------------------------------------------------------

type fakeInteg struct {
	srv     *httptest.Server
	mu      sync.Mutex
	invokes []map[string]any
}

func newFakeInteg(t *testing.T) *fakeInteg {
	f := &fakeInteg{}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == "GET" && strings.HasSuffix(r.URL.Path, "/integrations/tools"):
			_, _ = io.WriteString(w, `{"items":[{"name":"create_booking","kind":"write","capability":"booking"},
			  {"name":"crm_lookup_contact","kind":"read","capability":"contact_lookup"}]}`)
		case r.Method == "POST" && strings.HasSuffix(r.URL.Path, "/invoke"):
			var req map[string]any
			_ = json.NewDecoder(r.Body).Decode(&req)
			req["_auth"] = r.Header.Get("Authorization")
			req["_path"] = r.URL.Path
			f.mu.Lock()
			f.invokes = append(f.invokes, req)
			n := len(f.invokes)
			f.mu.Unlock()
			_, _ = fmt.Fprintf(w, `{"result":{"booking_id":"INST-7741","slot":"Thu 13:00","status":"confirmed"},"grant_id":"grant-%d","run_id":"run-%d","replayed":false}`, n, n)
		default:
			w.WriteHeader(404)
			_, _ = io.WriteString(w, `{"code":"not_found"}`)
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeInteg) calls() []map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]map[string]any(nil), f.invokes...)
}

func (f *fakeAI) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.requests)
}

// ---------------------------------------------------------------------------
// SSE reader (visitor stream)
// ---------------------------------------------------------------------------

func (e *env) stream(path string) (<-chan map[string]any, func()) {
	ctx, cancel := context.WithCancel(e.ctx)
	req, _ := http.NewRequestWithContext(ctx, "GET", e.api.URL+path, nil)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	if res.StatusCode != 200 {
		b, _ := io.ReadAll(res.Body)
		e.t.Fatalf("stream: %d %s", res.StatusCode, b)
	}
	return readSSE(res), cancel
}

// readSSE decodes the data lines of an event stream.
func readSSE(res *http.Response) <-chan map[string]any {
	ch := make(chan map[string]any, 256)
	go func() {
		defer res.Body.Close()
		sc := bufio.NewScanner(res.Body)
		for sc.Scan() {
			line := sc.Text()
			if d, ok := strings.CutPrefix(line, "data: "); ok {
				var m map[string]any
				if json.Unmarshal([]byte(d), &m) == nil {
					select {
					case ch <- m:
					default:
					}
				}
			}
		}
	}()
	return ch
}

func next(t *testing.T, ch <-chan map[string]any, typ string) map[string]any {
	t.Helper()
	return nextWhere(t, ch, typ, nil)
}

// nextWhere skips stream events until one of the type matches ok (nil: any).
func nextWhere(t *testing.T, ch <-chan map[string]any, typ string, ok func(map[string]any) bool) map[string]any {
	t.Helper()
	timeout := time.After(5 * time.Second)
	for {
		select {
		case m := <-ch:
			if m["type"] == typ && (ok == nil || ok(m)) {
				return m
			}
		case <-timeout:
			t.Fatalf("no %s on the visitor stream", typ)
		}
	}
}

func itoa(i int) string { return strconv.Itoa(i) }

func pgxConnect(e *env, url string) (*pgx.Conn, error) { return pgx.Connect(e.ctx, url) }
