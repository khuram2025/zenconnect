package report_test

import (
	"encoding/json"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/reporting/internal/fixture"
	"github.com/khuram2025/zenconnect/services/reporting/internal/ingest"
	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
)

// Conversations (ADR 0022, migration 068): one row per outside call, rebuilt from the call, queue and
// AI facts whatever order the events arrive in, plus the backfill for calls without events.
func TestConversations(t *testing.T) {
	f := fixture.SeedWith(t, 1, false)
	ctx := t.Context()
	t0 := fixture.Start.Add(10 * time.Hour)
	at := func(s int) time.Time { return t0.Add(time.Duration(s) * time.Second) }
	ev := func(typ string, when time.Time, corr string, data map[string]any) *ingest.Envelope {
		b, err := json.Marshal(data)
		if err != nil {
			t.Fatal(err)
		}
		return &ingest.Envelope{ID: typ + when.String(), Type: typ, Time: when, TenantID: f.Tenant, Correlation: corr, Data: b}
	}
	const (
		aiOnly   = "c0000000-0000-4000-8000-0000000000a1"
		aiAgent  = "c0000000-0000-4000-8000-0000000000a2"
		lost     = "c0000000-0000-4000-8000-0000000000a3"
		internal = "c0000000-0000-4000-8000-0000000000a4"
		repeat   = "c0000000-0000-4000-8000-0000000000a5"
		contact  = "d0000000-0000-4000-8000-0000000000b2"
		contact3 = "d0000000-0000-4000-8000-0000000000b3"
		agent    = "e0000000-0000-4000-8000-000000000001"
	)
	q := fixture.Sales.ID
	evs := []*ingest.Envelope{
		// 1. The AI agent answers and resolves the call. voice.ended arrives before the call events.
		ev("zc.voice.ended", at(70), aiOnly, map[string]any{"session_id": "s-1", "agent_name": "Receptionist", "language": "ar-SA",
			"started_at": at(2), "ended_at": at(70), "duration_sec": 68, "turns": 6, "outcome": "contained"}),
		ev("zc.call.started", at(0), "", map[string]any{"call_id": aiOnly, "direction": "inbound", "caller_id_number": "+15550100", "destination_number": "8100"}),
		ev("zc.call.ended", at(71), "", map[string]any{"call_id": aiOnly, "direction": "inbound", "started_at": at(0), "answered_at": at(2),
			"ended_at": at(71), "duration_sec": 71, "billsec": 69, "hangup_cause": "NORMAL_CLEARING"}),
		// 2. The AI hands over to the sales queue; an agent answers (answered and completed carry no call id).
		ev("zc.call.started", at(100), "", map[string]any{"call_id": aiAgent, "direction": "inbound", "caller_id_number": "+15550101", "destination_number": "8100"}),
		ev("zc.voice.ended", at(130), aiAgent, map[string]any{"session_id": "s-2", "agent_name": "Receptionist", "language": "en",
			"started_at": at(101), "ended_at": at(130), "outcome": "handoff", "handoff_reason": "caller_request", "handoff_queue": "sales"}),
		ev("zc.queue.contact.enqueued", at(130), "", map[string]any{"contact_id": contact, "queue_id": q, "call_id": aiAgent, "language": "en"}),
		ev("zc.queue.contact.answered", at(142), "", map[string]any{"contact_id": contact, "queue_id": q, "agent_id": agent, "extension": "1001",
			"wait_seconds": 12, "within_sla": true}),
		ev("zc.queue.contact.completed", at(262), "", map[string]any{"contact_id": contact, "queue_id": q, "talk_seconds": 120}),
		ev("zc.call.ended", at(263), "", map[string]any{"call_id": aiAgent, "direction": "inbound", "started_at": at(100), "answered_at": at(101),
			"ended_at": at(263), "duration_sec": 163, "billsec": 162, "hangup_cause": "NORMAL_CLEARING"}),
		// 3. The caller gives up in the queue.
		ev("zc.call.started", at(300), "", map[string]any{"call_id": lost, "direction": "inbound", "caller_id_number": "+15550102", "destination_number": "8000"}),
		ev("zc.queue.contact.enqueued", at(301), "", map[string]any{"contact_id": contact3, "queue_id": q, "call_id": lost}),
		ev("zc.queue.contact.abandoned", at(341), "", map[string]any{"contact_id": contact3, "queue_id": q, "wait_seconds": 40}),
		ev("zc.call.ended", at(341), "", map[string]any{"call_id": lost, "direction": "inbound", "started_at": at(300), "answered_at": at(301),
			"ended_at": at(341), "duration_sec": 41, "billsec": 40, "hangup_cause": "NORMAL_CLEARING"}),
		// 4. The first caller calls again the next day (number written differently); 1002 answers directly.
		ev("zc.call.answered", at(86405), "", map[string]any{"call_id": repeat, "direction": "inbound", "answered_by_extension": "1002"}),
		ev("zc.call.ended", at(86465), "", map[string]any{"call_id": repeat, "direction": "inbound", "caller_id_number": "0015550100",
			"destination_number": "1002", "started_at": at(86400), "answered_at": at(86405), "ended_at": at(86465), "duration_sec": 65,
			"billsec": 60, "extensions": []string{"1002"}, "answered_by_extension": "1002", "hangup_cause": "NORMAL_CLEARING"}),
		// 5. An internal call is not a conversation.
		ev("zc.call.ended", at(400), "", map[string]any{"call_id": internal, "direction": "internal", "started_at": at(390), "answered_at": at(391),
			"ended_at": at(400), "duration_sec": 10, "billsec": 9, "extensions": []string{"1001", "1002"}, "answered_by_extension": "1002"}),
	}
	apply := func() {
		for _, e := range evs {
			if err := f.St.InTenant(ctx, f.Tenant, func(tx pgx.Tx) error { return ingest.Apply(ctx, tx, e) }); err != nil {
				t.Fatalf("%s: %v", e.Type, err)
			}
		}
	}
	apply()
	apply() // redelivery changes nothing

	type conv struct {
		handled, resolved, outcome, lang string
		wait, talk, ai                   *float64
		segs                             string
		csat                             *int16
		fcr                              *bool
	}
	get := func(call string) (conv, bool) {
		var c conv
		var lang *string
		err := f.DB.Admin.QueryRow(ctx, `SELECT handled_by, resolved_by, coalesce(outcome, ''), language, wait_seconds, talk_seconds, ai_seconds,
		    coalesce((SELECT string_agg(kind || ':' || coalesce(outcome, ''), ',' ORDER BY seq) FROM rpt_conversation_segments s
		      WHERE s.tenant_id = v.tenant_id AND s.conversation_id = v.conversation_id), '')
		    , csat, first_contact_resolution FROM rpt_conversations v WHERE tenant_id = $1 AND call_id = $2`, f.Tenant, call).
			Scan(&c.handled, &c.resolved, &c.outcome, &lang, &c.wait, &c.talk, &c.ai, &c.segs, &c.csat, &c.fcr)
		if err == pgx.ErrNoRows {
			return c, false
		}
		if err != nil {
			t.Fatal(err)
		}
		if lang != nil {
			c.lang = *lang
		}
		return c, true
	}
	num := func(p *float64) float64 {
		if p == nil {
			return -1
		}
		return *p
	}
	if c, ok := get(aiOnly); !ok || c.handled != "ai" || c.resolved != "ai" || c.outcome != "resolved" || c.lang != "ar" ||
		num(c.ai) != 68 || c.segs != "ai:contained" {
		t.Fatalf("AI-only conversation: %+v ok=%v", c, ok)
	}
	if c, ok := get(aiAgent); !ok || c.handled != "ai_then_agent" || c.resolved != "agent" || c.outcome != "resolved" || c.lang != "en" ||
		num(c.wait) != 12 || num(c.talk) != 120 || c.segs != "ai:handoff,queue:answered,agent:completed" {
		t.Fatalf("AI then agent conversation: %+v ok=%v", c, ok)
	}
	if c, ok := get(lost); !ok || c.handled != "none" || c.resolved != "none" || c.outcome != "abandoned" || num(c.wait) != 40 {
		t.Fatalf("abandoned conversation: %+v ok=%v", c, ok)
	}
	if c, ok := get(internal); ok {
		t.Fatalf("internal call became a conversation: %+v", c)
	}
	// First-contact resolution: the AI resolved the first call, but the same customer called again the next day.
	fcr := func(call string) string {
		c, ok := get(call)
		if !ok || c.fcr == nil {
			return "null"
		}
		if *c.fcr {
			return "yes"
		}
		return "no"
	}
	if got := fcr(aiOnly) + "," + fcr(repeat) + "," + fcr(aiAgent) + "," + fcr(lost); got != "no,yes,yes,no" {
		t.Fatalf("first-contact resolution (ai-only, repeat, ai-then-agent, abandoned) = %s", got)
	}
	// Customers (P1-02): both calls from +1 555 0100 (written two ways) belong to one customer, created for the
	// first handled call; the caller who gave up in the queue gets no profile.
	cust := func(call string) string {
		var c *string
		if err := f.DB.Admin.QueryRow(ctx, `SELECT customer_id::text FROM rpt_conversations WHERE tenant_id = $1 AND call_id = $2`,
			f.Tenant, call).Scan(&c); err != nil || c == nil {
			return ""
		}
		return *c
	}
	if a, b := cust(aiOnly), cust(repeat); a == "" || a != b || cust(lost) != "" || cust(aiAgent) == "" || cust(aiAgent) == a {
		t.Fatalf("customers: ai-only %q repeat %q lost %q ai-then-agent %q", a, b, cust(lost), cust(aiAgent))
	}
	var ident string
	if err := f.DB.Admin.QueryRow(ctx, `SELECT value FROM chn_customer_identities WHERE tenant_id = $1 AND customer_id = $2::uuid`,
		f.Tenant, cust(aiOnly)).Scan(&ident); err != nil || ident != "+15550100" {
		t.Fatalf("phone identity %q, %v", ident, err)
	}

	// CSAT: a survey that finishes after the call reaches its conversation straight away.
	f.DB.Exec(t, `INSERT INTO csat_responses (tenant_id, flow_id, campaign_slug, call_id, status, end_reason, answers, started_at, ended_at)
	    VALUES ($1, gen_random_uuid(), 'post-call-csat', $2, 'completed', 'finished', '[{"tag":"rating","value":"4"},{"tag":"solved","value":"1"}]', $3, $4)`,
		f.Tenant, aiAgent, at(270), at(290))
	if c, _ := get(aiAgent); c.csat == nil || *c.csat != 4 {
		t.Fatalf("CSAT after the survey: %v", c.csat)
	}
	// ... and a rebuild keeps it.
	apply()
	if c, _ := get(aiAgent); c.csat == nil || *c.csat != 4 {
		t.Fatalf("CSAT after a rebuild: %v", c.csat)
	}

	// The conversation id of a UUID call is the call id.
	var id string
	if err := f.DB.Admin.QueryRow(ctx, `SELECT conversation_id::text FROM rpt_conversations WHERE call_id = $1`, aiOnly).Scan(&id); err != nil || id != aiOnly {
		t.Fatalf("conversation id %q, %v", id, err)
	}

	// Backfill: an outbound call written straight to rpt_calls (no events), answered by an extension.
	f.DB.Exec(t, `INSERT INTO rpt_calls (tenant_id, call_id, direction, caller_id_number, destination_number, extensions,
	    answered_by_extension, started_at, answered_at, ended_at, duration_sec, billsec, hangup_cause)
	    VALUES ($1, 'legacy-call-1', 'outbound', '1002', '+15550199', '{1002}', '1002', $2, $3, $4, 70, 60, 'NORMAL_CLEARING')`,
		f.Tenant, at(500), at(510), at(570))
	b := &ingest.ConversationBuilder{DB: f.St, Log: slog.New(slog.NewTextHandler(io.Discard, nil)), Batch: 10}
	n, err := b.RunOnce(ctx)
	if err != nil || n != 1 {
		t.Fatalf("backfill built %d, %v", n, err)
	}
	if c, ok := get("legacy-call-1"); !ok || c.handled != "agent" || c.resolved != "agent" || c.outcome != "resolved" || num(c.talk) != 60 {
		t.Fatalf("backfilled conversation: %+v ok=%v", c, ok)
	}
	if n, err := b.RunOnce(ctx); err != nil || n != 0 {
		t.Fatalf("second backfill built %d, %v", n, err)
	}
	// Rows built with older rules are rebuilt.
	f.DB.Exec(t, `UPDATE rpt_conversations SET model_version = 1, first_contact_resolution = NULL WHERE call_id = $1`, aiOnly)
	if n, err := b.RunOnce(ctx); err != nil || n != 1 || fcr(aiOnly) != "no" {
		t.Fatalf("rebuild of an old row built %d (fcr %s), %v", n, fcr(aiOnly), err)
	}

	// The report catalog reads them as zen_report_reader.
	per := semantic.Period{From: "2026-11-02", To: "2026-11-02"}
	r := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: []string{"conversations", "resolved_by_ai", "resolved_by_agent",
		"ai_resolution_rate_pct", "conversation_resolution_rate_pct", "csat_avg", "conversations_rated", "fcr_rate_pct"}, Dimensions: []string{"handled_by"}})
	// 2026-11-02 holds the AI-only, AI-then-agent, abandoned and backfilled calls (the repeat call is the next day).
	if val(t, r.Totals, "conversations") != 4 || val(t, r.Totals, "resolved_by_ai") != 1 || val(t, r.Totals, "resolved_by_agent") != 2 ||
		val(t, r.Totals, "ai_resolution_rate_pct") != 25 || val(t, r.Totals, "conversation_resolution_rate_pct") != 75 || len(r.Rows) != 4 ||
		val(t, r.Totals, "csat_avg") != 4 || val(t, r.Totals, "conversations_rated") != 1 || val(t, r.Totals, "fcr_rate_pct") != 50 {
		t.Fatalf("conversation report: totals %v rows %v", r.Totals, r.Rows)
	}

	// The other tenant sees none of it (RLS), and report readers cannot see the customer link.
	var other int
	if err := f.St.InTenant(ctx, f.Other, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT count(*) FROM rpt_conversations`).Scan(&other)
	}); err != nil || other != 0 {
		t.Fatalf("other tenant sees %d conversations, %v", other, err)
	}
}
