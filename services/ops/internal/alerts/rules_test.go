package alerts

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/ops/internal/probe"
)

var t0 = time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)

const acme = "11111111-1111-1111-1111-111111111111"

// healthy is a snapshot on which no rule holds.
func healthy(at time.Time) *probe.Snapshot {
	ok := at.Add(-2 * time.Hour)
	drill := at.Add(-10 * 24 * time.Hour)
	return &probe.Snapshot{
		At: at,
		Services: []probe.ServiceStatus{
			{Name: "valkey", Group: "data", Label: "Valkey", Check: "resp", State: probe.Up},
			{Name: "web-admin", Group: "apps", Label: "Console", Check: "http", State: probe.Up},
			{Name: "acd", Group: "contact_center", Label: "Queues", Check: "http", State: probe.Up},
			{Name: "kamailio", Group: "telephony", Label: "SIP proxy", Check: "sip", State: probe.Down, Optional: true},
		},
		Postgres:    probe.Postgres{Up: true, Connections: 20, MaxConnections: 200},
		NATS:        probe.NATS{Up: true, JetStream: true, StorageUsed: 10, StorageReserved: 1000},
		Disks:       []probe.Disk{{Name: "data", TotalBytes: 100, FreeBytes: 60}},
		Certs:       []probe.Cert{{Name: "edge.crt", NotAfter: at.Add(200 * 24 * time.Hour)}},
		Trunks:      []probe.Trunk{{TenantID: acme, ID: "t1", Name: "Carrier A", State: "up"}},
		Queues:      []probe.Queue{{TenantID: acme, ID: "q1", Name: "Sales", Waiting: 1, LongestWait: 20, AgentsLoggedIn: 2, At: at}},
		Connectors:  []probe.Connector{{TenantID: acme, ID: "c1", Name: "CRM", Kind: "hubspot", Status: "ok"}},
		AIProviders: []probe.AIProvider{{ID: "p1", Name: "Main", Provider: "mock", Status: "ok"}},
		AuditChecks: []probe.AuditCheck{{TenantID: acme, OK: true, At: at}},
		Backups: probe.Backups{Configured: true, LastBackup: &probe.BackupRun{Kind: "backup", OK: true}, LastSuccess: &ok,
			LastRestoreTest: &probe.BackupRun{Kind: "restore_test", OK: true}, LastRestoreOK: &drill},
		Licence: probe.LicenceInfo{State: "valid"},
	}
}

// breakers make exactly one rule hold. Every documented rule must have one.
var breakers = map[string]func(s *probe.Snapshot){
	"service_down": func(s *probe.Snapshot) { s.Services[1].State = probe.Down },
	"service_degraded": func(s *probe.Snapshot) {
		s.Services[2].State, s.Services[2].Detail = probe.Degraded, "database not ready"
	},
	"postgres_down":             func(s *probe.Snapshot) { s.Postgres.Up = false },
	"postgres_connections_high": func(s *probe.Snapshot) { s.Postgres.Connections = 180 },
	"nats_down":                 func(s *probe.Snapshot) { s.NATS.Up = false },
	"nats_storage_high":         func(s *probe.Snapshot) { s.NATS.StorageUsed = 900 },
	"valkey_down":               func(s *probe.Snapshot) { s.Services[0].State = probe.Down },
	"disk_space_low":            func(s *probe.Snapshot) { s.Disks[0].FreeBytes = 10 },
	"disk_space_critical":       func(s *probe.Snapshot) { s.Disks[0].FreeBytes = 2 },
	"certificate_expiring":      func(s *probe.Snapshot) { s.Certs[0].NotAfter = s.At.Add(10 * 24 * time.Hour) },
	"certificate_expired":       func(s *probe.Snapshot) { s.Certs[0].NotAfter = s.At.Add(-time.Hour) },
	"certificate_unreadable":    func(s *probe.Snapshot) { s.Certs[0].Error = "not a PEM certificate" },
	"trunk_down":                func(s *probe.Snapshot) { s.Trunks[0].State, s.Trunks[0].Detail = "failed", "403 Forbidden" },
	"queue_below_target":        func(s *probe.Snapshot) { s.Queues[0].BelowTarget = []string{"service_level"} },
	"queue_waiting_high":        func(s *probe.Snapshot) { s.Queues[0].Waiting = 12 },
	"queue_no_agents":           func(s *probe.Snapshot) { s.Queues[0].AgentsLoggedIn = 0 },
	"ai_provider_failing":       func(s *probe.Snapshot) { s.AIProviders[0].Status, s.AIProviders[0].Detail = "failed", "401" },
	"connector_down":            func(s *probe.Snapshot) { s.Connectors[0].Status = "auth_failed" },
	"backup_failed": func(s *probe.Snapshot) {
		s.Backups.LastBackup = &probe.BackupRun{Kind: "backup", OK: false, Error: "no space left on device"}
	},
	"backup_overdue": func(s *probe.Snapshot) { old := s.At.Add(-30 * time.Hour); s.Backups.LastSuccess = &old },
	"backups_not_configured": func(s *probe.Snapshot) {
		s.Backups = probe.Backups{}
	},
	"restore_test_failed": func(s *probe.Snapshot) {
		s.Backups.LastRestoreTest = &probe.BackupRun{Kind: "restore_test", OK: false, Error: "checks failed"}
	},
	"restore_test_overdue": func(s *probe.Snapshot) { old := s.At.Add(-40 * 24 * time.Hour); s.Backups.LastRestoreOK = &old },
	"licence_expiring": func(s *probe.Snapshot) {
		s.Licence = probe.LicenceInfo{State: "warning", Message: "expires in 12 days"}
	},
	"licence_breach":  func(s *probe.Snapshot) { s.Licence = probe.LicenceInfo{State: "grace", Message: "expired"} },
	"licence_missing": func(s *probe.Snapshot) { s.Licence = probe.LicenceInfo{State: "unlicensed"} },
	"audit_chain_broken": func(s *probe.Snapshot) {
		s.AuditChecks[0] = probe.AuditCheck{TenantID: acme, Problem: "entry 41 changed"}
	},
	"monitoring_source_error": func(s *probe.Snapshot) {
		s.CollectErrors = []string{"backups: open /status/runs: permission denied"}
	},
}

