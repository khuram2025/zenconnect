package server

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// P3-14: with the sandbox stopped no write is lost: retries, then the circuit breaker, then the write
// queue; the AI agent gets a clear answer and offers a person; once the system is back every kept
// write goes through once.

// forceDue makes a kept write due now (tests do not wait 15 s).
func forceDue(t *testing.T, e interface{ memStore() *store.Memory }, id string) {
	t.Helper()
	m := e.memStore()
	if err := m.FinishWrite(context.Background(), tA, id, store.WriteQueued, "", "", time.Now().Add(-time.Second)); err != nil {
		t.Fatal(err)
	}
}

func (e *env) memStore() *store.Memory { return e.st }

func sandboxConnID(t *testing.T, a *actEnv) string {
	conns, _ := a.st.EnabledConnections(context.Background(), tA)
	for _, c := range conns {
		if c.Connector == "sandbox" {
			return c.ID
		}
	}
	t.Fatal("no sandbox connection")
	return ""
}

func setOutage(t *testing.T, a *actEnv, down bool) {
	t.Helper()
	id := sandboxConnID(t, a)
	if s, _, raw := a.do("PATCH", base(tA)+"/connections/"+id, a.token("u-admin", tA, "tenant_admin"),
		map[string]any{"config": map[string]any{"simulate_outage": down}}); s != 200 {
		t.Fatalf("outage %v: %d %s", down, s, raw)
	}
	if !down {
		a.s.Engine.Forget(id) // the breaker closes once the system answers; tests skip the wait
	}
}

func TestSandboxStoppedNoWriteLost(t *testing.T) {
	a := actionSetup(t)
	ctx := context.Background()
	setOutage(t, a, true)

	// Reads fail with a message for the customer and an offer of a person.
	s, m, _ := a.do("POST", base(tA)+"/tools/get_record/invoke", a.runtime, map[string]any{"arguments": map[string]any{"object": "case", "id": "CS-7001"}})
	if s != 502 || m["code"] != "unreachable" || m["offer_person"] != true || !strings.Contains(m["customer_message"].(string), "colleague") {
		t.Fatalf("read while down: %d %v", s, m)
	}
	// Three bookings while it is down: each kept, each answered at once.
	for i, tc := range []string{"tc-a", "tc-b", "tc-c"} {
		start := time.Now()
		s, m := a.call("create_booking", tc, map[string]any{"customer_phone": "+99955500" + string(rune('1'+i)), "service": "installation visit",
			"start": "2026-12-29T10:00:00Z"})
		if s != 200 || m["queued"] != true || m["result"].(map[string]any)["offer_person"] != true {
			t.Fatalf("booking %d while down: %d %v", i, s, m)
		}
		if time.Since(start) > 3*time.Second {
			t.Errorf("booking %d took %v", i, time.Since(start))
		}
	}
	// The breaker opened: later calls do not wait on the dead system.
	s, m = a.call("update_case", "tc-case", map[string]any{"case_id": "CS-7001", "status": "pending", "note": "customer called"})
	if s != 200 || m["queued"] != true {
		t.Fatalf("case update while down: %d %v", s, m)
	}
	ws, _ := a.st.ListWrites(ctx, tA, store.WriteQueued, 10)
	if len(ws) != 4 {
		t.Fatalf("kept writes: %d", len(ws))
	}
	// Ten minutes down: the worker keeps trying and nothing is dropped.
	for _, w := range ws {
		forceDue(t, a, w.ID)
	}
	a.s.DrainWriteQueue(ctx)
	ws, _ = a.st.ListWrites(ctx, tA, "", 10)
	for _, w := range ws {
		if w.Status != store.WriteQueued || w.Attempts != 1 {
			t.Errorf("still down: %+v", w)
		}
	}

	// Back up: every kept write goes through once.
	setOutage(t, a, false)
	for _, w := range ws {
		forceDue(t, a, w.ID)
	}
	a.s.DrainWriteQueue(ctx)
	ws, _ = a.st.ListWrites(ctx, tA, "", 10)
	for _, w := range ws {
		if w.Status != store.WriteDone {
			t.Errorf("after recovery: %+v", w)
		}
		if run, _ := a.st.GetActionRun(ctx, tA, w.RunID); run.Status != store.RunSucceeded {
			t.Errorf("run %s: %s", run.ID, run.Status)
		}
	}
	found := a.read("search_records", map[string]any{"object": "booking", "status": "confirmed", "limit": 10})
	n := 0
	for _, r := range found["records"].([]any) {
		if strings.HasPrefix(r.(map[string]any)["fields"].(map[string]any)["customer_phone"].(string), "+99955500") {
			n++
		}
	}
	if n != 3 {
		t.Errorf("bookings made: %d", n)
	}
	if f := a.caseFields("CS-7001"); f["status"] != "pending" {
		t.Errorf("case: %v", f)
	}
	// A retried tool call after recovery returns the booking, never a second one.
	s, m = a.call("create_booking", "tc-a", map[string]any{"customer_phone": "+999555001", "service": "installation visit", "start": "2026-12-29T10:00:00Z"})
	if s != 200 || m["replayed"] != true || m["result"].(map[string]any)["booking_id"] == nil {
		t.Errorf("replay after recovery: %d %v", s, m)
	}
	var queued, done int
	for _, e := range a.bus.Sent() {
		switch e.Type {
		case "zc.integration.write.queued":
			queued++
		case "zc.integration.write.completed":
			done++
		}
	}
	if queued != 4 || done != 4 {
		t.Errorf("events queued %d completed %d", queued, done)
	}
}

func TestQueuedWriteExpiresForAPerson(t *testing.T) {
	a := actionSetup(t)
	a.s.WriteQueueWindow = time.Second
	ctx := context.Background()
	setOutage(t, a, true)
	s, m := a.call("create_booking", "tc-exp", map[string]any{"customer_phone": "+999555777", "service": "site survey", "start": "2026-12-30T10:00:00Z"})
	if s != 200 || m["queued"] != true {
		t.Fatalf("queued: %d %v", s, m)
	}
	id := m["write_id"].(string)
	time.Sleep(1100 * time.Millisecond)
	forceDue(t, a, id)
	a.s.DrainWriteQueue(ctx)
	w, _ := a.st.GetWrite(ctx, tA, id)
	if w.Status != store.WriteExpired {
		t.Fatalf("expired: %+v", w)
	}
	var failed bool
	for _, e := range a.bus.Sent() {
		if e.Type == "zc.integration.write.failed" && strings.Contains(string(e.Data), `"needs_person":true`) {
			failed = true
		}
	}
	if !failed {
		t.Error("no integration.write.failed event for a person")
	}
	// An administrator sends it again once the system is back.
	setOutage(t, a, false)
	admin := a.token("u-admin", tA, "tenant_admin")
	if s, _, raw := a.do("POST", base(tA)+"/write_queue/"+id+"/retry", admin, map[string]any{}); s != 200 {
		t.Fatalf("retry: %d %s", s, raw)
	}
	a.s.DrainWriteQueue(ctx)
	if w, _ := a.st.GetWrite(ctx, tA, id); w.Status != store.WriteDone {
		t.Errorf("after retry: %+v", w)
	}
	if s, m, _ := a.do("GET", base(tA)+"/write_queue", a.token("u-sup", tA, "supervisor"), nil); s != 200 || len(m["items"].([]any)) != 1 {
		t.Errorf("list for supervisors: %d %v", s, m)
	}
}
