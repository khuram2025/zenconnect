// Package itest runs conv-intel end to end: a real PostgreSQL with every
// migration applied (row-level security as deployed), an in-process NATS
// server with JetStream, a stand-in for pbx-control's media gateway that
// streams stereo call audio over the WebSocket, the mock speech provider,
// and a stand-in AI gateway. It skips when PostgreSQL binaries are missing.
package itest

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5"
	natsserver "github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/actions"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/auth"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/engine"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/events"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/gateway"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/knowledge"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/media"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/recfile"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/server"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/speech"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/testpg"
)

type tenant struct {
	id, domain string
	users      map[string]string // extension -> web user id (agent)
}

type env struct {
	t        *testing.T
	ctx      context.Context
	admin    *pgx.Conn
	priv     ed25519.PrivateKey
	srv      *httptest.Server
	nc       *nats.Conn
	js       jetstream.JetStream
	mock     *speech.Mock
	eng      *engine.Engine
	gwBodies chan string
	events   chan *nats.Msg
	acts     *actions.Client // copilot actions; tests set BaseURL to a fake integrations service
	st       *store.Store
	kb       *knowledge.Indexer
}

// startApprovalWait is the copilot approval wait of servers that start() makes (0: not routed).
var startApprovalWait time.Duration

func seedTenant(t *testing.T, ctx context.Context, admin *pgx.Conn, slug string) tenant {
	t.Helper()
	tn := tenant{domain: slug + ".test", users: map[string]string{}}
	if err := admin.QueryRow(ctx, `INSERT INTO tenants (slug, name, sip_domain) VALUES ($1, $1, $2) RETURNING id::text`, slug, tn.domain).Scan(&tn.id); err != nil {
		t.Fatal(err)
	}
	for _, ext := range []string{"1001", "1002"} {
		var sub int64
		if err := admin.QueryRow(ctx, `INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name)
		  VALUES ($1, $2, $3, repeat('0', 32), repeat('0', 32), 'User ' || $2) RETURNING id`, tn.id, ext, tn.domain).Scan(&sub); err != nil {
			t.Fatal(err)
		}
		var uid string
		if err := admin.QueryRow(ctx, `INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id)
		  VALUES ($1, $2, 'Agent ' || $3, '$argon2id$dummy', ARRAY['agent'], $4) RETURNING id::text`,
			tn.id, "a"+ext+"@"+tn.domain, ext, sub).Scan(&uid); err != nil {
			t.Fatal(err)
		}
		if _, err := admin.Exec(ctx, `INSERT INTO acd_agents (tenant_id, sip_subscriber_id, user_id, display_name) VALUES ($1, $2, $3, 'Agent ' || $4)`,
			tn.id, sub, uid, ext); err != nil {
			t.Fatal(err)
		}
		tn.users[ext] = uid
	}
	return tn
}

func (e *env) token(tid, sub string, roles ...string) string {
	now := time.Now()
	c := map[string]any{"iss": "zenconnect", "sub": sub, "aud": "conv-intel", "tid": tid, "roles": roles,
		"iat": now.Unix(), "exp": now.Add(4 * time.Minute).Unix(), "jti": fmt.Sprint(now.UnixNano())}
	tok, err := auth.Mint(e.priv, "k1", c)
	if err != nil {
		e.t.Fatal(err)
	}
	return tok
}

func (e *env) do(method, path, tok string, body any) (int, map[string]any) {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequestWithContext(e.ctx, method, e.srv.URL+path, rd)
	if tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	var out map[string]any
	_ = json.Unmarshal(b, &out)
	return resp.StatusCode, out
}

var translateRe = regexp.MustCompile(`(?s)<to>([a-z-]+)</to>\s*<text>(.*)</text>`)

// fakeTranslations: what the fake model answers for the live translation test (P2-10).
var fakeTranslations = map[string]string{
	"الانترنت عندي يقطع من الصبح، رقم الطلب ORD-12345":  "My internet has been dropping since the morning, order number ORD-12345",
	"I'm sorry about that, let me check your line now.": "أنا آسف على ذلك، دعني أفحص خطك الآن.",
}

// fakeGateway answers like services/ai-gateway: a real-looking provider for
// tenant "real", the offline mock for everyone else. It records every
// request body so the test can prove no card number reached a model.
func fakeGateway(realTenant string, bodies chan string) *httptest.Server {
	artRe := regexp.MustCompile(`<article id="([^"]+)"`)
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		select {
		case bodies <- string(b):
		default:
		}
		var req struct {
			Route    string `json:"route"`
			System   string `json:"system"`
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		_ = json.Unmarshal(b, &req)
		if strings.HasSuffix(r.URL.Path, "/ai/tool_authorizations") {
			fakeAuthorize(w, b)
			return
		}
		if os.Getenv("CONV_INTEL_IT_VERBOSE") != "" && req.Route == "copilot" {
			fmt.Fprintln(os.Stderr, "COPILOT REQUEST:", req.Messages[0].Content)
		}
		w.Header().Set("Content-Type", "application/json")
		if !strings.Contains(r.URL.Path, realTenant) {
			_ = json.NewEncoder(w).Encode(map[string]any{"output_text": "mock reply: hi", "provider": "mock-local", "model": "mock", "stop_reason": "end_turn"})
			return
		}
		var out any
		switch req.Route {
		case "translate": // live translation (P2-10)
			m := translateRe.FindStringSubmatch(req.Messages[0].Content)
			if m == nil {
				break
			}
			if strings.Contains(m[2], "SLOW") {
				time.Sleep(2 * time.Second)
			}
			t, ok := fakeTranslations[m[2]]
			if !ok {
				t = "[" + m[1] + "] " + m[2]
			}
			out = map[string]any{"translation": t}
		case "copilot":
			cites := []string{"not-offered"}
			if m := artRe.FindStringSubmatch(req.Messages[0].Content); m != nil {
				cites = append(cites, m[1])
			}
			if strings.Contains(req.System, "Write ONE short reply") { // copilot reply (P2-09)
				if strings.Contains(req.Messages[0].Content, "<language>ar</language>") {
					out = map[string]any{"reply": "أعتذر عن الانقطاع، سأحجز لك زيارة فني.", "english": "Sorry about the drops, I will book a technician visit for you.", "citations": cites}
				} else {
					out = map[string]any{"reply": "Sorry about the drops. I will book a technician visit for you.", "english": "ignored for English", "citations": cites}
				}
				break
			}
			out = map[string]any{"suggestions": []map[string]any{
				{"kind": "reply", "title": "Offer a router restart", "text": "Ask the customer to restart the router for 30 seconds while you check the line.", "citations": cites},
				{"kind": "take_payment", "title": "bad kind", "text": "dropped"},
			}}
		case "call-summary":
			out = map[string]any{"summary": "Customer reported repeated internet drops and threatened to cancel. Agent booked an engineer for tomorrow 9-11.",
				"disposition": "follow_up", "reason": "technical", "fields": map[string]string{"reason": "Internet drops", "resolution": "Engineer booked", "follow_up": "Engineer visit tomorrow 9-11", "customer_sentiment": "negative"}}
		case "call-insights":
			out = map[string]any{"reason": "Repeated internet drops", "topics": []string{"Internet Outage", "Engineer Visit", "Internet Outage"},
				"action_items": []map[string]any{{"owner": "company", "text": "Engineer visit tomorrow 9-11", "due": "tomorrow"}, {"owner": "boss", "text": "x"}}}
		case "qa-score":
			if strings.Contains(req.System, "supervisor coach an agent") { // coaching moments (ADR 0060)
				out = map[string]any{"moments": []map[string]any{
					{"kind": "improve", "title": "Sent the customer elsewhere", "quote": "you have to write an e-mail for that", "what": "The customer had called three times and was told to write.",
						"suggestion": "Next time, open the case yourself while the customer is on the line."},
					{"kind": "improve", "title": "Invented", "quote": "I cannot be bothered", "what": "x", "suggestion": "y"},
					{"kind": "praise", "title": "Sounded cheerful", "quote": "how can I help", "what": "A warm greeting.", "suggestion": "Keep it up."},
				}}
				break
			}
			out = map[string]any{"answers": []map[string]any{
				{"criterion_id": "understood_need", "value": "yes", "quote": "Let me check the router reset steps for you", "reason": "checked"},
				{"criterion_id": "empathy", "value": "yes", "quote": "I'm sorry to hear that", "reason": "apologised"},
				{"criterion_id": "resolved_or_next_step", "value": "yes", "quote": "I've booked an engineer for tomorrow between 9 and 11", "reason": "next step"},
				{"criterion_id": "accurate_info", "value": 4, "quote": "this quote is invented", "reason": "clear"},
			}}
		}
		text, _ := json.Marshal(out)
		_ = json.NewEncoder(w).Encode(map[string]any{"output_text": string(text), "provider": "claude", "model": "claude-sonnet-5-5", "stop_reason": "end_turn"})
	}))
}

