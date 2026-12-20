// Package bundle writes the support bundle: a tar.gz an administrator can send to support. It holds the
// appliance's health, alerts, metrics, error and warning log lines and configuration counts, and no
// secrets or customer content: every text passes through package redact (secrets, e-mail addresses,
// phone numbers, SIP addresses, conversation text), configuration is counted rather than copied, and
// the licensee's name and backup passphrases are never included.
package bundle

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"sort"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/ops/internal/alerts"
	"github.com/khuram2025/zenconnect/services/ops/internal/logs"
	"github.com/khuram2025/zenconnect/services/ops/internal/probe"
	"github.com/khuram2025/zenconnect/services/ops/internal/redact"
)

// Input is everything the bundle is made from.
type Input struct {
	GeneratedAt  time.Time
	Version      string
	ApplianceID  string
	Snapshot     *probe.Snapshot
	Alerts       []alerts.Alert
	Logs         []logs.Entry
	Metrics      []byte
	ConfigCounts map[string]int // rows per settings table
	Migrations   []string
	LicenceState string
	LicenceDays  *int
	BackupRuns   []probe.BackupRun
	Notes        []string
}

func jsonBytes(v any) []byte {
	b, _ := json.MarshalIndent(v, "", "  ")
	return append(b, '\n')
}

// clean redacts a free-text value.
func clean(s string) string { return redact.Line(s) }

// Write renders the bundle.
func Write(w io.Writer, in Input) error {
	gz := gzip.NewWriter(w)
	tw := tar.NewWriter(gz)
	add := func(name string, b []byte) error {
		if err := tw.WriteHeader(&tar.Header{Name: "zenconnect-support/" + name, Mode: 0o600, Size: int64(len(b)), ModTime: in.GeneratedAt, Typeflag: tar.TypeReg}); err != nil {
			return err
		}
		_, err := tw.Write(b)
		return err
	}
	files := map[string][]byte{}

	files["README.txt"] = []byte(`ZenConnect support bundle

What is inside
  manifest.json        when and where it was made, software version
  status.json          health of every service, data stores, disks, certificates, and counts of trunks,
                       queues, connections and AI providers by state
  alerts.json          the latest alerts (rule, severity, subject id, value, times; no names)
  backups.json         recent backups and restore drills (no passphrases, no file contents)
  metrics.txt          the /metrics page at the time
  logs.ndjson          the latest warning and error lines from every service
  config-counts.json   how many settings rows each settings table has (counts only, no values)

What is not inside
  Passwords, keys, tokens and other secrets; recordings, transcripts, messages and any customer
  record; e-mail addresses, phone numbers and SIP addresses (replaced by [email], [phone],
  sip:[address]); configuration values; the licensee's name.
`)
	files["manifest.json"] = jsonBytes(map[string]any{
		"format": "zenconnect-support/v1", "generated_at": in.GeneratedAt.UTC(), "version": in.Version,
		"appliance_id": in.ApplianceID, "migrations": in.Migrations, "notes": in.Notes,
	})

	st := map[string]any{}
	if s := in.Snapshot; s != nil {
		svcs := make([]map[string]any, 0, len(s.Services))
		for _, x := range s.Services {
			svcs = append(svcs, map[string]any{"service": x.Name, "group": x.Group, "check": x.Check, "state": x.State, "detail": clean(x.Detail), "latency_ms": x.LatencyMS})
		}
		count := func(n int, f func(i int) string) map[string]int {
			m := map[string]int{}
			for i := 0; i < n; i++ {
				m[f(i)]++
			}
			return m
		}
		disks := make([]map[string]any, 0, len(s.Disks))
		for _, d := range s.Disks {
			disks = append(disks, map[string]any{"disk": d.Name, "total_bytes": d.TotalBytes, "free_bytes": d.FreeBytes})
		}
		certs := make([]map[string]any, 0, len(s.Certs))
		for _, c := range s.Certs {
			certs = append(certs, map[string]any{"file": c.Name, "not_after": c.NotAfter, "error": c.Error})
		}
		waiting, below := 0, 0
		for _, q := range s.Queues {
			waiting += q.Waiting
			if len(q.BelowTarget) > 0 {
				below++
			}
		}
		st = map[string]any{
			"at": s.At, "services": svcs, "postgres": s.Postgres,
			"nats":  map[string]any{"up": s.NATS.Up, "jetstream": s.NATS.JetStream, "storage_used": s.NATS.StorageUsed, "storage_limit": s.NATS.StorageReserved, "connections": s.NATS.Connections, "clients": s.NATS.Clients},
			"disks": disks, "certificates": certs,
			"trunks_by_state":        count(len(s.Trunks), func(i int) string { return s.Trunks[i].State }),
			"connections_by_status":  count(len(s.Connectors), func(i int) string { return s.Connectors[i].Kind + ":" + s.Connectors[i].Status }),
			"ai_providers_by_status": count(len(s.AIProviders), func(i int) string { return s.AIProviders[i].Provider + ":" + s.AIProviders[i].Status }),
			"queues":                 map[string]int{"count": len(s.Queues), "waiting": waiting, "below_target": below},
			"audit_checks_failed":    count(len(s.AuditChecks), func(i int) string { return fmt.Sprint(!s.AuditChecks[i].OK) })["true"],
			"licence":                map[string]any{"state": in.LicenceState, "days_left": in.LicenceDays},
			"collect_errors":         cleanAll(s.CollectErrors),
		}
	}
	files["status.json"] = jsonBytes(st)

	// The summary names trunks, queues and connections, so it is left out.
	al := make([]map[string]any, 0, len(in.Alerts))
	for _, a := range in.Alerts {
		al = append(al, map[string]any{"id": a.ID, "rule": a.Rule, "severity": a.Severity, "state": a.State, "subject": clean(a.Subject),
			"value": clean(a.Value), "started_at": a.StartedAt, "resolved_at": a.ResolvedAt, "company": a.TenantID != ""})
	}
	files["alerts.json"] = jsonBytes(al)

	br := make([]map[string]any, 0, len(in.BackupRuns))
	for _, r := range in.BackupRuns {
		br = append(br, map[string]any{"kind": r.Kind, "started_at": r.StartedAt, "ok": r.OK, "error": clean(r.Error), "size_bytes": r.SizeBytes, "duration_ms": r.DurationMS, "encrypted": r.Encrypted})
	}
	files["backups.json"] = jsonBytes(br)
	files["metrics.txt"] = []byte(redact.Text(string(in.Metrics)))

	var lb bytes.Buffer
	for _, e := range in.Logs {
		b, _ := json.Marshal(map[string]any{"at": e.At, "service": e.Service, "level": e.Level, "message": clean(e.Message)})
		lb.Write(append(b, '\n'))
	}
	files["logs.ndjson"] = lb.Bytes()
	files["config-counts.json"] = jsonBytes(in.ConfigCounts)

	names := make([]string, 0, len(files))
	for n := range files {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		if err := add(n, files[n]); err != nil {
			return err
		}
	}
	if err := tw.Close(); err != nil {
		return err
	}
	return gz.Close()
}

func cleanAll(ss []string) []string {
	out := make([]string, len(ss))
	for i, s := range ss {
		out[i] = clean(s)
	}
	return out
}

// Contains reports whether any file in a bundle contains one of needles (tests and the phase check).
func Contains(b []byte, needles ...string) ([]string, error) {
	gz, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	tr := tar.NewReader(gz)
	var hits []string
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		body, _ := io.ReadAll(tr)
		for _, n := range needles {
			if strings.Contains(string(body), n) {
				hits = append(hits, h.Name+": "+n)
			}
		}
	}
	return hits, nil
}
