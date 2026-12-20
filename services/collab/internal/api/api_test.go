package api_test

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/collab/internal/api"
	"github.com/khuram2025/zenconnect/services/collab/internal/auth"
	"github.com/khuram2025/zenconnect/services/collab/internal/events"
	"github.com/khuram2025/zenconnect/services/collab/internal/hub"
	"github.com/khuram2025/zenconnect/services/collab/internal/presence"
	"github.com/khuram2025/zenconnect/services/collab/internal/store"
	"github.com/khuram2025/zenconnect/services/collab/internal/testpg"
)

type tenant struct {
	id    string
	users map[string]string // name -> user id
}

type env struct {
	adminURL string
	t        *testing.T
	srv      *httptest.Server
	priv     ed25519.PrivateKey
	bus      *events.MemBus
	eng      *presence.Engine
	st       *store.Store
	a, b     tenant
}

func seed(t *testing.T, ctx context.Context, admin *pgx.Conn, slug string) tenant {
	t.Helper()
	tn := tenant{users: map[string]string{}}
	domain := slug + ".test"
	if err := admin.QueryRow(ctx, `INSERT INTO tenants (slug, name, sip_domain) VALUES ($1, $1, $2) RETURNING id::text`, slug, domain).Scan(&tn.id); err != nil {
		t.Fatal(err)
	}
	people := []struct {
		name, ext, role string
		disabled        bool
	}{
		{"alice", "1001", "agent", false}, {"bob", "1002", "agent", false}, {"carol", "", "agent", false},
		{"sam", "1009", "supervisor", false}, {"gone", "", "agent", true},
	}
	for _, p := range people {
		var sub *int64
		if p.ext != "" {
			var id int64
			if err := admin.QueryRow(ctx, `INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name)
				VALUES ($1, $2, $3, repeat('0', 32), repeat('0', 32), $4) RETURNING id`, tn.id, p.ext, domain, p.name).Scan(&id); err != nil {
				t.Fatal(err)
			}
			sub = &id
		}
		var uid string
		if err := admin.QueryRow(ctx, `INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id, disabled)
			VALUES ($1, $2, $3, '$argon2id$dummy', ARRAY[$4], $5, $6) RETURNING id::text`,
			tn.id, p.name+"@"+domain, strings.ToUpper(p.name[:1])+p.name[1:], p.role, sub, p.disabled).Scan(&uid); err != nil {
			t.Fatal(err)
		}
		tn.users[p.name] = uid
	}
	// An extension nobody signs in with (a desk phone in reception).
	if _, err := admin.Exec(ctx, `INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name)
		VALUES ($1, '1100', $2, repeat('0', 32), repeat('0', 32), 'Reception')`, tn.id, domain); err != nil {
		t.Fatal(err)
	}
	return tn
}

