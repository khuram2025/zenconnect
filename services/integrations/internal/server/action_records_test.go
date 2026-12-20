package server

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connectors/sandbox"
	"github.com/khuram2025/zenconnect/services/integrations/internal/grant"
)

// P3-02: record actions on the sandbox connector through the ADR 0023 grant path: idempotent writes,
// dry runs, undo (booking and case update), rate limits and trimmed results.

type actEnv struct {
	*env
	gpriv   ed25519.PrivateKey
	runtime string
	source  string // the grant's source (who asked the AI gateway)
	n       int
}

func actionSetup(t *testing.T) *actEnv {
	e := setup(t)
	sandbox.Register(e.s.Engine.Registry())
	gpub, gpriv, _ := ed25519.GenerateKey(rand.Reader)
	e.s.Grants = &grant.Verifier{Keys: map[string]ed25519.PublicKey{"ai-gateway": gpub}}
	admin := e.token("u-admin", tA, "tenant_admin")
	if s, _, raw := e.do("POST", base(tA)+"/connections", admin, map[string]any{"connector": "sandbox", "name": "records " + t.Name(), "config": map[string]any{}}); s != 201 {
		t.Fatalf("create sandbox connection: %d %s", s, raw)
	}
	return &actEnv{env: e, gpriv: gpriv, runtime: e.token("service:voice-agent", tA), source: "service:voice-agent"}
}

// call invokes a tool with a fresh grant for these arguments and this tool call id.
func (a *actEnv) call(tool, toolCall string, args map[string]any) (int, map[string]any) {
	a.t.Helper()
	raw, _ := json.Marshal(args)
	h, _ := grant.ArgsHash(raw)
	a.n++
	now := time.Now()
	g := mintGrant(a.t, a.gpriv, "ai-gateway", grant.Type, map[string]any{"iss": grant.Issuer, "aud": grant.Audience,
		"sub": "service:ai-gateway", "tid": tA, "jti": fmt.Sprintf("g-%s-%d", toolCall, a.n), "iat": now.Unix(),
		"exp": now.Add(60 * time.Second).Unix(), "tool": tool, "args_sha256": h, "conversation_id": "conv-9",
		"tool_call_id": toolCall, "effect": "confirm", "caller_confirmed": true, "approvals": []any{}, "source": a.source})
	s, m, _ := a.do("POST", base(tA)+"/tools/"+tool+"/invoke", a.runtime, map[string]any{"arguments": args, "grant": g,
		"conversation_id": "conv-9", "tool_call_id": toolCall})
	return s, m
}

func (a *actEnv) read(tool string, args map[string]any) map[string]any {
	a.t.Helper()
	s, m, raw := a.do("POST", base(tA)+"/tools/"+tool+"/invoke", a.runtime, map[string]any{"arguments": args})
	if s != 200 {
		a.t.Fatalf("%s: %d %s", tool, s, raw)
	}
	return m["result"].(map[string]any)
}

func (a *actEnv) caseFields(id string) map[string]any {
	r := a.read("get_record", map[string]any{"object": "case", "id": id})
	return r["record"].(map[string]any)["fields"].(map[string]any)
}

func TestWriteRetriedThreeTimesMakesOneBooking(t *testing.T) {
	a := actionSetup(t)
	args := map[string]any{"customer_phone": "+15550199", "service": "router installation", "start": "2026-12-22T10:00:00Z"}
	var first string
	for i := 0; i < 3; i++ {
		s, m := a.call("create_booking", "tc-book", args)
		if s != 200 {
			t.Fatalf("try %d: %d %v", i, s, m)
		}
		id := m["result"].(map[string]any)["booking_id"].(string)
		if i == 0 {
			first = id
			if m["replayed"] != nil || m["run_id"] == nil || m["undo_until"] == nil {
				t.Errorf("first run: %v", m)
			}
		} else if id != first || m["replayed"] != true {
			t.Errorf("retry %d: %s replayed=%v (first %s)", i, id, m["replayed"], first)
		}
	}
	found := a.read("search_records", map[string]any{"object": "booking", "customer_phone": "+15550199"})
	if found["count"].(float64) != 1 {
		t.Fatalf("bookings for the caller: %v", found)
	}
	var executed, replayed int
	for _, r := range a.st.AuditRows(tA) {
		if r.Target == "action/create_booking" {
			switch r.Action {
			case "ai.action.executed":
				executed++
			case "ai.action.replayed":
				replayed++
			}
		}
	}
	if executed != 1 || replayed != 2 {
		t.Errorf("audit: executed %d replayed %d", executed, replayed)
	}
	// The same tool call with other arguments is a conflict, never a second booking.
	other := map[string]any{"customer_phone": "+15550199", "service": "router installation", "start": "2026-12-23T10:00:00Z"}
	if s, m := a.call("create_booking", "tc-book", other); s != 409 || m["code"] != "idempotency_conflict" {
		t.Errorf("other arguments, same tool call: %d %v", s, m)
	}
}

