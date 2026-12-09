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

// TestQueueFollowups covers ADR 0005 section 13 against real PostgreSQL (052)
// and NATS: supervisor extensions and notification settings over REST, the
// columns pbx-provisioner reads, a caller who presses the callback key, the
// call back through an agent and the e-mail command for supervisors.
// Synthetic tenant, extensions, numbers and addresses only (example.test).
func TestQueueFollowups(t *testing.T) {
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
	tn := seedTenant(t, ctx, admin, "followups-"+hex.EncodeToString(sfx))
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	e := start(t, ctx, priv)
	defer e.stop()
	A := "/api/v1/tenants/" + tn.id
	tok := e.token(tn.id, "user-admin", "tenant_admin")
	agent := e.call("POST", A+"/agents", tok, map[string]any{"extension": "1001"}, 201)["id"].(string)

	// --- validation --------------------------------------------------------
	for _, bad := range []map[string]any{
		{"supervisor_extensions": []string{"12a"}}, {"notify_emails": []string{"not an address"}},
		{"notify_emails": []string{"x@y"}}, {"notify_callbacks": "sometimes"}, {"notify_voicemail": "attach_keep"},
		{"callback_digit": "22"}, {"callback_max_attempts": 0}, {"callback_retry_seconds": 10},
		{"chat_assignment": "random"}, {"callback_prompt": "Bad Name"},
		{"callback_enabled": true, "recording": "opt_out", "opt_out_digit": "2", "callback_digit": "2"},
	} {
		body := map[string]any{"name": "bad", "number": "8090"}
		for k, v := range bad {
			body[k] = v
		}
		e.call("POST", A+"/queues", tok, body, 422)
	}

	q := e.call("POST", A+"/queues", tok, map[string]any{
		"name": "support", "number": "8000", "channels": []string{"voice", "chat"}, "ring_timeout_seconds": 20,
		"wrap_up_seconds": 2, "sla_seconds": 30, "members": []string{agent},
		"supervisor_extensions": []string{"1005", "1006", "1005"}, "notify_emails": []string{" Lead@Example.Test "},
		"notify_lost_calls": true, "notify_sla_breach": true, "notify_callbacks": "all", "notify_voicemail": "attach_delete",
		"callback_enabled": true, "callback_digit": "2", "callback_prompt": "we-call-back", "callback_max_attempts": 2,
		"callback_retry_seconds": 60, "chat_assignment": "first_responder",
	}, 201)
	qid := q["id"].(string)
	sups := q["supervisor_extensions"].([]any)
	if len(sups) != 2 || sups[0] != "1005" || q["notify_emails"].([]any)[0] != "lead@example.test" ||
		q["notify_voicemail"] != "attach_delete" || q["callback_prompt"] != "we-call-back" ||
		q["chat_assignment"] != "first_responder" || q["notify_supervisors"] != true {
		t.Fatalf("queue = %v", q)
	}
	p := e.call("PATCH", A+"/queues/"+qid, tok, map[string]any{"callback_prompt": "", "notify_callbacks": "failed"}, 200)
	if p["callback_prompt"] != nil || p["notify_callbacks"] != "failed" || p["callback_enabled"] != true {
		t.Fatalf("patched = %v", p)
	}
	e.call("PATCH", A+"/queues/"+qid, tok, map[string]any{"callback_prompt": "we-call-back", "notify_callbacks": "all"}, 200)

	// pbx-provisioner reads the voicemail notification columns (052 grant).
	tx, err := admin.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `SET LOCAL ROLE zen_pbx_provisioner`); err != nil {
		t.Fatal(err)
	}
	var vm string
	var emails, supExt []string
	if err := tx.QueryRow(ctx, `SELECT notify_voicemail, notify_emails, supervisor_extensions FROM acd_queues
	  WHERE tenant_id = $1 AND id = $2`, tn.id, qid).Scan(&vm, &emails, &supExt); err != nil {
		t.Fatalf("provisioner read: %v", err)
	}
	_ = tx.Rollback(ctx)
	if vm != "attach_delete" || len(emails) != 1 || len(supExt) != 2 {
		t.Fatalf("provisioner sees %s %v %v", vm, emails, supExt)
	}

	// --- live: a callback -----------------------------------------------------
	col := &collector{}
	sub, _ := e.nc.Subscribe("zc."+tn.id+".>", func(m *nats.Msg) {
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
	defer sub.Unsubscribe()
	cmds := make(chan natsio.Envelope, 20)
	pbx, _ := e.nc.Subscribe("zc."+tn.id+".call.cmd.*", func(m *nats.Msg) {
		var env natsio.Envelope
		_ = json.Unmarshal(m.Data, &env)
		_ = m.Respond([]byte(`{"ok":true}`))
		cmds <- env
	})
	defer pbx.Unsubscribe()
	next := func(typ string) natsio.Envelope {
		t.Helper()
		deadline := time.After(10 * time.Second)
		for {
			select {
			case c := <-cmds:
				if c.Type == typ {
					return c
				}
			case <-deadline:
				t.Fatalf("no %s command", typ)
			}
		}
	}

	callID := "7d0c1e0e-1b8a-4b4a-9b8b-" + hex.EncodeToString(sfx) + "0002"
	msg, err := e.nc.Request("zc."+tn.id+".queue.cmd.enqueue", envelope(tn.id, "queue.cmd.enqueue", map[string]any{
		"call_id": callID, "queue_number": "8000", "caller_number": "+15550100",
	}), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	var er struct {
		OK        bool   `json:"ok"`
		ContactID string `json:"contact_id"`
		Media     struct {
			CallbackDigit  string `json:"callback_digit"`
			CallbackPrompt string `json:"callback_prompt"`
		} `json:"media"`
	}
	_ = json.Unmarshal(msg.Data, &er)
	if !er.OK || er.Media.CallbackDigit != "2" || er.Media.CallbackPrompt != "we-call-back" {
		t.Fatalf("enqueue reply = %s", msg.Data)
	}
	msg, err = e.nc.Request("zc."+tn.id+".queue.cmd.callback", envelope(tn.id, "queue.cmd.callback", map[string]any{
		"call_id": callID,
	}), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(msg.Data), `"ok":true`) || !strings.Contains(string(msg.Data), er.ContactID) {
		t.Fatalf("callback reply = %s", msg.Data)
	}
	pub := func(ev string, data map[string]any) {
		if err := e.nc.Publish("zc."+tn.id+".call."+ev, envelope(tn.id, "call."+ev, data)); err != nil {
			t.Fatal(err)
		}
	}
	// The caller hangs up after the confirmation: not an abandoned call.
	pub("ended", map[string]any{"call_id": callID, "contact_id": er.ContactID, "queue_id": qid, "hangup_cause": "NORMAL_CLEARING"})
	sup := e.token(tn.id, "sup", "supervisor")
	e.call("PUT", A+"/agents/"+agent+"/state", sup, map[string]any{"state": "available"}, 200)
	cb := next("zc.call.cmd.callback")
	var cd struct {
		ContactID string `json:"contact_id"`
		Attempt   int    `json:"attempt"`
		Number    string `json:"number"`
		Target    struct{ Value string }
	}
	_ = json.Unmarshal(cb.Data, &cd)
	if cd.ContactID != er.ContactID || cd.Number != "+15550100" || cd.Target.Value != "1001" {
		t.Fatalf("callback command = %s", cb.Data)
	}
	if len(col.find("zc.queue.contact.abandoned")) != 0 {
		t.Fatal("callback counted as abandoned")
	}
	cbCall := "8e1d2f1f-2c9b-4c5b-8c9c-" + hex.EncodeToString(sfx) + "0003"
	res := func(outcome string) {
		pub("callback_result", map[string]any{"call_id": cbCall, "contact_id": er.ContactID, "queue_id": qid,
			"attempt": cd.Attempt, "outcome": outcome})
	}
	res("agent_answered")
	res("customer_answered")
	note := next("zc.call.cmd.queue_notify")
	var nd struct {
		Notification struct {
			Kind                 string   `json:"kind"`
			CallerNumber         string   `json:"caller_number"`
			Emails               []string `json:"emails"`
			SupervisorExtensions []string `json:"supervisor_extensions"`
		} `json:"notification"`
	}
	_ = json.Unmarshal(note.Data, &nd)
	if nd.Notification.Kind != "callback_completed" || nd.Notification.CallerNumber != "+15550100" ||
		len(nd.Notification.Emails) != 1 || len(nd.Notification.SupervisorExtensions) != 2 {
		t.Fatalf("queue_notify = %s", note.Data)
	}
	eventually(t, "callback completed event", func() bool { return len(col.find("zc.queue.callback.completed")) == 1 })
	eventually(t, "console notification", func() bool { return len(col.find("zc.queue.notification")) == 1 })
	if n := col.find("zc.queue.notification"); strings.Contains(string(n[0].Data), "+15550100") {
		t.Fatalf("console notification must carry no number: %v", n)
	}
	pub("ended", map[string]any{"call_id": cbCall, "hangup_cause": "NORMAL_CLEARING"})
	eventually(t, "completed", func() bool { return len(col.find("zc.queue.contact.completed")) == 1 })
	_ = e.writer.Flush(ctx)
	var callback bool
	var cbID, outcome string
	var reqAt *time.Time
	eventually(t, "contact row", func() bool {
		err := admin.QueryRow(ctx, `SELECT callback, callback_requested_at, coalesce(callback_call_id, ''), coalesce(outcome, '')
		  FROM acd_contacts WHERE id = $1`, er.ContactID).Scan(&callback, &reqAt, &cbID, &outcome)
		return err == nil && outcome == "completed"
	})
	if !callback || reqAt == nil || cbID != cbCall {
		t.Fatalf("row: callback=%v requested=%v call=%s", callback, reqAt, cbID)
	}
}