func start(t *testing.T, realTenant string, dbURL string, recDir string) *env {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	if os.Getenv("CONV_INTEL_IT_VERBOSE") != "" {
		log = slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelDebug}))
	}
	ns, err := natsserver.NewServer(&natsserver.Options{Host: "127.0.0.1", Port: -1, JetStream: true, StoreDir: t.TempDir(), NoLog: true, NoSigs: true})
	if err != nil {
		t.Fatal(err)
	}
	go ns.Start()
	if !ns.ReadyForConnections(10 * time.Second) {
		t.Fatal("nats not ready")
	}
	t.Cleanup(ns.Shutdown)
	nc, err := nats.Connect(ns.ClientURL())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(nc.Close)
	js, _ := jetstream.New(nc)
	// pbx-control owns ZC_CALL (ADR 0004); create it the way it does.
	if _, err := js.CreateOrUpdateStream(ctx, jetstream.StreamConfig{Name: "ZC_CALL", Subjects: []string{"zc.*.call.*"}}); err != nil {
		t.Fatal(err)
	}
	// channels owns ZC_CONVERSATION (ADR 0009).
	if _, err := js.CreateOrUpdateStream(ctx, jetstream.StreamConfig{Name: "ZC_CONVERSATION", Subjects: []string{
		"zc.*.conversation.message_received", "zc.*.conversation.message_sent", "zc.*.conversation.accepted",
		"zc.*.conversation.ended"}}); err != nil {
		t.Fatal(err)
	}
	// The voice runtime owns ZC_VOICE (ADR 0011 section 4).
	if _, err := js.CreateOrUpdateStream(ctx, jetstream.StreamConfig{Name: "ZC_VOICE", Subjects: []string{"zc.*.voice.*"}}); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(ctx, dbURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Pool.Close)
	bus, err := events.Connect(ctx, ns.ClientURL(), "", "", log)
	if err != nil {
		t.Fatal(err)
	}
	bus.Start(ctx)
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	e := &env{t: t, ctx: ctx, priv: priv, nc: nc, js: js, mock: speech.NewMock(nil), gwBodies: make(chan string, 1000), events: make(chan *nats.Msg, 5000),
		acts: &actions.Client{Token: gateway.StaticToken("svc"), CacheFor: time.Millisecond}}
	gw := fakeGateway(realTenant, e.gwBodies)
	t.Cleanup(gw.Close)

	eng := engine.New(st, bus, log)
	eng.Speech = &speech.Router{Providers: []speech.Recognizer{e.mock}}
	eng.Gateway = &gateway.Client{BaseURL: gw.URL, Token: gateway.StaticToken("dev")}
	eng.TokenKey = []byte("test-media-key")
	eng.RecordingsDir = recDir
	if eng.RecordingKeys, err = recfile.ParseKeys("k1:" + base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{3}, 32))); err != nil {
		t.Fatal(err)
	}
	eng.ModelInterval = 0
	eng.Actions = e.acts
	e.eng = eng
	ver := &auth.Verifier{Issuer: "zenconnect", Audience: "conv-intel", Keys: auth.StaticKeys{"k1": pub}}
	e.st = st
	e.kb = &knowledge.Indexer{Store: st, Log: log, Interval: 200 * time.Millisecond}
	go e.kb.Run(ctx)
	srv := &server.Server{Store: st, Engine: eng, Actions: e.acts, Pub: bus, Verifier: ver, Log: log, ApprovalWait: startApprovalWait,
		Media: &media.Handler{Engine: eng, Speech: eng.Speech, Log: log},
		STT:   &media.STT{Speech: eng.Speech, Log: log},
		KB:    e.kb, FetchPolicy: knowledge.FetchPolicy{AllowPrivate: true}}
	e.srv = httptest.NewServer(srv.Handler())
	t.Cleanup(e.srv.Close)
	eng.MediaURL = "ws" + strings.TrimPrefix(e.srv.URL, "http") + "/media/v1/streams"
	eng.Media = testMedia{bus: bus}
	bus.ConsumeCalls(ctx, func(ev events.CallEvent) bool { return eng.OnCallEvent(ctx, ev) })
	bus.ConsumeConversations(ctx, func(ev events.ConversationEvent) bool { return eng.OnConversationEvent(ctx, ev) })
	bus.ConsumeVoice(ctx, func(ev events.VoiceEvent) bool { return eng.OnVoiceEvent(ctx, ev) })
	go eng.Run(ctx)
	if _, err := nc.ChanSubscribe("zc.*.insight.>", e.events); err != nil {
		t.Fatal(err)
	}
	return e
}

type testMedia struct{ bus *events.Bus }

func (m testMedia) StartMedia(ctx context.Context, tid, callID, url, token string) (string, error) {
	var r struct {
		OK       bool   `json:"ok"`
		StreamID string `json:"stream_id"`
	}
	err := m.bus.Request(ctx, tid, "media_stream_start", callID, map[string]any{"call_id": callID, "mode": "listen", "legs": "both",
		"sample_rate": 16000, "url": url, "token": token}, &r)
	if err == nil && !r.OK {
		err = fmt.Errorf("refused")
	}
	return r.StreamID, err
}

func (m testMedia) StopMedia(ctx context.Context, tid, callID, streamID string) error { return nil }

func (e *env) publishCall(tid, name string, data map[string]any) {
	e.t.Helper()
	env := map[string]any{"specversion": "1.0", "id": events.UUIDv7(), "type": "zc.call." + name, "source": "service/pbx-control",
		"time": time.Now().UTC(), "tenantid": tid, "correlationid": data["call_id"], "datacontenttype": "application/json",
		"dataschema": "zc.call." + name + "/v1", "data": data}
	b, _ := json.Marshal(env)
	if _, err := e.js.Publish(e.ctx, "zc."+tid+".call."+name, b); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) publishConversation(tid, name string, data map[string]any) {
	e.t.Helper()
	env := map[string]any{"specversion": "1.0", "id": events.UUIDv7(), "type": "zc.conversation." + name, "source": "service/channels",
		"time": time.Now().UTC(), "tenantid": tid, "correlationid": data["conversation_id"], "datacontenttype": "application/json",
		"dataschema": "zc.conversation." + name + "/v1", "data": data}
	b, _ := json.Marshal(env)
	if _, err := e.js.Publish(e.ctx, "zc."+tid+".conversation."+name, b); err != nil {
		e.t.Fatal(err)
	}
}

