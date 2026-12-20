package store

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
	"github.com/khuram2025/zenconnect/services/dialer/internal/sim"
)

// An AI agent campaign on Postgres (migrations 090/091): the campaign saves without a queue, the AI results,
// best-time groups and CRM states are stored, contact hours fill up per number and stay inside the tenant,
// the CRM queue drains once, and the campaigns page's figures add up.
func TestAICampaignOnPostgres(t *testing.T) {
	s, a := open(t)
	ctx := context.Background()
	ta, tb := tenant(t, a), tenant(t, a)
	c := &campaign.Campaign{Name: "ai_renewals", Mode: "ai_agent", AIAgentID: "renewals", CallerIDNumber: "+441130000000",
		DefaultCountry: "GB", AbandonPrompt: "abandon_gb", ResultsToCRM: true, Source: "Sandbox CRM"}
	c.AI.MaxConcurrent = 8
	c.AI.Opening = map[string]string{"en": "Hello, this is Northwind calling about your renewal."}
	c.AMD.Enabled = true
	c.BestTime = campaign.BestTimeSettings{Enabled: true, HoldoutPct: 20}
	c.ApplyDefaults()
	if err := c.Validate(); err != nil {
		t.Fatal(err)
	}
	if err := s.CreateCampaign(ctx, ta, c); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetCampaign(ctx, ta, c.ID)
	if err != nil || got.AIAgentID != "renewals" || got.QueueID != "" || got.AI.MaxConcurrent != 8 || !got.ResultsToCRM ||
		got.Source != "Sandbox CRM" || !got.BestTime.Enabled || got.AI.Opening["en"] == "" {
		t.Fatalf("read back %+v %v", got, err)
	}
	// The database refuses an AI campaign without its agent.
	if _, err := a.Exec(ctx, `UPDATE dialer_campaigns SET ai_agent_id = NULL WHERE id = $1`, c.ID); err == nil {
		t.Fatal("ai_agent campaign without ai_agent_id accepted")
	}

	var recs []NewRecord
	for i := 0; i < 400; i++ {
		recs = append(recs, NewRecord{Phone: fmt.Sprintf("+4477%08d", i), Consent: map[string]bool{"ai_voice": true},
			ExternalRef: fmt.Sprintf("CUST-%d", i), Fields: map[string]any{"name": fmt.Sprintf("Customer %d", i)}})
	}
	start := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	if _, _, err := s.ImportRecords(ctx, ta, c.ID, "renewals december", "csv", recs, 0, start.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	// Some numbers answered at 15:00 before: they wait for that hour (unless in the holdout).
	for i := 0; i < 40; i++ {
		for d := 0; d < 2; d++ {
			if err := s.RecordDialHour(ctx, ta, fmt.Sprintf("+4477%08d", i), time.Date(2026, 12, 1+d, 15, 10, 0, 0, time.UTC), true); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := s.SetCampaignStatus(ctx, ta, c.ID, "running", ""); err != nil {
		t.Fatal(err)
	}
	e := &campaign.Engine{TID: ta, Store: s}
	p := sim.DefaultParams()
	p.Agents, p.AMDDelay, p.AISessions, p.AIStartDelay, p.AIMeanTalk = 2, 1200*time.Millisecond, 8, 400*time.Millisecond, 60*time.Second
	w := sim.New(p, e, "", start)
	if err := e.Load(ctx); err != nil {
		t.Fatal(err)
	}
	w.Run(7*time.Hour, c.ID)
	if w.AIStarted == 0 {
		t.Fatal("no AI calls")
	}

	var dialed, aiRows, contained, bestRows, controlRows, pending int
	if err := a.QueryRow(ctx, `SELECT count(*) FILTER (WHERE dialed_at IS NOT NULL),
	    count(*) FILTER (WHERE ai_session_id IS NOT NULL AND ai_agent_id = 'renewals' AND ai_started_at IS NOT NULL),
	    count(*) FILTER (WHERE ai_outcome = 'contained' AND ai_summary IS NOT NULL),
	    count(*) FILTER (WHERE best_time_group = 'best_time' AND best_hour = 15),
	    count(*) FILTER (WHERE best_time_group = 'control'),
	    count(*) FILTER (WHERE crm_status = 'pending')
	  FROM dialer_attempts WHERE campaign_id = $1`, c.ID).Scan(&dialed, &aiRows, &contained, &bestRows, &controlRows, &pending); err != nil {
		t.Fatal(err)
	}
	t.Logf("dials %d (sim %d), AI rows %d (sim %d), contained %d, best-time rows %d, control %d, CRM pending %d",
		dialed, w.Dials, aiRows, w.AIStarted, contained, bestRows, controlRows, pending)
	if dialed != w.Dials || aiRows != w.AIStarted || contained == 0 || bestRows == 0 || controlRows == 0 || pending != dialed {
		t.Fatal("stored attempts do not match the simulation")
	}
	var hour15 int
	if err := a.QueryRow(ctx, `SELECT count(*) FROM dialer_attempts WHERE campaign_id = $1 AND best_time_group = 'best_time'
	    AND extract(hour FROM dialed_at AT TIME ZONE 'UTC') <> 15`, c.ID).Scan(&hour15); err != nil || hour15 != 0 {
		t.Fatalf("%d best-time dials outside their hour (%v)", hour15, err)
	}

	// A provisional result (pbx-control's call.ai_ended) never replaces the voice agent's own report, and fills an
	// empty one; the voice agent's report then replaces it.
	var withAI, emptyAI string
	if err := a.QueryRow(ctx, `SELECT id FROM dialer_attempts WHERE campaign_id = $1 AND ai_outcome = 'contained' LIMIT 1`, c.ID).Scan(&withAI); err != nil {
		t.Fatal(err)
	}
	if err := a.QueryRow(ctx, `UPDATE dialer_attempts SET ai_outcome = NULL, ai_flow_outcome = NULL WHERE id = (SELECT id FROM dialer_attempts
	    WHERE campaign_id = $1 AND ai_outcome IS NOT NULL AND id <> $2 LIMIT 1) RETURNING id`, c.ID, withAI).Scan(&emptyAI); err != nil {
		t.Fatal(err)
	}
	prov := campaign.AIResult{Outcome: "handoff", FlowOutcome: "handoff", HandoffReason: "runtime_lost", Provisional: true}
	if err := s.SaveAIResult(ctx, ta, withAI, prov); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveAIResult(ctx, ta, emptyAI, prov); err != nil {
		t.Fatal(err)
	}
	outcomeOf := func(id string) (o string) {
		if err := a.QueryRow(ctx, `SELECT coalesce(ai_outcome, '') FROM dialer_attempts WHERE id = $1`, id).Scan(&o); err != nil {
			t.Fatal(err)
		}
		return o
	}
	if outcomeOf(withAI) != "contained" || outcomeOf(emptyAI) != "handoff" {
		t.Fatalf("provisional AI result: %q %q", outcomeOf(withAI), outcomeOf(emptyAI))
	}
	if err := s.SaveAIResult(ctx, ta, emptyAI, campaign.AIResult{Outcome: "contained", FlowOutcome: "resolved"}); err != nil || outcomeOf(emptyAI) != "contained" {
		t.Fatalf("voice.ended after a provisional result: %v %q", err, outcomeOf(emptyAI))
	}

	// Contact hours: per number, every dial; tenant B sees nothing.
	h, err := s.ContactHours(ctx, ta, "+447700000001")
	if err != nil || h[15].Dials < 3 {
		t.Fatalf("contact hours %v %v", h[15], err)
	}
	hb, _ := s.ContactHours(ctx, tb, "+447700000001")
	if hb[15].Dials != 0 {
		t.Fatal("contact hours leak across tenants")
	}

	// The CRM queue: zen_app finds the due tenant through the definer function and drains each attempt once.
	later := w.Now.Add(time.Hour)
	tids, err := s.CRMDueTenants(ctx, later)
	if err != nil || !hasStr(tids, ta) || hasStr(tids, tb) {
		t.Fatalf("due tenants %v %v", tids, err)
	}
	written := 0
	for {
		items, err := s.DueCRM(ctx, ta, later, 50)
		if err != nil {
			t.Fatal(err)
		}
		if len(items) == 0 {
			break
		}
		for _, it := range items {
			if it.CampaignName != "ai_renewals" || it.ExternalRef == "" || it.CustomerName == "" || it.Attempt.CampaignID != c.ID {
				t.Fatalf("item %+v", it)
			}
			if err := s.MarkCRM(ctx, ta, it.Attempt.ID, "written", "ACT-"+it.Attempt.ID[:8], "run", "", nil); err != nil {
				t.Fatal(err)
			}
			written++
		}
	}
	if written != pending {
		t.Fatalf("written %d of %d", written, pending)
	}
	if items, _ := s.DueCRM(ctx, tb, later, 50); len(items) != 0 {
		t.Fatal("tenant B sees tenant A's CRM queue")
	}

	// The campaigns page.
	figs, err := s.OverviewFigures(ctx, ta, time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC), time.UTC, map[string][]string{c.ID: {"success"}})
	if err != nil {
		t.Fatal(err)
	}
	f := figs[c.ID]
	if f == nil || f.Records != 400 || f.Dials != dialed || f.Today.Dials != dialed || f.Today.AIConnected != aiRows ||
		f.Today.AIContained == 0 || f.LastListName != "renewals december" || f.LastSource != "csv" {
		t.Fatalf("figures %+v", f)
	}
	sum := 0
	for _, hr := range f.Hourly {
		sum += hr.Dials
	}
	if sum != dialed {
		t.Fatalf("hourly dials %d, want %d", sum, dialed)
	}
	groups, err := s.BestTimeReport(ctx, ta, c.ID, start.Add(-time.Hour))
	if err != nil || len(groups) < 3 {
		t.Fatalf("best time report %+v %v", groups, err)
	}
	t.Logf("best time report %+v", groups)

	// The reporting role sees the AI columns but never the summary or CRM reference.
	if _, err := a.Exec(ctx, `SET ROLE zen_report_reader`); err != nil {
		t.Fatal(err)
	}
	defer func() { _, _ = a.Exec(ctx, `RESET ROLE`) }()
	if _, err := a.Exec(ctx, `SELECT ai_outcome, best_time_group, crm_status FROM dialer_attempts LIMIT 1`); err != nil {
		t.Fatalf("report reader: %v", err)
	}
	if _, err := a.Exec(ctx, `SELECT ai_summary FROM dialer_attempts LIMIT 1`); err == nil {
		t.Fatal("report reader can read ai_summary")
	}
	if _, err := a.Exec(ctx, `SELECT 1 FROM dialer_contact_hours LIMIT 1`); err == nil {
		t.Fatal("report reader can read contact hours")
	}
}

func hasStr(l []string, s string) bool {
	for _, x := range l {
		if x == s {
			return true
		}
	}
	return false
}
