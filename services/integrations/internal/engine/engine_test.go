package engine

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/events"
	"github.com/khuram2025/zenconnect/services/integrations/internal/secrets"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

const tenant = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"

// clock is a controllable time source shared by engine and store.
type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *clock) Add(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

// fake is a scriptable connector implementing every capability.
type fake struct {
	mu        sync.Mutex
	delay     time.Duration
	lookupErr error
	logErr    error
	lookups   int
	logged    []connector.CallRecord
	presence  []string
	notified  int
	remote    map[string]connector.Presence
}

type fakeConn struct {
	f   *fake
	cfg connector.Config
}

func (c *fakeConn) Check(context.Context) (string, error) {
	c.f.mu.Lock()
	defer c.f.mu.Unlock()
	return "ok", c.f.lookupErr
}

func (c *fakeConn) LookupContacts(ctx context.Context, p connector.Phone) ([]connector.Contact, error) {
	c.f.mu.Lock()
	c.f.lookups++
	d, err := c.f.delay, c.f.lookupErr
	c.f.mu.Unlock()
	if d > 0 {
		select {
		case <-time.After(d):
		case <-ctx.Done():
			return nil, &connector.Error{Kind: connector.KindUnreachable, Msg: "timed out"}
		}
	}
	if err != nil {
		return nil, err
	}
	return []connector.Contact{{ExternalID: "C1-" + c.cfg.ConnectionID[:4], Type: "contact", DisplayName: "Sara Ali", URL: "https://crm.example/C1"}}, nil
}

func (c *fakeConn) LogCall(_ context.Context, rec connector.CallRecord) (string, error) {
	c.f.mu.Lock()
	defer c.f.mu.Unlock()
	if c.f.logErr != nil {
		return "", c.f.logErr
	}
	c.f.logged = append(c.f.logged, rec)
	return "T-" + rec.CallID, nil
}

func (c *fakeConn) PublishPresence(_ context.Context, user string, p connector.Presence) error {
	c.f.mu.Lock()
	defer c.f.mu.Unlock()
	c.f.presence = append(c.f.presence, user+"="+p.Availability)
	return nil
}

func (c *fakeConn) ReadPresence(_ context.Context, ids []string) (map[string]connector.Presence, error) {
	c.f.mu.Lock()
	defer c.f.mu.Unlock()
	return c.f.remote, nil
}

func (c *fakeConn) NotifyMissedCall(context.Context, connector.CallRecord) error {
	c.f.mu.Lock()
	c.f.notified++
	c.f.mu.Unlock()
	return nil
}

var fakeManifest = connector.Manifest{ID: "fake", Name: "Fake", Capabilities: []connector.Capability{
	connector.CapContactLookup, connector.CapCallLogging, connector.CapPresencePublish, connector.CapPresenceRead,
}, Fields: []connector.Field{{Name: "log_calls", Type: connector.FieldBool, Default: true}}}

type harness struct {
	e     *Engine
	st    *store.Memory
	bus   *events.LogBus
	clk   *clock
	fakes map[string]*fake // by connection id
}

func newHarness(t *testing.T, n int) *harness {
	t.Helper()
	clk := &clock{t: time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)}
	st := store.NewMemory()
	st.Now = clk.Now
	h := &harness{st: st, bus: &events.LogBus{}, clk: clk, fakes: map[string]*fake{}}
	reg := connector.NewRegistry()
	reg.Register(fakeManifest, func(cfg connector.Config, _ connector.Deps) (connector.Connector, error) {
		return &fakeConn{f: h.fakes[cfg.ConnectionID], cfg: cfg}, nil
	})
	box, _ := secrets.Parse("k1:" + strings.Repeat("A", 43) + "=")
	h.e = New(Options{Store: st, Registry: reg, Secrets: box, Bus: h.bus, Now: clk.Now, LookupBudget: 300 * time.Millisecond})
	for i := 0; i < n; i++ {
		c, err := st.CreateConnection(context.Background(), store.Connection{TenantID: tenant, Connector: "fake",
			Name: "crm" + string(rune('a'+i)), Enabled: true, Config: map[string]any{}})
		if err != nil {
			t.Fatal(err)
		}
		h.fakes[c.ID] = &fake{}
		clk.Add(time.Millisecond)
	}
	return h
}

func (h *harness) conns(t *testing.T) []store.Connection {
	cs, err := h.st.EnabledConnections(context.Background(), tenant)
	if err != nil {
		t.Fatal(err)
	}
	return cs
}