func TestUndoBookingAndCaseUpdate(t *testing.T) {
	a := actionSetup(t)
	// Booking, undone by the AI agent through undo_action (its own grant); the undo is idempotent too.
	s, m := a.call("create_booking", "tc-b1", map[string]any{"customer_phone": "15550142", "service": "site survey", "start": "2026-12-28T09:30:00+03:00"})
	if s != 200 {
		t.Fatalf("booking: %d %v", s, m)
	}
	bookingRun := m["run_id"].(string)
	booking := m["result"].(map[string]any)["booking_id"].(string)
	for i := 0; i < 2; i++ {
		s, m = a.call("undo_action", "tc-u1", map[string]any{"run_id": bookingRun})
		if s != 200 || m["result"].(map[string]any)["undone"] != true {
			t.Fatalf("undo booking try %d: %d %v", i, s, m)
		}
	}
	rec := a.read("get_record", map[string]any{"object": "booking", "id": booking})["record"].(map[string]any)
	if rec["fields"].(map[string]any)["status"] != "cancelled" {
		t.Fatalf("booking after undo: %v", rec)
	}
	if s, m = a.call("undo_action", "tc-u2", map[string]any{"run_id": bookingRun}); s != 409 || m["code"] != "already_undone" {
		t.Errorf("second undo: %d %v", s, m)
	}

	// Case update, undone by a supervisor in the console (no grant, their user id on the audit row).
	s, m = a.call("update_case", "tc-c1", map[string]any{"case_id": "CS-7001", "status": "resolved", "priority": "high", "note": "Replaced the router."})
	if s != 200 {
		t.Fatalf("update case: %d %v", s, m)
	}
	caseRun := m["run_id"].(string)
	if f := a.caseFields("CS-7001"); f["status"] != "resolved" || f["notes"] != "Replaced the router." {
		t.Fatalf("case after update: %v", f)
	}
	sup := a.token("0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b99", tA, "supervisor")
	if s, _, raw := a.do("POST", base(tA)+"/tools/runs/"+caseRun+"/undo", a.token(agentA, tA, "agent"), nil); s != 403 {
		t.Errorf("agent undo: %d %s", s, raw)
	}
	if s, _, raw := a.do("POST", base(tA)+"/tools/runs/"+caseRun+"/undo", a.runtime, nil); s != 403 {
		t.Errorf("service undo without grant: %d %s", s, raw)
	}
	s, got, raw := a.do("POST", base(tA)+"/tools/runs/"+caseRun+"/undo", sup, nil)
	if s != 200 || got["undone"] != true {
		t.Fatalf("supervisor undo: %d %s", s, raw)
	}
	f := a.caseFields("CS-7001")
	if _, hasNotes := f["notes"]; f["status"] != "open" || f["priority"] != "normal" || hasNotes {
		t.Fatalf("case after undo: %v", f)
	}
	var byPerson bool
	for _, r := range a.st.AuditRows(tA) {
		if r.Target == "action/undo_action" && r.Action == "ai.action.executed" && r.ActorUserID == "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b99" {
			byPerson = true
		}
	}
	if !byPerson {
		t.Error("the person's undo is not in the audit log with their id")
	}

	// A change made after the action blocks its undo: nobody's later work is overwritten.
	s, m = a.call("update_case", "tc-c2", map[string]any{"case_id": "CS-7002", "status": "pending"})
	if s != 200 {
		t.Fatalf("update case 2: %d %v", s, m)
	}
	run2 := m["run_id"].(string)
	if s, m = a.call("update_case", "tc-c3", map[string]any{"case_id": "CS-7002", "priority": "urgent"}); s != 200 {
		t.Fatalf("update case 3: %d %v", s, m)
	}
	if s, _, raw := a.do("POST", base(tA)+"/tools/runs/"+run2+"/undo", sup, nil); s != 409 || !strings.Contains(raw, "undo_conflict") {
		t.Errorf("undo after a later change: %d %s", s, raw)
	}
	if f := a.caseFields("CS-7002"); f["status"] != "pending" || f["priority"] != "urgent" {
		t.Errorf("case 2 changed by a refused undo: %v", f)
	}

	// The run log lists the runs for supervisors, newest first, with whether each can still be undone.
	s, list, raw := a.do("GET", base(tA)+"/tools/runs?limit=10", sup, nil)
	if s != 200 {
		t.Fatalf("runs: %d %s", s, raw)
	}
	states := map[string]string{}
	for _, it := range list["items"].([]any) {
		r := it.(map[string]any)
		states[r["id"].(string)] = fmt.Sprint(r["status"], "/", r["undoable"])
	}
	if states[bookingRun] != "undone/false" || states[caseRun] != "undone/false" || states[run2] != "succeeded/true" {
		t.Errorf("run states: %v", states)
	}
	if _, leak := list["items"].([]any)[0].(map[string]any)["result"]; leak {
		t.Error("run log shows results")
	}
	if s, _, _ := a.do("GET", base(tA)+"/tools/runs", a.token(agentA, tA, "agent"), nil); s != 403 {
		t.Errorf("agent reads the run log: %d", s)
	}
}

