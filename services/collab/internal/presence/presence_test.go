package presence

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

type fakeLoader struct {
	people []Person
	agents []AgentStatus
	loads  int
}

func (f *fakeLoader) LoadPresenceTenant(context.Context, string) ([]Person, []AgentStatus, error) {
	f.loads++
	return f.people, f.agents, nil
}

const tid = "11111111-1111-1111-1111-111111111111"

type rig struct {
	e       *Engine
	now     time.Time
	changes []View
	exts    []ExtensionView
	loader  *fakeLoader
}

func newRig(t *testing.T) *rig {
	t.Helper()
	r := &rig{now: time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)}
	r.loader = &fakeLoader{people: []Person{
		{UserID: "alice", Name: "Alice", Extension: "1001", Manual: Manual{Status: "auto"}},
		{UserID: "bob", Name: "Bob", Extension: "1002", Manual: Manual{Status: "auto"}},
		{UserID: "carol", Name: "Carol", Manual: Manual{Status: "auto"}},
	}}
	r.e = &Engine{
		Loader: r.loader, Now: func() time.Time { return r.now },
		OnChange:    func(_ string, v View) { r.changes = append(r.changes, v) },
		OnExtension: func(_ string, v ExtensionView) { r.exts = append(r.exts, v) },
	}
	return r
}

func (r *rig) get(t *testing.T, uid string) View {
	t.Helper()
	v, ok, err := r.e.Get(context.Background(), tid, uid)
	if err != nil || !ok {
		t.Fatalf("get %s: ok=%v err=%v", uid, ok, err)
	}
	return v
}

func (r *rig) event(typ string, data map[string]any) {
	b, _ := json.Marshal(data)
	r.e.HandleEvent(context.Background(), tid, typ, b)
}

func act(v View) string {
	if v.Activity == nil {
		return ""
	}
	return *v.Activity
}

func TestAutoFollowsApps(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	if v := r.get(t, "alice"); v.Availability != Offline || v.Label != "Offline" {
		t.Fatalf("no app open: %+v", v)
	}
	if ok, err := r.e.Connect(ctx, tid, "alice", "c1", "web"); !ok || err != nil {
		t.Fatal(ok, err)
	}
	if v := r.get(t, "alice"); v.Availability != Available || len(v.Clients) != 1 || v.Clients[0] != "web" {
		t.Fatalf("app open: %+v", v)
	}
	_, _ = r.e.Connect(ctx, tid, "alice", "c2", "android")
	if err := r.e.SetIdle(ctx, tid, "alice", "c1", true); err != nil {
		t.Fatal(err)
	}
	if v := r.get(t, "alice"); v.Availability != Available {
		t.Fatalf("one of two apps idle should stay available: %+v", v)
	}
	_ = r.e.SetIdle(ctx, tid, "alice", "c2", true)
	if v := r.get(t, "alice"); v.Availability != Away || act(v) != ActIdle {
		t.Fatalf("all apps idle: %+v", v)
	}
	_ = r.e.SetIdle(ctx, tid, "alice", "", false)
	r.e.Disconnect(tid, "alice", "c1")
	r.e.Disconnect(tid, "alice", "c2")
	if v := r.get(t, "alice"); v.Availability != Available {
		t.Fatalf("inside the grace period: %+v", v)
	}
	r.now = r.now.Add(time.Minute)
	r.e.Tick()
	if v := r.get(t, "alice"); v.Availability != Offline {
		t.Fatalf("after grace: %+v", v)
	}
	if last := r.changes[len(r.changes)-1]; last.UserID != "alice" || last.Availability != Offline {
		t.Fatalf("tick should announce offline: %+v", last)
	}
	if ok, _ := r.e.Connect(ctx, tid, "nobody", "c9", "web"); ok {
		t.Fatal("unknown users must not connect")
	}
	if r.loader.loads < 2 {
		t.Fatal("an unknown user should trigger one reload")
	}
}

