// Package itest runs the ACD against a real PostgreSQL (with all migrations
// applied) and a real NATS server with JetStream. It is skipped unless
// ACD_IT_ADMIN_URL, ACD_IT_APP_URL and ACD_IT_NATS_URL are set; see
// services/acd/README.md ("Integration test").
package itest

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"

	"github.com/khuram2025/zenconnect/services/acd/internal/auth"
	"github.com/khuram2025/zenconnect/services/acd/internal/natsio"
	"github.com/khuram2025/zenconnect/services/acd/internal/runtime"
	"github.com/khuram2025/zenconnect/services/acd/internal/server"
	"github.com/khuram2025/zenconnect/services/acd/internal/store"
)

type env struct {
	t       *testing.T
	ctx     context.Context
	priv    ed25519.PrivateKey
	srv     *httptest.Server
	nc      *nats.Conn
	st      *store.Store
	writer  *store.Writer
	mgr     *runtime.Manager
	bus     *natsio.Bus
	cancel  context.CancelFunc
	stopped bool
}

type tenant struct {
	id, domain string
	subs       map[string]int64 // extension -> sip_subscriber id
	agentUser  string           // web user linked to 1001
}

func need(t *testing.T, k string) string {
	v := os.Getenv(k)
	if v == "" {
		t.Skip(k + " not set: integration test skipped")
	}
	return v
}

func seedTenant(t *testing.T, ctx context.Context, admin *pgx.Conn, slug string) tenant {
	t.Helper()
	tn := tenant{domain: slug + ".test", subs: map[string]int64{}}
	if err := admin.QueryRow(ctx, `INSERT INTO tenants (slug, name, sip_domain) VALUES ($1, $1, $2) RETURNING id::text`,
		slug, tn.domain).Scan(&tn.id); err != nil {
		t.Fatal(err)
	}
	for _, ext := range []string{"1001", "1002", "1003"} {
		var id int64
		if err := admin.QueryRow(ctx, `INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name)
		  VALUES ($1, $2, $3, repeat('0', 32), repeat('0', 32), 'User ' || $2) RETURNING id`, tn.id, ext, tn.domain).Scan(&id); err != nil {
			t.Fatal(err)
		}
		tn.subs[ext] = id
	}
	if err := admin.QueryRow(ctx, `INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id)
	  VALUES ($1, $2, 'Alice', '$argon2id$dummy', ARRAY['agent'], $3) RETURNING id::text`,
		tn.id, "alice@"+tn.domain, tn.subs["1001"]).Scan(&tn.agentUser); err != nil {
		t.Fatal(err)
	}
	return tn
}

func start(t *testing.T, ctx context.Context, priv ed25519.PrivateKey) *env {
	t.Helper()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	if os.Getenv("ACD_IT_VERBOSE") != "" {
		log = slog.New(slog.NewTextHandler(os.Stderr, nil))
	}
	cctx, cancel := context.WithCancel(ctx)
	st, err := store.Open(cctx, need(t, "ACD_IT_APP_URL"), log)
	if err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(need(t, "ACD_IT_NATS_URL"))
	pass, _ := u.User.Password()
	bus, err := natsio.Connect(cctx, u.Scheme+"://"+u.Host, u.User.Username(), pass, log)
	if err != nil {
		t.Fatal(err)
	}
	bus.Start(cctx)
	w := store.NewWriter(cctx, st, 1000)
	m := &runtime.Manager{Configs: st, Persister: w, Publisher: bus, Commander: bus, Calls: bus, Log: log}
	if err := m.LoadAll(cctx); err != nil {
		t.Fatal(err)
	}
	go m.Run(cctx, 100*time.Millisecond)
	if _, err := bus.ServeCommands(cctx, m); err != nil {
		t.Fatal(err)
	}
	bus.ConsumeCallEvents(cctx, m)
	bus.ConsumeConversationEvents(cctx, m)
	s := &server.Server{Store: st, Engines: m, Log: log, Verifier: &auth.Verifier{
		Keys: auth.StaticKeys{"it": priv.Public().(ed25519.PublicKey)}, Issuer: "zenconnect", Audience: "acd"}}
	hs := httptest.NewServer(s.Handler())
	nc, err := nats.Connect(u.String())
	if err != nil {
		t.Fatal(err)
	}
	return &env{t: t, ctx: cctx, priv: priv, srv: hs, nc: nc, st: st, writer: w, mgr: m, bus: bus, cancel: cancel}
}

