package server

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/ops/internal/alerts"
	"github.com/khuram2025/zenconnect/services/ops/internal/auth"
	"github.com/khuram2025/zenconnect/services/ops/internal/bundle"
	"github.com/khuram2025/zenconnect/services/ops/internal/cfgsync"
	"github.com/khuram2025/zenconnect/services/ops/internal/history"
	"github.com/khuram2025/zenconnect/services/ops/internal/licence"
	"github.com/khuram2025/zenconnect/services/ops/internal/logs"
	"github.com/khuram2025/zenconnect/services/ops/internal/probe"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
	"github.com/khuram2025/zenconnect/services/ops/internal/testpg"
)

const (
	acme   = "11111111-1111-1111-1111-111111111111"
	globex = "22222222-2222-2222-2222-222222222222"
	alice  = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
	gary   = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
)

type env struct {
	t      *testing.T
	srv    *Server
	h      http.Handler
	priv   ed25519.PrivateKey
	licKey ed25519.PrivateKey
	dir    string
	// superuser, for what other services write
	adminURL string
}

func setup(t *testing.T) *env {
	t.Helper()
	ctx := context.Background()
	pg := testpg.Start(t)
	c, err := pgx.Connect(ctx, pg.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	// acme is the oldest company: the site company of this one-company appliance.
	for _, q := range []string{
		"INSERT INTO tenants (id, slug, name, sip_domain, created_at) VALUES ('" + acme + "', 'acme', 'Acme', 'acme.local', now() - interval '1 day')",
		"INSERT INTO tenants (id, slug, name, sip_domain) VALUES ('" + globex + "', 'globex', 'Globex', 'globex.local')",
	} {
		if _, err := c.Exec(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	c.Close(ctx)
	db, err := store.Open(ctx, pg.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)

	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	licPub, licPriv, _ := licence.GenerateKey("test-licence")
	id, lp, _ := licence.ParsePublic(licPub)
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "runs"), 0o755)
	backups := &probe.BackupSource{DB: db, Dir: dir}
	lic := &licence.Manager{DB: db, Keys: licence.Keyring{id: lp}, ApplianceID: "zc-test"}
	col := &probe.Collector{DB: db, Disks: []probe.Disk{{Name: "data", Path: dir}}, Backups: backups.Summary,
		Licence: func(ctx context.Context) (probe.LicenceInfo, error) {
			st, err := lic.Status(ctx)
			return probe.LicenceInfo{State: st.State}, err
		}}
	pgs := &alerts.PGStore{DB: db}
	ls := &logs.Store{}
	ls.Add(logs.Entry{Service: "acd", Level: "error", Message: "queue sales: caller +999 555 0100 dropped, password=Hunter22"})
	s := &Server{
		Verifier: &auth.Verifier{Keys: auth.StaticKeys{"k1": pub}, Issuer: "zenconnect", Audience: "ops"},
		DB:       db, Collector: col, Alerts: pgs, Logs: ls, Licence: lic, Backups: backups,
		Engine: &alerts.Engine{Rules: alerts.Rules(), T: alerts.DefaultThresholds(), Store: pgs,
			Notifier: &alerts.ChannelNotifier{DB: db, Hostname: "zcc-test", ConsoleURL: "https://console.test",
				MailCompany: func(context.Context) string { return acme }}},
		Config: &cfgsync.Service{DB: db}, StatusPage: &history.Status{DB: db}, Version: "test", Hostname: "zcc-test", Deployment: "appliance",
	}
	return &env{t: t, srv: s, h: s.Routes(), priv: priv, licKey: licPriv, dir: dir, adminURL: pg.AdminURL}
}

func (e *env) token(tid, sub string, roles ...string) string {
	now := time.Now()
	tok, err := auth.Mint(e.priv, "k1", map[string]any{"iss": "zenconnect", "aud": "ops", "sub": sub, "tid": tid, "roles": roles,
		"iat": now.Unix(), "exp": now.Add(5 * time.Minute).Unix()})
	if err != nil {
		e.t.Fatal(err)
	}
	return tok
}

func (e *env) do(method, path, tok string, body any) (int, []byte) {
	e.t.Helper()
	var rd io.Reader
	switch b := body.(type) {
	case nil:
	case []byte:
		rd = bytes.NewReader(b)
	default:
		j, _ := json.Marshal(b)
		rd = bytes.NewReader(j)
	}
	r := httptest.NewRequest(method, path, rd)
	if tok != "" {
		r.Header.Set("Authorization", "Bearer "+tok)
	}
	w := httptest.NewRecorder()
	e.h.ServeHTTP(w, r)
	return w.Code, w.Body.Bytes()
}

func decode[T any](t *testing.T, b []byte) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatalf("%v: %s", err, b)
	}
	return v
}

