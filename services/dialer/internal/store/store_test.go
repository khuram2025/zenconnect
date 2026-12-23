package store

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
	"github.com/khuram2025/zenconnect/services/dialer/internal/compliance"
	"github.com/khuram2025/zenconnect/services/dialer/internal/sim"
)

// The database tests need DIALER_TEST_ADMIN_URL (superuser, to seed tenants)
// and DIALER_TEST_APP_URL (zen_app, as the service runs). ci.sh sets both.
func open(t *testing.T) (*Store, *pgx.Conn) {
	t.Helper()
	admin, app := os.Getenv("DIALER_TEST_ADMIN_URL"), os.Getenv("DIALER_TEST_APP_URL")
	if admin == "" || app == "" {
		t.Skip("DIALER_TEST_ADMIN_URL / DIALER_TEST_APP_URL not set: database tests skipped")
	}
	ctx := context.Background()
	a, err := pgx.Connect(ctx, admin)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Close(ctx) })
	s, err := Open(ctx, app, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s, a
}

var seq int

func tenant(t *testing.T, a *pgx.Conn) string {
	t.Helper()
	seq++
	slug := fmt.Sprintf("dt%d%d", time.Now().UnixNano()%1e9, seq)
	var id string
	if err := a.QueryRow(context.Background(), `INSERT INTO tenants (slug, name, sip_domain) VALUES ($1, $1, $1 || '.test') RETURNING id::text`, slug).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func newCampaign(name, mode string) *campaign.Campaign {
	c := &campaign.Campaign{Name: name, Mode: mode, QueueID: "00000000-0000-4000-8000-0000000000a1", QueueNumber: "8050",
		CallerIDNumber: "+441130000000", DefaultCountry: "GB", AbandonPrompt: "abandon_gb"}
	c.ApplyDefaults()
	return c
}

var t0 = time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)