func TestHealthySnapshotFiresNothing(t *testing.T) {
	s := healthy(t0)
	for _, r := range Rules() {
		if c := r.Eval(s, DefaultThresholds()); len(c) > 0 {
			t.Errorf("%s holds on a healthy snapshot: %+v", r.ID, c)
		}
	}
}

func TestCatalogueHasTwentyDocumentedRules(t *testing.T) {
	rs := Catalogue()
	if len(rs) < 20 {
		t.Fatalf("want at least 20 rules, have %d", len(rs))
	}
	seen := map[string]bool{}
	for _, r := range rs {
		if seen[r.ID] {
			t.Errorf("duplicate rule %s", r.ID)
		}
		seen[r.ID] = true
		if r.Title == "" || r.When == "" || r.Action == "" || r.ForText == "" || r.Area == "" {
			t.Errorf("%s is not fully documented", r.ID)
		}
		switch r.Severity {
		case "info", "warning", "critical":
		default:
			t.Errorf("%s: severity %q", r.ID, r.Severity)
		}
		if breakers[r.ID] == nil {
			t.Errorf("%s has no firing test", r.ID)
		}
	}
	// docs/ops/alerts.md documents every rule, in order.
	doc, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "docs", "ops", "alerts.md"))
	if err != nil {
		t.Fatalf("docs/ops/alerts.md: %v", err)
	}
	last := -1
	for _, r := range rs {
		i := strings.Index(string(doc), "`"+r.ID+"`")
		if i < 0 {
			t.Errorf("docs/ops/alerts.md does not document %s", r.ID)
			continue
		}
		if i < last {
			t.Errorf("docs/ops/alerts.md lists %s out of order", r.ID)
		}
		last = i
	}
}

type recNotifier struct{ got []string }

func (n *recNotifier) Notify(_ context.Context, a Alert, tr string) {
	n.got = append(n.got, tr+":"+a.Rule)
}

// Every rule fires after its hold time, is notified, and resolves when the condition clears.
func TestEveryRuleFiresAndResolves(t *testing.T) {
	for _, r := range Rules() {
		br := breakers[r.ID]
		if br == nil {
			continue
		}
		t.Run(r.ID, func(t *testing.T) {
			ms := &MemStore{}
			n := &recNotifier{}
			e := &Engine{Rules: Rules(), T: DefaultThresholds(), Store: ms, Notifier: n}
			ctx := context.Background()
			if tr, err := e.Evaluate(ctx, healthy(t0)); err != nil || len(tr) != 0 {
				t.Fatalf("baseline: %v %v", tr, err)
			}
			at := t0.Add(15 * time.Second)
			s := healthy(at)
			br(s)
			tr, err := e.Evaluate(ctx, s)
			if err != nil {
				t.Fatal(err)
			}
			if r.For > 0 {
				if hasRule(tr, "fired", r.ID) {
					t.Fatalf("fired before its hold time %s", r.For)
				}
				at = at.Add(r.For)
				s = healthy(at)
				br(s)
				if tr, err = e.Evaluate(ctx, s); err != nil {
					t.Fatal(err)
				}
			}
			if !hasRule(tr, "fired", r.ID) {
				t.Fatalf("did not fire: %+v", tr)
			}
			var fired Alert
			for _, x := range tr {
				if x.Alert.Rule == r.ID {
					fired = x.Alert
				}
			}
			if fired.Severity != r.Severity || fired.Summary == "" || fired.ID == 0 {
				t.Errorf("alert: %+v", fired)
			}
			if len(e.Open()) == 0 {
				t.Error("not open")
			}
			// Still holding: no second alert.
			s = healthy(at.Add(15 * time.Second))
			br(s)
			if tr, _ = e.Evaluate(ctx, s); hasRule(tr, "fired", r.ID) {
				t.Error("fired twice")
			}
			tr, err = e.Evaluate(ctx, healthy(at.Add(time.Minute)))
			if err != nil {
				t.Fatal(err)
			}
			if !hasRule(tr, "resolved", r.ID) {
				t.Fatalf("did not resolve: %+v", tr)
			}
			if len(e.Open()) != 0 {
				t.Errorf("still open: %+v", e.Open())
			}
			if !contains(n.got, "fired:"+r.ID) || !contains(n.got, "resolved:"+r.ID) {
				t.Errorf("notifications: %v", n.got)
			}
		})
	}
}

