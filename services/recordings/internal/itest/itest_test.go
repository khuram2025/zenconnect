// Package itest runs the recordings service end to end: a real PostgreSQL
// with every migration applied (row-level security as deployed), an
// in-process NATS server with JetStream, and a stand-in for pbx-control that
// answers call.cmd.recording and writes WAV files to a temporary recordings
// volume. It skips when PostgreSQL binaries are missing.
package itest

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	natsserver "github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"
	"github.com/nats-io/nats.go/jetstream"

	"github.com/khuram2025/zenconnect/services/recordings/internal/auth"
	"github.com/khuram2025/zenconnect/services/recordings/internal/engine"
	"github.com/khuram2025/zenconnect/services/recordings/internal/events"
	"github.com/khuram2025/zenconnect/services/recordings/internal/server"
	"github.com/khuram2025/zenconnect/services/recordings/internal/store"
	"github.com/khuram2025/zenconnect/services/recordings/internal/testpg"
)

type env struct {
	t      *testing.T
	ctx    context.Context
	admin  *pgx.Conn
	priv   ed25519.PrivateKey
	srv    *httptest.Server
	nc     *nats.Conn
	js     jetstream.JetStream
	eng    *engine.Engine
	dir    string
	pbx    *fakePBX
	events chan *nats.Msg
	a, b   tenant
}

type tenant struct{ id, domain string }

// fakePBX answers call.cmd.recording like pbx-control (ADR 0021 section 3).
type fakePBX struct {
	mu      sync.Mutex
	domains map[string]string   // tenant -> sip domain
	state   map[string]string   // call -> recording | paused | stopped
	cmds    map[string][]string // call -> actions received
	roles   map[string][]string // call -> channel roles
	gone    map[string]bool     // calls that have hung up
	pci     map[string]bool     // calls in a payment pause (pbx-control call.cmd.pci_pause)
	parties map[string][]string // call -> extensions on it now (call.cmd.parties)
}

func (p *fakePBX) handleParties(msg *nats.Msg) {
	var env struct {
		Data struct {
			CallID string `json:"call_id"`
		} `json:"data"`
	}
	_ = json.Unmarshal(msg.Data, &env)
	p.mu.Lock()
	defer p.mu.Unlock()
	b, _ := json.Marshal(map[string]any{"ok": true, "extensions": p.parties[env.Data.CallID], "pci": p.pci[env.Data.CallID]})
	_ = msg.Respond(b)
}

func (p *fakePBX) setParties(call string, ext ...string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.parties[call] = ext
}

func (p *fakePBX) handle(msg *nats.Msg) {
	parts := strings.Split(msg.Subject, ".")
	tid := parts[1]
	var env struct {
		TenantID string `json:"tenantid"`
		Type     string `json:"type"`
		Data     struct {
			CallID string `json:"call_id"`
			Action string `json:"action"`
		} `json:"data"`
	}
	_ = json.Unmarshal(msg.Data, &env)
	reply := func(v any) { b, _ := json.Marshal(v); _ = msg.Respond(b) }
	if env.TenantID != tid || env.Type != "zc.call.cmd.recording" {
		reply(map[string]any{"ok": false, "code": "invalid"})
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	c := env.Data.CallID
	p.cmds[c] = append(p.cmds[c], env.Data.Action)
	if p.gone[c] {
		reply(map[string]any{"ok": false, "code": "call_gone", "message": "no such call"})
		return
	}
	path := p.domains[tid] + "/20261205/" + c + ".wav"
	roles := p.roles[c]
	if roles == nil {
		roles = []string{"customer", "agent"}
	}
	st := p.state[c]
	switch env.Data.Action {
	case "start":
		if st == "stopped" {
			reply(map[string]any{"ok": false, "code": "stopped", "message": "recording was stopped"})
			return
		}
		already := st != ""
		if !already {
			p.state[c] = "recording"
		}
		reply(map[string]any{"ok": true, "path": path, "state": p.state[c], "already": already, "channel_roles": roles})
	case "pause", "resume", "stop":
		if st == "" || st == "stopped" {
			reply(map[string]any{"ok": false, "code": "not_recording", "message": "not recording"})
			return
		}
		if p.pci[c] && env.Data.Action == "resume" {
			reply(map[string]any{"ok": false, "code": "pci_paused", "state": "paused", "pci": true, "message": "a payment pause holds the recording"})
			return
		}
		p.state[c] = map[string]string{"pause": "paused", "resume": "recording", "stop": "stopped"}[env.Data.Action]
		reply(map[string]any{"ok": true, "path": path, "state": p.state[c]})
	default:
		reply(map[string]any{"ok": false, "code": "invalid"})
	}
}

func (p *fakePBX) actions(call string) []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.cmds[call]...)
}