func start(t *testing.T) *env {
	t.Helper()
	db := testpg.Start(t)
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	e := &env{t: t, adminURL: db.AdminURL}
	e.a = seed(t, ctx, admin, "acme")
	e.b = seed(t, ctx, admin, "globex")

	st, err := store.Open(ctx, db.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	e.st = st
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	e.priv = priv
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	e.bus = &events.MemBus{}
	h := &hub.Hub{}
	e.eng = &presence.Engine{Loader: st, Log: log}
	s := &api.Server{
		Store: st, Presence: e.eng, Hub: h, Bus: e.bus, Log: log, Ping: 100 * time.Millisecond,
		Verifier: &auth.Verifier{Keys: auth.StaticKeys{"k1": pub}, Issuer: "zenconnect", Audience: "collab"},
	}
	e.eng.OnChange = s.PresenceChanged
	e.eng.OnExtension = s.ExtensionChanged
	_ = e.bus.Watch(func(tid, typ string, env events.Envelope) { e.eng.HandleEvent(ctx, tid, typ, env.Data) })
	e.srv = httptest.NewServer(s.Handler())
	t.Cleanup(e.srv.Close)
	return e
}

func (e *env) token(tn tenant, name string, roles ...string) string {
	if len(roles) == 0 {
		roles = []string{"agent"}
		if name == "sam" {
			roles = []string{"supervisor"}
		}
	}
	sub := tn.users[name]
	if sub == "" {
		sub = name
	}
	now := time.Now()
	tok, err := auth.Mint(e.priv, "k1", map[string]any{"iss": "zenconnect", "sub": sub, "aud": "collab", "tid": tn.id,
		"roles": roles, "iat": now.Unix(), "exp": now.Add(4 * time.Minute).Unix()})
	if err != nil {
		e.t.Fatal(err)
	}
	return tok
}

type resp struct {
	status int
	body   map[string]any
	raw    []byte
	header http.Header
}

func (e *env) do(tok, method, path string, body any) resp {
	e.t.Helper()
	var rd io.Reader
	ctype := "application/json"
	switch b := body.(type) {
	case nil:
	case []byte:
		rd = bytes.NewReader(b)
		ctype = "image/png"
	default:
		j, _ := json.Marshal(b)
		rd = bytes.NewReader(j)
	}
	req, _ := http.NewRequest(method, e.srv.URL+path, rd)
	req.Header.Set("Authorization", "Bearer "+tok)
	if rd != nil {
		req.Header.Set("Content-Type", ctype)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	out := resp{status: res.StatusCode, raw: raw, header: res.Header}
	_ = json.Unmarshal(raw, &out.body)
	return out
}

func (e *env) ok(r resp, want int) resp {
	e.t.Helper()
	if r.status != want {
		e.t.Fatalf("status %d, want %d: %s", r.status, want, r.raw)
	}
	return r
}

func tp(tn tenant) string { return "/api/v1/tenants/" + tn.id }

// stream is an open live stream that collects frames.
type stream struct {
	mu     sync.Mutex
	frames []map[string]any
	cancel func()
	connID string
}

func (e *env) open(tn tenant, name, client string) *stream {
	e.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, "GET", e.srv.URL+tp(tn)+"/stream?client="+client, nil)
	req.Header.Set("Authorization", "Bearer "+e.token(tn, name))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	if res.StatusCode != 200 || !strings.HasPrefix(res.Header.Get("Content-Type"), "text/event-stream") {
		b, _ := io.ReadAll(res.Body)
		e.t.Fatalf("stream: %d %s", res.StatusCode, b)
	}
	s := &stream{cancel: func() { cancel(); res.Body.Close() }}
	e.t.Cleanup(s.cancel)
	hello := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(res.Body)
		sc.Buffer(make([]byte, 1<<20), 1<<20)
		for sc.Scan() {
			line := sc.Text()
			if !strings.HasPrefix(line, "data: ") {
				continue
			}
			var f map[string]any
			if json.Unmarshal([]byte(line[6:]), &f) != nil {
				continue
			}
			if f["type"] == "hello" {
				hello <- f["data"].(map[string]any)["connection_id"].(string)
			}
			s.mu.Lock()
			s.frames = append(s.frames, f)
			s.mu.Unlock()
		}
	}()
	select {
	case s.connID = <-hello:
	case <-time.After(3 * time.Second):
		e.t.Fatal("no hello frame")
	}
	return s
}

// wait returns the first frame of type typ matching fn.
func (s *stream) wait(t *testing.T, typ string, fn func(d map[string]any) bool) map[string]any {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		s.mu.Lock()
		for _, f := range s.frames {
			if f["type"] == typ {
				d, _ := f["data"].(map[string]any)
				if fn == nil || fn(d) {
					s.mu.Unlock()
					return d
				}
			}
		}
		s.mu.Unlock()
		time.Sleep(20 * time.Millisecond)
	}
	for _, f := range s.frames {
		t.Logf("frame %v", f)
	}
	t.Fatalf("no %s frame", typ)
	return nil
}

func (s *stream) count(typ string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, f := range s.frames {
		if f["type"] == typ {
			n++
		}
	}
	return n
}

func TestAuth(t *testing.T) {
	e := start(t)
	a := tp(e.a)
	e.ok(e.do("", "GET", a+"/me", nil), 401)
	e.ok(e.do("garbage", "GET", a+"/me", nil), 401)
	// A token for another tenant, a service token and a platform admin are refused.
	e.ok(e.do(e.token(e.b, "alice"), "GET", a+"/me", nil), 403)
	e.ok(e.do(e.token(e.a, "service:reporting"), "GET", a+"/me", nil), 403)
	e.ok(e.do(e.token(e.a, "alice", "platform_admin"), "GET", a+"/me", nil), 403)
	e.ok(e.do(e.token(e.a, "alice"), "GET", "/api/v1/tenants/nope/me", nil), 404)
	e.ok(e.do(e.token(e.a, "alice"), "GET", a+"/conversations/not-a-uuid", nil), 404)
	// A disabled person has no profile.
	e.ok(e.do(e.token(e.a, "gone"), "GET", a+"/me", nil), 404)
	e.ok(e.do(e.token(e.a, "alice"), "GET", "/healthz", nil), 200)
}

