package bundle

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"io"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/ops/internal/alerts"
	"github.com/khuram2025/zenconnect/services/ops/internal/logs"
	"github.com/khuram2025/zenconnect/services/ops/internal/probe"
)

// The support bundle carries no secrets and no customer content, even when they are planted in every
// input it reads.
func TestBundleHasNoSecretsOrCustomerContent(t *testing.T) {
	at := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	tr := true
	in := Input{
		GeneratedAt: at, Version: "test", ApplianceID: "zc-0123",
		Snapshot: &probe.Snapshot{At: at,
			Services:      []probe.ServiceStatus{{Name: "channels", State: probe.Degraded, Detail: "smtp password=PlantedPw1 for ops@customer.example"}},
			Trunks:        []probe.Trunk{{TenantID: "t", ID: "1", Name: "Planted Carrier Trunk", State: "down", Detail: "sip:+99955501001@planted.example"}},
			Connectors:    []probe.Connector{{TenantID: "t", ID: "2", Name: "Planted CRM Name", Kind: "hubspot", Status: "ok"}},
			Queues:        []probe.Queue{{TenantID: "t", ID: "3", Name: "Planted Queue Name", Waiting: 4}},
			AIProviders:   []probe.AIProvider{{ID: "4", Name: "Planted Key Label", Provider: "mock", Status: "failed"}},
			CollectErrors: []string{"backups: token=PlantedToken9"},
		},
		Alerts: []alerts.Alert{{ID: 1, Rule: "trunk_down", Severity: "critical", State: "firing", Subject: "trunk/1",
			Summary: "Trunk Planted Carrier Trunk is failed: 403 for +999 555 0100"}},
		Logs: []logs.Entry{
			{At: at, Service: "voice-agent", Level: "error", Message: `{"level":"error","transcript":"I want to cancel my planted subscription","api_key":"sk-ant-PlantedKey0123456789abc"}`},
			{At: at, Service: "channels", Level: "warn", Message: "mail from jane.planted@customer.example rejected"},
			{At: at, Service: "web-admin", Level: "error", Message: "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwbGFudGVkIn0.UGxhbnRlZFNpZw"},
		},
		Metrics:      []byte("zc_ops_ready 1\n# planted -----BEGIN PRIVATE KEY-----\nPlantedPEM\n-----END PRIVATE KEY-----\n"),
		ConfigCounts: map[string]int{"sip_trunks": 1},
		LicenceState: "valid",
		BackupRuns:   []probe.BackupRun{{Kind: "backup", OK: false, Error: "open /mnt/backup: passphrase=PlantedPass7 wrong", Encrypted: &tr}},
	}
	var buf bytes.Buffer
	if err := Write(&buf, in); err != nil {
		t.Fatal(err)
	}
	hits, err := Contains(buf.Bytes(), "PlantedPw1", "customer.example", "+99955501001", "Planted Carrier Trunk",
		"Planted CRM Name", "Planted Queue Name", "Planted Key Label", "PlantedToken9", "+999 555 0100",
		"cancel my planted", "PlantedKey", "jane.planted", "eyJhbGci", "PlantedPEM", "PlantedPass7")
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) > 0 {
		t.Fatalf("bundle leaks: %v", hits)
	}
	// And it still says something useful.
	files := map[string]string{}
	gz, _ := gzip.NewReader(&buf)
	r := tar.NewReader(gz)
	for {
		h, err := r.Next()
		if err == io.EOF {
			break
		}
		b, _ := io.ReadAll(r)
		files[h.Name] = string(b)
	}
	for _, f := range []string{"README.txt", "manifest.json", "status.json", "alerts.json", "backups.json", "metrics.txt", "logs.ndjson", "config-counts.json"} {
		if _, ok := files["zenconnect-support/"+f]; !ok {
			t.Errorf("missing %s", f)
		}
	}
	for f, want := range map[string]string{"status.json": `"hubspot:ok": 1`, "alerts.json": "trunk_down", "logs.ndjson": "voice-agent", "metrics.txt": "zc_ops_ready 1"} {
		if !bytes.Contains([]byte(files["zenconnect-support/"+f]), []byte(want)) {
			t.Errorf("%s lacks %q", f, want)
		}
	}
}