func setup(t *testing.T) *env {
	t.Helper()
	db := testpg.Start(t)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = admin.Close(context.Background()) })
	e := &env{t: t, ctx: ctx, admin: admin, dir: t.TempDir(), events: make(chan *nats.Msg, 500)}
	for i, slug := range []string{"acme", "globex"} {
		tn := tenant{domain: slug + ".test"}
		if err := admin.QueryRow(ctx, `INSERT INTO tenants (slug, name, sip_domain) VALUES ($1, $1, $2) RETURNING id::text`, slug, tn.domain).Scan(&tn.id); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			e.a = tn
		} else {
			e.b = tn
		}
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
	e.nc, err = nats.Connect(ns.ClientURL())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.nc.Close)
	e.js, _ = jetstream.New(e.nc)
	if _, err := e.js.CreateStream(ctx, jetstream.StreamConfig{Name: "ZC_CALL", Subjects: []string{"zc.*.call.*"}}); err != nil {
		t.Fatal(err)
	}
	e.pbx = &fakePBX{domains: map[string]string{e.a.id: e.a.domain, e.b.id: e.b.domain}, state: map[string]string{},
		cmds: map[string][]string{}, roles: map[string][]string{}, gone: map[string]bool{}, pci: map[string]bool{}, parties: map[string][]string{}}
	if _, err := e.nc.Subscribe("zc.*.call.cmd.recording", e.pbx.handle); err != nil {
		t.Fatal(err)
	}
	if _, err := e.nc.Subscribe("zc.*.call.cmd.parties", e.pbx.handleParties); err != nil {
		t.Fatal(err)
	}
	if _, err := e.nc.ChanSubscribe("zc.*.recording.*", e.events); err != nil {
		t.Fatal(err)
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	st, err := store.Open(ctx, db.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Pool.Close)
	bus, err := events.Connect(ctx, ns.ClientURL(), "", "", log)
	if err != nil {
		t.Fatal(err)
	}
	bus.Start(ctx)
	e.eng = &engine.Engine{Store: st, Pub: bus, Cmd: bus, Log: log, RecordingsDir: e.dir}
	bus.ConsumeCalls(ctx, func(ev events.CallEvent) bool { return e.eng.HandleCall(ctx, ev) })

	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	e.priv = priv
	ver := &auth.Verifier{Issuer: "zenconnect", Audience: "recordings", Keys: auth.StaticKeys{"k1": pub}}
	srv := &server.Server{Store: st, Engine: e.eng, Verifier: ver, Log: log}
	e.srv = httptest.NewServer(srv.Handler())
	t.Cleanup(e.srv.Close)
	// the durable consumer starts asynchronously
	deadline := time.Now().Add(10 * time.Second)
	for {
		if _, err := e.js.Consumer(ctx, "ZC_CALL", "recordings-calls"); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("consumer not created")
		}
		time.Sleep(50 * time.Millisecond)
	}
	return e
}

