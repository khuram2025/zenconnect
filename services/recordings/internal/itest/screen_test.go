package itest

import (
	"bytes"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/recordings/internal/engine"
)

var webm = append([]byte{0x1A, 0x45, 0xDF, 0xA3}, bytes.Repeat([]byte("screen "), 3000)...)

// part sends one part of a screen and returns the status and the problem code.
func (e *env) part(tok, tid, call, id string, from, to time.Time, body []byte) (int, string) {
	e.t.Helper()
	q := url.Values{"id": {id}, "from": {from.Format(time.RFC3339Nano)}, "to": {to.Format(time.RFC3339Nano)}}
	req, _ := http.NewRequestWithContext(e.ctx, "POST", e.srv.URL+"/api/v1/tenants/"+tid+"/calls/"+call+"/screen?"+q.Encode(), bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("Content-Type", "video/webm;codecs=vp9")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func (e *env) watch(tok, tid, call, id string) (int, []byte) {
	e.t.Helper()
	req, _ := http.NewRequestWithContext(e.ctx, "GET", e.srv.URL+"/api/v1/tenants/"+tid+"/screen-recordings/"+call+"/parts/"+id, nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, b
}

func (e *env) videos() []string {
	var out []string
	_ = filepath.WalkDir(e.dir, func(p string, d os.DirEntry, err error) error {
		if err == nil && strings.HasSuffix(p, ".webm") {
			out = append(out, p)
		}
		return nil
	})
	return out
}

func TestScreenRecording(t *testing.T) {
	e := setup(t)
	A := e.a.id
	base := "/api/v1/tenants/" + A
	adminID, agentID := e.user(A, "tenant_admin"), e.user(A, "agent")
	admin := e.token(A, adminID, "", "tenant_admin")
	sup := e.token(A, e.user(A, "supervisor"), "", "supervisor")
	agent := e.token(A, agentID, "1001", "agent")
	other := e.token(A, e.user(A, "agent"), "1002", "agent")
	foreign := e.token(e.b.id, e.user(e.b.id, "tenant_admin"), "", "tenant_admin")

	state := func(tok, call string) map[string]any {
		t.Helper()
		code, s := e.do("GET", base+"/calls/"+call+"/screen", tok, nil)
		if code != 200 {
			t.Fatalf("state: %d %v", code, s)
		}
		return s
	}
	waitState := func(call, reason string) map[string]any {
		t.Helper()
		var s map[string]any
		for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
			if s = state(agent, call); s["reason"] == reason {
				return s
			}
		}
		t.Fatalf("state never became %s: %v", reason, s)
		return nil
	}
	parts := func(tok, call string) []any {
		t.Helper()
		code, l := e.do("GET", base+"/screen-recordings/"+call, tok, nil)
		if code != 200 {
			t.Fatalf("list: %d %v", code, l)
		}
		return l["parts"].([]any)
	}

	// --- policy: off by default, only with encryption, only by an administrator, only with a real notice
	pol := map[string]any{"mode": "selected", "extensions": []string{"1001"}, "retention_days": 30, "max_height": 720, "fps": 5,
		"notice": "Your screen is recorded during recorded calls."}
	if code, p := e.do("PUT", base+"/screen-policy", admin, pol); code != 409 || p["code"] != "encryption_off" {
		t.Fatalf("switched on without encryption: %d %v", code, p)
	}
	e.eng.Keys, e.eng.EncryptMode = ring(t, "k1=a"), engine.EncryptOn
	if code, me := e.do("GET", base+"/screen-policy/me", agent, nil); code != 200 || me["covered"] != false {
		t.Fatalf("covered before the policy: %v", me)
	}
	if code, _ := e.do("PUT", base+"/screen-policy", sup, pol); code != 403 {
		t.Fatal("a supervisor changed the policy:", code)
	}
	if code, _ := e.do("PUT", base+"/screen-policy", admin, map[string]any{"mode": "always", "notice": " "}); code != 422 {
		t.Fatal("saved without a notice:", code)
	}
	if code, p := e.do("PUT", base+"/screen-policy", admin, pol); code != 200 {
		t.Fatalf("save: %d %v", code, p)
	}
	if _, me := e.do("GET", base+"/screen-policy/me", other, nil); me["covered"] != false {
		t.Fatalf("1002 is not on the list: %v", me)
	}

	// --- consent
	call := uuid()
	current := func(want any) {
		t.Helper()
		if code, c := e.do("GET", base+"/screen-call", agent, nil); code != 200 || c["call_id"] != want {
			t.Fatalf("current call: %d %v, want %v", code, c, want)
		}
	}
	current(nil)
	e.pbx.setParties(call, "1001")
	e.callEvent(A, "answered", map[string]any{"call_id": call, "direction": "inbound", "answered_by_extension": "1001", "extensions": []string{"1001"}})
	e.waitEvent("started", call)
	current(call)
	// Parts are timed from the past so the test does not have to wait for them.
	t0 := time.Now().Add(-time.Hour)
	if _, err := e.admin.Exec(e.ctx, "UPDATE rec_recordings SET started_at = $2 WHERE call_id = $1", call, t0); err != nil {
		t.Fatal(err)
	}
	at := func(sec float64) time.Time { return t0.Add(time.Duration(sec * float64(time.Second))) }

	if s := state(agent, call); s["record"] != false || s["reason"] != "no_consent" {
		t.Fatalf("before consent: %v", s)
	}
	if code, b := e.part(agent, A, call, uuid(), at(1), at(15), webm); code != 422 || !strings.Contains(b, "no_consent") {
		t.Fatalf("stored without consent: %d %s", code, b)
	}
	_, me := e.do("GET", base+"/screen-policy/me", agent, nil)
	answer := func(decision string) {
		t.Helper()
		if code, a := e.do("POST", base+"/screen-policy/me", agent, map[string]any{"decision": decision, "notice_hash": me["notice_hash"]}); code != 200 || a["answer"] != decision {
			t.Fatalf("answer %s: %d %v", decision, code, a)
		}
	}
	if code, _ := e.do("POST", base+"/screen-policy/me", agent, map[string]any{"decision": "accepted", "notice_hash": strings.Repeat("0", 64)}); code != 409 {
		t.Fatal("agreed to words that were not shown:", code)
	}
	answer("declined")
	if s := state(agent, call); s["reason"] != "no_consent" {
		t.Fatalf("declined: %v", s)
	}
	answer("accepted")
	if s := state(agent, call); s["record"] != true || s["now"] == nil {
		t.Fatalf("after consent: %v", s)
	}
	if s := state(other, call); s["reason"] != "no_call" {
		t.Fatalf("someone else's call: %v", s)
	}

	// --- parts: stored encrypted, once, only what fits the call
	p1 := uuid()
	for range 2 {
		if code, b := e.part(agent, A, call, p1, at(1), at(15), webm); code != 201 {
			t.Fatalf("part: %d %s", code, b)
		}
	}
	if v := e.videos(); len(v) != 1 {
		t.Fatal("files:", v)
	} else if b, _ := os.ReadFile(v[0]); bytes.Contains(b, []byte("screen screen")) || bytes.HasPrefix(b, webm[:4]) {
		t.Fatal("the picture is readable on disk")
	}
	now := time.Now()
	for name, try := range map[string]func() (int, string){
		"someone else's call":   func() (int, string) { return e.part(other, A, call, uuid(), at(1), at(15), webm) },
		"before the call":       func() (int, string) { return e.part(agent, A, call, uuid(), at(-30), at(-10), webm) },
		"from the future":       func() (int, string) { return e.part(agent, A, call, uuid(), now, now.Add(time.Minute), webm) },
		"too long":              func() (int, string) { return e.part(agent, A, call, uuid(), at(1), at(600), webm) },
		"ends before it begins": func() (int, string) { return e.part(agent, A, call, uuid(), at(9), at(8), webm) },
		"not a video": func() (int, string) {
			return e.part(agent, A, call, uuid(), at(1), at(15), []byte("<html>not a video</html>"))
		},
		"empty": func() (int, string) { return e.part(agent, A, call, uuid(), at(1), at(15), nil) },
	} {
		if code, b := try(); code < 400 || code > 422 {
			t.Fatalf("%s: %d %s", name, code, b)
		}
	}

	// --- a payment: the state says so at once, a part that touches it is refused, one already stored goes
	p2 := uuid()
	if code, b := e.part(agent, A, call, p2, at(15), at(30), webm); code != 201 {
		t.Fatal(code, b)
	}
	e.callEvent(A, "payment_pause", map[string]any{"call_id": call, "paused": true, "at": at(25).Format(time.RFC3339Nano)})
	s := waitState(call, "payment")
	if until, _ := time.Parse(time.RFC3339Nano, s["until"].(string)); !until.Equal(at(25).Truncate(time.Microsecond)) && until.Sub(at(25)).Abs() > time.Millisecond {
		t.Fatalf("until %v, want %v", until, at(25))
	}
	for end := time.Now().Add(5 * time.Second); len(parts(admin, call)) != 1; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the part that shows the payment is still stored")
		}
	}
	if v := e.videos(); len(v) != 1 || !strings.Contains(v[0], p1) {
		t.Fatal("files after the pause:", v)
	}
	if code, _ := e.part(agent, A, call, p2, at(15), at(30), webm); code != 201 { // sent again: known, and stays deleted
		t.Fatal(code)
	}
	if n := len(parts(admin, call)); n != 1 {
		t.Fatal("a removed part came back:", n)
	}
	for _, x := range [][2]float64{{20, 24.8}, {24, 26}, {26, 40}, {50, 60}} {
		if code, b := e.part(agent, A, call, uuid(), at(x[0]), at(x[1]), webm); code != 409 {
			t.Fatalf("part %v during the payment: %d %s", x, code, b)
		}
	}
	if code, b := e.part(agent, A, call, uuid(), at(15), at(24), webm); code != 201 {
		t.Fatalf("the part before the payment: %d %s", code, b)
	}
	if _, live := e.do("GET", base+"/calls/"+call+"/recording", agent, nil); live["payment"] != true {
		t.Fatalf("the desktop is not told about the payment: %v", live)
	}
	e.callEvent(A, "payment_pause", map[string]any{"call_id": call, "paused": false, "at": at(60).Format(time.RFC3339Nano)})
	waitState(call, "recording")
	// The same pause delivered twice does not hold the call again.
	e.callEvent(A, "payment_pause", map[string]any{"call_id": call, "paused": true, "at": at(25).Format(time.RFC3339Nano)})
	time.Sleep(200 * time.Millisecond)
	if s := state(agent, call); s["record"] != true {
		t.Fatalf("an old event paused the call again: %v", s)
	}
	if code, b := e.part(agent, A, call, uuid(), at(59), at(70), webm); code != 409 {
		t.Fatalf("a part that begins in the payment: %d %s", code, b)
	}
	if code, b := e.part(agent, A, call, uuid(), at(61), at(75), webm); code != 201 {
		t.Fatalf("after the payment: %d %s", code, b)
	}

	// --- the agent's own pause and resume work the same way
	if code, _ := e.do("POST", base+"/calls/"+call+"/recording", agent, map[string]any{"action": "pause"}); code != 200 {
		t.Fatal(code)
	}
	if s := state(agent, call); s["record"] != false || s["reason"] != "paused" || s["until"] == nil {
		t.Fatalf("paused by the agent: %v", s)
	}
	if code, _ := e.do("POST", base+"/calls/"+call+"/recording", agent, map[string]any{"action": "resume"}); code != 200 {
		t.Fatal(code)
	}
	if s := state(agent, call); s["record"] != true {
		t.Fatalf("resumed: %v", s)
	}
	answer("withdrawn")
	if s := state(agent, call); s["reason"] != "no_consent" {
		t.Fatalf("withdrawn: %v", s)
	}
	answer("accepted")

	// --- the call goes on with somebody else: from then on this is not the agent's screen to record
	e.pbx.setParties(call, "1002")
	left := state(agent, call)
	if left["reason"] != "left" || left["until"] == nil {
		t.Fatalf("after the transfer: %v", left)
	}
	current(nil)
	if code, b := e.part(agent, A, call, uuid(), time.Now(), time.Now().Add(1500*time.Millisecond), webm); code != 422 || !strings.Contains(b, "left") {
		t.Fatalf("a part after the transfer: %d %s", code, b)
	}
	e.pbx.setParties(call, "1001")
	e.pbx.mu.Lock()
	e.pbx.pci[call] = true // the event has not arrived, or was lost
	e.pbx.mu.Unlock()
	if s := state(agent, call); s["record"] != false || s["reason"] != "payment" {
		t.Fatalf("payment known only to the phone system: %v", s)
	}
	e.pbx.mu.Lock()
	e.pbx.pci[call] = false
	e.pbx.mu.Unlock()
	if s := state(agent, call); s["record"] != true {
		t.Fatalf("back on the call: %v", s)
	}

	// --- the call ends: the last part may still come, a later one may not
	e.callEvent(A, "ended", map[string]any{"call_id": call, "ended_at": time.Now().UTC().Format(time.RFC3339Nano)})
	waitState(call, "ended")
	if code, b := e.part(agent, A, call, uuid(), at(80), at(90), webm); code != 201 {
		t.Fatalf("last part: %d %s", code, b)
	}
	rel := e.a.domain + "/20261205/" + call + ".wav"
	e.writeWAV(rel, 1)
	e.callEvent(A, "recording_ready", map[string]any{"call_id": call, "path": rel, "duration_sec": 90, "channels": 2, "started_at": at(0.4).Format(time.RFC3339Nano)})
	rec := e.waitStatus(sup, A, call, "ready")

	// --- playback: reviewers, the agent's own, nobody else; every viewing is noted
	code, l := e.do("GET", base+"/screen-recordings/"+call, sup, nil)
	if code != 200 || len(l["parts"].([]any)) != 4 || len(l["pauses"].([]any)) != 2 {
		t.Fatalf("list: %d %v", code, l)
	}
	if start, _ := time.Parse(time.RFC3339Nano, l["audio_started_at"].(string)); start.Sub(at(0.4)).Abs() > time.Millisecond {
		t.Fatalf("audio starts at %v, want %v", start, at(0.4))
	}
	if code, b := e.watch(sup, A, call, p1); code != 200 || !bytes.Equal(b, webm) {
		t.Fatal("playback:", code)
	}
	if code, _ := e.watch(agent, A, call, p1); code != 200 {
		t.Fatal("own playback:", code)
	}
	if code, _ := e.watch(other, A, call, p1); code != 404 {
		t.Fatal("another agent watched:", code)
	}
	if code, _ := e.watch(foreign, A, call, p1); code != 403 {
		t.Fatal("another company watched:", code)
	}
	if code, _ := e.watch(e.token(e.b.id, e.user(e.b.id, "tenant_admin"), "", "tenant_admin"), e.b.id, call, p1); code != 404 {
		t.Fatal("another company found it under its own id:", code)
	}
	if _, err := e.admin.Exec(e.ctx, "UPDATE web_users SET recording_playback_allowed = false WHERE id = $1", agentID); err != nil {
		t.Fatal(err)
	}
	if code, _ := e.watch(agent, A, call, p1); code != 403 {
		t.Fatal("played without the permission:", code)
	}
	var plays, audits int
	if err := e.admin.QueryRow(e.ctx, `SELECT (SELECT count(*) FROM rec_events WHERE action = 'screen_played'),
		(SELECT count(*) FROM audit_log WHERE action = 'recording.screen_played')`).Scan(&plays, &audits); err != nil || plays != 2 || audits != 2 {
		t.Fatalf("plays noted: %d, audit lines: %d (%v)", plays, audits, err)
	}

	// --- kept and deleted with the call
	id := rec["id"].(string)
	if _, err := e.admin.Exec(e.ctx, "UPDATE rec_screen_parts SET started_at = started_at - interval '40 days', ended_at = ended_at - interval '40 days' WHERE id = $1", p1); err != nil {
		t.Fatal(err)
	}
	if code, _ := e.do("PUT", base+"/recordings/"+id+"/legal-hold", admin, map[string]any{"reason": "dispute"}); code != 200 {
		t.Fatal(code)
	}
	e.eng.RunRetention(e.ctx)
	if code, _ := e.do("DELETE", base+"/screen-recordings/"+call, admin, nil); code != 409 || len(parts(admin, call)) != 4 {
		t.Fatal("deleted under legal hold:", code)
	}
	if code, _ := e.do("DELETE", base+"/recordings/"+id+"/legal-hold", admin, nil); code != 200 {
		t.Fatal(code)
	}
	e.eng.RunRetention(e.ctx)
	if n := len(parts(admin, call)); n != 3 || len(e.videos()) != 3 {
		t.Fatalf("after retention: %d parts, %d files", n, len(e.videos()))
	}
	// A new key reaches the screens too.
	e.eng.Keys = ring(t, "k2=b", "k1=a")
	old, _ := os.ReadFile(e.videos()[0])
	if n := e.eng.EncryptPending(e.ctx, nil); n != 4 {
		t.Fatal("moved to the new key:", n)
	}
	// A standby can take over with a file that is still under the old one.
	_ = os.WriteFile(e.videos()[0], old, 0o640)
	if n, m := e.eng.CheckStored(e.ctx, true), e.eng.EncryptPending(e.ctx, nil); n != 1 || m != 1 {
		t.Fatal("a file under the old key:", n, m)
	}
	e.eng.Keys = ring(t, "k2=b")
	if code, b := e.watch(sup, A, call, parts(sup, call)[0].(map[string]any)["id"].(string)); code != 200 || !bytes.Equal(b, webm) {
		t.Fatal("after the new key:", code)
	}
	if code, _ := e.do("DELETE", base+"/recordings/"+id, admin, nil); code != 200 {
		t.Fatal(code)
	}
	if v := e.videos(); len(v) != 0 {
		t.Fatal("the screen outlived the call recording:", v)
	}
	if code, _ := e.do("GET", base+"/screen-recordings/"+call, admin, nil); code != 404 {
		t.Fatal(code)
	}
}