// A condition that clears before its hold time never fires.
func TestFlapShorterThanHoldDoesNotFire(t *testing.T) {
	e := &Engine{Rules: Rules(), T: DefaultThresholds(), Store: &MemStore{}}
	ctx := context.Background()
	s := healthy(t0)
	s.Trunks[0].State = "down"
	e.Evaluate(ctx, s)
	s = healthy(t0.Add(time.Minute))
	s.Trunks[0].State = "down"
	tr, _ := e.Evaluate(ctx, s)
	tr2, _ := e.Evaluate(ctx, healthy(t0.Add(90*time.Second)))
	s = healthy(t0.Add(2 * time.Minute))
	s.Trunks[0].State = "down"
	tr3, _ := e.Evaluate(ctx, s)
	if len(tr)+len(tr2)+len(tr3) != 0 {
		t.Fatalf("flap fired: %v %v %v", tr, tr2, tr3)
	}
}

// An optional service that was never up (e.g. a compose profile not started) does not alert.
func TestOptionalServiceOnlyAfterSeenUp(t *testing.T) {
	s := healthy(t0)
	if c := Rules()[0].Eval(s, DefaultThresholds()); len(c) != 0 {
		t.Fatalf("optional never-up service alerted: %v", c)
	}
	s.Services[3].SeenUp = true
	if c := Rules()[0].Eval(s, DefaultThresholds()); len(c) != 1 || c[0].Subject != "kamailio" {
		t.Fatalf("seen-up optional service: %v", c)
	}
}

// Alerts already open in the store are picked up after a restart and resolved, not fired again.
func TestRestartKeepsOpenAlerts(t *testing.T) {
	ms := &MemStore{}
	ctx := context.Background()
	e := &Engine{Rules: Rules(), T: DefaultThresholds(), Store: ms}
	s := healthy(t0)
	s.Postgres.Up = false
	e.Evaluate(ctx, s)
	s = healthy(t0.Add(time.Minute))
	s.Postgres.Up = false
	if tr, _ := e.Evaluate(ctx, s); !hasRule(tr, "fired", "postgres_down") {
		t.Fatal("did not fire")
	}
	e2 := &Engine{Rules: Rules(), T: DefaultThresholds(), Store: ms}
	s = healthy(t0.Add(2 * time.Minute))
	s.Postgres.Up = false
	if tr, _ := e2.Evaluate(ctx, s); len(tr) != 0 {
		t.Fatalf("restart fired again: %v", tr)
	}
	if tr, _ := e2.Evaluate(ctx, healthy(t0.Add(3*time.Minute))); !hasRule(tr, "resolved", "postgres_down") {
		t.Fatalf("restart did not resolve: %v", tr)
	}
	if len(ms.Alerts) != 1 || ms.Alerts[0].State != "resolved" {
		t.Fatalf("store: %+v", ms.Alerts)
	}
}

func hasRule(tr []Transition, kind, rule string) bool {
	for _, x := range tr {
		if x.Kind == kind && x.Alert.Rule == rule {
			return true
		}
	}
	return false
}

func contains(xs []string, s string) bool {
	for _, x := range xs {
		if x == s {
			return true
		}
	}
	return false
}

// docs/ops/alerts.md carries the generated rule list; UPDATE_DOCS=1 rewrites it.
func TestAlertsDocIsCurrent(t *testing.T) {
	path := filepath.Join("..", "..", "..", "..", "docs", "ops", "alerts.md")
	doc, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	s := string(doc)
	i, j := strings.Index(s, DocBegin), strings.Index(s, DocEnd)
	if i < 0 || j < i {
		t.Fatal("generated markers missing")
	}
	want := s[:i] + Markdown() + s[j+len(DocEnd):]
	if want == s {
		return
	}
	if os.Getenv("UPDATE_DOCS") == "1" {
		if err := os.WriteFile(path, []byte(want), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	t.Fatal("docs/ops/alerts.md is out of date: run UPDATE_DOCS=1 go test ./internal/alerts")
}