// publishVoice publishes a voice runtime event (id "" for a new one).
func (e *env) publishVoice(tid, name, id string, data map[string]any) {
	e.t.Helper()
	if id == "" {
		id = events.UUIDv7()
	}
	env := map[string]any{"specversion": "1.0", "id": id, "type": "zc.voice." + name, "source": "service/voice-agent",
		"time": time.Now().UTC(), "tenantid": tid, "correlationid": data["call_id"], "datacontenttype": "application/json",
		"dataschema": "zc.voice." + name + "/v1", "data": data}
	b, _ := json.Marshal(env)
	if _, err := e.js.Publish(e.ctx, "zc."+tid+".voice."+name, b); err != nil {
		e.t.Fatal(err)
	}
}

// ---------- audio ----------

const rate = 16000

func tone(ms int) []int16 {
	n := rate * ms / 1000
	out := make([]int16, n)
	for i := range out {
		out[i] = int16(9000 * math.Sin(2*math.Pi*200*float64(i)/rate))
	}
	return out
}

func quiet(ms int) []int16 {
	out := make([]int16, rate*ms/1000)
	for i := range out {
		out[i] = int16(i%5 - 2)
	}
	return out
}

// turn is one speaker's utterance followed by a pause.
type turn struct {
	speaker string // customer (left) or agent (right)
	ms      int
}

func stereo(turns []turn) []int16 {
	var out []int16
	for _, tr := range turns {
		speech := tone(tr.ms)
		gap := quiet(700)
		for i := range speech {
			l, r := quiet(1)[0], int16(0)
			if tr.speaker == "customer" {
				l, r = speech[i], 1
			} else {
				l, r = 1, speech[i]
			}
			out = append(out, l, r)
		}
		for i := range gap {
			out = append(out, gap[i], gap[i])
		}
	}
	return out
}

func sendAudio(ctx context.Context, c *websocket.Conn, pcm []int16) error {
	frame := rate / 50 * 2 // 20 ms stereo
	for i := 0; i < len(pcm); i += frame {
		if err := c.Write(ctx, websocket.MessageBinary, speech.PCMToBytes(pcm[i:min(i+frame, len(pcm))])); err != nil {
			return err
		}
	}
	return nil
}

// fakeMediaGateway answers call.cmd.media_stream_start like pbx-control and
// then streams the call's audio to conv-intel.
func (e *env) fakeMediaGateway(audio func(ctx context.Context, c *websocket.Conn) error) chan error {
	done := make(chan error, 4)
	sub, err := e.nc.Subscribe("zc.*.call.cmd.media_stream_start", func(m *nats.Msg) {
		var env struct {
			TenantID string `json:"tenantid"`
			Data     struct {
				CallID string `json:"call_id"`
				URL    string `json:"url"`
				Token  string `json:"token"`
				Legs   string `json:"legs"`
			} `json:"data"`
		}
		_ = json.Unmarshal(m.Data, &env)
		_ = m.Respond([]byte(`{"ok":true,"stream_id":"ms-1"}`))
		go func() {
			c, _, err := websocket.Dial(e.ctx, env.Data.URL, nil)
			if err != nil {
				done <- err
				return
			}
			defer c.CloseNow()
			start, _ := json.Marshal(map[string]any{"type": "start", "stream_id": "ms-1", "call_id": env.Data.CallID, "tenant_id": env.TenantID,
				"sample_rate": rate, "channels": 2, "legs": env.Data.Legs, "token": env.Data.Token})
			if err := c.Write(e.ctx, websocket.MessageText, start); err != nil {
				done <- err
				return
			}
			err = audio(e.ctx, c)
			_ = c.Write(e.ctx, websocket.MessageText, []byte(`{"type":"stop"}`))
			time.Sleep(200 * time.Millisecond)
			done <- err
		}()
	})
	if err != nil {
		e.t.Fatal(err)
	}
	_ = sub.AutoUnsubscribe(1) // one call only: later calls get no live audio
	return done
}

func (e *env) waitFor(what string, timeout time.Duration, cond func() bool) {
	e.t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	e.t.Fatalf("timed out waiting for %s", what)
}

func collectEvents(ch chan *nats.Msg) map[string][]map[string]any {
	out := map[string][]map[string]any{}
	for {
		select {
		case m := <-ch:
			var env events.Envelope
			_ = json.Unmarshal(m.Data, &env)
			var d map[string]any
			_ = json.Unmarshal(env.Data, &d)
			out[strings.TrimPrefix(env.Type, "zc.insight.")] = append(out[strings.TrimPrefix(env.Type, "zc.insight.")], d)
			d["_raw"] = string(m.Data)
		default:
			return out
		}
	}
}

var cardDigits = regexp.MustCompile(`4111|1111`)

// uuids and timestamps are taken out before looking for card digits: random
// event and article ids, and the nanoseconds of an event's "time", contain
// "1111" now and then.
var uuids = regexp.MustCompile(`[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}`)
var timestamps = regexp.MustCompile(`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})`)

func hasCardDigits(s string) bool {
	return cardDigits.MatchString(timestamps.ReplaceAllString(uuids.ReplaceAllString(s, ""), ""))
}

// ---------- the test ----------