func TestManualStatusAndExpiry(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	_, _ = r.e.Connect(ctx, tid, "bob", "c1", "desktop")
	until := r.now.Add(30 * time.Minute)
	_ = r.e.SetManual(ctx, tid, "bob", Manual{Status: DND, StatusUntil: &until, Message: "Focus time", MessageEmoji: "🎧"})
	v := r.get(t, "bob")
	if v.Availability != DND || v.Label != "Do not disturb" || v.Message == nil || *v.Message != "Focus time" {
		t.Fatalf("dnd: %+v", v)
	}
	r.now = r.now.Add(31 * time.Minute)
	r.e.Tick()
	if v := r.get(t, "bob"); v.Availability != Available || v.Status != "auto" {
		t.Fatalf("dnd should expire: %+v", v)
	}
	_ = r.e.SetManual(ctx, tid, "bob", Manual{Status: Offline, Message: "secret"})
	v = r.get(t, "bob")
	if v.Availability != Offline || len(v.Clients) != 0 || v.LastSeenAt != nil {
		t.Fatalf("appear offline must hide apps and last seen: %+v", v)
	}
	_ = r.e.SetManual(ctx, tid, "bob", Manual{Status: Away})
	if v := r.get(t, "bob"); v.Availability != Away || v.Label != "Be right back" {
		t.Fatalf("away: %+v", v)
	}
	_ = r.e.SetManual(ctx, tid, "bob", Manual{Status: Busy})
	if v := r.get(t, "bob"); v.Availability != Busy || v.Label != "Busy" {
		t.Fatalf("busy: %+v", v)
	}
}

func TestCallsDrivePresence(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	_, _ = r.e.Connect(ctx, tid, "alice", "a", "web")
	_, _ = r.e.Connect(ctx, tid, "bob", "b", "chrome")
	call := "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b10"
	r.event("call.started", map[string]any{"call_id": call, "extensions": []string{"1001"}, "destination_number": "1002", "direction": "internal"})
	if v := r.get(t, "alice"); v.Availability != Busy || act(v) != ActOnCall {
		t.Fatalf("caller: %+v", v)
	}
	if v := r.get(t, "bob"); v.Availability != Available || act(v) != ActRinging || v.Label != "Ringing" {
		t.Fatalf("callee ringing: %+v", v)
	}
	r.now = r.now.Add(5 * time.Second)
	r.event("call.answered", map[string]any{"call_id": call, "extensions": []string{"1001", "1002"}, "answered_by_extension": "1002"})
	v := r.get(t, "bob")
	if v.Availability != Busy || act(v) != ActOnCall || v.OnCallSince == nil || !v.OnCallSince.Equal(r.now) {
		t.Fatalf("callee talking: %+v", v)
	}
	r.event("call.held", map[string]any{"call_id": call, "extension": "1002"})
	if v := r.get(t, "bob"); act(v) != ActOnHold || v.Label != "On hold" {
		t.Fatalf("held: %+v", v)
	}
	r.event("call.resumed", map[string]any{"call_id": call, "extension": "1002"})
	if v := r.get(t, "bob"); act(v) != ActOnCall {
		t.Fatalf("resumed: %+v", v)
	}
	// DND keeps its red dot during a call, but the label says on a call.
	_ = r.e.SetManual(ctx, tid, "alice", Manual{Status: DND})
	if v := r.get(t, "alice"); v.Availability != DND || act(v) != ActOnCall {
		t.Fatalf("dnd on call: %+v", v)
	}
	_ = r.e.SetManual(ctx, tid, "alice", Manual{Status: "auto"})
	_, exts, _ := r.e.List(ctx, tid)
	if len(exts) != 2 {
		t.Fatalf("two busy extensions expected: %+v", exts)
	}
	r.event("call.ended", map[string]any{"call_id": call})
	for _, u := range []string{"alice", "bob"} {
		if v := r.get(t, u); v.Availability != Available || v.Activity != nil {
			t.Fatalf("%s after hang-up: %+v", u, v)
		}
	}
	if _, exts, _ := r.e.List(ctx, tid); len(exts) != 0 {
		t.Fatalf("no busy extensions after hang-up: %+v", exts)
	}
	last := r.exts[len(r.exts)-1]
	if last.State != "idle" {
		t.Fatalf("BLF should go idle: %+v", last)
	}

	// An extension with no person still shows call state (BLF).
	r.event("call.started", map[string]any{"call_id": "c2", "extensions": []string{"2000"}, "destination_number": "5551234"})
	if _, exts, _ := r.e.List(ctx, tid); len(exts) != 1 || exts[0].Extension != "2000" || exts[0].UserID != nil {
		t.Fatalf("lobby phone: %+v", exts)
	}
	r.now = r.now.Add(13 * time.Hour)
	r.e.Tick()
	if _, exts, _ := r.e.List(ctx, tid); len(exts) != 0 {
		t.Fatalf("stale calls are dropped: %+v", exts)
	}
}