func TestCampaignsRecordsAndTenantIsolation(t *testing.T) {
	s, a := open(t)
	ctx := context.Background()
	ta, tb := tenant(t, a), tenant(t, a)
	c := newCampaign("spring_sale", "predictive")
	c.Restrictions.MaxAttemptsPerDay = 2
	c.Dispositions = append(c.Dispositions, campaign.Disposition{Code: "promise_to_pay", Label: "Promise to pay", Final: true, Success: true})
	if err := s.CreateCampaign(ctx, ta, c); err != nil {
		t.Fatal(err)
	}
	if c.ID == "" || c.Status != "draft" || c.Restrictions.MaxAttemptsPerDay != 2 || len(c.Dispositions) != 9 {
		t.Fatalf("created %+v", c)
	}
	if err := s.CreateCampaign(ctx, ta, newCampaign("spring_sale", "preview")); !errors.Is(err, ErrConflict) {
		t.Fatalf("duplicate name: %v", err)
	}
	// Tenant B cannot see or change tenant A's campaign.
	if _, err := s.GetCampaign(ctx, tb, c.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant read: %v", err)
	}
	if err := s.SetCampaignStatus(ctx, tb, c.ID, "running", ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant write: %v", err)
	}
	if _, _, err := s.ImportRecords(ctx, tb, c.ID, "x", "api", []NewRecord{{Phone: "+447700900001"}}, 0, t0); err == nil {
		t.Fatal("cross-tenant import must fail")
	}
	recs := []NewRecord{
		{Phone: "+447700900001", Priority: 1, Fields: map[string]any{"name": "Ann"}, ExternalRef: "crm-1"},
		{Phone: "+447700900002", Consent: map[string]bool{"ai_voice": true}},
		{Phone: "+447700900003", Timezone: "Europe/London"},
		{Phone: "+447700900001"}, // duplicate
	}
	l, dupes, err := s.ImportRecords(ctx, ta, c.ID, "first batch", "csv", recs, 2, t0)
	if err != nil {
		t.Fatal(err)
	}
	if l.Added != 3 || dupes != 1 || l.Rejected != 3 {
		t.Fatalf("list %+v dupes %d", l, dupes)
	}
	counts, _ := s.RecordCounts(ctx, ta, c.ID, t0)
	if counts["due"] != 3 {
		t.Fatalf("counts %v", counts)
	}
	got, err := s.ClaimRecords(ctx, ta, c.ID, t0, 2, "")
	if err != nil || len(got) != 2 {
		t.Fatalf("claim %v %v", got, err)
	}
	if got[0].Phone != "+447700900001" || got[0].Fields["name"] != "Ann" || got[0].Status != campaign.RecDialing {
		t.Fatalf("priority first: %+v", got[0])
	}
	if more, _ := s.ClaimRecords(ctx, ta, c.ID, t0, 5, ""); len(more) != 1 {
		t.Fatalf("one left, got %d", len(more))
	}
	if none, _ := s.ClaimRecords(ctx, tb, c.ID, t0, 5, ""); len(none) != 0 {
		t.Fatal("tenant B claimed A's records")
	}
	// Save and reread a record.
	r := got[1]
	r.Status, r.Attempts, r.OutcomeCounts, r.NextAttemptAt = campaign.RecPending, 1, map[string]int{"busy": 1}, t0.Add(time.Hour)
	cb := t0.Add(24 * time.Hour)
	r.CallbackAt, r.CallbackExtension = &cb, "1001"
	if err := s.SaveRecord(ctx, ta, &r); err != nil {
		t.Fatal(err)
	}
	back, _ := s.GetRecord(ctx, ta, r.ID)
	if back.OutcomeCounts["busy"] != 1 || back.CallbackExtension != "1001" || !back.NextAttemptAt.Equal(t0.Add(time.Hour)) {
		t.Fatalf("record %+v", back)
	}
	// Personal callbacks are only claimed by their agent in preview.
	if x, _ := s.ClaimRecords(ctx, ta, c.ID, t0.Add(2*time.Hour), 5, "1002"); len(x) != 0 {
		t.Fatal("another agent claimed a personal callback")
	}
	if x, _ := s.ClaimRecords(ctx, ta, c.ID, t0.Add(2*time.Hour), 5, "1001"); len(x) != 1 {
		t.Fatal("the agent must get their callback")
	}
	list, next, err := s.ListRecords(ctx, ta, c.ID, "", "", 2, "")
	if err != nil || len(list) != 2 || next == "" {
		t.Fatalf("page 1 %d %q %v", len(list), next, err)
	}
	list2, next2, _ := s.ListRecords(ctx, ta, c.ID, "", "", 2, next)
	if len(list2) != 1 || next2 != "" {
		t.Fatalf("page 2 %d %q", len(list2), next2)
	}
	if err := s.CancelRecord(ctx, ta, c.ID, got[0].ID); !errors.Is(err, ErrConflict) {
		t.Fatalf("cancel while dialing: %v", err)
	}
	if n, _ := s.RequeueDialing(ctx, ta, c.ID, t0); n != 3 {
		t.Fatalf("requeue %d", n)
	}
	if err := s.CancelRecord(ctx, ta, c.ID, got[0].ID); err != nil {
		t.Fatal(err)
	}
	// Running campaigns, active tenants, and one running campaign per queue.
	if err := s.SetCampaignStatus(ctx, ta, c.ID, "running", ""); err != nil {
		t.Fatal(err)
	}
	c2 := newCampaign("other", "progressive")
	if err := s.CreateCampaign(ctx, ta, c2); err != nil {
		t.Fatal(err)
	}
	if err := s.SetCampaignStatus(ctx, ta, c2.ID, "running", ""); !errors.Is(err, ErrConflict) {
		t.Fatalf("two running campaigns on one queue: %v", err)
	}
	run, _ := s.RunningCampaigns(ctx, ta)
	if len(run) != 1 || run[0].ID != c.ID {
		t.Fatalf("running %v", run)
	}
	tids, err := s.ActiveTenants(ctx)
	if err != nil || !contains(tids, ta) || contains(tids, tb) {
		t.Fatalf("active tenants %v %v", tids, err)
	}
	if err := s.DeleteCampaign(ctx, ta, c.ID); !errors.Is(err, ErrConflict) {
		t.Fatalf("delete running: %v", err)
	}
	cs, _, _ := s.ListCampaigns(ctx, ta, nil, "", 10, "")
	if len(cs) != 2 {
		t.Fatalf("list %d", len(cs))
	}
}