func TestPresenceAndPeople(t *testing.T) {
	e := start(t)
	a := tp(e.a)
	alice, bob := e.token(e.a, "alice"), e.token(e.a, "bob")

	me := e.ok(e.do(alice, "GET", a+"/me", nil), 200).body
	if me["user"].(map[string]any)["extension"] != "1001" || me["profile"].(map[string]any)["status"] != "auto" {
		t.Fatalf("me: %v", me)
	}
	bs := e.open(e.a, "bob", "chrome")
	as := e.open(e.a, "alice", "desktop")
	bs.wait(t, "presence.changed", func(d map[string]any) bool {
		return d["user_id"] == e.a.users["alice"] && d["availability"] == "available"
	})

	// Status and message.
	e.ok(e.do(alice, "PUT", a+"/me/status", map[string]any{"status": "lunch"}), 422)
	e.ok(e.do(alice, "PUT", a+"/me/status", map[string]any{"status": "dnd", "minutes": 0}), 422)
	r := e.ok(e.do(alice, "PUT", a+"/me/status", map[string]any{"status": "dnd", "minutes": 60}), 200).body
	if r["presence"].(map[string]any)["availability"] != "dnd" || r["profile"].(map[string]any)["status_until"] == nil {
		t.Fatalf("dnd: %v", r)
	}
	bs.wait(t, "presence.changed", func(d map[string]any) bool { return d["availability"] == "dnd" })
	as.wait(t, "me.updated", nil)
	e.ok(e.do(alice, "PUT", a+"/me/status_message", map[string]any{"message": strings.Repeat("x", 141)}), 422)
	e.ok(e.do(alice, "PUT", a+"/me/status_message", map[string]any{"message": "In training until 3", "emoji": "📚"}), 200)
	bs.wait(t, "presence.changed", func(d map[string]any) bool { return d["message"] == "In training until 3" })
	e.ok(e.do(alice, "DELETE", a+"/me/status_message", nil), 200)
	e.ok(e.do(alice, "PATCH", a+"/me", map[string]any{"title": "Senior agent", "department": "Billing", "prefs": map[string]any{"sound": false}}), 200)
	e.ok(e.do(alice, "PATCH", a+"/me", map[string]any{"prefs": map[string]any{"sound": "loud"}}), 422)

	// Events on NATS never carry the status message.
	for _, ev := range e.bus.Sent() {
		if strings.Contains(string(ev.Data), "In training") {
			t.Fatalf("status message leaked to NATS: %s", ev.Data)
		}
	}

	// Idle from the only app makes Bob away; activity again makes him available.
	e.ok(e.do(bob, "POST", a+"/me/activity", map[string]any{"connection_id": bs.connID, "idle": true}), 204)
	as.wait(t, "presence.changed", func(d map[string]any) bool { return d["user_id"] == e.a.users["bob"] && d["activity"] == "idle" })
	e.ok(e.do(bob, "POST", a+"/me/activity", map[string]any{"idle": false}), 204)

	// Calls from the phone system.
	e.bus.Inject(e.a.id, "call.started", map[string]any{"call_id": "c1", "extensions": []string{"1002"}, "destination_number": "1009"})
	as.wait(t, "presence.changed", func(d map[string]any) bool { return d["user_id"] == e.a.users["bob"] && d["activity"] == "on_call" })
	as.wait(t, "extension.changed", func(d map[string]any) bool { return d["extension"] == "1009" && d["state"] == "ringing" })

	// People: search, presence, favourites first.
	p := e.ok(e.do(alice, "GET", a+"/people?q=bo", nil), 200).body["items"].([]any)
	if len(p) != 1 || p[0].(map[string]any)["presence"].(map[string]any)["label"] != "On a call" {
		t.Fatalf("people q=bo: %v", p)
	}
	e.ok(e.do(alice, "PUT", a+"/favorites/"+e.a.users["sam"], nil), 204)
	e.ok(e.do(alice, "PUT", a+"/favorites/"+e.a.users["alice"], nil), 422)
	e.ok(e.do(alice, "PUT", a+"/favorites/"+e.b.users["bob"], nil), 404)
	all := e.ok(e.do(alice, "GET", a+"/people", nil), 200).body["items"].([]any)
	if len(all) != 4 || all[0].(map[string]any)["user_id"] != e.a.users["sam"] || all[0].(map[string]any)["favorite"] != true {
		t.Fatalf("people: %v", all)
	}
	if e.ok(e.do(alice, "GET", a+"/people?q=Billing", nil), 200).body["items"].([]any)[0].(map[string]any)["title"] != "Senior agent" {
		t.Fatal("search by department")
	}
	e.ok(e.do(alice, "DELETE", a+"/favorites/"+e.a.users["sam"], nil), 204)
	e.ok(e.do(alice, "GET", a+"/people/"+e.a.users["gone"], nil), 404)
	e.ok(e.do(alice, "GET", a+"/people/"+e.b.users["bob"], nil), 404)

	pr := e.ok(e.do(alice, "GET", a+"/presence", nil), 200).body
	if len(pr["items"].([]any)) != 4 || len(pr["extensions"].([]any)) != 2 {
		t.Fatalf("presence: %v", pr)
	}
	// The other tenant sees none of it.
	if n := len(e.ok(e.do(e.token(e.b, "alice"), "GET", tp(e.b)+"/people?q=Billing", nil), 200).body["items"].([]any)); n != 0 {
		t.Fatal("cross-tenant people")
	}

	// Appear offline hides apps from colleagues.
	e.ok(e.do(alice, "PUT", a+"/me/status", map[string]any{"status": "offline"}), 200)
	bs.wait(t, "presence.changed", func(d map[string]any) bool {
		return d["user_id"] == e.a.users["alice"] && d["availability"] == "offline" && len(d["clients"].([]any)) == 0
	})
}

