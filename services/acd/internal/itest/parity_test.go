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

// TestQueueParity covers ADR 0005 section 12 against real PostgreSQL (046)
// and NATS: a queue set up like one moved over from 3CX (ring-all in member
// order, ring 30 s, wrap-up 2 s, max wait 300 s to an extension, no service
// level, intro and comfort prompts, recording opt-out on key 3), one winner
// among the ringing agents, and the recordings list pbx-provisioner reads.
// Synthetic tenant, extensions and calls only.
func TestQueueParity(t *testing.T) {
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
	tn := seedTenant(t, ctx, admin, "parity-"+hex.EncodeToString(sfx))
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	e := start(t, ctx, priv)
	defer e.stop()
	A := "/api/v1/tenants/" + tn.id
	tok := e.token(tn.id, "user-admin", "tenant_admin")

	ids := map[string]string{} // extension -> agent id
	for _, ext := range []string{"1001", "1002", "1003"} {
		ids[ext] = e.call("POST", A+"/agents", tok, map[string]any{"extension": ext}, 201)["id"].(string)
	}
	order := []string{ids["1003"], ids["1001"], ids["1002"]}

	// --- validation --------------------------------------------------------
	for _, bad := range []map[string]any{
		{"strategy": "random"}, {"sla_seconds": -1}, {"recording": "sometimes"}, {"opt_out_digit": "33"},
		{"intro_prompt": "Has Spaces"}, {"prompt_language": "english"}, {"comfort_interval_seconds": 4000},
		{"announce_interval_seconds": 5}, {"announce_languages": "fr"}, {"comfort_prompts": []string{"Bad Name"}},
	} {
		body := map[string]any{"name": "bad", "number": "8090"}
		for k, v := range bad {
			body[k] = v
		}
		e.call("POST", A+"/queues", tok, body, 422)
	}

	// --- a queue as moved over from 3CX ------------------------------------
	q := e.call("POST", A+"/queues", tok, map[string]any{
		"name": "support", "display_name": "Support", "number": "8000", "strategy": "ring_all",
		"ring_timeout_seconds": 30, "wrap_up_seconds": 2, "max_wait_seconds": 300, "sla_seconds": 0,
		"overflow": map[string]any{"type": "extension", "value": "1005"}, "no_answer_away": false,
		"intro_prompt": "support-intro", "comfort_prompt": "support-comfort", "comfort_interval_seconds": 45,
		"prompt_language": "en", "recording": "opt_out", "opt_out_digit": "3", "members": order,
	}, 201)
	qid := q["id"].(string)
	if q["strategy"] != "ring_all" || q["sla_seconds"] != float64(0) || q["recording"] != "opt_out" || q["opt_out_digit"] != "3" ||
		q["intro_prompt"] != "support-intro" || q["comfort_interval_seconds"] != float64(45) {
		t.Fatalf("queue = %v", q)
	}
	if got := q["members"].([]any); len(got) != 3 || got[0] != order[0] || got[1] != order[1] || got[2] != order[2] {
		t.Fatalf("members = %v, want the order sent %v", got, order)
	}
	// Reordering keeps the new order; clearing a prompt sets it to null.
	order = []string{ids["1002"], ids["1003"], ids["1001"]}
	p := e.call("PATCH", A+"/queues/"+qid, tok, map[string]any{"members": order, "comfort_prompt": ""}, 200)
	if got := p["members"].([]any); got[0] != order[0] || got[2] != order[2] || p["comfort_prompt"] != nil {
		t.Fatalf("patched = %v", p)
	}
	e.call("PATCH", A+"/queues/"+qid, tok, map[string]any{"comfort_prompt": "support-comfort"}, 200)
	// Announcements and further comfort recordings (section 15).
	p = e.call("PATCH", A+"/queues/"+qid, tok, map[string]any{"announce_position": true, "announce_wait": true,
		"announce_hold_message": true, "announce_interval_seconds": 90, "announce_languages": "both",
		"comfort_prompts": []string{"support-offers"}, "callback_prompt": "support-callback"}, 200)
	if p["announce_position"] != true || p["announce_wait"] != true || p["announce_hold_message"] != true ||
		p["announce_interval_seconds"] != float64(90) || p["announce_languages"] != "both" || p["comfort_prompts"].([]any)[0] != "support-offers" {
		t.Fatalf("announcements = %v", p)
	}
	// Round robin and hunt are accepted too; back to ring_all.
	e.call("PATCH", A+"/queues/"+qid, tok, map[string]any{"strategy": "round_robin"}, 200)
	e.call("PATCH", A+"/queues/"+qid, tok, map[string]any{"strategy": "hunt"}, 200)
	e.call("PATCH", A+"/queues/"+qid, tok, map[string]any{"strategy": "ring_all"}, 200)

	// --- the recordings pbx-provisioner writes for queues ------------------
	wav := make([]byte, 64)
	for _, name := range []string{"support-intro", "support-comfort", "support-offers", "support-callback", "unused"} {
		if _, err := admin.Exec(ctx, `INSERT INTO ivr_prompts (tenant_id, name, language, audio, sample_rate, duration_ms, sha256, created_by, updated_by)
		  VALUES ($1, $2, 'en', $3, 8000, 4, repeat('a', 64), 'it', 'it')`, tn.id, name, wav); err != nil {
			t.Fatal(err)
		}
	}
	tx, err := admin.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `SET LOCAL ROLE zen_pbx_provisioner`); err != nil {
		t.Fatal(err)
	}
	rows, err := tx.Query(ctx, `SELECT name, language FROM acd_queue_prompts() WHERE tenant_id = $1 ORDER BY name`, tn.id)
	if err != nil {
		t.Fatal(err)
	}
	var prompts []string
	for rows.Next() {
		var n, l string
		_ = rows.Scan(&n, &l)
		prompts = append(prompts, l+"/"+n)
	}
	rows.Close()
	_ = tx.Rollback(ctx)
	if strings.Join(prompts, ",") != "en/support-callback,en/support-comfort,en/support-intro,en/support-offers" {
		t.Fatalf("acd_queue_prompts() = %v", prompts)
	}

	// --- live: ring-all with one winner ------------------------------------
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
	cmds := make(chan natsio.Envelope, 10)
	pbx, _ := e.nc.Subscribe("zc."+tn.id+".call.cmd.*", func(m *nats.Msg) {
		var env natsio.Envelope
		_ = json.Unmarshal(m.Data, &env)
		_ = m.Respond([]byte(`{"ok":true}`))
		cmds <- env
	})
	defer pbx.Unsubscribe()
	sup := e.token(tn.id, "sup", "supervisor")
	for _, ext := range []string{"1001", "1002", "1003"} {
		e.call("PUT", A+"/agents/"+ids[ext]+"/state", sup, map[string]any{"state": "available"}, 200)
	}

	callID := "7d0c1e0e-1b8a-4b4a-9b8b-" + hex.EncodeToString(sfx) + "0001"
	msg, err := e.nc.Request("zc."+tn.id+".queue.cmd.enqueue", envelope(tn.id, "queue.cmd.enqueue", map[string]any{
		"call_id": callID, "queue_number": "8000", "caller_number": "+15550100", "language": "ar",
	}), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	var er struct {
		OK        bool   `json:"ok"`
		ContactID string `json:"contact_id"`
		Media     struct {
			IntroPrompt            string   `json:"intro_prompt"`
			ComfortPrompt          string   `json:"comfort_prompt"`
			ComfortIntervalSeconds int      `json:"comfort_interval_seconds"`
			Languages              []string `json:"languages"`
			Recording              string   `json:"recording"`
			OptOutDigit            string   `json:"opt_out_digit"`
		} `json:"media"`
	}
	_ = json.Unmarshal(msg.Data, &er)
	m := er.Media
	if !er.OK || m.IntroPrompt != "support-intro" || m.ComfortPrompt != "support-comfort" || m.ComfortIntervalSeconds != 45 ||
		m.Recording != "opt_out" || m.OptOutDigit != "3" || strings.Join(m.Languages, ",") != "ar,en" {
		t.Fatalf("enqueue reply = %s", msg.Data)
	}
	var bridge natsio.Envelope
	select {
	case bridge = <-cmds:
	case <-time.After(3 * time.Second):
		t.Fatal("no bridge command")
	}
	var bd struct {
		ContactID          string `json:"contact_id"`
		Attempt            int    `json:"attempt"`
		RingTimeoutSeconds int    `json:"ring_timeout_seconds"`
		Targets            []struct {
			Type, Value string
			Attempt     int
		} `json:"targets"`
	}
	_ = json.Unmarshal(bridge.Data, &bd)
	if bridge.Type != "zc.call.cmd.bridge" || bd.RingTimeoutSeconds != 30 || len(bd.Targets) != 3 || bd.Attempt != 1 ||
		bd.Targets[0].Value != "1002" || bd.Targets[1].Value != "1003" || bd.Targets[2].Value != "1001" || bd.Targets[2].Attempt != 3 {
		t.Fatalf("bridge = %s", bridge.Data)
	}
	pub := func(ev string, data map[string]any) {
		if err := e.nc.Publish("zc."+tn.id+".call."+ev, envelope(tn.id, "call."+ev, data)); err != nil {
			t.Fatal(err)
		}
	}
	// 1001's leg (attempt 3) rejects, 1003 (attempt 2) answers.
	pub("bridge_failed", map[string]any{"call_id": callID, "contact_id": bd.ContactID, "queue_id": qid, "attempt": 3, "extension": "1001", "cause": "rejected"})
	pub("bridged", map[string]any{"call_id": callID, "contact_id": bd.ContactID, "queue_id": qid, "attempt": 2, "extension": "1003", "agent_leg_id": "leg", "ring_seconds": 3})
	states := func() map[string]string {
		out := map[string]string{}
		for _, a := range e.call("GET", A+"/wallboard", tok, nil, 200)["agents"].([]any) {
			am := a.(map[string]any)
			out[am["extension"].(string)] = am["state"].(string)
		}
		return out
	}
	eventually(t, "one winner, the others free", func() bool {
		s := states()
		return s["1003"] == "on_call" && s["1001"] == "available" && s["1002"] == "available"
	})
	eventually(t, "answered and loser events", func() bool {
		return len(col.find("zc.queue.contact.answered")) == 1 && len(col.find("zc.queue.contact.offer_failed")) == 2
	})
	var ans struct {
		AgentID   string `json:"agent_id"`
		WithinSLA *bool  `json:"within_sla"`
	}
	_ = json.Unmarshal(col.find("zc.queue.contact.answered")[0].Data, &ans)
	if ans.AgentID != ids["1003"] || ans.WithinSLA != nil {
		t.Fatalf("answered = %s", col.find("zc.queue.contact.answered")[0].Data)
	}
	causes := map[string]bool{}
	for _, f := range col.find("zc.queue.contact.offer_failed") {
		var d struct{ Cause string }
		_ = json.Unmarshal(f.Data, &d)
		causes[d.Cause] = true
	}
	if !causes["rejected"] || !causes["answered_elsewhere"] {
		t.Fatalf("offer_failed causes = %v", causes)
	}
	pub("ended", map[string]any{"call_id": callID, "contact_id": bd.ContactID, "queue_id": qid, "hangup_cause": "NORMAL_CLEARING"})
	eventually(t, "2 s wrap-up then available", func() bool { return states()["1003"] == "wrap_up" })
	eventually(t, "wrap-up over", func() bool { return states()["1003"] == "available" })

	// The stored contact has no service-level verdict.
	_ = e.writer.Flush(ctx)
	var within *bool
	var outcome string
	eventually(t, "contact row", func() bool {
		err := admin.QueryRow(ctx, `SELECT within_sla, outcome FROM acd_contacts WHERE call_id = $1`, callID).Scan(&within, &outcome)
		return err == nil && outcome == "completed"
	})
	if within != nil {
		t.Fatalf("within_sla = %v, want NULL", *within)
	}
	var sl any = "x"
	for _, qq := range e.call("GET", A+"/wallboard", tok, nil, 200)["queues"].([]any) {
		if qm := qq.(map[string]any); qm["queue_id"] == qid {
			sl = qm["service_level_pct"]
		}
	}
	if sl != nil {
		t.Fatalf("service_level_pct = %v, want null with sla_seconds 0", sl)
	}
}