func (e *env) token(tid, sub, ext string, roles ...string) string {
	now := time.Now()
	c := map[string]any{"iss": "zenconnect", "sub": sub, "aud": "recordings", "tid": tid, "roles": roles,
		"iat": now.Unix(), "exp": now.Add(4 * time.Minute).Unix()}
	if ext != "" {
		c["ext"] = ext
	}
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

func (e *env) callEvent(tid, name string, data map[string]any) {
	e.t.Helper()
	id := fmt.Sprintf("ev-%d", time.Now().UnixNano())
	env := map[string]any{"specversion": "1.0", "id": id, "type": "zc.call." + name, "source": "service/pbx-control",
		"time": time.Now().UTC().Format(time.RFC3339Nano), "tenantid": tid, "correlationid": data["call_id"],
		"datacontenttype": "application/json", "dataschema": "zc.call." + name + "/v1", "data": data}
	b, _ := json.Marshal(env)
	if _, err := e.js.Publish(e.ctx, "zc."+tid+".call."+name, b, jetstream.WithMsgID(id)); err != nil {
		e.t.Fatal(err)
	}
}

// writeWAV writes a short stereo 8 kHz WAV where pbx-control would.
func (e *env) writeWAV(rel string, seconds float64) {
	e.t.Helper()
	n := int(8000 * seconds)
	var buf bytes.Buffer
	data := n * 4
	buf.WriteString("RIFF")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(36+data))
	buf.WriteString("WAVEfmt ")
	for _, v := range []any{uint32(16), uint16(1), uint16(2), uint32(8000), uint32(32000), uint16(4), uint16(16)} {
		_ = binary.Write(&buf, binary.LittleEndian, v)
	}
	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(data))
	buf.Write(make([]byte, data))
	p := filepath.Join(e.dir, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
		e.t.Fatal(err)
	}
	if err := os.WriteFile(p, buf.Bytes(), 0o640); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) waitEvent(name, call string) map[string]any {
	e.t.Helper()
	deadline := time.After(10 * time.Second)
	for {
		select {
		case m := <-e.events:
			var env struct {
				Type string         `json:"type"`
				Data map[string]any `json:"data"`
			}
			_ = json.Unmarshal(m.Data, &env)
			if env.Type == "zc.recording."+name && env.Data["call_id"] == call {
				return env.Data
			}
		case <-deadline:
			e.t.Fatalf("no recording.%s for %s", name, call)
		}
	}
}