func TestDepartmentAndHiddenDirectory(t *testing.T) {
	e := start(t)
	ctx := context.Background()
	db, err := pgx.Connect(ctx, e.adminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close(ctx)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`WITH d AS (INSERT INTO departments (tenant_id, name) VALUES ($1,'Support'),($1,'Billing') RETURNING tenant_id,id)
		INSERT INTO department_members (tenant_id,department_id,user_id) SELECT tenant_id,id,$2 FROM d`, e.a.id, e.a.users["bob"])
	exec(`INSERT INTO extension_settings (tenant_id,subscriber_id,hidden)
		SELECT tenant_id,id,true FROM sip_subscribers WHERE tenant_id=$1 AND username IN ('1009','1100')`, e.a.id)
	query := func(tn tenant, path, term string, want int) []any {
		t.Helper()
		r := e.ok(e.do(e.token(tn, "alice"), "GET", tp(tn)+"/"+path+"?q="+url.QueryEscape(term), nil), 200)
		items := r.body["items"].([]any)
		if len(items) != want {
			t.Fatalf("%s q=%s returned %d, want %d", path, term, len(items), want)
		}
		return items
	}
	for _, path := range []string{"people", "directory"} {
		query(e.a, path, "", 3)
		query(e.a, path, "sam", 0)
		query(e.a, path, "1009", 0)
		query(e.a, path, "1100", 0)
		query(e.b, path, "1009", 1)
		query(e.b, path, "Support", 0)
		users := query(e.a, path, "support", 1)
		if users[0].(map[string]any)["department"] != "Billing, Support" {
			t.Fatal("missing or duplicate departments")
		}
	}
	exec(`INSERT INTO collab_profiles (tenant_id,user_id,department) VALUES ($1,$2,'Custom team')`, e.a.id, e.a.users["bob"])
	for _, path := range []string{"people", "directory"} {
		query(e.a, path, "custom team", 1)
		query(e.a, path, "support", 0)
	}
}