// A recording that begins masked during a payment is shown as running again when the payment ends.
func TestRecordingBegunDuringAPayment(t *testing.T) {
	e := setup(t)
	A := e.a.id
	sup := e.token(A, e.user(A, "supervisor"), "", "supervisor")
	call := uuid()
	e.pbx.mu.Lock()
	e.pbx.state[call] = "paused" // pbx-control answers a start with state paused
	e.pbx.mu.Unlock()
	from := time.Now().UTC()
	e.callEvent(A, "payment_pause", map[string]any{"call_id": call, "paused": true, "at": from.Format(time.RFC3339Nano)})
	e.callEvent(A, "answered", map[string]any{"call_id": call, "direction": "inbound", "answered_by_extension": "1001", "extensions": []string{"1001"}})
	e.waitStatus(sup, A, call, "paused")
	e.callEvent(A, "payment_pause", map[string]any{"call_id": call, "paused": false, "at": time.Now().UTC().Format(time.RFC3339Nano)})
	e.waitStatus(sup, A, call, "recording")
}

// A call that ends while it is paused is over for the browser too: it lets go of the call only on "ended", and would
// otherwise not record the next one. What the pause hid stays out.
func TestCallEndsWhilePaused(t *testing.T) {
	e := setup(t)
	A := e.a.id
	base := "/api/v1/tenants/" + A
	admin := e.token(A, e.user(A, "tenant_admin"), "", "tenant_admin")
	agent := e.token(A, e.user(A, "agent"), "1001", "agent")
	e.eng.Keys, e.eng.EncryptMode = ring(t, "k1=a"), engine.EncryptOn
	pol := map[string]any{"mode": "selected", "extensions": []string{"1001"}, "retention_days": 30, "max_height": 720, "fps": 5,
		"notice": "Your screen is recorded during recorded calls."}
	if code, p := e.do("PUT", base+"/screen-policy", admin, pol); code != 200 {
		t.Fatalf("policy: %d %v", code, p)
	}
	_, me := e.do("GET", base+"/screen-policy/me", agent, nil)
	if code, a := e.do("POST", base+"/screen-policy/me", agent, map[string]any{"decision": "accepted", "notice_hash": me["notice_hash"]}); code != 200 {
		t.Fatalf("consent: %d %v", code, a)
	}
	for kind, reason := range map[string]string{"payment": "payment", "agent": "paused"} {
		t.Run(kind, func(t *testing.T) {
			call := uuid()
			wait := func(reason string) map[string]any {
				t.Helper()
				var s map[string]any
				for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
					if _, s = e.do("GET", base+"/calls/"+call+"/screen", agent, nil); s["reason"] == reason {
						return s
					}
				}
				t.Fatalf("state never became %s: %v", reason, s)
				return nil
			}
			e.pbx.setParties(call, "1001")
			e.callEvent(A, "answered", map[string]any{"call_id": call, "direction": "inbound", "answered_by_extension": "1001", "extensions": []string{"1001"}})
			wait("recording")
			if kind == "payment" {
				e.callEvent(A, "payment_pause", map[string]any{"call_id": call, "paused": true, "at": time.Now().UTC().Format(time.RFC3339Nano)})
			} else if code, b := e.do("POST", base+"/calls/"+call+"/recording", agent, map[string]any{"action": "pause"}); code != 200 {
				t.Fatalf("pause: %d %v", code, b)
			}
			from := wait(reason)["until"]
			time.Sleep(700 * time.Millisecond)
			ended := time.Now().UTC()
			e.pbx.setParties(call)
			e.callEvent(A, "ended", map[string]any{"call_id": call, "ended_at": ended.Format(time.RFC3339Nano)})
			if s := wait("ended"); s["record"] != false || s["until"] != from {
				t.Fatalf("the pause began at %v: %v", from, s)
			}
			if code, b := e.part(agent, A, call, uuid(), ended.Add(-600*time.Millisecond), ended, webm); code < 400 || code >= 500 {
				t.Fatalf("a part from the pause was stored: %d %s", code, b)
			}
		})
	}
}