func TestDryRunChangesNothing(t *testing.T) {
	a := actionSetup(t)
	path := base(tA) + "/tools/update_case/invoke"
	s, m, raw := a.do("POST", path, a.runtime, map[string]any{"dry_run": true, "arguments": map[string]any{"case_id": "CS-7003", "status": "closed"}})
	if s != 200 {
		t.Fatalf("dry run: %d %s", s, raw)
	}
	would := m["result"].(map[string]any)["would"].(map[string]any)
	ch := would["changes"].(map[string]any)["status"].(map[string]any)
	if ch["from"] != "open" || ch["to"] != "closed" || m["run_id"] != nil {
		t.Errorf("dry run answer: %v", m)
	}
	if f := a.caseFields("CS-7003"); f["status"] != "open" {
		t.Errorf("dry run changed the case: %v", f)
	}
	s, m, _ = a.do("POST", base(tA)+"/tools/create_booking/invoke", a.runtime, map[string]any{"dry_run": true,
		"arguments": map[string]any{"customer_phone": "+15550177", "service": "demo visit", "start": "2026-12-30T08:00:00Z"}})
	if s != 200 || m["result"].(map[string]any)["dry_run"] != true {
		t.Fatalf("booking dry run: %d %v", s, m)
	}
	if n := a.read("search_records", map[string]any{"object": "booking", "customer_phone": "+15550177"})["count"]; n.(float64) != 0 {
		t.Errorf("dry run created a booking")
	}
	runs, _, _ := a.st.ListActionRuns(t.Context(), tA, "", 10)
	if len(runs) != 0 {
		t.Errorf("dry runs left %d run rows", len(runs))
	}
	// Bad arguments and unknown records are answers, not crashes.
	if s, _, _ := a.do("POST", path, a.runtime, map[string]any{"dry_run": true, "arguments": map[string]any{"case_id": "CS-7003", "status": "deleted"}}); s != 422 {
		t.Errorf("bad status: %d", s)
	}
	if r := a.read("get_record", map[string]any{"object": "order", "id": "ORD-9999"}); r["found"] != false {
		t.Errorf("missing order: %v", r)
	}
}