func (e *env) waitStatus(tok, tid, call, status string) map[string]any {
	e.t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		code, body := e.do("GET", "/api/v1/tenants/"+tid+"/calls/"+call+"/recording", tok, nil)
		if code == 200 {
			if rec, ok := body["recording"].(map[string]any); ok && rec["status"] == status {
				return rec
			}
		}
		if time.Now().After(deadline) {
			e.t.Fatalf("call %s: recording never reached %s (last %d %v)", call, status, code, body)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func uuid() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func (e *env) user(tid, role string) string {
	e.t.Helper()
	id := uuid()
	_, err := e.admin.Exec(e.ctx, `INSERT INTO web_users (tenant_id,id,email,display_name,password_hash,roles)
		VALUES ($1,$2,$3,'Synthetic user','$argon2id$fixture',ARRAY[$4]::text[])`, tid, id, id+"@example.test", role)
	if err != nil {
		e.t.Fatal(err)
	}
	return id
}

func TestRecordingsEndToEnd(t *testing.T) {
	e := setup(t)
	t.Run("StorageRefusal", func(t *testing.T) { checkStorageRefusal(t, e) })
	A := e.a.id
	adminID := e.user(A, "tenant_admin")
	agentID := e.user(A, "agent")
	admin := e.token(A, adminID, "", "tenant_admin")
	sup := e.token(A, e.user(A, "supervisor"), "", "supervisor")
	agent1 := e.token(A, agentID, "1001", "agent")
	agent2 := e.token(A, e.user(A, "agent"), "1002", "agent")

	// --- default policy: every external call answered by a person is recorded
	code, pol := e.do("GET", "/api/v1/tenants/"+A+"/recording-policy", sup, nil)
	if code != 200 || pol["is_default"] != true || pol["policy"].(map[string]any)["mode"] != "always" {
		t.Fatalf("default policy: %d %v", code, pol)
	}
	direct := uuid()
	e.callEvent(A, "answered", map[string]any{"call_id": direct, "direction": "inbound", "answered_by_extension": "1001", "extensions": []string{"1001"}})
	started := e.waitEvent("started", direct)
	if started["reason"] != "policy" || started["agent_extension"] != "1001" {
		t.Fatalf("started event: %v", started)
	}
	e.waitStatus(sup, A, direct, "recording")

	// Existing bearer tokens must respect new restrictions immediately, even for tenant admins.
	base := "/api/v1/tenants/" + A
	liveURL := base + "/calls/" + direct + "/recording"
	if _, err := e.admin.Exec(e.ctx, `UPDATE web_users SET recording_playback_allowed=false,
		recording_controls_allowed=false, recording_delete_allowed=false WHERE id=$1`, adminID); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"GET", "DELETE"} {
		if status, _ := e.do(method, base+"/recordings/"+uuid(), admin, nil); status != 403 {
			t.Fatalf("restricted admin %s: %d", method, status)
		}
	}
	if status, r := e.do("GET", liveURL, admin, nil); status != 200 || r["recording"] != nil || r["controls"].(map[string]any)["stop"] != false {
		t.Fatalf("restricted live state: %d %v", status, r)
	}
	if status, _ := e.do("POST", liveURL, admin, map[string]any{"action": "stop"}); status != 403 {
		t.Fatalf("restricted admin stop: %d", status)
	}
	if _, err := e.admin.Exec(e.ctx, `UPDATE web_users SET recording_playback_allowed=true,
		recording_controls_allowed=true, recording_delete_allowed=true WHERE id=$1`, adminID); err != nil {
		t.Fatal(err)
	}

	// --- a queue call: answered by the queue first (not recorded), then bridged to an agent
	queued := uuid()
	e.callEvent(A, "answered", map[string]any{"call_id": queued, "direction": "inbound", "answered_by_extension": nil, "extensions": []string{}})
	e.callEvent(A, "bridged", map[string]any{"call_id": queued, "queue_id": "q-sales", "extension": "1002", "contact_id": "c1"})
	e.waitEvent("started", queued)
	if got := e.pbx.actions(queued); len(got) != 1 || got[0] != "start" {
		t.Fatalf("queue call commands: %v", got)
	}

	// --- internal calls are not recorded by default
	internal := uuid()
	e.callEvent(A, "answered", map[string]any{"call_id": internal, "direction": "internal", "answered_by_extension": "1002", "extensions": []string{"1001", "1002"}})
	time.Sleep(300 * time.Millisecond)
	if got := e.pbx.actions(internal); len(got) != 0 {
		t.Fatalf("internal call was recorded: %v", got)
	}

	// --- agents control their own calls within the policy
	if code, _ := e.do("POST", "/api/v1/tenants/"+A+"/calls/"+direct+"/recording", agent2, map[string]any{"action": "pause"}); code != 404 {
		t.Fatalf("agent paused someone else's call: %d", code)
	}
	code, body := e.do("POST", "/api/v1/tenants/"+A+"/calls/"+direct+"/recording", agent1, map[string]any{"action": "pause"})
	if code != 200 || body["status"] != "paused" {
		t.Fatalf("pause: %d %v", code, body)
	}
	e.waitEvent("paused", direct)
	if code, _ := e.do("POST", "/api/v1/tenants/"+A+"/calls/"+direct+"/recording", agent1, map[string]any{"action": "pause"}); code != 409 {
		t.Fatalf("second pause: %d", code)
	}
	code, st := e.do("GET", "/api/v1/tenants/"+A+"/calls/"+direct+"/recording", agent1, nil)
	ctl, _ := st["controls"].(map[string]any)
	if code != 200 || st["state"] != "paused" || ctl["resume"] != true || ctl["stop"] != false {
		t.Fatalf("agent call state: %d %v", code, st)
	}
	// While a payment pause masks the call, a resume is refused until the payment step ends.
	e.pbx.mu.Lock()
	e.pbx.pci[direct] = true
	e.pbx.mu.Unlock()
	if code, body := e.do("POST", "/api/v1/tenants/"+A+"/calls/"+direct+"/recording", agent1, map[string]any{"action": "resume"}); code != 409 || body["code"] != "payment_pause" {
		t.Fatalf("resume during a payment pause: %d %v", code, body)
	}
	e.pbx.mu.Lock()
	e.pbx.pci[direct] = false
	e.pbx.mu.Unlock()
	if code, body := e.do("POST", "/api/v1/tenants/"+A+"/calls/"+direct+"/recording", agent1, map[string]any{"action": "resume"}); code != 200 || body["status"] != "recording" {
		t.Fatalf("resume: %d %v", code, body)
	}
	if code, _ := e.do("POST", "/api/v1/tenants/"+A+"/calls/"+direct+"/recording", agent1, map[string]any{"action": "stop"}); code != 403 {
		t.Fatalf("agent stop should be refused by the default policy: %d", code)
	}
	if code, _ := e.do("POST", "/api/v1/tenants/"+A+"/calls/"+direct+"/recording", sup, map[string]any{"action": "stop"}); code != 200 {
		t.Fatalf("supervisor stop: %d", code)
	}
	e.waitEvent("stopped", direct)
	if got := e.pbx.actions(direct); strings.Join(got, ",") != "start,pause,resume,resume,stop" { // the first resume was refused (payment pause)
		t.Fatalf("commands sent: %v", got)
	}

	// --- on-demand start of the internal call by its agent
	code, body = e.do("POST", "/api/v1/tenants/"+A+"/calls/"+internal+"/recording", agent1, map[string]any{"action": "start"})
	if code != 200 || body["reason"] != "on_demand" || body["started_by"] != agentID {
		t.Fatalf("on-demand start: %d %v", code, body)
	}

	// --- the file is finished: checksum, size and roles are stored
	rel := e.a.domain + "/20261205/" + direct + ".wav"
	e.writeWAV(rel, 2)
	e.callEvent(A, "recording_ready", map[string]any{"call_id": direct, "path": rel, "duration_sec": 2.0, "channels": 2,
		"direction": "inbound", "channel_roles": []string{"customer", "agent"}})
	ready := e.waitEvent("ready", direct)
	if ready["duration_sec"] != 2.0 {
		t.Fatalf("ready event: %v", ready)
	}
	rec := e.waitStatus(sup, A, direct, "ready")
	if rec["size_bytes"].(float64) != 44+2*8000*4 || len(rec["sha256"].(string)) != 64 || rec["reason"] != "policy" {
		t.Fatalf("ready recording: %v", rec)
	}
	recID := rec["id"].(string)
	if code, v := e.do("POST", "/api/v1/tenants/"+A+"/recordings/"+recID+"/verify", sup, nil); code != 200 || v["result"] != "intact" {
		t.Fatalf("verify: %d %v", code, v)
	}

	// --- a recording made by the extension's own setting (dialplan) is indexed too
	dialplan := uuid()
	rel2 := e.a.domain + "/20261205/" + dialplan + ".wav"
	e.writeWAV(rel2, 1)
	e.callEvent(A, "recording_ready", map[string]any{"call_id": dialplan, "path": rel2, "duration_sec": 1.0, "channels": 2,
		"direction": "internal", "channel_roles": []string{"internal", "internal"}})
	e.waitEvent("ready", dialplan)

	// --- a path outside the tenant's directory is ignored
	evil := uuid()
	e.callEvent(A, "recording_ready", map[string]any{"call_id": evil, "path": e.b.domain + "/20261205/x.wav", "channels": 2})
	e.callEvent(A, "recording_ready", map[string]any{"call_id": evil, "path": "../etc/passwd", "channels": 2})

	// --- listing: agents see only their own calls, supervisors see all
	waitList := func(tok string, want int) map[string]any {
		deadline := time.Now().Add(5 * time.Second)
		for {
			code, body := e.do("GET", "/api/v1/tenants/"+A+"/recordings", tok, nil)
			if code == 200 && len(body["items"].([]any)) == want {
				return body
			}
			if time.Now().After(deadline) {
				t.Fatalf("list: want %d, got %d %v", want, code, body)
			}
			time.Sleep(50 * time.Millisecond)
		}
	}
	waitList(sup, 4) // direct, queued, internal (on demand), dialplan
	waitList(agent2, 2)
	all := waitList(agent1, 2)
	for _, it := range all["items"].([]any) {
		m := it.(map[string]any)
		if m["call_id"] == evil {
			t.Fatal("bad path was indexed")
		}
		if _, ok := m["path"]; ok {
			t.Fatal("file paths must not be in the API")
		}
	}
	code, body = e.do("GET", "/api/v1/tenants/"+A+"/recordings?call_id="+dialplan, sup, nil)
	if items := body["items"].([]any); code != 200 || len(items) != 1 || items[0].(map[string]any)["reason"] != "extension_setting" {
		t.Fatalf("dialplan recording: %d %v", code, body)
	}
	if code, _ := e.do("GET", "/api/v1/tenants/"+A+"/recordings/"+recID, agent2, nil); code != 404 {
		t.Fatalf("agent read another's recording: %d", code)
	}

	// --- tenants are isolated
	bAdmin := e.token(e.b.id, e.user(e.b.id, "tenant_admin"), "", "tenant_admin")
	if code, body := e.do("GET", "/api/v1/tenants/"+e.b.id+"/recordings", bAdmin, nil); code != 200 || len(body["items"].([]any)) != 0 {
		t.Fatalf("tenant B sees A's recordings: %d %v", code, body)
	}
	if code, _ := e.do("GET", "/api/v1/tenants/"+e.b.id+"/recordings/"+recID, bAdmin, nil); code != 404 {
		t.Fatalf("tenant B read A's recording: %d", code)
	}
	if code, _ := e.do("GET", "/api/v1/tenants/"+A+"/recordings", bAdmin, nil); code != 403 {
		t.Fatalf("token for B used on A: %d", code)
	}

	// --- legal hold blocks deletion; only admins delete; the trail records it all
	if code, _ := e.do("DELETE", "/api/v1/tenants/"+A+"/recordings/"+recID, sup, nil); code != 403 {
		t.Fatalf("supervisor delete: %d", code)
	}
	if code, _ := e.do("PUT", "/api/v1/tenants/"+A+"/recordings/"+recID+"/legal-hold", admin, map[string]any{"reason": ""}); code != 422 {
		t.Fatalf("hold without reason: %d", code)
	}
	if code, body := e.do("PUT", "/api/v1/tenants/"+A+"/recordings/"+recID+"/legal-hold", admin, map[string]any{"reason": "Case 42"}); code != 200 || body["legal_hold"] != true {
		t.Fatalf("hold: %d %v", code, body)
	}
	if code, body := e.do("DELETE", "/api/v1/tenants/"+A+"/recordings/"+recID, admin, nil); code != 409 || body["code"] != "legal_hold" {
		t.Fatalf("delete on hold: %d %v", code, body)
	}
	if _, err := os.Stat(filepath.Join(e.dir, rel)); err != nil {
		t.Fatal("held file was removed")
	}
	if code, _ := e.do("DELETE", "/api/v1/tenants/"+A+"/recordings/"+recID+"/legal-hold", admin, nil); code != 200 {
		t.Fatalf("clear hold: %d", code)
	}
	if code, body := e.do("DELETE", "/api/v1/tenants/"+A+"/recordings/"+recID, admin, nil); code != 200 || body["status"] != "deleted" || body["deleted_reason"] != "manual" {
		t.Fatalf("delete: %d %v", code, body)
	}
	if _, err := os.Stat(filepath.Join(e.dir, rel)); !os.IsNotExist(err) {
		t.Fatal("deleted recording's file still there")
	}
	code, body = e.do("GET", "/api/v1/tenants/"+A+"/recordings/"+recID+"/events", sup, nil)
	var acts []string
	for _, it := range body["items"].([]any) {
		acts = append(acts, it.(map[string]any)["action"].(string))
	}
	if code != 200 || strings.Join(acts, ",") != "started,paused,resumed,stopped,ready,hold_set,hold_cleared,deleted" {
		t.Fatalf("audit trail: %d %v", code, acts)
	}
	// the app role cannot rewrite the trail
	if _, err := e.admin.Exec(e.ctx, "SET ROLE zen_app"); err == nil {
		_, err := e.admin.Exec(e.ctx, "DELETE FROM rec_events")
		_, _ = e.admin.Exec(e.ctx, "RESET ROLE")
		if err == nil {
			t.Fatal("zen_app could delete the recording audit trail")
		}
	}

	// --- retention deletes old recordings, never held ones
	if code, body := e.do("PUT", "/api/v1/tenants/"+A+"/recording-policy", agent1, map[string]any{"mode": "off"}); code != 403 {
		t.Fatalf("agent changed the policy: %d %v", code, body)
	}
	p := map[string]any{"mode": "always", "directions": map[string]any{"inbound": true, "outbound": true, "internal": false},
		"queue_ids": []string{}, "extensions": []string{}, "exclude_extensions": []string{},
		"agent_controls": map[string]any{"start": true, "pause": true, "stop": false}, "retention_days": 30}
	if code, body := e.do("PUT", "/api/v1/tenants/"+A+"/recording-policy", admin, p); code != 200 {
		t.Fatalf("put policy: %d %v", code, body)
	}
	bad := map[string]any{"mode": "selected", "retention_days": 30}
	if code, _ := e.do("PUT", "/api/v1/tenants/"+A+"/recording-policy", admin, bad); code != 422 {
		t.Fatalf("selected mode without queues accepted: %d", code)
	}
	var heldID string
	if err := e.admin.QueryRow(e.ctx, "SELECT id::text FROM rec_recordings WHERE call_id = $1", dialplan).Scan(&heldID); err != nil {
		t.Fatal(err)
	}
	other := uuid()
	rel3 := e.a.domain + "/20261205/" + other + ".wav"
	e.writeWAV(rel3, 1)
	e.callEvent(A, "recording_ready", map[string]any{"call_id": other, "path": rel3, "duration_sec": 1.0, "channels": 2})
	e.waitEvent("ready", other)
	if code, _ := e.do("PUT", "/api/v1/tenants/"+A+"/recordings/"+heldID+"/legal-hold", admin, map[string]any{"reason": "Dispute"}); code != 200 {
		t.Fatal("hold")
	}
	if _, err := e.admin.Exec(e.ctx, "UPDATE rec_recordings SET ready_at = now() - interval '31 days' WHERE status = 'ready'"); err != nil {
		t.Fatal(err)
	}
	if n := e.eng.RunRetention(e.ctx); n != 1 {
		t.Fatalf("retention deleted %d, want 1", n)
	}
	if _, err := os.Stat(filepath.Join(e.dir, rel3)); !os.IsNotExist(err) {
		t.Fatal("expired file still there")
	}
	if _, err := os.Stat(filepath.Join(e.dir, rel2)); err != nil {
		t.Fatal("held file was deleted by retention")
	}
	e.waitEvent("deleted", other)

	// --- ended calls are no longer live
	e.callEvent(A, "ended", map[string]any{"call_id": queued})
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, live := e.eng.LiveCall(A, queued); !live {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("call still live after call.ended")
		}
		time.Sleep(50 * time.Millisecond)
	}
	if code, _ := e.do("POST", "/api/v1/tenants/"+A+"/calls/"+queued+"/recording", sup, map[string]any{"action": "pause"}); code != 404 {
		t.Fatalf("pause on an ended call: %d", code)
	}
	// --- policy off: nobody can start, and new calls are not recorded
	p["mode"] = "off"
	if code, _ := e.do("PUT", "/api/v1/tenants/"+A+"/recording-policy", admin, p); code != 200 {
		t.Fatal("policy off")
	}
	off := uuid()
	e.callEvent(A, "answered", map[string]any{"call_id": off, "direction": "outbound", "answered_by_extension": "1001", "extensions": []string{"1001"}})
	time.Sleep(300 * time.Millisecond)
	if got := e.pbx.actions(off); len(got) != 0 {
		t.Fatalf("recorded with policy off: %v", got)
	}
	if code, _ := e.do("POST", "/api/v1/tenants/"+A+"/calls/"+off+"/recording", sup, map[string]any{"action": "start"}); code != 403 {
		t.Fatalf("start with policy off: %d", code)
	}

}