func TestConversationIntelligence(t *testing.T) {
	db := testpg.Start(t)
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	a := seedTenant(t, ctx, admin, "acme")
	b := seedTenant(t, ctx, admin, "beta")
	recDir := t.TempDir()
	e := start(t, a.id, db.AppURL, recDir)
	adminA := e.token(a.id, "admin-a", "tenant_admin")
	supA := e.token(a.id, "sup-a", "supervisor")
	svcA := e.token(a.id, "service:voice-agent")
	agent1001 := e.token(a.id, a.users["1001"], "agent")
	agent1002 := e.token(a.id, a.users["1002"], "agent")

	// Knowledge article the copilot should find.
	code, art := e.do("POST", "/api/v1/tenants/"+a.id+"/knowledge/articles", adminA, map[string]any{
		"title": "Internet keeps dropping", "tags": []string{"internet", "router", "broadband"},
		"body": "If the internet connection keeps dropping, restart the router: unplug it for 30 seconds, plug it back in and wait two minutes. If drops continue, book an engineer visit."})
	if code != 201 {
		t.Fatalf("create article %d %v", code, art)
	}
	artID := art["id"].(string)
	code, hits := e.do("GET", "/api/v1/tenants/"+a.id+"/knowledge/search?q=my+internet+keeps+dropping", svcA, nil)
	if code != 200 || len(hits["items"].([]any)) != 1 {
		t.Fatalf("search %d %v", code, hits)
	}

	t.Run("live call over the media stream", func(t *testing.T) {
		callID := "c0ffee00-0000-4000-8000-000000000001"
		e.mock.SetScript(callID+"/agent", []string{
			"Thank you for calling Zen Telecom, my name is Omar. This call is recorded for quality. How can I help?",
			"I'm sorry to hear that. Let me check the router reset steps for you.",
			"I've booked an engineer for tomorrow between 9 and 11. Is there anything else?",
		})
		e.mock.SetScript(callID+"/customer", []string{
			"My internet keeps dropping and I'm really frustrated, this is the second time this week.",
			"If it isn't fixed I want to cancel my contract, this is terrible.",
			"Sure, my card number is 4111 1111 1111 1111",
			"No thanks, that's great.",
		})
		done := e.fakeMediaGateway(func(ctx context.Context, c *websocket.Conn) error {
			if err := sendAudio(ctx, c, stereo([]turn{{"agent", 1500}, {"customer", 1500}, {"agent", 1200}, {"customer", 1200}})); err != nil {
				return err
			}
			// Payment capture: everything said now is dropped.
			_ = c.Write(ctx, websocket.MessageText, []byte(`{"type":"pause","reason":"pci"}`))
			_ = c.Write(ctx, websocket.MessageText, []byte(`{"type":"dtmf","digit":"4"}`))
			if err := sendAudio(ctx, c, stereo([]turn{{"customer", 2000}})); err != nil {
				return err
			}
			_ = c.Write(ctx, websocket.MessageText, []byte(`{"type":"resume"}`))
			return sendAudio(ctx, c, stereo([]turn{{"customer", 1200}, {"agent", 1500}, {"customer", 900}}))
		})
		e.publishCall(a.id, "bridged", map[string]any{"call_id": callID, "contact_id": "ct-1", "queue_id": "support", "extension": "1001",
			"agent_leg_id": "x", "ring_seconds": 2})
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		// Every scripted line except the one during the pause arrives (the card line
		// is held for up to 2 s, then merged with the next customer line).
		e.waitFor("transcript", 15*time.Second, func() bool {
			_, v := e.do("GET", "/api/v1/tenants/"+a.id+"/conversations/"+callID+"/transcript", supA, nil)
			items, _ := v["items"].([]any)
			n := 0
			for _, it := range items {
				if it.(map[string]any)["speaker"] != "system" {
					n++
				}
			}
			return n >= 6
		})
		e.eng.Wait()
		e.publishCall(a.id, "ended", map[string]any{"call_id": callID, "ended_at": time.Now().UTC().Format(time.RFC3339Nano),
			"duration_sec": 20, "billsec": 18, "hangup_cause": "NORMAL_CLEARING", "recording": true})

		var conv map[string]any
		e.waitFor("summary and QA", 30*time.Second, func() bool {
			_, conv = e.do("GET", "/api/v1/tenants/"+a.id+"/conversations/"+callID, supA, nil)
			evs, _ := conv["evaluations"].([]any)
			return conv["summary"] != nil && len(evs) == 1
		})

		// Transcript: card removed, payment pause marked, DTMF never stored.
		segs := conv["segments"].([]any)
		var all strings.Builder
		var sawPause, sawCardMask bool
		for _, s := range segs {
			m := s.(map[string]any)
			txt := m["text"].(string)
			all.WriteString(m["speaker"].(string) + ": " + txt + "\n")
			sawPause = sawPause || (m["speaker"] == "system" && strings.Contains(txt, "paused (payment)"))
			sawCardMask = sawCardMask || strings.Contains(txt, "[card number removed]")
		}
		if cardDigits.MatchString(all.String()) || !sawCardMask || !sawPause {
			t.Fatalf("transcript:\n%s", all.String())
		}
		var n int
		_ = admin.QueryRow(ctx, `SELECT count(*) FROM insight_segments WHERE text ~ '4111|1111'`).Scan(&n)
		if n != 0 {
			t.Fatal("card digits reached the database")
		}
		cv := conv["conversation"].(map[string]any)
		if cv["agent_extension"] != "1001" || cv["agent_id"] == nil || cv["queue_id"] != "support" || cv["status"] != "ended" {
			t.Fatalf("conversation %+v", cv)
		}
		if red := cv["redactions"].(map[string]any); red["card"] != float64(1) {
			t.Fatalf("redactions %+v", red)
		}

		// Copilot: knowledge + model suggestions, escalation alert, customer sentiment.
		var kinds []string
		for _, s := range conv["suggestions"].([]any) {
			m := s.(map[string]any)
			kinds = append(kinds, m["source"].(string)+":"+m["kind"].(string))
			if m["source"] == "model" {
				cites := m["citations"].([]any)
				if m["language"] != nil && len(cites) == 0 {
					continue // a P2-09 reply without a matching article: nothing to cite (TestCopilotReply checks citations)
				}
				if len(cites) != 1 || cites[0].(map[string]any)["article_id"] != artID {
					t.Fatalf("model citations must be limited to offered articles: %+v", cites)
				}
			}
		}
		joined := strings.Join(kinds, ",")
		for _, want := range []string{"knowledge:knowledge", "model:reply", "rule:next_action"} {
			if !strings.Contains(joined, want) {
				t.Fatalf("suggestions %s missing %s", joined, want)
			}
		}
		if strings.Contains(joined, "take_payment") {
			t.Fatal("unknown suggestion kind accepted")
		}
		alertKinds := map[string]bool{}
		for _, al := range conv["alerts"].([]any) {
			alertKinds[al.(map[string]any)["kind"].(string)] = true
		}
		if !alertKinds["escalation_risk"] || alertKinds["compliance"] {
			t.Fatalf("alerts %+v (disclosure was said, so no compliance alert)", alertKinds)
		}

		// Summary from the model; QA with rules and AI answers.
		sm := conv["summary"].(map[string]any)
		if sm["method"] != "model" || sm["disposition"] != "follow_up" || sm["reason"] != "technical" || sm["status"] != "draft" ||
			sm["generated_at"] == nil || sm["edited"] != nil {
			t.Fatalf("summary %+v", sm)
		}
		evID := conv["evaluations"].([]any)[0].(map[string]any)["id"].(string)
		_, ev := e.do("GET", "/api/v1/tenants/"+a.id+"/evaluations/"+evID, supA, nil)
		ans := map[string]map[string]any{}
		for _, x := range ev["answers"].([]any) {
			m := x.(map[string]any)
			ans[m["criterion_id"].(string)] = m
		}
		if ans["greeting"]["value"] != "yes" || ans["offered_more_help"]["value"] != "yes" || ans["no_card_by_voice"]["value"] != "yes" {
			t.Fatalf("rule answers %+v", ans)
		}
		if ans["empathy"]["source"] != "ai" || ans["empathy"]["value"] != "yes" || ans["accurate_info"]["needs_review"] != true {
			t.Fatalf("ai answers %+v / %+v", ans["empathy"], ans["accurate_info"])
		}
		if ev["needs_review"] != true || ev["status"] != "auto" || ev["evaluator"] != "ai" || ev["agent_extension"] != "1001" {
			t.Fatalf("evaluation %+v", ev)
		}
		firstScore := ev["score_pct"].(float64)

		// No card digits ever reached the AI gateway or NATS.
		sawRoutes := map[string]bool{}
		for drained := false; !drained; {
			var body string
			select {
			case body = <-e.gwBodies:
			default:
				drained = true
				continue
			}
			if hasCardDigits(body) {
				t.Fatalf("card digits sent to the AI gateway: %s", body)
			}
			var r struct {
				Route string `json:"route"`
			}
			_ = json.Unmarshal([]byte(body), &r)
			sawRoutes[r.Route] = true
		}
		if !sawRoutes["copilot"] || !sawRoutes["call-summary"] || !sawRoutes["qa-score"] {
			t.Fatalf("gateway routes %v", sawRoutes)
		}
		time.Sleep(300 * time.Millisecond)
		evs := collectEvents(e.events)
		for name, list := range evs {
			for _, d := range list {
				if hasCardDigits(d["_raw"].(string)) {
					t.Fatalf("card digits in event %s: %s", name, d["_raw"])
				}
			}
		}
		for _, want := range []string{"segment_transcribed", "live.segment_partial", "sentiment_scored", "suggestion_made", "alert_raised", "summary_generated", "evaluation_completed"} {
			if len(evs[want]) == 0 {
				t.Fatalf("no %s event (got %v)", want, keys(evs))
			}
		}
		for _, d := range evs["sentiment_scored"] {
			if d["speaker"] != "customer" {
				t.Fatal("sentiment published for someone other than the customer")
			}
		}
		if last := evs["sentiment_scored"][len(evs["sentiment_scored"])-1]; last["queue_id"] != "support" || last["at"] == nil {
			t.Fatalf("sentiment event %+v", last)
		}
		qe := evs["evaluation_completed"][0]
		if qe["agent_id"] == nil || qe["scorecard_name"] != "Standard service call" || qe["evaluator"] != "ai" || qe["customer_sentiment"] == nil {
			t.Fatalf("evaluation event %+v", qe)
		}

		// Agents see only their own calls.
		if code, _ := e.do("GET", "/api/v1/tenants/"+a.id+"/conversations/"+callID, agent1002, nil); code != 404 {
			t.Fatalf("other agent got %d", code)
		}
		if code, _ := e.do("GET", "/api/v1/tenants/"+a.id+"/conversations/"+callID, agent1001, nil); code != 200 {
			t.Fatalf("own agent got %d", code)
		}
		_, list := e.do("GET", "/api/v1/tenants/"+a.id+"/evaluations", agent1002, nil)
		if len(list["items"].([]any)) != 0 {
			t.Fatal("agent 1002 sees 1001's evaluations")
		}

		// Wrap-up (P2-12): the agent's view has the draft and the company's lists; another agent gets nothing.
		code, wu := e.do("GET", "/api/v1/tenants/"+a.id+"/conversations/"+callID+"/wrap-up", agent1001, nil)
		if code != 200 || wu["summary"].(map[string]any)["reason"] != "technical" || len(wu["dispositions"].([]any)) != 6 ||
			len(wu["reasons"].([]any)) != 7 || wu["reasons"].([]any)[0].(map[string]any)["label"] != "Billing and payments" {
			t.Fatalf("wrap-up %d %+v", code, wu)
		}
		if code, _ := e.do("GET", "/api/v1/tenants/"+a.id+"/conversations/"+callID+"/wrap-up", agent1002, nil); code != 404 {
			t.Fatalf("another agent's wrap-up: %d", code)
		}
		if code, _ := e.do("PATCH", "/api/v1/tenants/"+a.id+"/conversations/"+callID+"/summary", agent1001,
			map[string]any{"reason": "made_up"}); code != 422 {
			t.Fatalf("unknown reason accepted: %d", code)
		}
		// The agent confirms an edited summary with another reason: edited.
		code, out := e.do("PATCH", "/api/v1/tenants/"+a.id+"/conversations/"+callID+"/summary", agent1001,
			map[string]any{"summary": "Internet drops; engineer booked for tomorrow 9-11.", "disposition": "follow_up", "reason": "cancellation", "status": "confirmed"})
		if code != 200 || out["status"] != "confirmed" || out["method"] != "human" || out["reason"] != "cancellation" || out["edited"] != true {
			t.Fatalf("confirm summary %d %+v", code, out)
		}
		if code, _ := e.do("PATCH", "/api/v1/tenants/"+a.id+"/conversations/"+callID+"/summary", agent1001,
			map[string]any{"disposition": "made_up"}); code != 422 {
			t.Fatalf("unknown disposition accepted: %d", code)
		}

		// Human oversight: dispute, resolve with an override, calibration.
		if code, _ := e.do("POST", "/api/v1/tenants/"+a.id+"/evaluations/"+evID+"/disputes", agent1002, map[string]any{"comment": "x"}); code != 404 {
			t.Fatalf("another agent disputed: %d", code)
		}
		code, out = e.do("POST", "/api/v1/tenants/"+a.id+"/evaluations/"+evID+"/disputes", agent1001, map[string]any{"comment": "The 37 s silence was a hold the customer asked for."})
		if code != 200 || out["status"] != "disputed" {
			t.Fatalf("dispute %d %+v", code, out)
		}
		if code, _ := e.do("POST", "/api/v1/tenants/"+a.id+"/evaluations/"+evID+"/reviews", supA, map[string]any{}); code != 409 {
			t.Fatalf("review of a disputed evaluation: %d", code)
		}
		if code, _ := e.do("POST", "/api/v1/tenants/"+a.id+"/evaluations/"+evID+"/resolutions", supA,
			map[string]any{"overrides": []map[string]any{{"criterion_id": "accurate_info", "value": "9"}}}); code != 422 {
			t.Fatalf("out-of-scale override accepted: %d", code)
		}
		code, out = e.do("POST", "/api/v1/tenants/"+a.id+"/evaluations/"+evID+"/resolutions", supA, map[string]any{
			"comment": "Agreed", "overrides": []map[string]any{{"criterion_id": "accurate_info", "value": "5", "reason": "checked the recording"}}})
		if code != 200 || out["status"] != "resolved" || out["evaluator"] != "human" || out["needs_review"] != false {
			t.Fatalf("resolution %d %+v", code, out)
		}
		if out["score_pct"].(float64) < firstScore {
			t.Fatalf("score went down after a positive override: %v -> %v", firstScore, out["score_pct"])
		}
		hist := out["history"].([]any)
		var trail []string
		for _, h := range hist {
			trail = append(trail, h.(map[string]any)["kind"].(string))
		}
		if strings.Join(trail, ",") != "scored,disputed,resolved" {
			t.Fatalf("oversight trail %v", trail)
		}
		scID := ev["scorecard_id"].(string)
		_, cal := e.do("GET", "/api/v1/tenants/"+a.id+"/scorecards/"+scID+"/calibration", supA, nil)
		changed := 0.0
		for _, c := range cal["criteria"].([]any) {
			m := c.(map[string]any)
			if m["criterion_id"] == "accurate_info" {
				changed = m["changed"].(float64)
			}
		}
		if cal["reviewed_evaluations"] != float64(1) || changed != 1 {
			t.Fatalf("calibration %+v", cal)
		}
	})

	t.Run("text conversation through the API without a model", func(t *testing.T) {
		svcB := e.token(b.id, "service:channels")
		supB := e.token(b.id, "sup-b", "supervisor")
		callID := "chat-42"
		lines := []map[string]any{
			{"speaker": "agent", "text": "Thanks for contacting us, my name is Sara. How can I help?", "start_ms": 0, "end_ms": 2000,
				"conversation": map[string]any{"channel": "chat", "agent_extension": "1002", "queue_id": "billing"}},
			{"speaker": "customer", "text": "I was overcharged on my last invoice and I'm annoyed", "start_ms": 3000, "end_ms": 5000},
			{"speaker": "agent", "text": "I'm sorry. I will escalate this to billing and we will call you back within 24 hours.", "start_ms": 6000, "end_ms": 8000},
			{"speaker": "customer", "text": "ok thank you", "start_ms": 9000, "end_ms": 9500},
		}
		for _, l := range lines {
			if code, out := e.do("POST", "/api/v1/tenants/"+b.id+"/conversations/"+callID+"/segments", svcB, l); code != 201 {
				t.Fatalf("segment %d %+v", code, out)
			}
		}
		if code, _ := e.do("POST", "/api/v1/tenants/"+b.id+"/conversations/"+callID+"/end", svcB, nil); code != 204 {
			t.Fatalf("end %d", code)
		}
		if code, _ := e.do("POST", "/api/v1/tenants/"+b.id+"/conversations/"+callID+"/segments", svcB, lines[1]); code != 409 {
			t.Fatalf("segment after end: %d", code)
		}
		var conv map[string]any
		e.waitFor("extractive summary", 30*time.Second, func() bool {
			_, conv = e.do("GET", "/api/v1/tenants/"+b.id+"/conversations/"+callID, supB, nil)
			evs, _ := conv["evaluations"].([]any)
			return conv["summary"] != nil && len(evs) == 1
		})
		sm := conv["summary"].(map[string]any)
		if sm["method"] != "extractive" || sm["disposition"] != "follow_up" || sm["reason"] != "billing" || !strings.Contains(sm["summary"].(string), "overcharged") {
			t.Fatalf("summary %+v", sm)
		}
		// Accepted as drafted: not edited.
		if code, out := e.do("PATCH", "/api/v1/tenants/"+b.id+"/conversations/"+callID+"/summary", supB,
			map[string]any{"status": "confirmed"}); code != 200 || out["edited"] != false || out["method"] != "extractive" {
			t.Fatalf("accept as drafted %d %+v", code, out)
		}
		ev := conv["evaluations"].([]any)[0].(map[string]any)
		if ev["needs_review"] != true {
			t.Fatalf("AI criteria without a model must need review: %+v", ev)
		}
		if conv["conversation"].(map[string]any)["channel"] != "chat" {
			t.Fatal("channel")
		}
		// Tenant isolation.
		if code, _ := e.do("GET", "/api/v1/tenants/"+a.id+"/conversations/"+callID, supB, nil); code != 403 {
			t.Fatalf("cross-tenant path: %d", code)
		}
		if code, _ := e.do("GET", "/api/v1/tenants/"+a.id+"/conversations/"+callID, adminA, nil); code != 404 {
			t.Fatalf("tenant A sees tenant B's chat: %d", code)
		}
	})

	t.Run("chat and WhatsApp from the channels service", func(t *testing.T) {
		supB := e.token(b.id, "sup-b", "supervisor")
		agentB1002 := e.token(b.id, b.users["1002"], "agent")
		agentB1001 := e.token(b.id, b.users["1001"], "agent")
		var agentID string
		if err := admin.QueryRow(ctx, `SELECT a.id::text FROM acd_agents a JOIN sip_subscribers s ON s.id = a.sip_subscriber_id
			WHERE a.tenant_id = $1 AND s.username = '1002'`, b.id).Scan(&agentID); err != nil {
			t.Fatal(err)
		}
		convID := events.UUIDv7()
		t0 := time.Now().UTC().Add(-10 * time.Minute)
		at := func(d time.Duration) string { return t0.Add(d).Format(time.RFC3339Nano) }
		first := map[string]any{"conversation_id": convID, "message_id": "m1", "channel": "whatsapp", "author": "customer",
			"text": "Hi, my card 4111 1111 1111 1111 was charged twice for the same order", "sent_at": at(0), "customer_id": "cu-1"}
		e.publishConversation(b.id, "message_received", first)
		e.publishConversation(b.id, "message_received", first) // redelivered: stored once
		e.publishConversation(b.id, "accepted", map[string]any{"conversation_id": convID, "contact_id": "ct-9", "queue_id": "billing",
			"attempt": 1, "agent_id": agentID})
		e.publishConversation(b.id, "message_sent", map[string]any{"conversation_id": convID, "message_id": "m2", "channel": "whatsapp",
			"author": "agent", "agent_id": agentID, "text": "Sorry about that. I will refund the duplicate charge today.", "sent_at": at(40 * time.Second)})
		e.publishConversation(b.id, "message_sent", map[string]any{"conversation_id": convID, "message_id": "m3", "channel": "whatsapp",
			"author": "bot", "text": "Was this helpful?", "sent_at": at(41 * time.Second)})
		e.publishConversation(b.id, "message_received", map[string]any{"conversation_id": convID, "message_id": "m4", "channel": "whatsapp",
			"author": "customer", "text": "great, thank you", "sent_at": at(6 * time.Minute)})
		e.publishConversation(b.id, "ended", map[string]any{"conversation_id": convID, "contact_id": "ct-9", "queue_id": "billing", "reason": "transferred"})

		var conv map[string]any
		e.waitFor("four chat lines", 20*time.Second, func() bool {
			_, conv = e.do("GET", "/api/v1/tenants/"+b.id+"/conversations/"+convID, supB, nil)
			segs, _ := conv["segments"].([]any)
			return len(segs) == 4
		})
		c := conv["conversation"].(map[string]any)
		if c["channel"] != "chat" || c["status"] != "live" || c["agent_extension"] != "1002" || c["agent_id"] != agentID {
			t.Fatalf("conversation after transfer end: %+v", c)
		}
		segs := conv["segments"].([]any)
		wantSpeakers := []string{"customer", "agent", "system", "customer"}
		for i, sg := range segs {
			m := sg.(map[string]any)
			if m["speaker"] != wantSpeakers[i] {
				t.Fatalf("segment %d speaker %v", i, m["speaker"])
			}
			if strings.Contains(m["text"].(string), "4111") || strings.Contains(m["text"].(string), "1111") {
				t.Fatalf("card digits stored: %v", m["text"])
			}
		}
		if ms := segs[3].(map[string]any)["start_ms"].(float64); ms != 360000 {
			t.Fatalf("start_ms from sent_at: %v", ms)
		}

		e.publishConversation(b.id, "ended", map[string]any{"conversation_id": convID, "contact_id": "ct-9", "queue_id": "billing", "reason": "closed_by_agent"})
		e.waitFor("chat summary and evaluation", 30*time.Second, func() bool {
			_, conv = e.do("GET", "/api/v1/tenants/"+b.id+"/conversations/"+convID, supB, nil)
			evs, _ := conv["evaluations"].([]any)
			return conv["summary"] != nil && len(evs) == 1
		})
		if !strings.Contains(conv["summary"].(map[string]any)["summary"].(string), "charged twice") {
			t.Fatalf("summary %+v", conv["summary"])
		}
		evID := conv["evaluations"].([]any)[0].(map[string]any)["id"].(string)
		code, ev := e.do("GET", "/api/v1/tenants/"+b.id+"/evaluations/"+evID, agentB1002, nil)
		if code != 200 || ev["agent_id"] != agentID {
			t.Fatalf("agent 1002 reads own chat evaluation: %d %+v", code, ev)
		}
		for _, an := range ev["answers"].([]any) {
			a := an.(map[string]any)
			if a["criterion_id"] == "no_long_silence" && a["value"] != "na" {
				t.Fatalf("silence rule on a chat: %+v", a)
			}
		}
		if code, _ := e.do("GET", "/api/v1/tenants/"+b.id+"/evaluations/"+evID, agentB1001, nil); code != 404 && code != 403 {
			t.Fatalf("agent 1001 reads 1002's chat evaluation: %d", code)
		}
		// A message after the end is dropped, not stored.
		e.publishConversation(b.id, "message_received", map[string]any{"conversation_id": convID, "message_id": "m5", "channel": "whatsapp",
			"author": "customer", "text": "one more thing", "sent_at": at(20 * time.Minute)})
		time.Sleep(300 * time.Millisecond)
		_, conv = e.do("GET", "/api/v1/tenants/"+b.id+"/conversations/"+convID, supB, nil)
		if n := len(conv["segments"].([]any)); n != 4 {
			t.Fatalf("segments after end: %d", n)
		}
	})

	t.Run("post-call transcription of a recording", func(t *testing.T) {
		c := seedTenant(t, ctx, admin, "gamma")
		adminC := e.token(c.id, "admin-c", "tenant_admin")
		st := store.DefaultSettings()
		st.Mode = "post_call"
		if code, out := e.do("PUT", "/api/v1/tenants/"+c.id+"/settings", adminC, st); code != 200 {
			t.Fatalf("settings %d %+v", code, out)
		}
		callID := "rec-0001"
		e.mock.SetScript(callID+"/customer", []string{"مرحبا عندي مشكلة في الفاتورة", "شكرا جزيلا"})
		e.mock.SetScript(callID+"/agent", []string{"السلام عليكم معك أحمد كيف أقدر أساعدك", "تم الحل، أي شيء آخر؟"})
		pcm := stereo([]turn{{"agent", 1000}, {"customer", 1000}, {"agent", 1000}, {"customer", 800}})
		if err := os.MkdirAll(filepath.Join(recDir, c.id), 0o755); err != nil {
			t.Fatal(err)
		}
		// This one was encrypted by the recordings service before it was read (docs/adr/0167).
		var sealed bytes.Buffer
		wav := speech.WAV(pcm, rate, 2)
		if err := e.eng.RecordingKeys.Encrypt(&sealed, bytes.NewReader(wav), int64(len(wav)), c.id+"/"+callID+".wav"); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(recDir, c.id, callID+".wav"), sealed.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
		e.publishCall(c.id, "bridged", map[string]any{"call_id": callID, "extension": "1001", "queue_id": "ar-support"})
		e.publishCall(c.id, "ended", map[string]any{"call_id": callID})
		e.publishCall(c.id, "recording_ready", map[string]any{"call_id": callID, "path": "../../etc/passwd", "channels": 2})
		e.publishCall(c.id, "recording_ready", map[string]any{"call_id": callID, "path": c.id + "/" + callID + ".wav", "channels": 2, "duration_sec": 6})
		var conv map[string]any
		e.waitFor("recording transcript and QA", 30*time.Second, func() bool {
			_, conv = e.do("GET", "/api/v1/tenants/"+c.id+"/conversations/"+callID, adminC, nil)
			evs, _ := conv["evaluations"].([]any)
			return conv["summary"] != nil && len(evs) == 1
		})
		segs := conv["segments"].([]any)
		if len(segs) != 4 || segs[0].(map[string]any)["speaker"] != "agent" || segs[1].(map[string]any)["lang"] != "ar" {
			t.Fatalf("segments %+v", segs)
		}
		ev := conv["evaluations"].([]any)[0].(map[string]any)
		_, full := e.do("GET", "/api/v1/tenants/"+c.id+"/evaluations/"+ev["id"].(string), adminC, nil)
		for _, x := range full["answers"].([]any) {
			m := x.(map[string]any)
			if m["criterion_id"] == "greeting" && m["value"] != "yes" {
				t.Fatalf("Arabic greeting not recognised: %+v", m)
			}
			if m["criterion_id"] == "offered_more_help" && m["value"] != "yes" {
				t.Fatalf("Arabic close not recognised: %+v", m)
			}
		}
	})

	t.Run("model insights on the live call", func(t *testing.T) {
		_, conv := e.do("GET", "/api/v1/tenants/"+a.id+"/conversations/c0ffee00-0000-4000-8000-000000000001", supA, nil)
		in, _ := conv["insights"].(map[string]any)
		if in == nil || in["method"] != "model" || in["reason"] != "Repeated internet drops" {
			t.Fatalf("insights %+v", in)
		}
		if topics := in["topics"].([]any); len(topics) != 2 {
			t.Fatalf("topics not de-duplicated: %v", topics)
		}
		items := in["action_items"].([]any)
		if len(items) != 2 || items[1].(map[string]any)["owner"] != "company" {
			t.Fatalf("action items %+v", items)
		}
		if in["agent_talk_ratio"] == nil || in["customer_talk_ms"].(float64) <= 0 {
			t.Fatalf("talk stats %+v", in)
		}
		hits := map[string]bool{}
		for _, h := range in["tracker_hits"].([]any) {
			hits[h.(map[string]any)["tracker_id"].(string)] = true
		}
		if !hits["cancellation"] || !hits["empathy"] {
			t.Fatalf("tracker hits %+v", in["tracker_hits"])
		}
	})

	t.Run("stereo recording replaces a mono live transcript", func(t *testing.T) {
		d := seedTenant(t, ctx, admin, "delta")
		supD := e.token(d.id, "sup-d", "supervisor")
		ag1001 := e.token(d.id, d.users["1001"], "agent")
		ag1002 := e.token(d.id, d.users["1002"], "agent")
		callID := "out-0001"
		// an extension called out: answered by 1001 (no ACD), so conv-intel follows it from call.answered
		e.publishCall(d.id, "answered", map[string]any{"call_id": callID, "direction": "outbound", "answered_by_extension": "1001", "extensions": []string{"1001"}})
		e.waitFor("conversation from call.answered", 10*time.Second, func() bool {
			code, _ := e.do("GET", "/api/v1/tenants/"+d.id+"/conversations/"+callID, supD, nil)
			return code == 200
		})
		// mono live listen audio: lines without a speaker
		for i, line := range []string{"hello who is this", "about the bill"} {
			if _, err := admin.Exec(ctx, `INSERT INTO insight_segments (tenant_id, conversation_id, seq, speaker, text, start_ms, end_ms)
				SELECT c.tenant_id, c.id, (SELECT COALESCE(max(seq), 0) + 1 FROM insight_segments s WHERE s.conversation_id = c.id), 'unknown', $4, $3::int * 1000, $3::int * 1000 + 900
				FROM insight_conversations c WHERE c.tenant_id = $1 AND c.call_id = $2`,
				d.id, callID, i+1, line); err != nil {
				t.Fatal(err)
			}
		}
		// the stereo recording: the agent's phone is the A-leg, so the agent is on the left
		e.mock.SetScript(callID+"/agent", []string{"Hello, this is Sara from Zen Telecom calling about your account.",
			"I'm sorry about that. I will email you the corrected invoice today."})
		e.mock.SetScript(callID+"/customer", []string{"Yes, I was overcharged on my last invoice and I want a refund.",
			"Thank you, that is fine."})
		pcm := stereo([]turn{{"customer", 1200}, {"agent", 1200}, {"customer", 1200}, {"agent", 800}}) // "customer" = left = agent here
		if err := os.MkdirAll(filepath.Join(recDir, d.id), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(recDir, d.id, callID+".wav"), speech.WAV(pcm, rate, 2), 0o644); err != nil {
			t.Fatal(err)
		}
		// recording_ready usually arrives just before call.ended: conv-intel waits for the end
		e.publishCall(d.id, "recording_ready", map[string]any{"call_id": callID, "path": d.id + "/" + callID + ".wav", "channels": 2,
			"direction": "outbound", "channel_roles": []string{"agent", "customer"}})
		time.Sleep(200 * time.Millisecond)
		e.publishCall(d.id, "ended", map[string]any{"call_id": callID, "recording": true})
		var conv map[string]any
		e.waitFor("labelled transcript, insights and QA from the recording", 40*time.Second, func() bool {
			_, conv = e.do("GET", "/api/v1/tenants/"+d.id+"/conversations/"+callID, supD, nil)
			evs, _ := conv["evaluations"].([]any)
			return conv["insights"] != nil && len(evs) == 1 && conv["conversation"].(map[string]any)["source"] == "recording"
		})
		segs := conv["segments"].([]any)
		if len(segs) != 4 {
			t.Fatalf("segments %+v", segs)
		}
		for i, want := range []string{"agent", "customer", "agent", "customer"} {
			if got := segs[i].(map[string]any)["speaker"]; got != want {
				t.Fatalf("segment %d speaker %v want %s: %+v", i, got, want, segs)
			}
		}
		in := conv["insights"].(map[string]any)
		if in["method"] != "rules" || in["agent_talk_ratio"] == nil || !strings.Contains(in["reason"].(string), "overcharged") {
			t.Fatalf("rule insights %+v\nsegments %+v", in, conv["segments"])
		}
		if items := in["action_items"].([]any); len(items) != 1 || !strings.Contains(items[0].(map[string]any)["text"].(string), "email you") {
			t.Fatalf("action items %+v", in["action_items"])
		}
		if ev := conv["evaluations"].([]any)[0].(map[string]any); ev["needs_review"] == true {
			// labelled lines: QA is not flagged for mixed audio (AI questions may still be)
			_, full := e.do("GET", "/api/v1/tenants/"+d.id+"/evaluations/"+ev["id"].(string), supD, nil)
			for _, x := range full["answers"].([]any) {
				m := x.(map[string]any)
				if m["source"] == "rule" && m["needs_review"] == true {
					t.Fatalf("rule answer flagged for review after stereo transcript: %+v", m)
				}
			}
		}

		// transcript search: by word, scoped to the agent's own calls
		code, res := e.do("GET", "/api/v1/tenants/"+d.id+"/transcripts/search?q=invoice+refund", supD, nil)
		items, _ := res["items"].([]any)
		if code != 200 || len(items) != 1 || items[0].(map[string]any)["call_id"] != callID {
			t.Fatalf("search %d %+v", code, res)
		}
		sn := items[0].(map[string]any)["snippets"].([]any)[0].(map[string]any)
		if sn["speaker"] != "customer" || !strings.Contains(sn["text"].(string), "«") {
			t.Fatalf("snippet %+v", sn)
		}
		if _, res := e.do("GET", "/api/v1/tenants/"+d.id+"/transcripts/search?q=invoice", ag1002, nil); len(res["items"].([]any)) != 0 {
			t.Fatalf("agent 1002 found 1001's call: %+v", res)
		}
		if _, res := e.do("GET", "/api/v1/tenants/"+d.id+"/transcripts/search?q=invoice&speaker=agent", ag1001, nil); len(res["items"].([]any)) != 1 {
			t.Fatalf("agent 1001 search: %+v", res)
		}
		if code, _ := e.do("GET", "/api/v1/tenants/"+d.id+"/transcripts/search?q=", supD, nil); code != 400 {
			t.Fatalf("empty search %d", code)
		}
		if _, res := e.do("GET", "/api/v1/tenants/"+a.id+"/transcripts/search?q=invoice", adminA, nil); len(res["items"].([]any)) != 0 {
			t.Fatalf("tenant isolation: %+v", res)
		}

		// agent scorecard and the overview
		code, sc := e.do("GET", "/api/v1/tenants/"+d.id+"/quality/agents", supD, nil)
		rows, _ := sc["items"].([]any)
		if code != 200 || len(rows) != 1 || rows[0].(map[string]any)["agent_extension"] != "1001" || rows[0].(map[string]any)["evaluations"].(float64) != 1 {
			t.Fatalf("agent scores %d %+v", code, sc)
		}
		if _, sc := e.do("GET", "/api/v1/tenants/"+d.id+"/quality/agents", ag1002, nil); len(sc["items"].([]any)) != 0 {
			t.Fatalf("agent 1002 sees others' scores: %+v", sc)
		}
		code, ov := e.do("GET", "/api/v1/tenants/"+d.id+"/insights/overview", supD, nil)
		o, _ := ov["overview"].(map[string]any)
		if code != 200 || o["calls"].(float64) != 1 || o["evaluations"].(float64) != 1 || len(o["trackers"].([]any)) == 0 {
			t.Fatalf("overview %d %+v", code, ov)
		}
		if code, _ := e.do("GET", "/api/v1/tenants/"+d.id+"/insights/overview", ag1001, nil); code != 403 {
			t.Fatalf("agent overview %d", code)
		}
	})

	t.Run("streaming speech-to-text endpoint", func(t *testing.T) {
		e.mock.SetScript("stt-call/caller", []string{"my card is 4111 1111 1111 1111"})
		u := "ws" + strings.TrimPrefix(e.srv.URL, "http") + "/api/v1/tenants/" + a.id + "/speech/stt?access_token=" + svcA
		c, _, err := websocket.Dial(e.ctx, u, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer c.CloseNow()
		cfg, _ := json.Marshal(map[string]any{"type": "config", "call_id": "stt-call", "language_hints": []string{"en", "ar"},
			"sample_rate": 16000, "encoding": "l16", "channel_label": "caller"})
		_ = c.Write(e.ctx, websocket.MessageText, cfg)
		read := func() map[string]any {
			rctx, cancel := context.WithTimeout(e.ctx, 5*time.Second)
			defer cancel()
			_, b, err := c.Read(rctx)
			if err != nil {
				t.Fatal(err)
			}
			var m map[string]any
			_ = json.Unmarshal(b, &m)
			return m
		}
		if m := read(); m["type"] != "ready" {
			t.Fatalf("want ready, got %+v", m)
		}
		pcm := tone(1200)
		for i := 0; i < len(pcm); i += 320 {
			_ = c.Write(e.ctx, websocket.MessageBinary, speech.PCMToBytes(pcm[i:min(i+320, len(pcm))]))
		}
		_ = c.Write(e.ctx, websocket.MessageText, []byte(`{"type":"finalize"}`))
		partials := 0
		for {
			m := read()
			if m["type"] == "partial" {
				partials++
				if cardDigits.MatchString(fmt.Sprint(m["text"])) {
					t.Fatalf("partial leaked digits: %+v", m)
				}
				continue
			}
			if m["type"] != "final" || m["from_finalize"] != true || m["text"] != "my card is [card number removed]" || m["lang"] != "en" {
				t.Fatalf("final %+v", m)
			}
			break
		}
		if partials < 3 {
			t.Fatalf("partials %d", partials)
		}
		// A person's token without a service or admin role is refused.
		if code, _ := e.do("GET", "/api/v1/tenants/"+a.id+"/speech/stt", agent1001, nil); code != 403 {
			t.Fatalf("agent token on stt: %d", code)
		}
	})

	t.Run("media stream needs a valid token for a followed call", func(t *testing.T) {
		c, _, err := websocket.Dial(e.ctx, e.eng.MediaURL, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer c.CloseNow()
		start, _ := json.Marshal(map[string]any{"type": "start", "call_id": "nope", "tenant_id": a.id, "sample_rate": 16000, "channels": 2, "token": "1.abc"})
		_ = c.Write(e.ctx, websocket.MessageText, start)
		_, _, err = c.Read(e.ctx)
		if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
			t.Fatalf("want policy violation, got %v", err)
		}
	})

	t.Run("scorecards and settings validation", func(t *testing.T) {
		code, out := e.do("POST", "/api/v1/tenants/"+a.id+"/scorecards", supA, map[string]any{"definition": map[string]any{
			"name": "Bad", "sections": []map[string]any{{"id": "s", "name": "S", "weight": 1, "criteria": []map[string]any{
				{"id": "c", "label": "agent mood", "method": "voice_emotion", "weight": 1}}}}}})
		if code != 422 || !strings.Contains(fmt.Sprint(out["detail"]), "method") {
			t.Fatalf("bad scorecard %d %+v", code, out)
		}
		if code, _ := e.do("PUT", "/api/v1/tenants/"+a.id+"/settings", supA, map[string]any{"mode": "live"}); code != 403 {
			t.Fatalf("supervisor changed settings: %d", code)
		}
		if code, _ := e.do("PUT", "/api/v1/tenants/"+a.id+"/settings", adminA, map[string]any{"mode": "always"}); code != 422 {
			t.Fatalf("bad mode accepted: %d", code)
		}
		if code, _ := e.do("GET", "/api/v1/tenants/"+a.id+"/conversations", "", nil); code != 401 {
			t.Fatalf("no token: %d", code)
		}
	})
}

func keys(m map[string][]map[string]any) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	return out
}
