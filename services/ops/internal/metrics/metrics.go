// Package metrics renders the appliance's state in the Prometheus text format (GET /metrics), so a
// customer's own monitoring (Prometheus, Zabbix, PRTG, Datadog agent) can scrape one endpoint for every
// service. Each service also keeps its own /healthz and /readyz; services with their own /metrics
// (ai-gateway, voice-agent) are listed with zc_service_metrics_endpoint.
package metrics

import (
	"fmt"
	"io"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/ops/internal/alerts"
	"github.com/khuram2025/zenconnect/services/ops/internal/probe"
)

type writer struct {
	w    io.Writer
	seen map[string]bool
}

func (m *writer) head(name, typ, help string) {
	if m.seen[name] {
		return
	}
	m.seen[name] = true
	fmt.Fprintf(m.w, "# HELP %s %s\n# TYPE %s %s\n", name, help, name, typ)
}

func esc(v string) string {
	v = strings.ReplaceAll(v, `\`, `\\`)
	v = strings.ReplaceAll(v, "\n", `\n`)
	return strings.ReplaceAll(v, `"`, `\"`)
}

func labels(kv ...string) string {
	if len(kv) == 0 {
		return ""
	}
	parts := make([]string, 0, len(kv)/2)
	for i := 0; i+1 < len(kv); i += 2 {
		parts = append(parts, fmt.Sprintf(`%s="%s"`, kv[i], esc(kv[i+1])))
	}
	return "{" + strings.Join(parts, ",") + "}"
}

func (m *writer) g(name, help string, v float64, kv ...string) {
	m.head(name, "gauge", help)
	fmt.Fprintf(m.w, "%s%s %g\n", name, labels(kv...), v)
}

func b2f(b bool) float64 {
	if b {
		return 1
	}
	return 0
}

// Extra is state from outside the snapshot.
type Extra struct {
	Open          []alerts.Alert
	LogStats      map[string]any
	LicenceLimits map[string]int
	LicenceUsage  map[string]int
	OwnMetrics    []string // services with their own /metrics endpoint
	CollectTime   time.Duration
}

// Write renders everything.
func Write(w io.Writer, s *probe.Snapshot, x Extra) {
	m := &writer{w: w, seen: map[string]bool{}}
	if s == nil {
		m.g("zc_ops_ready", "1 once the first check of the appliance has run.", 0)
		return
	}
	m.g("zc_ops_ready", "1 once the first check of the appliance has run.", 1)
	m.g("zc_ops_last_check_timestamp_seconds", "When the appliance was last checked.", float64(s.At.Unix()))
	m.g("zc_ops_check_duration_seconds", "How long the last check took.", x.CollectTime.Seconds())
	m.g("zc_ops_collect_errors", "Monitoring sources that could not be read in the last check.", float64(len(s.CollectErrors)))

	for _, sv := range s.Services {
		for _, st := range []string{probe.Up, probe.Degraded, probe.Down, probe.Unknown} {
			m.g("zc_service_state", "Service health: 1 for the current state (up, degraded, down, unknown).", b2f(sv.State == st), "service", sv.Name, "group", sv.Group, "state", st)
		}
		m.g("zc_service_up", "1 when the service answers its health check (degraded counts as up).", b2f(sv.State == probe.Up || sv.State == probe.Degraded), "service", sv.Name, "group", sv.Group)
		m.g("zc_service_check_seconds", "Time the last health check took.", sv.LatencyMS/1000, "service", sv.Name)
	}
	for _, name := range x.OwnMetrics {
		m.g("zc_service_metrics_endpoint", "Services that also expose their own /metrics.", 1, "service", name)
	}

	m.g("zc_postgres_up", "1 when PostgreSQL answers.", b2f(s.Postgres.Up))
	m.g("zc_postgres_connections", "Open client connections.", float64(s.Postgres.Connections))
	m.g("zc_postgres_max_connections", "max_connections.", float64(s.Postgres.MaxConnections))
	m.g("zc_postgres_database_bytes", "Size of the application database.", float64(s.Postgres.SizeBytes))
	m.g("zc_nats_up", "1 when NATS answers.", b2f(s.NATS.Up))
	m.g("zc_nats_connections", "Clients connected to NATS.", float64(s.NATS.Connections))
	m.g("zc_nats_jetstream_bytes", "JetStream storage in use.", float64(s.NATS.StorageUsed))
	m.g("zc_nats_jetstream_limit_bytes", "JetStream storage limit.", float64(s.NATS.StorageReserved))

	m.g("zc_valkey_used_bytes", "Memory the session store uses.", float64(s.Valkey.UsedBytes))
	m.g("zc_valkey_max_bytes", "The session store's memory limit (0 = none, or not known).", float64(s.Valkey.MaxBytes))
	m.g("zc_valkey_evicted_total", "Sign-ins the session store removed to make room since it started.", float64(s.Valkey.Evicted))

	if l := s.Load; l != nil {
		m.g("zc_host_cpu_percent", "Use of all processor cores together.", l.CPUPct)
		m.g("zc_host_memory_total_bytes", "The server's memory.", float64(l.MemTotal))
		m.g("zc_host_memory_available_bytes", "Memory that is free or can be freed.", float64(l.MemFree))
		if l.PortsTotal > 0 {
			m.g("zc_call_legs", "Phones and outside lines with audio through the relay (a call between two phones is two).", float64(l.Legs))
			m.g("zc_audio_ports_used", "Audio ports in use.", float64(l.PortsUsed))
			m.g("zc_audio_ports", "Audio ports there are.", float64(l.PortsTotal))
		}
	}
	if p := s.Pair; p != nil {
		m.g("zc_standby_ready", "1 when the standby server would take over now.", b2f(p.Peer.Reachable && p.Peer.Ready), "server", p.Peer.Name)
		m.g("zc_standby_witness_up", "1 when the witness of the pair answers.", b2f(p.Witness.Reachable))
		m.g("zc_standby_agent_timestamp_seconds", "When the pair's agent last reported.", float64(p.At.Unix()))
		if p.Last != nil {
			m.g("zc_standby_last_takeover_timestamp_seconds", "When the server at work last changed.", float64(p.Last.At.Unix()), "reason", p.Last.Reason)
			m.g("zc_standby_last_takeover_seconds", "Time without service at the last change.", p.Last.Seconds, "reason", p.Last.Reason)
		}
	}
	for _, d := range s.Disks {
		m.g("zc_disk_total_bytes", "Disk size.", float64(d.TotalBytes), "disk", d.Name)
		m.g("zc_disk_free_bytes", "Free space on the disk.", float64(d.FreeBytes), "disk", d.Name)
	}
	for _, c := range s.Certs {
		if c.Error == "" {
			m.g("zc_certificate_expiry_timestamp_seconds", "When the certificate expires.", float64(c.NotAfter.Unix()), "certificate", c.Name)
		}
	}
	for _, t := range s.Trunks {
		m.g("zc_trunk_up", "1 when the SIP trunk is up.", b2f(t.State == "up"), "tenant", t.TenantID, "trunk", t.Name, "state", t.State)
		if t.UsageAt != nil {
			m.g("zc_trunk_calls", "Calls in progress on the trunk.", float64(t.In), "tenant", t.TenantID, "trunk", t.Name, "direction", "in")
			m.g("zc_trunk_calls", "Calls in progress on the trunk.", float64(t.Out), "tenant", t.TenantID, "trunk", t.Name, "direction", "out")
		}
		if t.MaxChannels > 0 {
			m.g("zc_trunk_max_calls", "Calls the carrier allows at once.", float64(t.MaxChannels), "tenant", t.TenantID, "trunk", t.Name)
		}
	}
	qs := append([]probe.Queue(nil), s.Queues...)
	sort.Slice(qs, func(i, j int) bool { return qs[i].TenantID+qs[i].ID < qs[j].TenantID+qs[j].ID })
	for _, q := range qs {
		m.g("zc_queue_waiting", "Contacts waiting in the queue.", float64(q.Waiting), "tenant", q.TenantID, "queue", q.Name)
		m.g("zc_queue_longest_wait_seconds", "Longest wait in the queue now.", float64(q.LongestWait), "tenant", q.TenantID, "queue", q.Name)
		m.g("zc_queue_agents_logged_in", "Agents logged in to the queue.", float64(q.AgentsLoggedIn), "tenant", q.TenantID, "queue", q.Name)
		m.g("zc_queue_below_target", "1 when the queue misses its service level or abandon target.", b2f(len(q.BelowTarget) > 0), "tenant", q.TenantID, "queue", q.Name)
	}
	for _, c := range s.Connectors {
		m.g("zc_connector_ok", "1 when the connected system's health check passes.", b2f(c.Status == "ok"), "tenant", c.TenantID, "connection", c.Name, "kind", c.Kind, "status", c.Status)
	}
	for _, p := range s.AIProviders {
		m.g("zc_ai_provider_ok", "1 unless the AI provider key failed its last test.", b2f(p.Status != "failed"), "tenant", p.TenantID, "provider", p.Provider, "name", p.Name, "status", p.Status)
	}
	for _, a := range s.AuditChecks {
		m.g("zc_audit_chain_ok", "1 when the latest audit-chain check passed.", b2f(a.OK), "tenant", a.TenantID)
	}
	b := s.Backups
	m.g("zc_backup_configured", "1 once scheduled backups have reported.", b2f(b.Configured))
	if b.LastSuccess != nil {
		m.g("zc_backup_last_success_timestamp_seconds", "When the last backup succeeded.", float64(b.LastSuccess.Unix()))
	}
	if b.LastBackup != nil {
		m.g("zc_backup_last_ok", "1 when the latest backup succeeded.", b2f(b.LastBackup.OK))
		m.g("zc_backup_last_size_bytes", "Size of the latest backup.", float64(b.LastBackup.SizeBytes))
	}
	if b.LastRestoreOK != nil {
		m.g("zc_restore_test_last_success_timestamp_seconds", "When the last restore drill passed.", float64(b.LastRestoreOK.Unix()))
	}
	if r := b.LastRestoreTest; r != nil {
		m.g("zc_restore_test_last_ok", "1 when the latest restore drill passed.", b2f(r.OK))
		m.g("zc_restore_test_last_duration_seconds", "How long the latest restore drill took.", float64(r.DurationMS)/1000)
	}
	for _, st := range []string{"unlicensed", "valid", "warning", "grace", "restricted"} {
		m.g("zc_licence_state", "Licence state: 1 for the current one.", b2f(s.Licence.State == st), "state", st)
	}
	if s.Licence.DaysLeft != nil {
		m.g("zc_licence_days_left", "Days until the licence expires (negative once expired).", float64(*s.Licence.DaysLeft))
	}
	for k, v := range x.LicenceLimits {
		m.g("zc_licence_limit", "Licensed amount.", float64(v), "resource", k)
	}
	for k, v := range x.LicenceUsage {
		m.g("zc_licence_used", "Amount in use.", float64(v), "resource", k)
	}

	counts := map[string]int{}
	for _, r := range alerts.Rules() {
		counts[r.ID+"|"+r.Severity] = 0
	}
	for _, a := range x.Open {
		counts[a.Rule+"|"+a.Severity]++
	}
	keys := make([]string, 0, len(counts))
	for k := range counts {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		rule, sev, _ := strings.Cut(k, "|")
		m.g("zc_alerts_firing", "Alerts firing now, by rule.", float64(counts[k]), "rule", rule, "severity", sev)
	}
	if x.LogStats != nil {
		if v, ok := x.LogStats["bytes"].(int64); ok {
			m.g("zc_logs_stored_bytes", "Size of the central log store.", float64(v))
		}
		if v, ok := x.LogStats["dropped"].(int64); ok {
			m.g("zc_logs_dropped_total", "Log lines that could not be stored.", float64(v))
		}
	}
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	m.g("zc_ops_heap_bytes", "Heap in use by the ops service.", float64(ms.HeapInuse))
	m.g("zc_ops_goroutines", "Goroutines in the ops service.", float64(runtime.NumGoroutine()))
}
