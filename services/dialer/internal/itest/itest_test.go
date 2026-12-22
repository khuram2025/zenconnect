// Package itest runs the dialer end to end: real PostgreSQL (migrations
// applied by ci.sh), an embedded NATS server with JetStream, a fake
// pbx-control answering call.cmd.dial / call.cmd.originate, a fake ACD
// answering queue.cmd.stats, and the REST API. It is skipped without
// DIALER_TEST_ADMIN_URL and DIALER_TEST_APP_URL.
package itest

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	natsserver "github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"

	"github.com/khuram2025/zenconnect/services/dialer/internal/auth"
	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
	"github.com/khuram2025/zenconnect/services/dialer/internal/natsio"
	"github.com/khuram2025/zenconnect/services/dialer/internal/runtime"
	"github.com/khuram2025/zenconnect/services/dialer/internal/server"
	"github.com/khuram2025/zenconnect/services/dialer/internal/store"
)

const queueID = "00000000-0000-4000-8000-0000000000b1"

type env struct {
	t    *testing.T
	ctx  context.Context
	priv ed25519.PrivateKey
	srv  *httptest.Server
	nc   *nats.Conn
	tid  string
	now  time.Time

	mu     sync.Mutex
	dials  []campaign.DialRequest
	origs  []campaign.OriginateRequest
	events []natsio.Envelope
	agents int
}