func (e *env) stop() {
	if e.stopped {
		return
	}
	e.stopped = true
	fctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = e.writer.Flush(fctx)
	e.srv.Close()
	e.nc.Close()
	e.cancel()
	e.bus.Close()
	e.st.Close()
}

func (e *env) token(tid, sub string, roles ...string) string {
	return e.tokenExt(tid, sub, "", roles...)
}

// tokenExt mints a token whose ext claim names the user's own extension.
func (e *env) tokenExt(tid, sub, ext string, roles ...string) string {
	now := time.Now()
	claims := map[string]any{
		"iss": "zenconnect", "sub": sub, "aud": "acd", "tid": tid, "roles": roles,
		"iat": now.Unix(), "exp": now.Add(4 * time.Minute).Unix(), "jti": fmt.Sprint(now.UnixNano()),
	}
	if ext != "" {
		claims["ext"] = ext
	}
	tok, err := auth.Mint(e.priv, "it", claims)
	if err != nil {
		e.t.Fatal(err)
	}
	return tok
}

func (e *env) call(method, path, tok string, body any, want int) map[string]any {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, e.srv.URL+path, rd)
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != want {
		e.t.Fatalf("%s %s: status %d, want %d: %s", method, path, resp.StatusCode, want, b)
	}
	out := map[string]any{}
	if len(b) > 0 {
		_ = json.Unmarshal(b, &out)
	}
	return out
}

func envelope(tid, typ string, data any) []byte {
	env, _ := natsio.NewEnvelope(tid, typ, "", "", data)
	b, _ := json.Marshal(env)
	return b
}

// collector records events on zc.<tid>.>.
type collector struct {
	mu  sync.Mutex
	evs []natsio.Envelope
}

func (c *collector) types() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []string
	for _, e := range c.evs {
		out = append(out, e.Type)
	}
	return out
}

func (c *collector) find(typ string) []natsio.Envelope {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []natsio.Envelope
	for _, e := range c.evs {
		if e.Type == typ {
			out = append(out, e)
		}
	}
	return out
}