func (h *harness) event(t *testing.T, typ string, data map[string]any) {
	t.Helper()
	b, _ := json.Marshal(data)
	env := events.Envelope{SpecVersion: "1.0", ID: events.UUIDv7(), Type: "zc.call." + typ, TenantID: tenant,
		CorrelationID: data["call_id"].(string), Time: h.clk.Now(), Data: b}
	if err := h.e.HandleCallEvent(context.Background(), "zc."+tenant+".call."+typ, env); err != nil {
		t.Fatal(err)
	}
}

func (h *harness) published(typ string) []events.Envelope {
	var out []events.Envelope
	for _, e := range h.bus.Sent() {
		if e.Type == "zc."+typ {
			out = append(out, e)
		}
	}
	return out
}

func TestLookupFansOutWithinBudget(t *testing.T) {
	h := newHarness(t, 2)
	cs := h.conns(t)
	h.fakes[cs[1].ID].delay = 2 * time.Second // a slow CRM
	start := time.Now()
	res, err := h.e.Lookup(context.Background(), tenant, "+966 50 123 4567")
	if err != nil {
		t.Fatal(err)
	}
	if el := time.Since(start); el > time.Second {
		t.Fatalf("lookup took %v; the budget is 300ms", el)
	}
	if len(res.Matches) != 1 || res.Matches[0].ConnectionID != cs[0].ID || res.Phone != "+966501234567" {
		t.Fatalf("matches %+v", res)
	}
	if res.Sources[0].Status != "ok" || res.Sources[1].Status != "timeout" {
		t.Fatalf("sources %+v", res.Sources)
	}
	// A timeout is not cached and does not trip the breaker.
	if ok, _ := h.e.allow(cs[1].ID); !ok {
		t.Error("breaker opened on a timeout")
	}
	if _, err := h.e.Lookup(context.Background(), tenant, "1001"); err != ErrBadPhone {
		t.Errorf("extension accepted as phone: %v", err)
	}
}

func TestBreakerSkipsDeadConnectionAndRecovers(t *testing.T) {
	h := newHarness(t, 1)
	c := h.conns(t)[0]
	f := h.fakes[c.ID]
	f.lookupErr = &connector.Error{Kind: connector.KindUnreachable, Msg: "dial tcp: no route to host"}
	for i := 0; i < breakerThreshold; i++ {
		res, _ := h.e.Lookup(context.Background(), tenant, "+966501234567")
		if res.Sources[0].Status != "unreachable" {
			t.Fatalf("attempt %d: %+v", i, res.Sources)
		}
	}
	got, _ := h.st.GetConnection(context.Background(), tenant, c.ID)
	if got.Status != store.StatusUnreachable {
		t.Errorf("status %q", got.Status)
	}
	if len(h.published("integration.connection.status_changed")) != 1 {
		t.Errorf("status event not published once")
	}
	res, _ := h.e.Lookup(context.Background(), tenant, "+966501234567")
	if f.lookups != breakerThreshold || !strings.Contains(res.Sources[0].Error, "skipped until") {
		t.Fatalf("breaker did not skip: lookups=%d %+v", f.lookups, res.Sources)
	}
	// Internet is back; after the cool-down a probe closes the breaker.
	f.mu.Lock()
	f.lookupErr = nil
	f.mu.Unlock()
	h.clk.Add(31 * time.Second)
	h.e.PollOnce(context.Background())
	got, _ = h.st.GetConnection(context.Background(), tenant, c.ID)
	if got.Status != store.StatusOK {
		t.Errorf("status after recovery %q", got.Status)
	}
	if res, _ := h.e.Lookup(context.Background(), tenant, "+966501234567"); len(res.Matches) != 1 {
		t.Errorf("no matches after recovery: %+v", res)
	}
}