func TestDirectory(t *testing.T) {
	e := start(t)
	a := tp(e.a)
	alice := e.token(e.a, "alice")
	var asked []string
	var mu sync.Mutex
	e.bus.SetResponder(func(tid, typ string) (any, error) {
		mu.Lock()
		asked = append(asked, typ)
		mu.Unlock()
		if tid == e.a.id {
			return map[string]any{"ok": true, "extensions": []string{"1002", "1100"}}, nil
		}
		return map[string]any{"ok": true, "extensions": []string{}}, nil
	})
	e.eng.Registrations = func(ctx context.Context, tid string) ([]string, error) {
		raw, err := e.bus.Request(ctx, tid, "pbx.cmd.registrations", nil)
		if err != nil {
			return nil, err
		}
		var r struct{ Extensions []string }
		return r.Extensions, json.Unmarshal(raw, &r)
	}
	as := e.open(e.a, "alice", "web")
	// Bob has no app open, but his desk phone is registered.
	as.wait(t, "presence.changed", func(d map[string]any) bool {
		return d["user_id"] == e.a.users["bob"] && d["availability"] == "available" && d["label"] == "Available on phone" && d["phone_online"] == true
	})
	mu.Lock()
	if len(asked) == 0 || asked[0] != "pbx.cmd.registrations" {
		t.Fatalf("asked %v", asked)
	}
	mu.Unlock()

	d := e.ok(e.do(alice, "GET", a+"/directory", nil), 200).body
	items := d["items"].([]any)
	if d["registrations_known"] != true || d["truncated"] != false {
		t.Fatalf("directory: %v", d)
	}
	byName := map[string]map[string]any{}
	for _, it := range items {
		m := it.(map[string]any)
		byName[m["name"].(string)] = m
	}
	// Every extension plus people without one; disabled people are left out.
	if len(items) != 5 || byName["Gone"] != nil {
		t.Fatalf("directory items: %v", items)
	}
	rec := byName["Reception"]
	if rec == nil || rec["user_id"] != nil || rec["extension"] != "1100" || rec["presence"] != nil ||
		rec["line"].(map[string]any)["registered"] != true || rec["line"].(map[string]any)["state"] != "idle" {
		t.Fatalf("reception: %v", rec)
	}
	if byName["Alice"]["is_me"] != true || byName["Bob"]["is_me"] != false || byName["Carol"]["extension"] != nil || byName["Carol"]["line"] != nil {
		t.Fatalf("people: %v", byName)
	}
	if byName["Sam"]["line"].(map[string]any)["registered"] != false || byName["Sam"]["presence"].(map[string]any)["availability"] != "offline" {
		t.Fatalf("sam: %v", byName["Sam"])
	}

	// Search by extension and by the extension's name.
	if it := e.ok(e.do(alice, "GET", a+"/directory?q=110", nil), 200).body["items"].([]any); len(it) != 1 {
		t.Fatalf("q=110: %v", it)
	}
	if it := e.ok(e.do(alice, "GET", a+"/directory?q=recep", nil), 200).body["items"].([]any); len(it) != 1 {
		t.Fatalf("q=recep: %v", it)
	}
	if it := e.ok(e.do(alice, "GET", a+"/directory?q=%25", nil), 200).body["items"].([]any); len(it) != 5 {
		t.Fatalf("q=%%: %v", it)
	}
	if r := e.ok(e.do(alice, "GET", a+"/directory?limit=2", nil), 200).body; r["truncated"] != true || len(r["items"].([]any)) != 2 {
		t.Fatalf("limit: %v", r)
	}

	// Phones signing in and out, and calls on a line nobody signs in with.
	e.bus.Inject(e.a.id, "pbx.registration.changed", map[string]any{"extension": "1002", "registered": false})
	as.wait(t, "presence.changed", func(d map[string]any) bool { return d["user_id"] == e.a.users["bob"] && d["availability"] == "offline" })
	as.wait(t, "extension.changed", func(d map[string]any) bool { return d["extension"] == "1002" && d["registered"] == false })
	e.bus.Inject(e.a.id, "pbx.registration.changed", map[string]any{"extension": "1009", "registered": true})
	as.wait(t, "presence.changed", func(d map[string]any) bool {
		return d["user_id"] == e.a.users["sam"] && d["label"] == "Available on phone"
	})
	e.bus.Inject(e.a.id, "call.started", map[string]any{"call_id": "c9", "extensions": []string{"1001"}, "destination_number": "1100"})
	as.wait(t, "extension.changed", func(d map[string]any) bool {
		return d["extension"] == "1100" && d["state"] == "ringing" && d["registered"] == true
	})
	rec = nil
	for _, it := range e.ok(e.do(alice, "GET", a+"/directory?q=1100", nil), 200).body["items"].([]any) {
		rec = it.(map[string]any)
	}
	if rec["line"].(map[string]any)["state"] != "ringing" {
		t.Fatalf("reception ringing: %v", rec)
	}
	pr := e.ok(e.do(alice, "GET", a+"/presence", nil), 200).body
	if pr["registrations_known"] != true {
		t.Fatalf("presence: %v", pr)
	}

	// The other tenant has its own directory and its own registrations.
	other := e.ok(e.do(e.token(e.b, "alice"), "GET", tp(e.b)+"/directory", nil), 200).body["items"].([]any)
	for _, it := range other {
		m := it.(map[string]any)
		if id, _ := m["user_id"].(string); id != "" && id == e.a.users["bob"] {
			t.Fatal("cross-tenant directory")
		}
	}
	if len(other) != 5 {
		t.Fatalf("other tenant: %v", other)
	}
}