func eventually(t *testing.T, what string, f func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if f() {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestACDEndToEnd(t *testing.T) {
	ctx := context.Background()
	adminURL := need(t, "ACD_IT_ADMIN_URL")
	need(t, "ACD_IT_APP_URL")
	need(t, "ACD_IT_NATS_URL")
	admin, err := pgx.Connect(ctx, adminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	sfx := make([]byte, 4)
	_, _ = rand.Read(sfx)
	acme := seedTenant(t, ctx, admin, "acme-"+hex.EncodeToString(sfx))
	globex := seedTenant(t, ctx, admin, "globex-"+hex.EncodeToString(sfx))

	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	// First run without pbx-control's ZC_CALL stream (plain subscription
	// fallback); after the restart below the stream exists and the ACD reads
	// call events through its durable consumer.
	if nc, err := nats.Connect(need(t, "ACD_IT_NATS_URL")); err == nil {
		js, _ := jetstream.New(nc)
		_ = js.DeleteStream(ctx, "ZC_CALL")
		nc.Close()
	}
	e := start(t, ctx, priv)
	defer func() { e.stop() }()
	A := "/api/v1/tenants/" + acme.id
	adminTok := e.token(acme.id, "user-admin", "tenant_admin")

	// --- configuration over REST -------------------------------------------
	e.call("POST", A+"/skills", adminTok, map[string]any{"name": "support"}, 201)
	e.call("POST", A+"/skills", adminTok, map[string]any{"name": "lang_ar", "description": "Arabic"}, 201)
	e.call("POST", A+"/skills", adminTok, map[string]any{"name": "lang_ar"}, 409)
	e.call("POST", A+"/skills", adminTok, map[string]any{"name": "Bad Name"}, 422)
	a1 := e.call("POST", A+"/agents", adminTok, map[string]any{
		"extension": "1001", "skills": []map[string]any{{"name": "support", "level": 3}, {"name": "lang_ar", "level": 5}},
	}, 201)
	a2 := e.call("POST", A+"/agents", adminTok, map[string]any{
		"extension": "1002", "display_name": "Bob", "skills": []map[string]any{{"name": "support", "level": 5}},
	}, 201)
	// Picking the extension is enough: the user linked to 1001 signs in as the agent.
	if a1["extension"] != "1001" || a1["display_name"] != "User 1001" || a1["user_id"] != acme.agentUser || a1["user_from_extension"] != true {
		t.Fatalf("agent 1 = %v", a1)
	}
	if a2["user_id"] != nil || a2["user_from_extension"] != false {
		t.Fatalf("agent 2 has no linked user: %v", a2)
	}
	// A PATCH that does not name user_id keeps the user coming from the extension.
	if v := e.call("PATCH", A+"/agents/"+a1["id"].(string), adminTok, map[string]any{"display_name": "User 1001"}, 200); v["user_from_extension"] != true {
		t.Fatalf("patched agent 1 = %v", v)
	}
	e.call("POST", A+"/agents", adminTok, map[string]any{"extension": "1001"}, 409)
	e.call("POST", A+"/agents", adminTok, map[string]any{"extension": "1003", "skills": []map[string]any{{"name": "nope", "level": 1}}}, 422)
	// Another tenant's subscriber and user are invisible here.
	e.call("POST", A+"/agents", adminTok, map[string]any{"sip_subscriber_id": globex.subs["1003"]}, 422)
	e.call("POST", A+"/agents", adminTok, map[string]any{"extension": "1003", "user_id": globex.agentUser}, 422)

	q := e.call("POST", A+"/queues", adminTok, map[string]any{
		"name": "sales", "display_name": "Sales", "number": "8000", "wrap_up_seconds": 1, "sla_seconds": 20,
		"skills": []map[string]any{{"name": "support", "level": 1}}, "members": []string{a1["id"].(string), a2["id"].(string)},
	}, 201)
	e.call("POST", A+"/queues", adminTok, map[string]any{"name": "sales", "number": "8001"}, 409)
	e.call("POST", A+"/queues", adminTok, map[string]any{"name": "other", "number": "9000"}, 422)
	vm := e.call("POST", A+"/queues", adminTok, map[string]any{
		"name": "night", "number": "8001", "overflow": map[string]any{"type": "voicemail", "value": "1003"}, "max_wait_seconds": 60,
	}, 201)
	e.call("PATCH", A+"/queues/"+q["id"].(string), adminTok, map[string]any{
		"overflow": map[string]any{"type": "queue", "value": vm["id"]}}, 200)
	e.call("DELETE", A+"/queues/"+vm["id"].(string), adminTok, nil, 409) // sales overflows to it
	if got := e.call("GET", A+"/queues/"+q["id"].(string), adminTok, nil, 200); len(got["members"].([]any)) != 2 {
		t.Fatalf("queue = %v", got)
	}

	// --- authorisation and tenant isolation --------------------------------
	globexTok := e.token(globex.id, "user-g", "tenant_admin")
	e.call("GET", A+"/queues", globexTok, nil, 403)
	if got := e.call("GET", "/api/v1/tenants/"+globex.id+"/queues", globexTok, nil, 200); len(got["items"].([]any)) != 0 {
		t.Fatal("globex sees acme's queues")
	}
	agentTok := e.token(acme.id, acme.agentUser, "agent")
	e.call("GET", A+"/queues", agentTok, nil, 403)
	e.call("POST", A+"/skills", e.token(acme.id, "sup", "supervisor"), map[string]any{"name": "x"}, 403)
	e.call("PUT", A+"/agents/"+a2["id"].(string)+"/state", agentTok, map[string]any{"state": "available"}, 403)

	// An agent whose extension is linked to a user only after the ACD read its
	// agents: that user's token (ext claim) still finds the agent.
	a3 := e.call("POST", A+"/agents", adminTok, map[string]any{"extension": "1003"}, 201)
	var carol string
	if err := admin.QueryRow(ctx, `INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id)
	  VALUES ($1, $2, 'Carol', '$argon2id$dummy', ARRAY['agent'], $3) RETURNING id::text`,
		acme.id, "carol@"+acme.domain, acme.subs["1003"]).Scan(&carol); err != nil {
		t.Fatal(err)
	}
	e.call("GET", A+"/agents/me", e.token(acme.id, carol, "agent"), nil, 404)
	if v := e.call("GET", A+"/agents/me", e.tokenExt(acme.id, carol, "1003", "agent"), nil, 200); v["agent_id"] != a3["id"] {
		t.Fatalf("carol's agents/me = %v", v)
	}
	// Someone else claiming extension 1003 is not let in.
	e.call("GET", A+"/agents/me", e.tokenExt(acme.id, "intruder", "1003", "agent"), nil, 404)
	e.call("DELETE", A+"/agents/"+a3["id"].(string), adminTok, nil, 204)

	// --- live routing over NATS --------------------------------------------
	col := &collector{}
	sub, err := e.nc.Subscribe("zc."+acme.id+".>", func(m *nats.Msg) {
		if strings.Contains(m.Subject, ".cmd.") {
			return
		}
		var env natsio.Envelope
		if json.Unmarshal(m.Data, &env) == nil {
			col.mu.Lock()
			col.evs = append(col.evs, env)
			col.mu.Unlock()
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	defer sub.Unsubscribe()

	// Fake pbx-control: accept bridge commands and report what it got.
	cmds := make(chan natsio.Envelope, 10)
	pbx, err := e.nc.Subscribe("zc."+acme.id+".call.cmd.*", func(m *nats.Msg) {
		var env natsio.Envelope
		_ = json.Unmarshal(m.Data, &env)
		_ = m.Respond([]byte(`{"ok":true}`))
		cmds <- env
	})
	if err != nil {
		t.Fatal(err)
	}
	defer pbx.Unsubscribe()

	me := e.call("PUT", A+"/agents/me/state", agentTok, map[string]any{"state": "available"}, 200)
	if me["agent"].(map[string]any)["state"] != "available" {
		t.Fatalf("me = %v", me)
	}
	e.call("PUT", A+"/agents/me/state", agentTok, map[string]any{"state": "away", "reason": "nap"}, 422)
	time.Sleep(20 * time.Millisecond)
	e.call("PUT", A+"/agents/"+a2["id"].(string)+"/state", e.token(acme.id, "sup", "supervisor"), map[string]any{"state": "available"}, 200)

	// Mismatched tenant in the envelope is refused.
	msg, err := e.nc.Request("zc."+acme.id+".queue.cmd.enqueue", envelope(globex.id, "queue.cmd.enqueue", map[string]any{"call_id": "x", "queue_number": "8000"}), 2*time.Second)
	if err != nil || !strings.Contains(string(msg.Data), "tenant_mismatch") {
		t.Fatalf("mismatch reply = %s %v", msgData(msg), err)
	}
	callID := "6c0c1e0e-1b8a-4b4a-9b8b-" + hex.EncodeToString(sfx) + "0000"
	msg, err = e.nc.Request("zc."+acme.id+".queue.cmd.enqueue", envelope(acme.id, "queue.cmd.enqueue", map[string]any{
		"call_id": callID, "queue_number": "8000", "caller_number": "+971501234567", "caller_name": "Fatima",
		"required_skills": []string{"lang_ar"}, "language": "ar", "intent": "billing",
	}), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	var er struct {
		OK        bool   `json:"ok"`
		ContactID string `json:"contact_id"`
	}
	_ = json.Unmarshal(msg.Data, &er)
	if !er.OK {
		t.Fatalf("enqueue reply = %s", msg.Data)
	}
	var bridge natsio.Envelope
	select {
	case bridge = <-cmds:
	case <-time.After(3 * time.Second):
		t.Fatal("no bridge command")
	}
	var bd struct {
		CallID    string `json:"call_id"`
		ContactID string `json:"contact_id"`
		Attempt   int    `json:"attempt"`
		Target    struct{ Type, Value string }
	}
	_ = json.Unmarshal(bridge.Data, &bd)
	// Both agents have the queue's support skill; only 1001 has lang_ar, which the caller needs.
	if bridge.Type != "zc.call.cmd.bridge" || bd.Target.Value != "1001" || bd.CallID != callID || bd.ContactID != er.ContactID || bd.Attempt != 1 {
		t.Fatalf("bridge = %s %+v", bridge.Type, bd)
	}
	pub := func(ev string, data map[string]any) {
		if err := e.nc.Publish("zc."+acme.id+".call."+ev, envelope(acme.id, "call."+ev, data)); err != nil {
			t.Fatal(err)
		}
	}
	pub("bridged", map[string]any{"call_id": callID, "contact_id": er.ContactID, "queue_id": q["id"], "attempt": 1, "extension": "1001", "agent_leg_id": "leg", "ring_seconds": 2})
	wb := func() map[string]any { return e.call("GET", A+"/wallboard", adminTok, nil, 200) }
	eventually(t, "agent on call", func() bool {
		for _, a := range wb()["agents"].([]any) {
			if a.(map[string]any)["extension"] == "1001" && a.(map[string]any)["state"] == "on_call" {
				return true
			}
		}
		return false
	})
	snap := wb()
	c0 := snap["contacts"].([]any)[0].(map[string]any)
	if c0["caller_number"] != "+971501234567" || c0["status"] != "connected" {
		t.Fatalf("wallboard contact = %v", c0)
	}
	pub("ended", map[string]any{"call_id": callID, "contact_id": er.ContactID, "queue_id": q["id"], "hangup_cause": "NORMAL_CLEARING"})
	eventually(t, "agent back to available after wrap-up", func() bool {
		v := e.call("GET", A+"/agents/me", agentTok, nil, 200)
		return v["state"] == "available"
	})
	eventually(t, "events", func() bool {
		return len(col.find("zc.queue.contact.completed")) == 1 && len(col.find("zc.queue.stats_updated")) > 0
	})
	for _, typ := range []string{"zc.queue.contact.enqueued", "zc.queue.contact.offered", "zc.queue.contact.answered"} {
		evs := col.find(typ)
		if len(evs) != 1 || evs[0].CorrelationID != er.ContactID || evs[0].TenantID != acme.id || evs[0].Source != "service/acd" {
			t.Fatalf("%s events = %+v (all: %v)", typ, evs, col.types())
		}
	}
	enq := col.find("zc.queue.contact.enqueued")[0]
	if bytes.Contains(enq.Data, []byte("971501234567")) || !bytes.Contains(enq.Data, []byte(`"language":"ar"`)) {
		t.Fatalf("enqueued data = %s", enq.Data)
	}
	var states []string
	for _, ev := range col.find("zc.agent.state_changed") {
		var d struct {
			Extension, State string
		}
		_ = json.Unmarshal(ev.Data, &d)
		if d.Extension == "1001" {
			states = append(states, d.State)
		}
	}
	if got := strings.Join(states, ","); got != "available,reserved,on_call,wrap_up,available" {
		t.Fatalf("1001 states = %s", got)
	}

	// JetStream kept the contact facts.
	js, _ := jetstream.New(e.nc)
	stream, err := js.Stream(e.ctx, "ZC_QUEUE")
	if err != nil {
		t.Fatal(err)
	}
	if m, err := stream.GetLastMsgForSubject(e.ctx, "zc."+acme.id+".queue.contact.completed"); err != nil || m == nil {
		t.Fatalf("completed not in ZC_QUEUE: %v", err)
	}

	// History rows, under RLS.
	if err := e.writer.Flush(e.ctx); err != nil {
		t.Fatal(err)
	}
	var outcome string
	var within bool
	var talk float64
	err = e.st.InTenant(e.ctx, acme.id, func(tx pgx.Tx) error {
		return tx.QueryRow(e.ctx, `SELECT outcome, within_sla, talk_seconds FROM acd_contacts WHERE id = $1`, er.ContactID).Scan(&outcome, &within, &talk)
	})
	if err != nil || outcome != "completed" || !within {
		t.Fatalf("contact row: %v %s %v", err, outcome, within)
	}
	var logRows int
	_ = e.st.InTenant(e.ctx, acme.id, func(tx pgx.Tx) error {
		return tx.QueryRow(e.ctx, `SELECT count(*) FROM acd_agent_state_log WHERE agent_id = $1`, a1["id"]).Scan(&logRows)
	})
	if logRows != 5 { // available, reserved, on_call, wrap_up, available
		t.Fatalf("state log rows = %d", logRows)
	}
	var leaked int
	_ = e.st.InTenant(e.ctx, globex.id, func(tx pgx.Tx) error {
		return tx.QueryRow(e.ctx, `SELECT count(*) FROM acd_contacts WHERE id = $1`, er.ContactID).Scan(&leaked)
	})
	if leaked != 0 {
		t.Fatal("contact visible to another tenant")
	}

	// --- restart: waiting callers and agent states survive --------------
	e.call("PUT", A+"/agents/me/state", agentTok, map[string]any{"state": "away", "reason": "prayer"}, 200)
	e.call("PUT", A+"/agents/"+a2["id"].(string)+"/state", adminTok, map[string]any{"state": "away", "reason": "meeting"}, 200)
	call2 := "6c0c1e0e-1b8a-4b4a-9b8b-" + hex.EncodeToString(sfx) + "0002"
	msg, err = e.nc.Request("zc."+acme.id+".queue.cmd.enqueue", envelope(acme.id, "queue.cmd.enqueue", map[string]any{"call_id": call2, "queue_name": "sales"}), 2*time.Second)
	if err != nil || !strings.Contains(string(msg.Data), `"ok":true`) {
		t.Fatalf("enqueue 2: %s %v", msgData(msg), err)
	}
	e.stop()

	tnc, err := nats.Connect(need(t, "ACD_IT_NATS_URL"))
	if err != nil {
		t.Fatal(err)
	}
	defer tnc.Close()
	tjs, _ := jetstream.New(tnc)
	if _, err := tjs.CreateOrUpdateStream(ctx, jetstream.StreamConfig{Name: "ZC_CALL", Subjects: []string{"zc.*.call.*"}}); err != nil {
		t.Fatal(err)
	}
	e = start(t, ctx, priv)
	js, _ = jetstream.New(e.nc)
	A2 := e.call("GET", A+"/wallboard", e.token(acme.id, "sup", "supervisor"), nil, 200)
	cs := A2["contacts"].([]any)
	if len(cs) != 1 || cs[0].(map[string]any)["call_id"] != call2 || cs[0].(map[string]any)["status"] != "waiting" {
		t.Fatalf("after restart contacts = %v", cs)
	}
	qs := A2["queues"].([]any)
	var sales map[string]any
	for _, x := range qs {
		if x.(map[string]any)["name"] == "sales" {
			sales = x.(map[string]any)
		}
	}
	today := sales["today"].(map[string]any)
	if today["answered"].(float64) != 1 || today["offered"].(float64) != 2 {
		t.Fatalf("day counters after restart = %v", today)
	}
	if v := e.call("GET", A+"/agents/me", e.token(acme.id, acme.agentUser, "agent"), nil, 200); v["state"] != "away" || v["reason"] != "prayer" {
		t.Fatalf("agent after restart = %v", v)
	}
	// The waiting caller hangs up: abandoned.
	eventually(t, "durable call consumer", func() bool {
		_, err := js.Consumer(ctx, "ZC_CALL", "acd-call-events")
		return err == nil
	})
	if _, err := js.Publish(ctx, "zc."+acme.id+".call.ended", envelope(acme.id, "call.ended", map[string]any{"call_id": call2, "hangup_cause": "ORIGINATOR_CANCEL"})); err != nil {
		t.Fatal(err)
	}
	eventually(t, "abandon after restart", func() bool {
		return len(e.call("GET", A+"/wallboard", adminTok, nil, 200)["contacts"].([]any)) == 0
	})
	cons, _ := js.Consumer(ctx, "ZC_CALL", "acd-call-events")
	if info, err := cons.Info(ctx); err != nil || info.AckFloor.Consumer < 1 {
		t.Fatalf("durable consumer did not ack the event: %+v %v", info, err)
	}
}

func msgData(m *nats.Msg) string {
	if m == nil {
		return ""
	}
	return string(m.Data)
}

// TestACDDigitalChannels routes a chat to an agent without a phone through a
// fake channels service, across an ACD restart.
func TestACDDigitalChannels(t *testing.T) {
	ctx := context.Background()
	adminURL := need(t, "ACD_IT_ADMIN_URL")
	need(t, "ACD_IT_APP_URL")
	need(t, "ACD_IT_NATS_URL")
	admin, err := pgx.Connect(ctx, adminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	sfx := make([]byte, 4)
	_, _ = rand.Read(sfx)
	tn := seedTenant(t, ctx, admin, "chat-"+hex.EncodeToString(sfx))
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	e := start(t, ctx, priv)
	defer func() { e.stop() }()
	A := "/api/v1/tenants/" + tn.id
	adminTok := e.token(tn.id, "user-admin", "tenant_admin")

	// An agent without a phone needs a user; capacity merges with the defaults.
	e.call("POST", A+"/agents", adminTok, map[string]any{"display_name": "No phone"}, 422)
	ag := e.call("POST", A+"/agents", adminTok, map[string]any{
		"user_id": tn.agentUser, "display_name": "Alice web", "capacity": map[string]any{"chat": 2},
	}, 201)
	if ag["extension"] != nil || ag["sip_subscriber_id"] != nil {
		t.Fatalf("agent without phone = %v", ag)
	}
	capa := ag["capacity"].(map[string]any)
	if capa["chat"].(float64) != 2 || capa["email"].(float64) != 2 || capa["voice"].(float64) != 1 {
		t.Fatalf("capacity = %v", capa)
	}
	e.call("PATCH", A+"/agents/"+ag["id"].(string), adminTok, map[string]any{"capacity": map[string]any{"fax": 1}}, 422)
	e.call("PATCH", A+"/agents/"+ag["id"].(string), adminTok, map[string]any{"capacity": map[string]any{"voice": 2}}, 422)

	e.call("POST", A+"/queues", adminTok, map[string]any{"name": "nonumber"}, 422) // voice needs a number
	e.call("POST", A+"/queues", adminTok, map[string]any{"name": "badch", "channels": []string{"fax"}}, 422)
	q := e.call("POST", A+"/queues", adminTok, map[string]any{
		"name": "webchat", "channels": []string{"email", "chat"}, "auto_answer": true,
		"overflow": map[string]any{"type": "play", "value": "prompt-closed"}, "members": []string{ag["id"].(string)},
	}, 201)
	if q["number"] != nil || fmt.Sprint(q["channels"]) != "[chat email]" || q["auto_answer"] != true {
		t.Fatalf("queue = %v", q)
	}

	// Fake channels service.
	cmds := make(chan natsio.Envelope, 10)
	chs, err := e.nc.Subscribe("zc."+tn.id+".conversation.cmd.*", func(m *nats.Msg) {
		var env natsio.Envelope
		_ = json.Unmarshal(m.Data, &env)
		_ = m.Respond([]byte(`{"ok":true}`))
		cmds <- env
	})
	if err != nil {
		t.Fatal(err)
	}
	defer chs.Unsubscribe()

	agentTok := e.token(tn.id, tn.agentUser, "agent")
	e.call("PUT", A+"/agents/me/state", agentTok, map[string]any{"state": "available"}, 200)
	conv := "0193a1f2-0000-7000-8000-" + hex.EncodeToString(sfx) + "0001"
	msg, err := e.nc.Request("zc."+tn.id+".queue.cmd.enqueue", envelope(tn.id, "queue.cmd.enqueue", map[string]any{
		"channel": "chat", "conversation_id": conv, "queue_name": "webchat", "caller_name": "Fatima", "language": "ar",
	}), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	var er struct {
		OK        bool   `json:"ok"`
		ContactID string `json:"contact_id"`
	}
	_ = json.Unmarshal(msg.Data, &er)
	if !er.OK {
		t.Fatalf("enqueue reply = %s", msg.Data)
	}
	var offer natsio.Envelope
	select {
	case offer = <-cmds:
	case <-time.After(3 * time.Second):
		t.Fatal("no offer command")
	}
	var od struct {
		ConversationID string `json:"conversation_id"`
		ContactID      string `json:"contact_id"`
		AgentID        string `json:"agent_id"`
		UserID         string `json:"user_id"`
		Attempt        int    `json:"attempt"`
		Timeout        int    `json:"offer_timeout_seconds"`
		AutoAccept     bool   `json:"auto_accept"`
	}
	_ = json.Unmarshal(offer.Data, &od)
	if offer.Type != "zc.conversation.cmd.offer" || od.ConversationID != conv || od.ContactID != er.ContactID ||
		od.AgentID != ag["id"] || od.UserID != tn.agentUser || od.Attempt != 1 || od.Timeout != 20 || !od.AutoAccept {
		t.Fatalf("offer = %s %+v", offer.Type, od)
	}
	pub := func(ev string, data map[string]any) {
		if err := e.nc.Publish("zc."+tn.id+".conversation."+ev, envelope(tn.id, "conversation."+ev, data)); err != nil {
			t.Fatal(err)
		}
	}
	pub("accepted", map[string]any{"conversation_id": conv, "contact_id": er.ContactID, "queue_id": q["id"], "attempt": 1, "agent_id": ag["id"]})
	load := func() float64 {
		v := e.call("GET", A+"/agents/me", agentTok, nil, 200)
		return v["load"].(map[string]any)["chat"].(float64)
	}
	eventually(t, "chat accepted", func() bool {
		cs := e.call("GET", A+"/wallboard", adminTok, nil, 200)["contacts"].([]any)
		return len(cs) == 1 && cs[0].(map[string]any)["status"] == "connected" && load() == 1
	})

	// Restart: the open chat stays with its agent.
	e.stop()
	e = start(t, ctx, priv)
	cs := e.call("GET", A+"/wallboard", adminTok, nil, 200)["contacts"].([]any)
	if len(cs) != 1 || cs[0].(map[string]any)["status"] != "connected" || cs[0].(map[string]any)["channel"] != "chat" ||
		cs[0].(map[string]any)["conversation_id"] != conv || cs[0].(map[string]any)["call_id"] != nil {
		t.Fatalf("after restart contacts = %v", cs)
	}
	if v := e.call("GET", A+"/agents/me", agentTok, nil, 200); v["state"] != "available" || v["load"].(map[string]any)["chat"].(float64) != 1 {
		t.Fatalf("agent after restart = %v", v)
	}
	if err := e.nc.Publish("zc."+tn.id+".conversation.ended", envelope(tn.id, "conversation.ended", map[string]any{
		"conversation_id": conv, "contact_id": er.ContactID, "queue_id": q["id"], "reason": "closed_by_agent"})); err != nil {
		t.Fatal(err)
	}
	eventually(t, "chat completed", func() bool {
		return len(e.call("GET", A+"/wallboard", adminTok, nil, 200)["contacts"].([]any)) == 0
	})
	if err := e.writer.Flush(e.ctx); err != nil {
		t.Fatal(err)
	}
	var channel, convID, outcome string
	err = e.st.InTenant(e.ctx, tn.id, func(tx pgx.Tx) error {
		return tx.QueryRow(e.ctx, `SELECT channel, conversation_id, outcome FROM acd_contacts WHERE id = $1`, er.ContactID).
			Scan(&channel, &convID, &outcome)
	})
	if err != nil || channel != "chat" || convID != conv || outcome != "completed" {
		t.Fatalf("contact row: %v %s %s %s", err, channel, convID, outcome)
	}
}