func checkStorageRefusal(t *testing.T, e *env) {
	t.Cleanup(func() { e.eng.Capacity = nil })
	tid := e.a.id
	admin := e.token(tid, e.user(tid, "tenant_admin"), "", "tenant_admin")
	agent := e.token(tid, e.user(tid, "agent"), "1001", "agent")
	e.eng.Capacity = &engine.Capacity{QuotaBytes: 5}
	dir := filepath.Join(e.dir, e.a.domain)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, "active.wav")
	t.Cleanup(func() { _ = os.Remove(p) })
	if err := os.WriteFile(p, []byte("12345"), 0600); err != nil {
		t.Fatal(err)
	}
	path := "/api/v1/tenants/" + tid + "/recording-storage"
	if code, body := e.do("GET", path, admin, nil); code != 200 || body["status"] != "quota_reached" {
		t.Fatalf("admin storage: %d %v", code, body)
	}
	if code, _ := e.do("GET", path, agent, nil); code != 403 {
		t.Fatalf("agent storage: %d", code)
	}
	if code, _ := e.do("GET", "/api/v1/tenants/"+e.b.id+"/recording-storage", admin, nil); code != 403 {
		t.Fatalf("cross-tenant storage: %d", code)
	}
	cid, ext := uuid(), "1001"
	ok := e.eng.HandleCall(e.ctx, events.CallEvent{TenantID: tid, Name: "answered", Data: events.CallData{
		CallID: cid, Direction: "inbound", AnsweredBy: &ext, Extensions: []string{ext},
	}})
	if !ok {
		t.Fatal("storage refusal must not redeliver the answer event")
	}
	if _, live := e.eng.LiveCall(tid, cid); !live {
		t.Fatal("call lost")
	}
	if code, _ := e.do("POST", "/api/v1/tenants/"+tid+"/calls/"+cid+"/recording", admin, map[string]any{"action": "start"}); code != 507 {
		t.Fatalf("start: %d", code)
	}
	if len(e.pbx.actions(cid)) != 0 {
		t.Fatal("unexpected PBX command")
	}
	var n int
	err := e.admin.QueryRow(e.ctx, "SELECT count(*) FROM rec_events WHERE tenant_id=$1 AND call_id=$2 AND action='start_failed' AND detail->>'code'='quota_reached'", tid, cid).Scan(&n)
	if err != nil || n != 2 {
		t.Fatalf("audit rows %d: %v", n, err)
	}
	if data, err := os.ReadFile(p); err != nil || string(data) != "12345" {
		t.Fatal("existing recording changed")
	}
}
