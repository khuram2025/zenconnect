package server

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/khuram2025/zenconnect/services/ops/internal/history"
	"github.com/khuram2025/zenconnect/services/ops/internal/probe"
)

func TestStatusPageAndTakeovers(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	e.srv.Collector.Targets = []probe.Target{{Name: "web-admin", Label: "Web console", Group: "apps", Check: "http", URL: "http://127.0.0.1:1/healthz"}}
	e.srv.Collector.PairDir = e.dir
	os.WriteFile(filepath.Join(e.dir, "ha.json"), []byte(`{"format":"zenconnect-ha-status/v1","at":"2026-12-22T06:00:00Z","node":"b","role":"active","peer":{"name":"a","reachable":false},"witness":{"name":"w","reachable":true},"last_takeover":{"at":"2026-12-22T05:00:16Z","from":"a","to":"b","reason":"failure","epoch":4,"seconds":16}}`), 0o600)
	for range 2 {
		e.srv.StatusPage.Observe(e.srv.Collector.Collect(ctx))
	}
	base := "/api/v1/tenants/" + acme
	adm, sup, other := e.token(acme, alice, "tenant_admin"), e.token(acme, alice, "supervisor"), e.token(globex, gary, "tenant_admin")

	if code, _ := e.do("GET", "/public/status", "", nil); code != 404 {
		t.Fatalf("the page is on without anybody turning it on: %d", code)
	}
	on := map[string]any{"enabled": true, "name_en": "Acme phones", "name_ar": "هواتف أكمي"}
	for tok, want := range map[string]int{sup: 403, other: 403, adm: 200} {
		if code, b := e.do("PUT", base+"/system/status-page", tok, on); code != want {
			t.Errorf("PUT: %d, want %d: %s", code, want, b)
		}
	}
	if code, b := e.do("PUT", base+"/system/status-page", adm, map[string]any{"enabled": true}); code != 422 {
		t.Errorf("without a name: %d %s", code, b)
	}
	code, b := e.do("POST", base+"/system/status-page/notices", adm, map[string]any{"kind": "incident", "title_en": "No outside calls", "title_ar": "لا مكالمات خارجية"})
	if code != 201 {
		t.Fatalf("%d %s", code, b)
	}
	id := decode[history.Notice](t, b).ID
	if code, b := e.do("POST", base+"/system/status-page/notices", adm, map[string]any{"kind": "x", "starts_at": "2026-12-22T06:00:00Z", "ends_at": "2026-12-21T06:00:00Z"}); code != 422 || strings.Count(string(b), `"field"`) != 3 {
		t.Errorf("%d %s", code, b)
	}
	code, b = e.do("GET", "/public/status", "", nil)
	if code != 200 || !strings.Contains(string(b), "No outside calls") || !strings.Contains(string(b), "هواتف أكمي") {
		t.Fatalf("%d %s", code, b)
	}
	for _, secret := range []string{"web-admin", "postgres", "zcc-test", "version", acme, "127.0.0.1"} {
		if strings.Contains(string(b), secret) {
			t.Errorf("the public page gives away %q: %s", secret, b)
		}
	}
	if code, _ := e.do("DELETE", base+"/system/status-page/notices/"+id, adm, nil); code != 204 {
		t.Errorf("delete: %d", code)
	}
	if code, _ := e.do("DELETE", base+"/system/status-page/notices/"+id, adm, nil); code != 404 {
		t.Errorf("delete again: %d", code)
	}
	if _, b = e.do("GET", "/public/status", "", nil); strings.Contains(string(b), "No outside calls") {
		t.Error("a removed notice is still public")
	}

	// A restore of the whole server is listed, and is the time to recover in the summary.
	os.MkdirAll(filepath.Join(e.dir, "runs"), 0o755)
	os.WriteFile(filepath.Join(e.dir, "runs", "r.json"), []byte(`{"format":"zenconnect-backup-run/v1","id":"0b8f2d1c-5a51-4f0b-9a53-0d3a5b1f7c11","kind":"restore",
		"started_at":"2026-12-21T06:00:00Z","finished_at":"2026-12-21T06:03:32Z","ok":true,"duration_ms":212000,"report":{"steps":[{"name":"start","seconds":60}]}}`), 0o644)
	if _, b = e.do("GET", base+"/system/backups", adm, nil); !strings.Contains(string(b), `"last_recovery":{`) || !strings.Contains(string(b), `"duration_ms":212000`) {
		t.Errorf("no recovery: %s", b)
	}

	// The takeover is kept once, with its time, however often the file is read.
	_, b = e.do("GET", base+"/system/backups", adm, nil)
	if n := strings.Count(string(b), `"kind":"takeover"`); n != 1 || !strings.Contains(string(b), `"duration_ms":16000`) {
		t.Errorf("%d takeovers: %s", n, b)
	}
	if _, b = e.do("GET", base+"/system/status", adm, nil); !strings.Contains(string(b), `"standby":{`) {
		t.Errorf("no standby server in the status: %s", b)
	}
	if code, b := e.do("GET", base+"/system/metrics?range=7d", sup, nil); code != 200 || !strings.Contains(string(b), `"step_seconds":3600`) {
		t.Errorf("%d %s", code, b)
	}
	if code, _ := e.do("GET", base+"/system/metrics?range=99y", sup, nil); code != 422 {
		t.Errorf("unknown range: %d", code)
	}
}
