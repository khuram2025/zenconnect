package itest

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/nats-io/nats.go"

	"github.com/khuram2025/zenconnect/services/acd/internal/natsio"
)

// TestRestartWithConnectedCall restarts the ACD while an agent is on a call:
// the agent stays on it, and when the call is over without an event, two checks
// with pbx-control (pbx.cmd.calls_alive) close it. Synthetic tenant only.
func TestRestartWithConnectedCall(t *testing.T) {
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, need(t, "ACD_IT_ADMIN_URL"))
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	need(t, "ACD_IT_APP_URL")
	need(t, "ACD_IT_NATS_URL")
	sfx := make([]byte, 4)
	_, _ = rand.Read(sfx)
	tn := seedTenant(t, ctx, admin, "restart-"+hex.EncodeToString(sfx))
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	e := start(t, ctx, priv)
	defer func() { e.stop() }()
	A := "/api/v1/tenants/" + tn.id
	tok := e.token(tn.id, "user-admin", "tenant_admin")
	agent := e.call("POST", A+"/agents", tok, map[string]any{"extension": "1001"}, 201)["id"].(string)
	e.call("POST", A+"/queues", tok, map[string]any{
		"name": "sales", "number": "8000", "wrap_up_seconds": 0, "members": []string{agent},
	}, 201)
	e.call("PUT", A+"/agents/"+agent+"/state", tok, map[string]any{"state": "available"}, 200)

	// Fake pbx-control on its own connection, which outlives the ACD. It answers
	// calls_alive with the reply set by the test.
	nc, err := nats.Connect(need(t, "ACD_IT_NATS_URL"))
	if err != nil {
		t.Fatal(err)
	}
	defer nc.Close()
	bridges := make(chan natsio.Envelope, 10)
	if _, err := nc.Subscribe("zc."+tn.id+".call.cmd.bridge", func(m *nats.Msg) {
		var env natsio.Envelope
		_ = json.Unmarshal(m.Data, &env)
		_ = m.Respond([]byte(`{"ok":true}`))
		bridges <- env
	}); err != nil {
		t.Fatal(err)
	}
	callID := "6c0c1e0e-1b8a-4b4a-9b8b-" + hex.EncodeToString(sfx) + "0004"
	asked := make(chan natsio.Envelope, 10)
	replies := make(chan string, 10)
	if _, err := nc.Subscribe("zc."+tn.id+".pbx.cmd.calls_alive", func(m *nats.Msg) {
		var env natsio.Envelope
		_ = json.Unmarshal(m.Data, &env)
		asked <- env
		_ = m.Respond([]byte(<-replies))
	}); err != nil {
		t.Fatal(err)
	}
	if err := nc.Flush(); err != nil {
		t.Fatal(err)
	}

	msg, err := nc.Request("zc."+tn.id+".queue.cmd.enqueue", envelope(tn.id, "queue.cmd.enqueue", map[string]any{
		"call_id": callID, "queue_number": "8000", "caller_number": "+15550100",
	}), 2*time.Second)
	if err != nil || !strings.Contains(string(msg.Data), `"ok":true`) {
		t.Fatalf("enqueue: %s %v", msgData(msg), err)
	}
	var bd struct {
		ContactID string `json:"contact_id"`
		Attempt   int    `json:"attempt"`
	}
	select {
	case b := <-bridges:
		_ = json.Unmarshal(b.Data, &bd)
	case <-time.After(3 * time.Second):
		t.Fatal("no bridge command")
	}
	if err := nc.Publish("zc."+tn.id+".call.bridged", envelope(tn.id, "call.bridged", map[string]any{
		"call_id": callID, "contact_id": bd.ContactID, "attempt": bd.Attempt, "extension": "1001"})); err != nil {
		t.Fatal(err)
	}
	state := func() any {
		a, _ := e.mgr.Existing(tn.id).Agent(agent)
		return string(a.State)
	}
	eventually(t, "agent on call", func() bool { return state() == "on_call" })

	e.stop()
	// The call is old enough to be checked.
	if _, err := admin.Exec(ctx, `UPDATE acd_contacts SET enqueued_at = enqueued_at - interval '1 minute',
	  queue_entered_at = queue_entered_at - interval '1 minute', answered_at = answered_at - interval '1 minute' WHERE id = $1`,
		bd.ContactID); err != nil {
		t.Fatal(err)
	}
	e = start(t, ctx, priv)
	if state() != "on_call" {
		t.Fatalf("agent after restart = %v, want on_call", state())
	}
	for i, step := range []struct{ reply, want string }{
		{`{"ok":true,"alive":["` + callID + `"]}`, "on_call"},
		{`{"ok":true,"alive":[]}`, "on_call"},
		{`{"ok":false,"code":"internal"}`, "on_call"}, // unknown: start counting again
		{`{"ok":true,"alive":[]}`, "on_call"},
		{`{"ok":true,"alive":[]}`, "available"},
	} {
		replies <- step.reply
		e.mgr.CheckCalls(ctx)
		env := <-asked
		if env.Type != "zc.pbx.cmd.calls_alive" || env.TenantID != tn.id || string(env.Data) != `{"call_ids":["`+callID+`"]}` {
			t.Fatalf("request %d = %+v %s", i, env, env.Data)
		}
		if state() != step.want {
			t.Fatalf("after reply %d (%s) agent = %v, want %s", i, step.reply, state(), step.want)
		}
	}
	if err := e.writer.Flush(ctx); err != nil {
		t.Fatal(err)
	}
	var status, outcome string
	if err := admin.QueryRow(ctx, `SELECT status, coalesce(outcome, '') FROM acd_contacts WHERE id = $1`, bd.ContactID).
		Scan(&status, &outcome); err != nil || status != "ended" || outcome != "completed" {
		t.Fatalf("contact row: %v %s %s", err, status, outcome)
	}
}