func TestCallFlow(t *testing.T) {
	h := newHarness(t, 1)
	c := h.conns(t)[0]
	f := h.fakes[c.ID]
	ctx := context.Background()
	if _, err := h.st.ReplaceUserLinks(ctx, tenant, c.ID, []store.UserLink{{Extension: "1001", ExternalUserID: "U-1001"}}); err != nil {
		t.Fatal(err)
	}
	call := "a3c1e2d4-0000-4000-8000-000000000001"
	h.event(t, "started", map[string]any{"call_id": call, "direction": "inbound", "caller_id_number": "+966501234567",
		"caller_id_name": "SARA", "destination_number": "+966112345678", "extensions": []string{"1001", "1002"},
		"started_at": h.clk.Now()})
	pops := h.published("integration.contact.matched")
	if len(pops) != 1 || pops[0].CorrelationID != call {
		t.Fatalf("screen-pop events %+v", pops)
	}
	var sp CallScreenPop
	_ = json.Unmarshal(pops[0].Data, &sp)
	if sp.CallID != call || len(sp.Matches) != 1 || sp.Phone != "+966501234567" || len(sp.Extensions) != 2 {
		t.Fatalf("screen-pop %+v", sp)
	}
	if got, ok := h.e.CallMatches(tenant, call); !ok || len(got.Matches) != 1 {
		t.Fatalf("CallMatches %+v %v", got, ok)
	}
	h.event(t, "answered", map[string]any{"call_id": call, "answered_by_extension": "1001", "answered_at": h.clk.Now()})
	if n := len(h.published("integration.contact.matched")); n != 2 {
		t.Errorf("screen-pop not re-sent to the answering agent: %d", n)
	}
	waitFor(t, func() bool { f.mu.Lock(); defer f.mu.Unlock(); return len(f.presence) == 1 })
	h.clk.Add(95 * time.Second)
	h.event(t, "ended", map[string]any{"call_id": call, "ended_at": h.clk.Now(), "duration_sec": 95, "billsec": 80,
		"hangup_cause": "NORMAL_CLEARING"})
	// A redelivered event must not queue a second job.
	h.event(t, "ended", map[string]any{"call_id": call, "ended_at": h.clk.Now(), "duration_sec": 95, "billsec": 80})
	waitFor(t, func() bool { f.mu.Lock(); defer f.mu.Unlock(); return len(f.presence) == 2 })
	if f.presence[0] != "U-1001=busy" || f.presence[1] != "U-1001=available" {
		t.Errorf("presence %v", f.presence)
	}
	h.e.ProcessDue(ctx)
	if len(f.logged) != 1 {
		t.Fatalf("logged %d calls", len(f.logged))
	}
	rec := f.logged[0]
	if rec.Outcome != "answered" || rec.Extension != "1001" || rec.OwnerExternalID != "U-1001" || rec.TalkSec != 80 ||
		rec.Contact == nil || rec.Contact.DisplayName != "Sara Ali" || rec.FromName != "SARA" {
		t.Errorf("record %+v", rec)
	}
	logs, _, _ := h.st.ListCallLogs(ctx, tenant, store.LogFilter{}, "", 10)
	if len(logs) != 1 || logs[0].Status != store.LogDone || logs[0].ExternalID != "T-"+call {
		t.Errorf("outbox %+v", logs)
	}
	if len(h.published("integration.call_log.written")) != 1 {
		t.Error("call_log.written not published")
	}
}

func TestMissedInboundCall(t *testing.T) {
	h := newHarness(t, 1)
	f := h.fakes[h.conns(t)[0].ID]
	call := "a3c1e2d4-0000-4000-8000-000000000002"
	h.event(t, "started", map[string]any{"call_id": call, "direction": "inbound", "caller_id_number": "+966501234567",
		"destination_number": "800", "started_at": h.clk.Now()})
	// The IVR answered, no agent did; the caller hung up after 40s.
	h.event(t, "answered", map[string]any{"call_id": call, "answered_by_extension": nil, "answered_at": h.clk.Now()})
	h.event(t, "ended", map[string]any{"call_id": call, "duration_sec": 40, "billsec": 38, "hangup_cause": "NORMAL_CLEARING"})
	h.e.ProcessDue(context.Background())
	if len(f.logged) != 1 || f.logged[0].Outcome != "missed" || f.logged[0].TalkSec != 0 || f.logged[0].Extension != "" {
		t.Fatalf("missed call record %+v", f.logged)
	}
}