func TestAccessRules(t *testing.T) {
	e := setup(t)
	e.srv.Collector.Collect(context.Background())
	acmeAdmin := e.token(acme, alice, "tenant_admin")
	acmeAgent := e.token(acme, alice, "agent")
	globexAdmin := e.token(globex, gary, "tenant_admin")
	platform := e.token(globex, gary, "platform_admin")
	base := "/api/v1/tenants/"
	cases := []struct {
		method, path, tok string
		want              int
	}{
		{"GET", base + acme + "/system/status", "", 401},
		{"GET", base + acme + "/system/status", "garbage", 401},
		{"GET", base + acme + "/system/status", globexAdmin, 403}, // other company
		{"GET", base + acme + "/system/status", acmeAgent, 403},   // agents do not see it
		{"GET", base + acme + "/system/status", acmeAdmin, 200},
		{"GET", base + acme + "/system/logs", acmeAdmin, 200},     // site company admin
		{"GET", base + globex + "/system/logs", globexAdmin, 403}, // not the site company
		{"GET", base + globex + "/system/support-bundle", globexAdmin, 403},
		{"GET", base + globex + "/system/licence", globexAdmin, 403},
		{"GET", base + acme + "/system/logs", platform, 200}, // platform admin anywhere
		{"GET", base + globex + "/system/licence/check?resource=agents", e.token(globex, gary, "agent"), 200},
		{"GET", base + "not-a-uuid/system/status", acmeAdmin, 404},
		{"GET", base + acme + "/config/changes", acmeAgent, 403},
		{"GET", base + acme + "/config/changes", acmeAdmin, 200},
	}
	for _, c := range cases {
		if code, body := e.do(c.method, c.path, c.tok, nil); code != c.want {
			t.Errorf("%s %s: %d, want %d: %s", c.method, c.path, code, c.want, body)
		}
	}
	// A company that is not the site sees its own part of the status only.
	_, b := e.do("GET", base+globex+"/system/status", globexAdmin, nil)
	st := decode[map[string]any](t, b)
	if _, ok := st["services"]; ok {
		t.Errorf("globex sees appliance services: %s", b)
	}
	_, b = e.do("GET", base+acme+"/system/status", acmeAdmin, nil)
	if st = decode[map[string]any](t, b); st["services"] == nil {
		t.Errorf("site admin lacks services: %s", b)
	}
}