func TestRingGroupStopsRinging(t *testing.T) {
	r := newRig(t)
	call := "c-ring"
	r.event("call.started", map[string]any{"call_id": call, "extensions": []string{}, "destination_number": "1001"})
	r.event("call.bridged", map[string]any{"call_id": call, "extension": "1002"})
	r.event("call.answered", map[string]any{"call_id": call, "extensions": []string{"1002"}, "answered_by_extension": "1002"})
	if v := r.get(t, "alice"); v.Activity != nil {
		t.Fatalf("alice should stop ringing once bob answers: %+v", v)
	}
	r.event("call.bridge_failed", map[string]any{"call_id": call, "extension": "1002"})
	if v := r.get(t, "bob"); v.Activity != nil {
		t.Fatalf("bridge failed clears the leg: %+v", v)
	}
}

func TestAgentStates(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	reason := "lunch"
	r.loader.agents = []AgentStatus{{UserID: "alice", Extension: "1001", State: "away", Reason: reason, Since: r.now}}
	_, _ = r.e.Connect(ctx, tid, "alice", "a", "web")
	if v := r.get(t, "alice"); v.Availability != Away || act(v) != ActBreak || v.Label != "At lunch" || v.AgentState == nil {
		t.Fatalf("seeded ACD away: %+v", v)
	}
	r.event("agent.state_changed", map[string]any{"agent_id": "x", "extension": "1001", "state": "wrap_up"})
	if v := r.get(t, "alice"); v.Availability != Busy || act(v) != ActWrapUp {
		t.Fatalf("wrap-up: %+v", v)
	}
	r.event("agent.state_changed", map[string]any{"agent_id": "x", "extension": "1001", "state": "reserved"})
	if v := r.get(t, "alice"); act(v) != ActRinging {
		t.Fatalf("reserved rings: %+v", v)
	}
	r.event("agent.state_changed", map[string]any{"agent_id": "x", "extension": "1001", "state": "away", "reason": "coaching"})
	if v := r.get(t, "alice"); v.Label != "Away: coaching" {
		t.Fatalf("custom reason: %+v", v)
	}
	r.event("agent.state_changed", map[string]any{"agent_id": "x", "extension": "1001", "state": "logged_out"})
	if v := r.get(t, "alice"); v.Availability != Available || v.AgentState != nil {
		t.Fatalf("logged out of queues, still in the app: %+v", v)
	}
	// An extension the engine has not loaded yet keeps the state until a reload.
	r.event("agent.state_changed", map[string]any{"agent_id": "y", "extension": "1003", "state": "wrap_up"})
	r.loader.people = append(r.loader.people, Person{UserID: "dave", Name: "Dave", Extension: "1003", Manual: Manual{Status: "auto"}})
	r.now = r.now.Add(5 * time.Second)
	r.event("pbx.extension.created", map[string]any{"extension": "1003"})
	if v := r.get(t, "dave"); act(v) != ActWrapUp {
		t.Fatalf("pending state applied after reload: %+v", v)
	}
}