func TestChat(t *testing.T) {
	e := start(t)
	a := tp(e.a)
	alice, bob, carol, sam := e.token(e.a, "alice"), e.token(e.a, "bob"), e.token(e.a, "carol"), e.token(e.a, "sam")
	uid := e.a.users

	bs := e.open(e.a, "bob", "web")

	// Direct chats: one per pair, idempotent.
	e.ok(e.do(alice, "POST", a+"/conversations", map[string]any{"kind": "direct", "user_ids": []string{uid["alice"]}}), 422)
	e.ok(e.do(alice, "POST", a+"/conversations", map[string]any{"kind": "direct", "user_ids": []string{uid["gone"]}}), 422)
	e.ok(e.do(alice, "POST", a+"/conversations", map[string]any{"kind": "direct", "user_ids": []string{e.b.users["bob"]}}), 422)
	dm := e.ok(e.do(alice, "POST", a+"/conversations", map[string]any{"kind": "direct", "user_ids": []string{uid["bob"]}}), 201).body
	id := dm["id"].(string)
	bs.wait(t, "conversation.created", func(d map[string]any) bool { return d["conversation_id"] == id })
	if again := e.ok(e.do(bob, "POST", a+"/conversations", map[string]any{"kind": "direct", "user_ids": []string{uid["alice"]}}), 200).body; again["id"] != id {
		t.Fatal("second direct chat created")
	}

	// Messages, mentions, idempotent retries, unread counts.
	c := a + "/conversations/" + id
	e.ok(e.do(alice, "POST", c+"/messages", map[string]any{"body": "   "}), 422)
	m1 := e.ok(e.do(alice, "POST", c+"/messages", map[string]any{"body": "Hi <@" + uid["bob"] + ">, can you take 1002's callback? <@" + uid["carol"] + ">", "client_id": "x1"}), 201).body
	if ms := m1["mentions"].([]any); len(ms) != 1 || ms[0] != uid["bob"] {
		t.Fatalf("only members are mentioned: %v", ms)
	}
	if again := e.ok(e.do(alice, "POST", c+"/messages", map[string]any{"body": "dup", "client_id": "x1"}), 200).body; again["id"] != m1["id"] {
		t.Fatal("retry created a second message")
	}
	got := bs.wait(t, "message.created", func(d map[string]any) bool { return d["conversation_id"] == id })
	if got["message"].(map[string]any)["body"] == "" {
		t.Fatal("message text should reach members' apps")
	}
	for _, ev := range e.bus.Sent() {
		if strings.Contains(string(ev.Data), "callback") {
			t.Fatalf("message text on NATS: %s", ev.Data)
		}
	}
	bc := e.ok(e.do(bob, "GET", c, nil), 200).body
	if bc["me"].(map[string]any)["unread"].(float64) != 1 || bc["me"].(map[string]any)["mention_unread"].(float64) != 1 {
		t.Fatalf("bob unread: %v", bc["me"])
	}
	if bc["last_message"].(map[string]any)["preview"] == "" {
		t.Fatal("preview")
	}
	ac := e.ok(e.do(alice, "GET", c, nil), 200).body
	if ac["me"].(map[string]any)["unread"].(float64) != 0 {
		t.Fatal("own messages are read")
	}

	// Outsiders: not a member, other tenant.
	e.ok(e.do(carol, "GET", c, nil), 404)
	e.ok(e.do(carol, "GET", c+"/messages", nil), 404)
	e.ok(e.do(carol, "POST", c+"/messages", map[string]any{"body": "hi"}), 404)
	e.ok(e.do(e.token(e.b, "alice"), "GET", tp(e.b)+"/conversations/"+id, nil), 404)

	// Replies, edits, reactions, read receipts.
	m2 := e.ok(e.do(bob, "POST", c+"/messages", map[string]any{"body": "Sure, on it", "reply_to": m1["id"]}), 201).body
	if m2["reply_to"].(map[string]any)["id"] != m1["id"] {
		t.Fatal("reply_to")
	}
	e.ok(e.do(bob, "POST", c+"/messages", map[string]any{"body": "x", "reply_to": "00000000-0000-0000-0000-000000000000"}), 422)
	e.ok(e.do(bob, "PATCH", c+"/messages/"+m1["id"].(string), map[string]any{"body": "hacked"}), 403)
	ed := e.ok(e.do(bob, "PATCH", c+"/messages/"+m2["id"].(string), map[string]any{"body": "Sure, on it now"}), 200).body
	if ed["edited_at"] == nil {
		t.Fatal("edited_at")
	}
	e.ok(e.do(alice, "PUT", c+"/messages/"+m2["id"].(string)+"/reactions/"+url.PathEscape("👍"), nil), 204)
	e.ok(e.do(bob, "PUT", c+"/messages/"+m2["id"].(string)+"/reactions/"+url.PathEscape("👍"), nil), 204)
	e.ok(e.do(bob, "PUT", c+"/messages/"+m2["id"].(string)+"/reactions/"+url.PathEscape("<b>"), nil), 422)
	rc := bs.wait(t, "reaction.changed", func(d map[string]any) bool {
		rs := d["reactions"].([]any)
		return len(rs) == 1 && len(rs[0].(map[string]any)["user_ids"].([]any)) == 2
	})
	_ = rc
	e.ok(e.do(alice, "DELETE", c+"/messages/"+m2["id"].(string)+"/reactions/"+url.PathEscape("👍"), nil), 204)
	e.ok(e.do(bob, "POST", c+"/read", map[string]any{"seq": 99}), 204)
	as := e.open(e.a, "alice", "web")
	e.ok(e.do(bob, "POST", c+"/typing", nil), 204)
	as.wait(t, "typing", func(d map[string]any) bool { return d["user_id"] == uid["bob"] })
	if bs.count("typing") != 0 {
		t.Fatal("typing is not echoed to the typist")
	}
	bc = e.ok(e.do(bob, "GET", c, nil), 200).body
	if bc["me"].(map[string]any)["unread"].(float64) != 0 || bc["me"].(map[string]any)["last_read_seq"].(float64) != 2 {
		t.Fatalf("read marker capped at last_seq: %v", bc["me"])
	}

	// Files: upload, send, download; unsent files are private to the uploader.
	var img bytes.Buffer
	pic := image.NewRGBA(image.Rect(0, 0, 3, 2))
	pic.Set(0, 0, color.RGBA{255, 0, 0, 255})
	_ = png.Encode(&img, pic)
	f := e.ok(e.do(alice, "POST", c+"/files?filename=..%2F..%2Fscreen.png", img.Bytes()), 201).body
	if f["filename"] != "screen.png" || f["width"].(float64) != 3 || f["height"].(float64) != 2 {
		t.Fatalf("file: %v", f)
	}
	fid := f["id"].(string)
	e.ok(e.do(bob, "GET", c+"/files/"+fid, nil), 404)
	e.ok(e.do(bob, "POST", c+"/messages", map[string]any{"body": "mine", "file_ids": []string{fid}}), 422)
	m3 := e.ok(e.do(alice, "POST", c+"/messages", map[string]any{"body": "", "file_ids": []string{fid}}), 201).body
	if len(m3["files"].([]any)) != 1 {
		t.Fatal("file attached")
	}
	dl := e.ok(e.do(bob, "GET", c+"/files/"+fid, nil), 200)
	if !bytes.Equal(dl.raw, img.Bytes()) || dl.header.Get("Content-Type") != "image/png" || !strings.HasPrefix(dl.header.Get("Content-Disposition"), "inline") {
		t.Fatalf("download: %v", dl.header)
	}
	if h := e.ok(e.do(bob, "GET", c+"/files/"+fid+"?download=1", nil), 200).header; !strings.HasPrefix(h.Get("Content-Disposition"), "attachment") {
		t.Fatal("download=1")
	}
	html := e.ok(e.do(alice, "POST", c+"/files?filename=x.html", []byte("<html><script>alert(1)</script>")), 201).body
	if html["content_type"] != "application/octet-stream" {
		t.Fatalf("a fake image is stored as plain bytes: %v", html)
	}
	e.ok(e.do(carol, "GET", c+"/files/"+fid, nil), 404)

	// Search finds words in my conversations only.
	hits := e.ok(e.do(bob, "GET", a+"/search?q=callb", nil), 200).body["items"].([]any)
	if len(hits) != 1 {
		t.Fatalf("search: %v", hits)
	}
	if n := len(e.ok(e.do(carol, "GET", a+"/search?q=callback", nil), 200).body["items"].([]any)); n != 0 {
		t.Fatal("search leaks other people's chats")
	}
	e.ok(e.do(bob, "GET", a+"/search?q=x", nil), 422)

	// Delete own message; history paging.
	e.ok(e.do(bob, "DELETE", c+"/messages/"+m1["id"].(string), nil), 403)
	e.ok(e.do(alice, "DELETE", c+"/messages/"+m1["id"].(string), nil), 204)
	page := e.ok(e.do(bob, "GET", c+"/messages?limit=2", nil), 200).body
	items := page["items"].([]any)
	if len(items) != 2 || items[0].(map[string]any)["seq"].(float64) != 2 || page["has_more"] != true {
		t.Fatalf("latest page: %v", page)
	}
	older := e.ok(e.do(bob, "GET", c+"/messages?before=2", nil), 200).body["items"].([]any)
	if len(older) != 1 || older[0].(map[string]any)["deleted_at"] == nil || older[0].(map[string]any)["body"] != "" {
		t.Fatalf("deleted message keeps its place without text: %v", older)
	}
	if n := len(e.ok(e.do(bob, "GET", c+"/messages?after=2", nil), 200).body["items"].([]any)); n != 1 {
		t.Fatal("after")
	}
	// Edit cannot empty a text-only message; a reply to a deleted message shows no text.
	e.ok(e.do(bob, "PATCH", c+"/messages/"+m2["id"].(string), map[string]any{"body": ""}), 422)
	if r := e.ok(e.do(bob, "GET", c+"/messages?after=1&limit=1", nil), 200).body["items"].([]any)[0].(map[string]any); r["reply_to"].(map[string]any)["deleted"] != true {
		t.Fatalf("reply to deleted: %v", r)
	}

	// Close (hide) a direct chat; a new message re-opens it.
	e.ok(e.do(bob, "PATCH", c+"/me", map[string]any{"hidden": true, "pinned": true, "muted": true}), 200)
	if n := len(e.ok(e.do(bob, "GET", a+"/conversations", nil), 200).body["items"].([]any)); n != 0 {
		t.Fatal("hidden chat listed")
	}
	e.ok(e.do(alice, "POST", c+"/messages", map[string]any{"body": "ping"}), 201)
	list := e.ok(e.do(bob, "GET", a+"/conversations", nil), 200).body["items"].([]any)
	if len(list) != 1 || list[0].(map[string]any)["me"].(map[string]any)["muted"] != true {
		t.Fatalf("re-opened: %v", list)
	}
	e.ok(e.do(bob, "DELETE", c+"/members/"+uid["bob"], nil), 403)

	// Call cards.
	e.ok(e.do(alice, "POST", c+"/messages", map[string]any{"kind": "call", "meta": map[string]any{"evil": "x"}}), 422)
	cc := e.ok(e.do(alice, "POST", c+"/messages", map[string]any{"kind": "call", "body": "Customer asks for a refund",
		"meta": map[string]any{"call_id": "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b10", "number": "+971501234567", "name": "Dana", "direction": "inbound", "duration_sec": 65}}), 201).body
	if cc["kind"] != "call" || cc["meta"].(map[string]any)["number"] != "+971501234567" {
		t.Fatalf("call card: %v", cc)
	}

	// Groups.
	e.ok(e.do(alice, "POST", a+"/conversations", map[string]any{"kind": "group", "user_ids": []string{uid["bob"]}}), 422)
	g := e.ok(e.do(alice, "POST", a+"/conversations", map[string]any{"kind": "group", "title": "Billing team", "user_ids": []string{uid["bob"]}}), 201).body
	gid := g["id"].(string)
	gc := a + "/conversations/" + gid
	if g["me"].(map[string]any)["role"] != "owner" || len(g["members"].([]any)) != 2 {
		t.Fatalf("group: %v", g)
	}
	e.ok(e.do(bob, "POST", gc+"/members", map[string]any{"user_ids": []string{uid["carol"]}}), 200)
	e.ok(e.do(carol, "GET", gc, nil), 200)
	e.ok(e.do(bob, "DELETE", gc+"/members/"+uid["carol"], nil), 403)
	e.ok(e.do(bob, "PATCH", gc, map[string]any{"title": "Billing squad", "topic": "Refunds and invoices"}), 200)
	e.ok(e.do(alice, "DELETE", gc+"/members/"+uid["carol"], nil), 204)
	e.ok(e.do(carol, "GET", gc, nil), 404)
	e.ok(e.do(bob, "PATCH", gc+"/members/"+uid["alice"], map[string]any{"role": "member"}), 403)
	e.ok(e.do(alice, "DELETE", gc+"/members/"+uid["alice"], nil), 204) // last owner leaves
	if r := e.ok(e.do(bob, "GET", gc, nil), 200).body; r["me"].(map[string]any)["role"] != "owner" || r["title"] != "Billing squad" {
		t.Fatalf("bob inherits ownership: %v", r)
	}
	sys := e.ok(e.do(bob, "GET", gc+"/messages", nil), 200).body["items"].([]any)
	actions := []string{}
	for _, m := range sys {
		actions = append(actions, fmt.Sprint(m.(map[string]any)["meta"].(map[string]any)["action"]))
	}
	if strings.Join(actions, ",") != "created,members_added,renamed,member_removed,member_left" {
		t.Fatalf("system messages: %v", actions)
	}
	// System messages are not unread for others.
	if r := e.ok(e.do(bob, "GET", gc, nil), 200).body; r["me"].(map[string]any)["unread"].(float64) != 0 {
		t.Fatal("system messages count as unread")
	}

	// Announcement channels: supervisors only; members read and react.
	e.ok(e.do(alice, "POST", a+"/conversations", map[string]any{"kind": "announcement", "title": "News", "user_ids": []string{uid["bob"]}}), 403)
	an := e.ok(e.do(sam, "POST", a+"/conversations", map[string]any{"kind": "announcement", "title": "Floor news", "user_ids": []string{uid["bob"], uid["alice"]}}), 201).body
	ac2 := a + "/conversations/" + an["id"].(string)
	post := e.ok(e.do(sam, "POST", ac2+"/messages", map[string]any{"body": "Team huddle at 2pm"}), 201).body
	e.ok(e.do(bob, "POST", ac2+"/messages", map[string]any{"body": "ok"}), 403)
	e.ok(e.do(bob, "PUT", ac2+"/messages/"+post["id"].(string)+"/reactions/"+url.PathEscape("✅"), nil), 204)
	e.ok(e.do(bob, "POST", ac2+"/files?filename=a.png", img.Bytes()), 403)

	convs := e.ok(e.do(bob, "GET", a+"/conversations", nil), 200).body["items"].([]any)
	if len(convs) != 3 {
		t.Fatalf("bob's conversations: %d", len(convs))
	}
}