func TestOfflineCallLogIsQueuedAndDelivered(t *testing.T) {
	h := newHarness(t, 1)
	c := h.conns(t)[0]
	f := h.fakes[c.ID]
	ctx := context.Background()
	f.logErr = &connector.Error{Kind: connector.KindUnreachable, Msg: "dial tcp: lookup crm.example: no such host"}
	call := "a3c1e2d4-0000-4000-8000-000000000003"
	h.event(t, "started", map[string]any{"call_id": call, "direction": "outbound", "caller_id_number": "1001",
		"destination_number": "+966501234567", "extensions": []string{"1001"}})
	h.event(t, "ended", map[string]any{"call_id": call, "duration_sec": 20, "billsec": 12, "answered_at": h.clk.Now()})
	h.e.ProcessDue(ctx)
	logs, _, _ := h.st.ListCallLogs(ctx, tenant, store.LogFilter{}, "", 10)
	if logs[0].Status != store.LogPending || logs[0].Attempts != 1 || !logs[0].NextAttemptAt.After(h.clk.Now().Add(29*time.Second)) {
		t.Fatalf("after first failure %+v", logs[0])
	}
	// Nothing is due until the backoff passes.
	h.e.ProcessDue(ctx)
	if logs, _, _ := h.st.ListCallLogs(ctx, tenant, store.LogFilter{}, "", 10); logs[0].Attempts != 1 {
		t.Fatalf("retried too early")
	}
	// Hours offline: retries back off, nothing is lost.
	for i := 0; i < 6; i++ {
		h.clk.Add(10 * time.Minute)
		h.e.ProcessDue(ctx)
	}
	logs, _, _ = h.st.ListCallLogs(ctx, tenant, store.LogFilter{}, "", 10)
	if logs[0].Status != store.LogPending {
		t.Fatalf("gave up while offline: %+v", logs[0])
	}
	f.mu.Lock()
	f.logErr = nil
	f.mu.Unlock()
	h.clk.Add(31 * time.Minute)
	h.e.ProcessDue(ctx)
	logs, _, _ = h.st.ListCallLogs(ctx, tenant, store.LogFilter{}, "", 10)
	if logs[0].Status != store.LogDone || len(f.logged) != 1 || f.logged[0].Extension != "1001" || f.logged[0].Outcome != "answered" {
		t.Fatalf("not delivered after reconnect: %+v %+v", logs[0], f.logged)
	}
}

func TestPermanentAndExpiredFailures(t *testing.T) {
	h := newHarness(t, 1)
	f := h.fakes[h.conns(t)[0].ID]
	ctx := context.Background()
	f.logErr = &connector.Error{Kind: connector.KindInvalid, Status: 400, Msg: "FIELD_INTEGRITY_EXCEPTION"}
	h.event(t, "ended", map[string]any{"call_id": "c-perm", "direction": "inbound", "caller_id_number": "+966501234567"})
	h.e.ProcessDue(ctx)
	logs, _, _ := h.st.ListCallLogs(ctx, tenant, store.LogFilter{CallID: "c-perm"}, "", 10)
	if logs[0].Status != store.LogFailed || !strings.Contains(logs[0].LastError, "FIELD_INTEGRITY") {
		t.Fatalf("permanent error not failed: %+v", logs[0])
	}
	if len(h.published("integration.call_log.failed")) != 1 {
		t.Error("failure event missing")
	}
	// Retry from the admin UI after a fix.
	f.mu.Lock()
	f.logErr = nil
	f.mu.Unlock()
	if _, err := h.st.RetryCallLog(ctx, tenant, logs[0].ID); err != nil {
		t.Fatal(err)
	}
	h.e.ProcessDue(ctx)
	logs, _, _ = h.st.ListCallLogs(ctx, tenant, store.LogFilter{CallID: "c-perm"}, "", 10)
	if logs[0].Status != store.LogDone {
		t.Fatalf("retry did not deliver: %+v", logs[0])
	}

	f.mu.Lock()
	f.logErr = &connector.Error{Kind: connector.KindUpstream, Status: 503, Msg: "down"}
	f.mu.Unlock()
	h.event(t, "ended", map[string]any{"call_id": "c-old", "direction": "inbound", "caller_id_number": "+966501234567"})
	h.e.ProcessDue(ctx)
	h.clk.Add(73 * time.Hour)
	h.e.ProcessDue(ctx)
	logs, _, _ = h.st.ListCallLogs(ctx, tenant, store.LogFilter{CallID: "c-old"}, "", 10)
	if logs[0].Status != store.LogFailed {
		t.Fatalf("not failed after max age: %+v", logs[0])
	}
}

func TestRejectsTenantMismatch(t *testing.T) {
	h := newHarness(t, 1)
	b, _ := json.Marshal(map[string]any{"call_id": "x", "direction": "inbound", "caller_id_number": "+966501234567"})
	env := events.Envelope{Type: "zc.call.ended", TenantID: "00000000-0000-4000-8000-000000000000", Data: b}
	if err := h.e.HandleCallEvent(context.Background(), "zc."+tenant+".call.ended", env); err != nil {
		t.Fatal(err)
	}
	if logs, _, _ := h.st.ListCallLogs(context.Background(), tenant, store.LogFilter{}, "", 10); len(logs) != 0 {
		t.Fatal("event with mismatched tenant was processed")
	}
}