func setup(t *testing.T) *env {
	adminURL, appURL := os.Getenv("DIALER_TEST_ADMIN_URL"), os.Getenv("DIALER_TEST_APP_URL")
	if adminURL == "" || appURL == "" {
		t.Skip("DIALER_TEST_ADMIN_URL / DIALER_TEST_APP_URL not set: integration test skipped")
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	e := &env{t: t, ctx: ctx, agents: 2}

	ns, err := natsserver.NewServer(&natsserver.Options{Host: "127.0.0.1", Port: -1, JetStream: true, StoreDir: t.TempDir(), NoLog: true, NoSigs: true})
	if err != nil {
		t.Fatal(err)
	}
	go ns.Start()
	if !ns.ReadyForConnections(5 * time.Second) {
		t.Fatal("nats not ready")
	}
	t.Cleanup(ns.Shutdown)

	admin, err := pgx.Connect(ctx, adminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	slug := fmt.Sprintf("it%d", time.Now().UnixNano()%1e12)
	if err := admin.QueryRow(ctx, `INSERT INTO tenants (slug, name, sip_domain) VALUES ($1, $1, $1 || '.test') RETURNING id::text`, slug).Scan(&e.tid); err != nil {
		t.Fatal(err)
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	if os.Getenv("DIALER_IT_VERBOSE") != "" {
		log = slog.New(slog.NewTextHandler(os.Stderr, nil))
	}
	st, err := store.Open(ctx, appURL, log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	bus, err := natsio.Connect(ctx, ns.ClientURL(), "", "", log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(bus.Close)
	m := &runtime.Manager{Store: st, Placer: bus, Pub: bus, Stats: bus, Log: log}
	if err := bus.Consume(ctx, m); err != nil {
		t.Fatal(err)
	}
	go m.Run(ctx, 100*time.Millisecond)

	e.nc, err = nats.Connect(ns.ClientURL())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.nc.Close)
	e.fakes()

	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	e.priv = priv
	// Pin "now" inside the GB pack's calling hours only for requests that
	// need it: the engine uses real time, so tests use numbers whose rules
	// allow the current time (a pack with all-day hours, set below).
	srv := &server.Server{Store: st, Engines: m, Log: log,
		Verifier: &auth.Verifier{Keys: auth.StaticKeys{"it": pub}, Issuer: "zenconnect", Audience: "dialer"}}
	e.srv = httptest.NewServer(srv.Handler())
	t.Cleanup(e.srv.Close)
	return e
}

// fakes answers pbx-control and ACD commands and records events.
func (e *env) fakes() {
	t := e.t
	sub := func(subj string, f func(*nats.Msg)) {
		if _, err := e.nc.Subscribe(subj, f); err != nil {
			t.Fatal(err)
		}
	}
	sub("zc.*.call.cmd.dial", func(m *nats.Msg) {
		var env natsio.Envelope
		_ = json.Unmarshal(m.Data, &env)
		var r campaign.DialRequest
		_ = json.Unmarshal(env.Data, &r)
		e.mu.Lock()
		e.dials = append(e.dials, r)
		e.mu.Unlock()
		_ = m.Respond([]byte(`{"ok":true,"call_id":"` + r.CallID + `"}`))
	})
	sub("zc.*.call.cmd.originate", func(m *nats.Msg) {
		var env natsio.Envelope
		_ = json.Unmarshal(m.Data, &env)
		var r campaign.OriginateRequest
		_ = json.Unmarshal(env.Data, &r)
		e.mu.Lock()
		e.origs = append(e.origs, r)
		e.mu.Unlock()
		_ = m.Respond([]byte(`{"ok":true,"call_id":"preview-call-1"}`))
	})
	sub("zc.*.queue.cmd.stats", func(m *nats.Msg) {
		e.mu.Lock()
		n := e.agents
		e.mu.Unlock()
		_ = m.Respond([]byte(fmt.Sprintf(`{"ok":true,"queues":[{"queue_id":"%s","agents":{"logged_in":%d,"available":%d,"reserved":0,"on_call":0,"wrap_up":0,"away":0},"avg_talk_seconds":120,"at":"%s"}]}`,
			queueID, n, n, time.Now().UTC().Format(time.RFC3339Nano))))
	})
	sub("zc.*.dialer.>", func(m *nats.Msg) {
		var env natsio.Envelope
		if json.Unmarshal(m.Data, &env) == nil {
			e.mu.Lock()
			e.events = append(e.events, env)
			e.mu.Unlock()
		}
	})
}

func (e *env) token(roles string, ext string) string {
	claims := map[string]any{"iss": "zenconnect", "sub": "user-" + roles, "aud": "dialer", "tid": e.tid,
		"iat": time.Now().Unix(), "exp": time.Now().Add(time.Minute).Unix(), "roles": strings.Split(roles, ",")}
	if ext != "" {
		claims["ext"] = ext
	}
	tok, err := auth.Mint(e.priv, "it", claims)
	if err != nil {
		e.t.Fatal(err)
	}
	return tok
}

func (e *env) do(method, path, tok, ctype string, body any, want int) map[string]any {
	e.t.Helper()
	var rd io.Reader
	switch b := body.(type) {
	case nil:
	case string:
		rd = strings.NewReader(b)
	default:
		j, _ := json.Marshal(b)
		rd = bytes.NewReader(j)
	}
	req, _ := http.NewRequest(method, e.srv.URL+"/api/v1/tenants/"+e.tid+path, rd)
	req.Header.Set("Authorization", "Bearer "+tok)
	if ctype == "" {
		ctype = "application/json"
	}
	req.Header.Set("Content-Type", ctype)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	if res.StatusCode != want {
		e.t.Fatalf("%s %s: status %d, want %d: %s", method, path, res.StatusCode, want, raw)
	}
	out := map[string]any{}
	_ = json.Unmarshal(raw, &out)
	return out
}

func (e *env) publish(kind string, data map[string]any) {
	env, _ := natsio.NewEnvelope(e.tid, kind, "", "", data)
	env.Source = "service/test"
	b, _ := json.Marshal(env)
	if err := e.nc.Publish("zc."+e.tid+"."+kind, b); err != nil {
		e.t.Fatal(err)
	}
}

func eventually(t *testing.T, what string, f func() bool) {
	t.Helper()
	for i := 0; i < 100; i++ {
		if f() {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// A limited trunk: nothing is dialled until the phone system reports the calls on it, then only what normal
// calls and the reserve leave over (bug 11).
func TestTrunkLimitOverTheBus(t *testing.T) {
	e := setup(t)
	admin := e.token("tenant_admin", "")
	db, err := pgx.Connect(e.ctx, os.Getenv("DIALER_TEST_ADMIN_URL"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close(e.ctx)
	var trunk string
	if err := db.QueryRow(e.ctx, `INSERT INTO sip_trunks (tenant_id, name, host, username, caller_id_mode, is_default_outbound, max_channels)
	  VALUES ($1, 'main', 'sip.carrier.example', 'u', 'passthrough', true, 5) RETURNING id::text`, e.tid).Scan(&trunk); err != nil {
		t.Fatal(err)
	}
	e.do("PUT", "/packs/GB", admin, "", allDay(), 200)
	e.do("PUT", "/packs/default", admin, "", allDay(), 200)
	c := e.do("POST", "/campaigns", admin, "", map[string]any{"name": "limited", "mode": "progressive", "queue_id": queueID,
		"queue_number": "8050", "caller_id_number": "+441130000000", "default_country": "GB", "abandon_prompt": "abandon_gb"}, 201)
	id := c["id"].(string)
	e.do("POST", "/campaigns/"+id+"/lists?name=one", admin, "text/csv", "phone\n+447700900001\n+447700900002\n+447700900003\n", 201)
	e.do("POST", "/campaigns/"+id+"/start", admin, "", map[string]any{"acknowledge_warnings": true}, 200)
	note := func() string {
		live, _ := e.do("GET", "/campaigns/"+id+"/stats", admin, "", nil, 200)["live"].(map[string]any)
		s, _ := live["pacing_note"].(string)
		return s
	}
	dials := func() int { e.mu.Lock(); defer e.mu.Unlock(); return len(e.dials) }
	eventually(t, "the wait for a usage report", func() bool { return note() == campaign.NoteTrunkUnknown })
	if n := dials(); n != 0 {
		t.Fatalf("%d dials without a usage report", n)
	}
	// 5 lines, 3 in use, 1 kept free: one dial although 2 agents are free.
	e.publish("pbx.trunk.usage", map[string]any{"trunks": []map[string]any{{"trunk_id": trunk, "in": 2, "out": 1}}})
	eventually(t, "one dial", func() bool { return dials() == 1 && note() == campaign.NoteTrunkFull })
	time.Sleep(300 * time.Millisecond)
	if n := dials(); n != 1 {
		t.Fatalf("%d dials, want 1", n)
	}
}

// allDay is a reviewed tenant pack for GB that allows calls at any hour, so
// the test does not depend on the time it runs.
func allDay() map[string]any {
	hours := map[string]any{}
	for _, d := range []string{"mon", "tue", "wed", "thu", "fri", "sat", "sun"} {
		hours[d] = []map[string]string{{"start": "00:00", "end": "24:00"}}
	}
	return map[string]any{"name": "GB test", "status": "reviewed", "reviewed_by": "it", "sources": []string{}, "calling_hours": hours,
		"holidays": []string{}, "max_abandon_rate_pct": 3, "abandon_window": "24h", "abandon_connect_seconds": 2,
		"abandon_message_required": true, "min_ring_seconds": 15, "max_ring_seconds": 60, "max_attempts_per_day": 3,
		"predictive_allowed": true, "amd_allowed": true, "caller_id_required": true, "consent_required_for": []string{"ai_voice"},
		"ai_disclosure_required": true, "abandon_redial_hours": 72}
}

func TestEndToEnd(t *testing.T) {
	e := setup(t)
	admin, sup, ag := e.token("tenant_admin", ""), e.token("supervisor", ""), e.token("agent", "1001")

	e.do("PUT", "/packs/GB", admin, "", allDay(), 200)
	e.do("PUT", "/packs/default", admin, "", allDay(), 200)
	p := e.do("GET", "/packs/GB", sup, "", nil, 200)
	if p["source"] != "tenant" {
		t.Fatalf("pack %v", p)
	}
	// Agents cannot create campaigns; bad input is a 422 with field errors.
	e.do("POST", "/campaigns", ag, "", map[string]any{"name": "x"}, 403)
	bad := e.do("POST", "/campaigns", admin, "", map[string]any{"name": "Bad Name", "mode": "turbo"}, 422)
	if len(bad["errors"].([]any)) < 3 {
		t.Fatalf("errors %v", bad)
	}
	c := e.do("POST", "/campaigns", admin, "", map[string]any{"name": "renewals", "mode": "progressive", "queue_id": queueID,
		"queue_number": "8050", "caller_id_number": "+441130000000", "default_country": "GB", "dnc_lists": []string{"tps"}}, 201)
	cid := c["id"].(string)

	// Starting without the abandon message the pack requires is refused.
	e.do("POST", "/campaigns/"+cid+"/start", sup, "", nil, 422)
	e.do("PATCH", "/campaigns/"+cid, admin, "", map[string]any{"abandon_prompt": "abandon_gb"}, 200)

	csv := "phone,name,timezone,priority,consent_ai_voice\n07700 900001,Ann,Europe/London,5,yes\n+447700900002,Bob,,,\nnot-a-number,Eve,,,\n+447700900001,Dup,,,\n07700900003,Cat,,,\n"
	imp := e.do("POST", "/campaigns/"+cid+"/lists?name=batch1", admin, "text/csv", csv, 201)
	if imp["added"].(float64) != 3 || imp["duplicates"].(float64) != 1 || len(imp["rejected"].([]any)) != 1 {
		t.Fatalf("import %v", imp)
	}
	// +447700900003 is on the TPS list the campaign checks.
	e.do("POST", "/dnc", admin, "", map[string]any{"entries": []map[string]any{{"list": "tps", "phone": "+447700900003", "source": "import"}}}, 201)
	chk := e.do("GET", "/campaigns/"+cid+"/check?phone=07700900003", sup, "", nil, 200)
	if chk["decision"].(map[string]any)["reason"] != "dnc" {
		t.Fatalf("check %v", chk)
	}

	// No warnings with a reviewed pack and a registry list: starts at once.
	e.do("POST", "/campaigns/"+cid+"/start", sup, "", nil, 200)
	// The ACD says 2 agents are free: two dials, priority record first.
	eventually(t, "two dials", func() bool { e.mu.Lock(); defer e.mu.Unlock(); return len(e.dials) == 2 })
	e.mu.Lock()
	d0, d1 := e.dials[0], e.dials[1]
	e.mu.Unlock()
	if d0.ToNumber != "+447700900001" || d0.OnAnswer.Value != "8050" || d0.OnAnswer.OnTimeout.Value != "abandon_gb" || d0.Origin.Connector != "dialer" {
		t.Fatalf("dial %+v", d0)
	}
	// d0 is answered and connected within 2 s; d1 rings out.
	e.publish("call.answered", map[string]any{"call_id": d0.CallID, "origin": d0.Origin})
	e.publish("queue.contact.enqueued", map[string]any{"call_id": d0.CallID, "contact_id": "c-1", "queue_id": queueID})
	e.publish("queue.contact.answered", map[string]any{"call_id": d0.CallID, "contact_id": "c-1", "extension": "1001"})
	e.publish("call.ended", map[string]any{"call_id": d1.CallID, "hangup_cause": "NO_ANSWER"})
	e.publish("call.ended", map[string]any{"call_id": d0.CallID, "hangup_cause": "NORMAL_CLEARING", "billsec": 30, "origin": d0.Origin})
	var aid string
	eventually(t, "two completed attempts", func() bool {
		e.mu.Lock()
		defer e.mu.Unlock()
		n := 0
		for _, ev := range e.events {
			if ev.Type == "zc.dialer.attempt.completed" {
				var d map[string]any
				_ = json.Unmarshal(ev.Data, &d)
				if d["outcome"] == "connected" {
					aid = d["attempt_id"].(string)
				}
				if strings.Contains(string(ev.Data), "+4477") {
					t.Errorf("phone number in an event: %s", ev.Data)
				}
				n++
			}
		}
		return n == 2
	})
	// The agent who took the call sets a callback; another agent cannot.
	e.do("POST", "/campaigns/"+cid+"/attempts/"+aid+"/disposition", e.token("agent", "1009"), "", map[string]any{"code": "success"}, 403)
	cb := time.Now().Add(48 * time.Hour).UTC().Format(time.RFC3339)
	e.do("POST", "/campaigns/"+cid+"/attempts/"+aid+"/disposition", ag, "", map[string]any{"code": "callback", "callback_at": cb, "personal": true}, 200)
	recs := e.do("GET", "/campaigns/"+cid+"/records?status=pending", sup, "", nil, 200)
	foundCB := false
	for _, it := range recs["items"].([]any) {
		r := it.(map[string]any)
		if r["phone"] == "+447700900001" && r["callback_extension"] == "1001" {
			foundCB = true
		}
	}
	if !foundCB {
		t.Fatalf("callback record not scheduled: %v", recs)
	}
	st := e.do("GET", "/campaigns/"+cid+"/stats", sup, "", nil, 200)
	live := st["live"].(map[string]any)
	if live["abandon"].(map[string]any)["live_answers"].(float64) != 1 {
		t.Fatalf("stats %v", st)
	}
	// Once both lines are free again the DNC record is claimed and refused (logged, never dialed).
	outcomes := map[string]int{}
	eventually(t, "blocked attempt for the TPS number", func() bool {
		atts := e.do("GET", "/campaigns/"+cid+"/attempts", sup, "", nil, 200)
		outcomes = map[string]int{}
		for _, it := range atts["items"].([]any) {
			outcomes[it.(map[string]any)["outcome"].(string)]++
		}
		return outcomes["blocked"] == 1
	})
	e.mu.Lock()
	nd := len(e.dials)
	e.mu.Unlock()
	if outcomes["connected"] != 1 || outcomes["no_answer"] != 1 || nd != 2 {
		t.Fatalf("attempt outcomes %v, dials %d", outcomes, nd)
	}
	e.do("POST", "/campaigns/"+cid+"/pause", sup, "", nil, 200)

	// Preview campaign on another queue: the agent pulls, dials, dispositions.
	pc := e.do("POST", "/campaigns", admin, "", map[string]any{"name": "vip_preview", "mode": "preview",
		"queue_id": "00000000-0000-4000-8000-0000000000b2", "queue_number": "8051", "caller_id_number": "+441130000000",
		"default_country": "GB", "dnc_lists": []string{"tps"}}, 201)
	pid := pc["id"].(string)
	e.do("POST", "/campaigns/"+pid+"/start", sup, "", nil, 409)
	e.do("PATCH", "/campaigns/"+pid, admin, "", map[string]any{"start_at": "tomorrow"}, 422)
	// The launch preview counts do-not-call numbers; the import leaves them out (P4-10).
	cnt := e.do("POST", "/dnc/count", sup, "", map[string]any{"phones": []string{"07700900003", "+447700900100", "+447700900100", "nope"},
		"lists": []string{"tps"}, "default_country": "GB"}, 200)
	if cnt["duplicates"].(float64) != 1 || cnt["checked"].(float64) != 2 || cnt["invalid"].(float64) != 1 || cnt["do_not_call"].(float64) != 1 {
		t.Fatalf("dnc count %v", cnt)
	}
	e.do("POST", "/dnc/count", sup, "", map[string]any{"phones": []string{}, "lists": []string{"Bad List"}}, 422)
	vi := e.do("POST", "/campaigns/"+pid+"/lists", admin, "", map[string]any{"name": "vips", "source": "integration", "records": []map[string]any{
		{"phone": "+447700900100", "timezone": "UTC", "fields": map[string]any{"name": "Dana", "tier": "gold"}}, {"phone": "07700 900003"}}}, 201)
	if vi["added"].(float64) != 1 || vi["do_not_call"].(float64) != 1 || vi["list"].(map[string]any)["rejected"].(float64) != 1 {
		t.Fatalf("import with a do-not-call number %v", vi)
	}
	e.do("POST", "/campaigns/"+pid+"/start", sup, "", nil, 200)
	nx := e.do("POST", "/campaigns/"+pid+"/preview/next", ag, "", map[string]any{}, 200)
	paid := nx["attempt"].(map[string]any)["id"].(string)
	e.do("GET", "/campaigns/"+pid+"/preview/"+paid, ag, "", nil, 200)
	e.do("GET", "/campaigns/"+pid+"/preview/"+paid, e.token("agent", "1002"), "", nil, 403)
	if nx["record"].(map[string]any)["fields"].(map[string]any)["name"] != "Dana" {
		t.Fatalf("preview %v", nx)
	}
	e.do("POST", "/campaigns/"+pid+"/preview/"+paid+"/dial", e.token("agent", "1002"), "", map[string]any{}, 403)
	e.do("POST", "/campaigns/"+pid+"/preview/"+paid+"/dial", ag, "", map[string]any{}, 200)
	e.mu.Lock()
	if len(e.origs) != 1 || e.origs[0].FromExtension != "1001" || e.origs[0].Origin.RecordID != paid {
		t.Fatalf("originate %+v", e.origs)
	}
	e.mu.Unlock()
	e.publish("call.answered", map[string]any{"call_id": "preview-call-1", "origin": map[string]any{"connector": "dialer", "record_id": paid}})
	e.publish("call.ended", map[string]any{"call_id": "preview-call-1", "hangup_cause": "NORMAL_CLEARING", "origin": map[string]any{"connector": "dialer", "record_id": paid}})
	eventually(t, "preview ended", func() bool {
		r := e.do("GET", "/campaigns/"+pid+"/attempts", sup, "", nil, 200)
		return r["items"].([]any)[0].(map[string]any)["outcome"] == "preview_ended"
	})
	e.do("POST", "/campaigns/"+pid+"/attempts/"+paid+"/disposition", ag, "", map[string]any{"code": "do_not_call"}, 200)
	dnc := e.do("GET", "/dnc/check?phone=%2B447700900100", ag, "", nil, 200)
	if dnc["dnc"] != true {
		t.Fatalf("do_not_call must add to DNC: %v", dnc)
	}
	// Agents may add to the internal list only.
	e.do("POST", "/dnc", ag, "", map[string]any{"entries": []map[string]any{{"list": "tps", "phone": "+447700900200"}}}, 403)
	e.do("POST", "/dnc", ag, "", map[string]any{"entries": []map[string]any{{"phone": "+447700900200"}}}, 201)
}
