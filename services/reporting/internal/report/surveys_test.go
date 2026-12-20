package report_test

import (
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/fixture"
	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
)

// Satisfaction surveys (build plan P1-03, migration 078): chat, messaging and AI-call answers from
// chn_surveys plus the post-call IVR survey scores on rpt_conversations, by agent, AI agent, queue and channel.
func TestSurveyReport(t *testing.T) {
	f := fixture.SeedWith(t, 1, false)
	t0 := fixture.Start.Add(10 * time.Hour)
	alice, bilal, chen := fixture.Agents[0].ID, fixture.Agents[1].ID, fixture.Agents[2].ID
	sales, support := fixture.Sales.ID, fixture.Support.ID
	const (
		aiCall  = "c0000000-0000-4000-8000-0000000000f1"
		ivrCall = "c0000000-0000-4000-8000-0000000000f2"
		convAI  = "b0000000-0000-4000-8000-0000000000f1"
		convIVR = "b0000000-0000-4000-8000-0000000000f2"
	)
	f.DB.Exec(t, `INSERT INTO ai_agents (tenant_id, agent_id, name) VALUES ($1, 'receptionist', 'Receptionist')`, f.Tenant)
	add := func(tid, channel, conv, handled string, agent, queue, ai any, status string, score any) {
		answered := any(nil)
		if score != nil {
			answered = t0.Add(time.Minute)
		}
		f.DB.Exec(t, `INSERT INTO chn_surveys (tenant_id, channel, conversation_id, handled_by, agent_id, queue_id, ai_agent_id,
		    language, status, score, sent_at, answered_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 'en', $8, $9, $10, $11)`,
			tid, channel, conv, handled, agent, queue, ai, status, score, t0, answered)
	}
	add(f.Tenant, "chat", "chat-1", "agent", alice, sales, nil, "answered", 5)
	add(f.Tenant, "whatsapp", "wa-1", "agent", bilal, support, nil, "answered", 2)
	add(f.Tenant, "chat", "chat-2", "agent", alice, sales, nil, "sent", nil)
	add(f.Tenant, "chat", "chat-3", "agent", bilal, sales, nil, "declined", nil)
	add(f.Tenant, "voice", aiCall, "ai_agent", nil, nil, "receptionist", "answered", 4)
	add(f.Other, "chat", "chat-1", "agent", nil, nil, nil, "answered", 1)

	// Two calls with an IVR survey score: the AI agent's call (its own answer wins) and an AI-then-agent call.
	conv := func(id, call, handled string, csat int) {
		f.DB.Exec(t, `INSERT INTO rpt_conversations (tenant_id, conversation_id, call_id, channel, direction, started_at, ended_at,
		    handled_by, csat) VALUES ($1, $2, $3, 'voice', 'inbound', $4, $5, $6, $7)`, f.Tenant, id, call, t0, t0.Add(3*time.Minute), handled, csat)
	}
	conv(convAI, aiCall, "ai", 3)
	conv(convIVR, ivrCall, "ai_then_agent", 1)
	seg := func(kind, src string, seq int, handler string) {
		f.DB.Exec(t, `INSERT INTO rpt_conversation_segments (tenant_id, conversation_id, kind, source_id, seq, handler, started_at)
		    VALUES ($1, $2, $3, $4, $5, $6, $7)`, f.Tenant, convIVR, kind, src, seq, handler, t0)
	}
	seg("ai", "ai:s-9", 1, "Receptionist")
	seg("queue", "queue:9", 2, sales)
	seg("agent", "agent:9", 3, chen)

	per := semantic.Period{From: "2026-11-02", To: "2026-11-02"}
	all := []string{"surveys_sent", "surveys_answered", "survey_response_rate_pct", "survey_csat_avg", "survey_satisfied_pct", "surveys_declined"}
	r := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: all, Dimensions: []string{"channel"}})
	tot := r.Totals
	if val(t, tot, "surveys_sent") != 5 || val(t, tot, "surveys_answered") != 4 || val(t, tot, "survey_response_rate_pct") != 60 ||
		val(t, tot, "survey_csat_avg") != 3 || val(t, tot, "survey_satisfied_pct") != 50 || val(t, tot, "surveys_declined") != 1 {
		t.Fatalf("survey totals %v", tot)
	}
	byKey := func(r *semantic.Result, dim string) map[string]float64 {
		out := map[string]float64{}
		for _, row := range r.Rows {
			k, _ := row[dim].(string)
			if v, ok := row["survey_csat_avg"].(*float64); ok && v != nil {
				out[k] = *v
			}
		}
		return out
	}
	if m := byKey(r, "channel"); m["chat"] != 5 || m["whatsapp"] != 2 || m["voice"] != 2.5 {
		t.Fatalf("by channel %v", r.Rows)
	}
	avg := []string{"survey_csat_avg"}
	ra := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: avg, Dimensions: []string{"agent"}})
	if m := byKey(ra, "agent"); m["Alice"] != 5 || m["Bilal"] != 2 || m["Chen"] != 1 || m[""] != 4 {
		t.Fatalf("by agent %v", ra.Rows)
	}
	rq := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: avg, Dimensions: []string{"queue"}})
	if m := byKey(rq, "queue"); m["Sales"] != 3 || m["Support"] != 2 {
		t.Fatalf("by queue %v", rq.Rows)
	}
	rai := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: avg, Dimensions: []string{"ai_agent"}})
	if m := byKey(rai, "ai_agent"); m["Receptionist"] != 2.5 {
		t.Fatalf("by AI agent %v", rai.Rows)
	}
	rh := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: avg, Dimensions: []string{"handled_by"}})
	if m := byKey(rh, "handled_by"); m["agent"] != 3.5 || m["ai"] != 4 || m["ai_then_agent"] != 1 {
		t.Fatalf("by handled by %v", rh.Rows)
	}
	// Filters take an agent's name and a queue's name.
	rf := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: []string{"surveys_answered"},
		Filters: []semantic.Filter{{Dimension: "agent", Values: []string{"alice"}}, {Dimension: "queue", Values: []string{"sales"}}}})
	if val(t, rf.Totals, "surveys_answered") != 1 {
		t.Fatalf("filtered %v", rf.Totals)
	}

	// The conversation report takes the AI agent's answer for its call, the IVR score for the other.
	rc := f.Run(t, f.Tenant, semantic.Spec{Period: per, Metrics: []string{"csat_avg", "conversations_rated"}})
	if val(t, rc.Totals, "csat_avg") != 2.5 || val(t, rc.Totals, "conversations_rated") != 2 {
		t.Fatalf("conversation CSAT %v", rc.Totals)
	}

	// The other company sees only its own answer.
	ro := f.Run(t, f.Other, semantic.Spec{Period: per, Metrics: []string{"surveys_answered", "survey_csat_avg"}})
	if val(t, ro.Totals, "surveys_answered") != 1 || val(t, ro.Totals, "survey_csat_avg") != 1 {
		t.Fatalf("other company %v", ro.Totals)
	}
}