func TestRateLimitAndTrimming(t *testing.T) {
	l := &rateLimiter{hits: map[string][]time.Time{}}
	act := Action{Name: "x", Kind: "write", RatePerMinute: 2}
	now := time.Now()
	if l.take(tA, act, now) != 0 || l.take(tA, act, now.Add(time.Second)) != 0 {
		t.Fatal("first two refused")
	}
	if w := l.take(tA, act, now.Add(2*time.Second)); w <= 0 || w > time.Minute {
		t.Fatalf("third: wait %v", w)
	}
	if l.take(tB, act, now) != 0 {
		t.Error("one company's runs count against another")
	}
	if l.take(tA, act, now.Add(61*time.Second)) != 0 {
		t.Error("still limited after a minute")
	}

	a := actionSetup(t)
	a.s.limiter().hits[tA+"|undo_action"] = make([]time.Time, 10)
	for i := range a.s.limiter().hits[tA+"|undo_action"] {
		a.s.limiter().hits[tA+"|undo_action"][i] = time.Now()
	}
	if s, m := a.call("undo_action", "tc-rl", map[string]any{"run_id": "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b10"}); s != 429 || m["code"] != "rate_limited" {
		t.Errorf("rate limited undo: %d %v", s, m)
	}

	big := map[string]any{"text": strings.Repeat("a", 3000), "list": make([]any, 200)}
	for i := range big["list"].([]any) {
		big["list"].([]any)[i] = map[string]any{"n": i, "s": strings.Repeat("b", 50)}
	}
	out := trimForModel(big).(map[string]any)
	b, _ := json.Marshal(out)
	if len(b) > maxResultBytes || out["truncated"] != true || len(out["list"].([]any)) > 20 {
		t.Errorf("trimmed to %d bytes, truncated=%v", len(b), out["truncated"])
	}
	small := map[string]any{"ok": true}
	if r := trimForModel(small).(map[string]any); r["truncated"] != nil {
		t.Error("small result marked truncated")
	}
}

// P4-14: the dialer logs each campaign attempt once; a retry of the same attempt replays the first record, a
// second attempt makes a second record, and a dialer service token may run it.
func TestLogCallOutcomeOneRecordPerAttempt(t *testing.T) {
	a := actionSetup(t)
	a.runtime, a.source = a.token("service:dialer", tA), "service:dialer"
	args := map[string]any{"campaign": "Renewals", "attempt_id": "0193d0a0-0000-7000-8000-000000000001", "attempt_no": 1,
		"customer_phone": "+99900100001", "customer_ref": "CUST-1", "outcome": "connected", "handled_by": "ai_agent",
		"ai_agent": "renewals", "ai_outcome": "contained", "disposition": "success",
		"summary": "Customer agreed to renew at the list price.", "ended_at": "2026-12-16T10:05:00Z", "talk_seconds": 95}
	var first string
	for i := 0; i < 3; i++ {
		s, m := a.call("log_call_outcome", "0193d0a0-0000-7000-8000-000000000001", args)
		if s != 200 {
			t.Fatalf("try %d: %d %v", i, s, m)
		}
		id := m["result"].(map[string]any)["record_id"].(string)
		if i == 0 {
			first = id
		} else if id != first {
			t.Fatalf("retry %d made %s, first %s", i, id, first)
		}
	}
	second := map[string]any{}
	for k, v := range args {
		second[k] = v
	}
	second["attempt_id"], second["attempt_no"], second["outcome"], second["handled_by"] = "0193d0a0-0000-7000-8000-000000000002", 2, "no_answer", "none"
	delete(second, "ai_agent")
	delete(second, "ai_outcome")
	delete(second, "disposition")
	delete(second, "talk_seconds")
	second["summary"] = "No answer (campaign attempt 2)."
	if s, m := a.call("log_call_outcome", "0193d0a0-0000-7000-8000-000000000002", second); s != 200 {
		t.Fatalf("second attempt: %d %v", s, m)
	}
	found := a.read("search_records", map[string]any{"object": "activity", "customer_phone": "+99900100001"})
	if found["count"].(float64) != 2 {
		t.Fatalf("activities: %v", found)
	}
	rec := a.read("get_record", map[string]any{"object": "activity", "id": first})["record"].(map[string]any)["fields"].(map[string]any)
	if rec["attempt_id"] != args["attempt_id"] || rec["handled_by"] != "ai_agent" || rec["type"] != "outbound_call" || rec["summary"] == "" {
		t.Fatalf("record %v", rec)
	}
	// Only the dialer logs campaign results: an AI agent (voice runtime token) cannot, even with a grant.
	a.runtime = a.token("service:voice-agent", tA)
	if s, m := a.call("log_call_outcome", "0193d0a0-0000-7000-8000-000000000003", second); s != 403 || m["code"] != "caller_not_allowed" {
		t.Fatalf("voice agent: %d %v", s, m)
	}
	a.runtime = a.token("service:dialer", tA)
	bad := map[string]any{"campaign": "x", "attempt_id": "nope", "customer_phone": "+99900100001", "outcome": "connected",
		"handled_by": "robot", "summary": "x"}
	if s, m := a.call("log_call_outcome", "tc-bad", bad); s != 422 {
		t.Fatalf("bad arguments: %d %v", s, m)
	}
}