func TestUnsentFileCleanup(t *testing.T) {
	e := start(t)
	a := tp(e.a)
	alice := e.token(e.a, "alice")
	dm := e.ok(e.do(alice, "POST", a+"/conversations", map[string]any{"kind": "direct", "user_ids": []string{e.a.users["bob"]}}), 201).body
	c := a + "/conversations/" + dm["id"].(string)
	unsent := e.ok(e.do(alice, "POST", c+"/files?filename=a.txt", []byte("hello")), 201).body["id"].(string)
	sent := e.ok(e.do(alice, "POST", c+"/files?filename=b.txt", []byte("world")), 201).body["id"].(string)
	e.ok(e.do(alice, "POST", c+"/messages", map[string]any{"file_ids": []string{sent}}), 201)
	if n, err := e.st.DeleteUnsentFiles(context.Background(), time.Hour); err != nil || n != 0 {
		t.Fatalf("fresh uploads stay: %d %v", n, err)
	}
	time.Sleep(20 * time.Millisecond)
	if n, err := e.st.DeleteUnsentFiles(context.Background(), time.Millisecond); err != nil || n != 1 {
		t.Fatalf("one unsent upload removed: %d %v", n, err)
	}
	e.ok(e.do(alice, "GET", c+"/files/"+unsent, nil), 404)
	e.ok(e.do(alice, "GET", c+"/files/"+sent, nil), 200)
}