// An e-mail channel's alert reaches the company's mail queue (145), and its state there shows in the console.
// While the company's e-mail is off the console says so instead of pretending.
func TestAlertEmailGoesToTheMailQueue(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	c, err := pgx.Connect(ctx, e.adminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(ctx)
	adm := e.token(acme, alice, "tenant_admin")
	base := "/api/v1/tenants/" + acme
	if code, b := e.do("POST", base+"/system/channels?scope=site", adm, map[string]any{"kind": "email", "name": "On call", "target": "oncall@example.test"}); code != 201 || !strings.Contains(string(b), `"delivery":"sent"`) {
		t.Fatalf("channel: %d %s", code, b)
	}
	type note struct {
		Status, Error, Transition, Rendered string
	}
	latest := func() note {
		t.Helper()
		_, b := e.do("GET", base+"/system/notifications", adm, nil)
		l := decode[struct {
			Items []note `json:"items"`
		}](t, b).Items
		if len(l) == 0 {
			t.Fatalf("no notification: %s", b)
		}
		return l[0]
	}
	fire := alerts.Alert{Rule: "backup_failed", Subject: "backup", Severity: "critical", State: "firing", Summary: "Backup failed: no space left", StartedAt: time.Now(), LastSeenAt: time.Now()}
	if err := e.srv.Alerts.Fire(ctx, &fire); err != nil {
		t.Fatal(err)
	}
	e.srv.Engine.Notifier.Notify(ctx, fire, "fired")
	if n := latest(); n.Status != "failed" || !strings.Contains(n.Error, "e-mail delivery is off") {
		t.Fatalf("mail off: %+v", n)
	}
	if _, err := c.Exec(ctx, "INSERT INTO zc_company_mail (tenant_id, settings) VALUES ($1, '{\"enabled\": true}')", acme); err != nil {
		t.Fatal(err)
	}
	e.srv.Engine.Notifier.Notify(ctx, fire, "resolved")
	if n := latest(); n.Status != "queued" || n.Error != "" || n.Transition != "resolved" {
		t.Fatalf("mail on: %+v", n)
	}
	var kind, to, subject, body string
	if err := c.QueryRow(ctx, "SELECT kind, payload->>'to', payload->>'subject', payload->>'body' FROM zc_mail_outbox WHERE tenant_id = $1", acme).Scan(&kind, &to, &subject, &body); err != nil {
		t.Fatal(err)
	}
	if kind != "ops_alert" || to != "oncall@example.test" || subject != "[ZenConnect CRITICAL] RESOLVED Backup failed: no space left" || !strings.Contains(body, "https://console.test/system") {
		t.Fatalf("queued mail: %s %s %q %q", kind, to, subject, body)
	}
	if _, err := c.Exec(ctx, "UPDATE zc_mail_outbox SET status = 'accepted'"); err != nil {
		t.Fatal(err)
	}
	if n := latest(); n.Status != "sent" {
		t.Fatalf("delivered: %+v", n)
	}
	if _, err := c.Exec(ctx, "UPDATE zc_mail_outbox SET status = 'failed', reason = 'SMTP refused the sender or recipient.'"); err != nil {
		t.Fatal(err)
	}
	if n := latest(); n.Status != "failed" || n.Error != "SMTP refused the sender or recipient." {
		t.Fatalf("refused: %+v", n)
	}
}

func TestChannelsLicenceBackupsBundleAndHistory(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	adm := e.token(acme, alice, "tenant_admin")
	base := "/api/v1/tenants/" + acme

	// Channels: validation, Teams webhook never returned.
	code, b := e.do("POST", base+"/system/channels", adm, map[string]any{"kind": "email", "name": "", "target": "nope"})
	if code != 422 || !strings.Contains(string(b), "target") || !strings.Contains(string(b), "name") {
		t.Fatalf("invalid channel: %d %s", code, b)
	}
	if code, b = e.do("POST", base+"/system/channels", adm, map[string]any{"kind": "email", "name": "NOC", "target": "noc@example.test", "min_severity": "warning"}); code != 201 {
		t.Fatalf("email channel: %d %s", code, b)
	}
	if code, b = e.do("POST", base+"/system/channels", adm, map[string]any{"kind": "teams", "name": "NOC Teams", "target": "https://example.test/hooks/PLANTED-WEBHOOK"}); code != 201 {
		t.Fatalf("teams channel: %d %s", code, b)
	}
	if code, b = e.do("POST", base+"/system/channels?scope=site", adm, map[string]any{"kind": "syslog", "name": "SIEM", "target": "siem.example.test:514", "min_severity": "critical"}); code != 201 {
		t.Fatalf("site channel: %d %s", code, b)
	}
	_, b = e.do("GET", base+"/system/channels", adm, nil)
	if strings.Contains(string(b), "PLANTED-WEBHOOK") || !strings.Contains(string(b), "example.test/…") {
		t.Fatalf("channel list: %s", b)
	}

	// A failed backup status file -> backup_failed fires, is notified (mocked) on the site channel, and
	// resolves after a good backup.
	write := func(id string, ok bool, errText string, at time.Time) {
		f := map[string]any{"format": probe.RunFormat, "id": id, "kind": "backup", "started_at": at, "finished_at": at.Add(time.Minute), "ok": ok, "error": errText, "encrypted": true, "file": "/backups/zc.tar.age"}
		j, _ := json.Marshal(f)
		os.WriteFile(filepath.Join(e.dir, "runs", id+".json"), j, 0o644)
	}
	write("0e000000-0000-4000-8000-000000000001", false, "no space left on device", time.Now().Add(-time.Hour))
	tr, err := e.srv.Engine.Evaluate(ctx, e.srv.Collector.Collect(ctx))
	if err != nil {
		t.Fatal(err)
	}
	if !has(tr, "fired", "backup_failed") {
		t.Fatalf("backup_failed did not fire: %+v", tr)
	}
	_, b = e.do("GET", base+"/system/alerts", adm, nil)
	al := decode[struct {
		Items []alerts.Alert `json:"items"`
	}](t, b)
	var bf *alerts.Alert
	for i := range al.Items {
		if al.Items[i].Rule == "backup_failed" {
			bf = &al.Items[i]
		}
	}
	if bf == nil || bf.State != "firing" {
		t.Fatalf("alert list: %s", b)
	}
	if code, b = e.do("POST", fmt.Sprintf("%s/system/alerts/%d/ack", base, bf.ID), adm, nil); code != 200 {
		t.Fatalf("ack: %d %s", code, b)
	}
	_, b = e.do("GET", base+"/system/notifications", adm, nil)
	if !strings.Contains(string(b), "mocked") || !strings.Contains(string(b), "backup_failed") {
		t.Fatalf("notifications: %s", b)
	}
	write("0e000000-0000-4000-8000-000000000002", true, "", time.Now())
	if tr, _ = e.srv.Engine.Evaluate(ctx, e.srv.Collector.Collect(ctx)); !has(tr, "resolved", "backup_failed") {
		t.Fatalf("backup_failed did not resolve: %+v", tr)
	}
	_, b = e.do("GET", base+"/system/backups", adm, nil)
	if !strings.Contains(string(b), "zc.tar.age") || strings.Contains(string(b), "/backups/") {
		t.Fatalf("backups: %s", b)
	}

	// Licence: unlicensed -> install -> expired (grace), calls still allowed.
	_, b = e.do("GET", base+"/system/licence", adm, nil)
	if !strings.Contains(string(b), `"unlicensed"`) {
		t.Fatalf("licence: %s", b)
	}
	l := licence.Licence{ID: "LIC-T1", Customer: "Test customer", IssuedAt: time.Now().Add(-400 * 24 * time.Hour),
		NotBefore: time.Now().Add(-400 * 24 * time.Hour), ExpiresAt: time.Now().Add(-3 * 24 * time.Hour), Limits: map[string]int{"agents": 10}}
	f, _ := licence.Sign(l, "test-licence", e.licKey)
	raw, _ := json.Marshal(f)
	if code, b = e.do("POST", base+"/system/licence", adm, raw); code != 201 {
		t.Fatalf("install: %d %s", code, b)
	}
	_, b = e.do("GET", base+"/system/licence", adm, nil)
	st := decode[struct {
		Status map[string]any `json:"status"`
	}](t, b).Status
	if st["state"] != "grace" || st["calls_affected"] != false {
		t.Fatalf("expired licence: %s", b)
	}
	_, b = e.do("GET", base+"/system/licence/check?resource=calls", adm, nil)
	if !strings.Contains(string(b), `"allowed":true`) {
		t.Fatalf("calls check: %s", b)
	}
	tampered := bytes.Replace(raw, []byte(`"agents":10`), []byte(`"agents":99`), 1)
	if code, _ = e.do("POST", base+"/system/licence", adm, tampered); code != 422 {
		t.Fatalf("tampered licence: %d", code)
	}

	// Support bundle: a tar.gz without the planted secrets or the caller's number.
	code, b = e.do("GET", base+"/system/support-bundle", adm, nil)
	if code != 200 {
		t.Fatalf("bundle: %d %s", code, b)
	}
	if hits, err := bundle.Contains(b, "Hunter22", "+999 555 0100", "PLANTED-WEBHOOK", "Test customer", "noc@example.test"); err != nil || len(hits) > 0 {
		t.Fatalf("bundle leaks: %v %v", hits, err)
	}

	// Configuration history: the channels above are traced to alice; revert the email channel's creation.
	_, b = e.do("GET", base+"/config/changes?table=ops_notify_channels", adm, nil)
	ch := decode[struct {
		Items []cfgsync.Change `json:"items"`
	}](t, b)
	if len(ch.Items) != 2 || ch.Items[0].ActorID != alice {
		t.Fatalf("history: %s", b)
	}
	if strings.Contains(string(b), "PLANTED-WEBHOOK") {
		t.Fatal("webhook in history")
	}
	email := ch.Items[1]
	if code, b = e.do("POST", fmt.Sprintf("%s/config/changes/%d/revert", base, email.ID), adm, nil); code != 200 {
		t.Fatalf("revert: %d %s", code, b)
	}
	if code, _ = e.do("POST", fmt.Sprintf("%s/config/changes/%d/revert", base, email.ID), adm, nil); code != 409 {
		t.Fatalf("second revert: %d", code)
	}

	// Export; a dry run back into the same company changes nothing and fails nothing.
	code, b = e.do("GET", base+"/config/export", adm, nil)
	if code != 200 || strings.Contains(string(b), "PLANTED-WEBHOOK") {
		t.Fatalf("export: %d", code)
	}
	code, b2 := e.do("POST", base+"/config/import?dry_run=1", adm, b)
	res := decode[cfgsync.ImportResult](t, b2)
	if code != 200 || !res.DryRun || res.Applied || res.Totals.Failed != 0 || res.Totals.Unchanged != 1 || res.Totals.Inserted != 0 {
		t.Fatalf("dry run: %d %s", code, b2)
	}
	// Into another company on the same appliance the same ids are refused, with a reason, and with
	// strict nothing is applied (copying to a second appliance is TestExportImportOnSecondAppliance).
	gadm := e.token(globex, gary, "tenant_admin")
	code, b2 = e.do("POST", "/api/v1/tenants/"+globex+"/config/import?dry_run=0&strict=1", gadm, b)
	if res = decode[cfgsync.ImportResult](t, b2); code != 200 || res.Applied || res.Totals.Failed != 1 || !strings.Contains(string(b2), "another company") {
		t.Fatalf("cross-company import: %d %s", code, b2)
	}
	_, b2 = e.do("GET", "/api/v1/tenants/"+globex+"/config/imports", gadm, nil)
	if !strings.Contains(string(b2), `"dry_run":false`) {
		t.Fatalf("imports list: %s", b2)
	}
	if code, b2 = e.do("POST", "/api/v1/tenants/"+globex+"/config/import", gadm, []byte(`{"format":"other"}`)); code != 422 {
		t.Fatalf("bad import: %d %s", code, b2)
	}

	// Metrics.
	code, b = e.do("GET", "/metrics", "", nil)
	if code != 200 || !strings.Contains(string(b), "zc_alerts_firing") {
		t.Fatalf("metrics: %d %s", code, b)
	}
}

func has(tr []alerts.Transition, kind, rule string) bool {
	for _, x := range tr {
		if x.Kind == kind && x.Alert.Rule == rule {
			return true
		}
	}
	return false
}