func TestChangeEventsOnlyWhenVisibleChange(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	_, _ = r.e.Connect(ctx, tid, "carol", "a", "web")
	n := len(r.changes)
	_ = r.e.SetIdle(ctx, tid, "carol", "a", false)
	r.e.Tick()
	if len(r.changes) != n {
		t.Fatalf("no visible change should send nothing: %d -> %d", n, len(r.changes))
	}
	first := r.get(t, "carol").Since
	r.now = r.now.Add(time.Minute)
	_, _ = r.e.Connect(ctx, tid, "carol", "b", "web")
	if got := r.get(t, "carol").Since; !got.Equal(first) {
		t.Fatalf("since should stay while the dot is unchanged: %v vs %v", got, first)
	}
}

func TestValidators(t *testing.T) {
	if !ValidStatus("dnd") || ValidStatus("lunch") {
		t.Fatal("ValidStatus")
	}
	if NormalizeClient("android") != "android" || NormalizeClient("fax") != "other" {
		t.Fatal("NormalizeClient")
	}
}

func TestPhoneRegistration(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	if v := r.get(t, "bob"); v.PhoneOnline != nil || v.Availability != Offline {
		t.Fatalf("unknown phone: %+v", v)
	}
	r.e.SetRegistrations(tid, []string{"1002", "1100"})
	if v := r.get(t, "bob"); v.PhoneOnline == nil || !*v.PhoneOnline || v.Availability != Available || v.Label != "Available on phone" {
		t.Fatalf("desk phone only: %+v", v)
	}
	if v := r.get(t, "alice"); v.PhoneOnline == nil || *v.PhoneOnline || v.Availability != Offline {
		t.Fatalf("no phone, no app: %+v", v)
	}
	if v := r.get(t, "carol"); v.PhoneOnline != nil {
		t.Fatalf("no extension: %+v", v)
	}
	// An app idle with the phone signed in is still away.
	_, _ = r.e.Connect(ctx, tid, "bob", "c1", "web")
	_ = r.e.SetIdle(ctx, tid, "bob", "", true)
	if v := r.get(t, "bob"); v.Availability != Away || act(v) != ActIdle {
		t.Fatalf("idle app: %+v", v)
	}
	// Appear offline hides the phone too.
	_ = r.e.SetManual(ctx, tid, "bob", Manual{Status: Offline})
	if v := r.get(t, "bob"); v.Availability != Offline || v.PhoneOnline != nil {
		t.Fatalf("appear offline: %+v", v)
	}
	// Events after the list: sign out and in again; lines without a person get a line view.
	n := len(r.exts)
	r.event("pbx.registration.changed", map[string]any{"extension": "1100", "registered": false})
	r.event("pbx.registration.changed", map[string]any{"extension": "1100", "registered": false})
	if len(r.exts) != n+1 || r.exts[n].Extension != "1100" || r.exts[n].Registered == nil || *r.exts[n].Registered {
		t.Fatalf("line views: %+v", r.exts[n:])
	}
	_, exts, _ := r.e.List(ctx, tid)
	for _, x := range exts {
		if x.Extension == "1100" {
			t.Fatalf("an idle unregistered line is not listed once the list is known: %+v", x)
		}
	}
	r.event("pbx.registration.changed", map[string]any{"extension": "1001", "registered": true})
	if v := r.get(t, "alice"); v.Availability != Available || v.PhoneOnline == nil || !*v.PhoneOnline {
		t.Fatalf("alice phone: %+v", v)
	}
	r.event("pbx.registration.changed", map[string]any{"extension": "1001"}) // no state: ignored
	if !r.e.RegistrationsKnown(tid) {
		t.Fatal("known")
	}
}