func TestPresenceFromRemote(t *testing.T) {
	h := newHarness(t, 1)
	c := h.conns(t)[0]
	ctx := context.Background()
	_, _ = h.st.ReplaceUserLinks(ctx, tenant, c.ID, []store.UserLink{{Extension: "1001", ExternalUserID: "U-1001"}})
	h.fakes[c.ID].remote = map[string]connector.Presence{"u-1001": {Availability: "busy", Activity: "in_a_meeting"}}
	h.e.PollOnce(ctx)
	h.e.PollOnce(ctx)
	if n := len(h.published("integration.presence.changed")); n != 1 {
		t.Fatalf("presence events %d (want 1: only changes)", n)
	}
	p := h.e.Presence(tenant)
	if len(p) != 1 || p[0].Extension != "1001" || p[0].Activity != "in_a_meeting" {
		t.Fatalf("presence %+v", p)
	}
}

func TestClickToDial(t *testing.T) {
	h := newHarness(t, 0)
	ctx := context.Background()
	if _, err := h.e.ClickToDial(ctx, tenant, DialRequest{FromExtension: "1001", ToNumber: "+966501234567"}, "", "c"); err != ErrTelephonyUnavailable {
		t.Fatalf("no responder: %v", err)
	}
	var got map[string]any
	h.bus.Responder = func(tid, typ string, env events.Envelope) (any, error) {
		_ = json.Unmarshal(env.Data, &got)
		if got["to_number"] == "+966000000000" {
			return map[string]any{"ok": false, "code": "no_route", "message": "no trunk"}, nil
		}
		return map[string]any{"ok": true, "call_id": "new-call"}, nil
	}
	res, err := h.e.ClickToDial(ctx, tenant, DialRequest{FromExtension: "1001", ToNumber: "050 123 4567", RecordID: "003X"}, "salesforce", "corr")
	if err == nil {
		t.Fatalf("national number without default country accepted: %+v", res)
	}
	h.e.opt.DefaultCountryCode = "966"
	res, err = h.e.ClickToDial(ctx, tenant, DialRequest{FromExtension: "1001", ToNumber: "050 123 4567", RecordID: "003X"}, "salesforce", "corr")
	if err != nil || res.CallID != "new-call" || got["to_number"] != "+966501234567" ||
		got["origin"].(map[string]any)["record_id"] != "003X" {
		t.Fatalf("dial %+v %v %+v", res, err, got)
	}
	_, err = h.e.ClickToDial(ctx, tenant, DialRequest{FromExtension: "1001", ToNumber: "+966000000000"}, "", "")
	if de, ok := err.(*DialError); !ok || de.Code != "no_route" {
		t.Fatalf("refusal: %v", err)
	}
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("condition not met in time")
}

// partlyFailing writes activity like the Memory store but refuses one company, after the
// others were written (as the Postgres store does, one transaction per company).
type partlyFailing struct {
	*store.Memory
	bad string
}

func (p *partlyFailing) AddActivity(ctx context.Context, deltas map[store.ActivityKey]int) error {
	good := map[store.ActivityKey]int{}
	for k, n := range deltas {
		if k.TenantID != p.bad {
			good[k] = n
			delete(deltas, k)
		}
	}
	_ = p.Memory.AddActivity(ctx, good)
	if len(deltas) > 0 {
		return errors.New("company refused")
	}
	return nil
}

// A company whose counters cannot be written must not make the others count twice on the
// retries (seen on ZCC: one deleted test company inflated every company's screen-pops).
func TestFlushActivityRetriesOnlyWhatFailed(t *testing.T) {
	h := newHarness(t, 0)
	const other = "0b0c9f60-5a59-4a4e-9a51-2c1f3f0b0bad"
	st := &partlyFailing{Memory: h.st, bad: other}
	e := New(Options{Store: st, Registry: connector.NewRegistry(), Bus: h.bus, Now: h.clk.Now})
	ctx := context.Background()
	e.Count(tenant, "c1", store.ActScreenPop, store.ActorSystem)
	e.Count(other, "c2", store.ActScreenPop, store.ActorSystem)
	for i := 0; i < 3; i++ {
		e.FlushActivity(ctx)
	}
	rows, err := h.st.ActivitySince(ctx, tenant, h.clk.Now().Add(-time.Hour))
	if err != nil || len(rows) != 1 || rows[0].N != 1 {
		t.Fatalf("after three flushes, one failing: %+v %v", rows, err)
	}
	e.actMu.Lock()
	left := len(e.act)
	e.actMu.Unlock()
	if left != 1 {
		t.Fatalf("pending counters %d, want only the failing company's", left)
	}
}