func contains(l []string, s string) bool {
	for _, x := range l {
		if x == s {
			return true
		}
	}
	return false
}

func TestAttemptsHistoryDNCAndPacks(t *testing.T) {
	s, a := open(t)
	ctx := context.Background()
	ta := tenant(t, a)
	c := newCampaign("collections", "progressive")
	if err := s.CreateCampaign(ctx, ta, c); err != nil {
		t.Fatal(err)
	}
	_, _, _ = s.ImportRecords(ctx, ta, c.ID, "l", "api", []NewRecord{{Phone: "+447700900009"}}, 0, t0)
	rec, _ := s.ClaimRecords(ctx, ta, c.ID, t0, 1, "")
	d1, ans, con, end := t0, t0.Add(10*time.Second), t0.Add(13*time.Second), t0.Add(70*time.Second)
	wait, talk := int64(3000), 57
	at := &campaign.Attempt{ID: campaign.NewID(), CampaignID: c.ID, RecordID: rec[0].ID, Mode: "progressive", CallID: campaign.NewID(),
		Phone: rec[0].Phone, AttemptNo: 1, CreatedAt: t0, DialedAt: &d1, PackID: "builtin:GB", PackStatus: "draft"}
	if err := s.SaveAttempt(ctx, ta, at); err != nil {
		t.Fatal(err)
	}
	if open, _ := s.OpenAttempts(ctx, ta, c.ID); len(open) != 1 {
		t.Fatal("open attempt")
	}
	at.AnsweredAt, at.ConnectedAt, at.EndedAt, at.WaitToConnectMS, at.TalkSeconds = &ans, &con, &end, &wait, &talk
	at.Outcome, at.Abandoned, at.AgentExtension, at.AMDResult = campaign.OutConnected, true, "1001", "human"
	if err := s.SaveAttempt(ctx, ta, at); err != nil {
		t.Fatal(err)
	}
	back, err := s.GetAttempt(ctx, ta, at.ID)
	if err != nil || back.Outcome != "connected" || !back.Abandoned || *back.TalkSeconds != 57 || *back.WaitToConnectMS != 3000 {
		t.Fatalf("attempt %+v %v", back, err)
	}
	// A later save without the disposition keeps it.
	dn := t0.Add(2 * time.Minute)
	at.Disposition, at.DispositionedAt, at.DispositionedBy = "success", &dn, "u1"
	_ = s.SaveAttempt(ctx, ta, at)
	at.Disposition, at.DispositionedAt, at.DispositionedBy = "", nil, ""
	_ = s.SaveAttempt(ctx, ta, at)
	if back, _ = s.GetAttempt(ctx, ta, at.ID); back.Disposition != "success" {
		t.Fatal("disposition lost on a later save")
	}
	h, _ := s.NumberHistory(ctx, ta, "+447700900009", t0.Add(time.Hour))
	if len(h.Attempts) != 1 || !h.LastAbandon.Equal(t0) {
		t.Fatalf("history %+v", h)
	}
	live, _ := s.LiveAnswers(ctx, ta, c.ID, t0.Add(-time.Hour))
	if len(live) != 1 || !live[0].Abandoned {
		t.Fatalf("live %+v", live)
	}
	list, _, _ := s.ListAttempts(ctx, ta, c.ID, "", 10, "")
	if len(list) != 1 {
		t.Fatal("list attempts")
	}
	// DNC with expiry and lists.
	exp := t0.Add(24 * time.Hour)
	n, err := s.AddDNCBatch(ctx, ta, []campaign.DNCEntry{
		{List: "internal", Phone: "+447700900009", Source: "agent", AddedBy: "u1"},
		{List: "tps", Phone: "+447700900010", Source: "import", ExpiresAt: &exp},
	})
	if err != nil || n != 2 {
		t.Fatalf("dnc add %d %v", n, err)
	}
	if n, _ := s.AddDNCBatch(ctx, ta, []campaign.DNCEntry{{List: "internal", Phone: "+447700900009", Source: "api"}}); n != 0 {
		t.Fatalf("re-adding is not new: %d", n)
	}
	if hit, _ := s.IsDNC(ctx, ta, "+447700900010", []string{"internal"}, t0); hit {
		t.Fatal("tps not checked unless named")
	}
	if hit, _ := s.IsDNC(ctx, ta, "+447700900010", []string{"internal", "tps"}, t0); !hit {
		t.Fatal("tps hit")
	}
	if hit, _ := s.IsDNC(ctx, ta, "+447700900010", []string{"tps"}, t0.Add(48*time.Hour)); hit {
		t.Fatal("expired entry")
	}
	other := tenant(t, a)
	if hit, _ := s.IsDNC(ctx, other, "+447700900009", []string{"internal"}, t0); hit {
		t.Fatal("DNC leaked across tenants")
	}
	if err := s.DeleteDNC(ctx, ta, "tps", "+447700900010"); err != nil {
		t.Fatal(err)
	}
	// Packs: tenant override beats built-in.
	p, _ := s.PackFor(ctx, ta, "GB", "GB")
	if p.ID != "builtin:GB" {
		t.Fatalf("builtin %s", p.ID)
	}
	gb, _ := compliance.Builtin("GB")
	gb.CallingHours["sun"] = nil
	gb.Status, gb.ReviewedBy = "reviewed", "counsel@example.com"
	tp, err := s.PutPack(ctx, ta, &gb, "builtin:GB")
	if err != nil || tp.Status != "reviewed" || tp.BasedOn != "builtin:GB" {
		t.Fatalf("put pack %+v %v", tp, err)
	}
	p, _ = s.PackFor(ctx, ta, "GB", "GB")
	if p.Status != "reviewed" || len(p.CallingHours["sun"]) != 0 {
		t.Fatalf("own pack %+v", p)
	}
	if p, _ := s.PackFor(ctx, other, "GB", "GB"); p.Status != "draft" {
		t.Fatal("pack leaked across tenants")
	}
	if p, _ := s.PackFor(ctx, ta, "FR", "GB"); p.Country != "*" {
		t.Fatalf("no FR pack: default expected, got %s", p.Country)
	}
}

