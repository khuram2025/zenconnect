package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/ops/internal/probe"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
)

// Everything ops expects from the host-network helper is something the helper checks.
func TestHostTargetsAreChecked(t *testing.T) {
	checked := map[string]bool{}
	for _, x := range probe.HostTargets("192.0.2.10", "192.0.2.10:3478") {
		checked[x.Name] = true
	}
	n := 0
	for _, x := range DefaultTargets("192.0.2.10", true, true) {
		if x.Check != "host" {
			continue
		}
		n++
		if !checked[x.Name] {
			t.Errorf("%s is never checked", x.Name)
		}
		if x.Optional {
			t.Errorf("%s: a missing report is unknown, not down; it need not be optional", x.Name)
		}
	}
	if n != 5 {
		t.Errorf("%d host services, want 5", n)
	}
	for _, x := range DefaultTargets("192.0.2.10", false, false) {
		if x.Check == "host" {
			t.Errorf("%s needs the helper, which is off", x.Name)
		}
	}
}

func TestHostChecksAlive(t *testing.T) {
	file := filepath.Join(t.TempDir(), "report")
	if hostChecksAlive(file, time.Now()) == nil {
		t.Error("alive before the first report")
	}
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := hostChecksAlive(file, time.Now()); err != nil {
		t.Error(err)
	}
	if hostChecksAlive(file, time.Now().Add(2*probe.HostReportMaxAge)) == nil {
		t.Error("alive long after the last report")
	}
}

func TestMailCompany(t *testing.T) {
	cs := []store.Company{{ID: "1", Slug: "first"}, {ID: "2", Slug: "second"}}
	for _, c := range []struct {
		name, id, slug, deployment, want string
		cs                               []store.Company
	}{
		{"one-company appliance", "", "", "appliance", "1", cs},
		{"named by short name", "", "second", "appliance", "2", cs},
		{"named by id", "2", "", "multi", "2", cs},
		{"unknown name", "", "third", "appliance", "", cs},
		{"several customers, none named", "", "", "multi", "", cs},
		{"no company yet", "", "", "appliance", "", nil},
	} {
		if got := mailCompany(c.cs, c.id, c.slug, c.deployment); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}