// The engine and pacer against the real store: a simulated hour.
func TestSimulatedHourOnPostgres(t *testing.T) {
	s, a := open(t)
	ctx := context.Background()
	ta := tenant(t, a)
	c := newCampaign("sim_hour", "predictive")
	if err := s.CreateCampaign(ctx, ta, c); err != nil {
		t.Fatal(err)
	}
	var recs []NewRecord
	for i := 0; i < 3000; i++ {
		recs = append(recs, NewRecord{Phone: fmt.Sprintf("+4477%08d", i)})
	}
	start := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	if _, _, err := s.ImportRecords(ctx, ta, c.ID, "sim", "api", recs, 0, start.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := s.SetCampaignStatus(ctx, ta, c.ID, "running", ""); err != nil {
		t.Fatal(err)
	}
	e := &campaign.Engine{TID: ta, Store: s}
	p := sim.DefaultParams()
	p.Agents = 20
	w := sim.New(p, e, c.QueueID, start)
	if err := e.Load(ctx); err != nil {
		t.Fatal(err)
	}
	w.Run(time.Hour, c.ID)
	st, _ := e.Stats(c.ID)
	var dialed, outcomes int
	if err := a.QueryRow(ctx, `SELECT count(*) FILTER (WHERE dialed_at IS NOT NULL), count(*) FILTER (WHERE outcome IS NOT NULL)
	  FROM dialer_attempts WHERE campaign_id=$1`, c.ID).Scan(&dialed, &outcomes); err != nil {
		t.Fatal(err)
	}
	t.Logf("dials %d, saved attempts %d with outcome %d, live %d, abandoned %d (%.2f%%)", w.Dials, dialed, outcomes,
		st.Abandon.LiveAnswers, st.Abandon.Abandoned, st.Abandon.RatePct)
	if dialed != w.Dials || dialed == 0 {
		t.Fatalf("every dial must be saved: %d vs %d", dialed, w.Dials)
	}
	if st.Abandon.RatePct > 3 {
		t.Fatalf("abandon rate %.2f%%", st.Abandon.RatePct)
	}
	// A restarted engine rebuilds the compliance window from the database.
	e2 := &campaign.Engine{TID: ta, Store: s, Now: func() time.Time { return w.Now }}
	if err := e2.Load(ctx); err != nil {
		t.Fatal(err)
	}
	st2, _ := e2.Stats(c.ID)
	if st2.Abandon.LiveAnswers == 0 || st2.Abandon.Abandoned != st.Abandon.Abandoned {
		t.Fatalf("window after restart %+v vs %+v", st2.Abandon, st.Abandon)
	}
}

// The trunk campaign calls leave through, with its limits: the enabled default one that allows outgoing calls.
func TestOutboundTrunk(t *testing.T) {
	s, a := open(t)
	ctx := context.Background()
	ta, tb := tenant(t, a), tenant(t, a)
	if tr, err := s.OutboundTrunk(ctx, ta); err != nil || tr != nil {
		t.Fatalf("no trunk: %+v %v", tr, err)
	}
	var id string
	if err := a.QueryRow(ctx, `INSERT INTO sip_trunks (tenant_id, name, host, username, caller_id_mode, is_default_outbound, max_channels)
	  VALUES ($1, 'main', 'sip.carrier.example', 'u', 'passthrough', true, 30) RETURNING id::text`, ta).Scan(&id); err != nil {
		t.Fatal(err)
	}
	tr, err := s.OutboundTrunk(ctx, ta)
	if err != nil || tr == nil || *tr != (campaign.Trunk{ID: id, MaxChannels: 30}) {
		t.Fatalf("trunk %+v %v", tr, err)
	}
	if tr, _ := s.OutboundTrunk(ctx, tb); tr != nil {
		t.Fatalf("another tenant's trunk: %+v", tr)
	}
	if _, err := a.Exec(ctx, `UPDATE sip_trunks SET allow_outbound = false WHERE id = $1`, id); err != nil {
		t.Fatal(err)
	}
	if tr, _ := s.OutboundTrunk(ctx, ta); tr != nil {
		t.Fatalf("incoming only: %+v", tr)
	}
}

func TestDNCMatchesForImportAndPreview(t *testing.T) {
	s, a := open(t)
	ctx := context.Background()
	ta, tb := tenant(t, a), tenant(t, a)
	past, future := t0.Add(-time.Hour), t0.Add(time.Hour)
	es := []campaign.DNCEntry{
		{List: campaign.InternalDNC, Phone: "+447700900101", Source: "api", CreatedAt: t0},
		{List: "regulator", Phone: "+447700900102", Source: "api", CreatedAt: t0},
		{List: campaign.InternalDNC, Phone: "+447700900103", Source: "api", CreatedAt: t0, ExpiresAt: &past},
		{List: campaign.InternalDNC, Phone: "+447700900104", Source: "api", CreatedAt: t0, ExpiresAt: &future},
	}
	if _, err := s.AddDNCBatch(ctx, ta, es); err != nil {
		t.Fatal(err)
	}
	phones := []string{"+447700900101", "+447700900102", "+447700900103", "+447700900104", "+447700900105"}
	hit, err := s.DNCMatches(ctx, ta, phones, []string{campaign.InternalDNC}, t0)
	if err != nil || len(hit) != 2 || !hit["+447700900101"] || !hit["+447700900104"] {
		t.Fatalf("internal only: %v %v", hit, err)
	}
	if hit, _ = s.DNCMatches(ctx, ta, phones, []string{campaign.InternalDNC, "regulator"}, t0); len(hit) != 3 {
		t.Fatalf("with campaign list: %v", hit)
	}
	if hit, _ = s.DNCMatches(ctx, tb, phones, []string{campaign.InternalDNC, "regulator"}, t0); len(hit) != 0 {
		t.Fatalf("other tenant sees entries: %v", hit)
	}
	if hit, _ = s.DNCMatches(ctx, ta, nil, []string{campaign.InternalDNC}, t0); len(hit) != 0 {
		t.Fatal("empty input")
	}
}
