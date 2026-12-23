// Package alerts holds the documented alert rules (docs/ops/alerts.md) and the engine that turns a
// condition that holds long enough into a firing alert, resolves it when it clears, records both, and
// hands them to the notifier.
package alerts

import (
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/ops/internal/probe"
)

// Thresholds the rules use. Defaults in DefaultThresholds; services/ops reads overrides from its env.
type Thresholds struct {
	DiskLowPct          float64       // free below this: warning
	DiskCriticalPct     float64       // free below this: critical
	CertWarn            time.Duration // certificate expires within this: warning
	PGConnPct           float64       // connections at or above this share of max: warning
	NATSStoragePct      float64       // JetStream storage at or above this share of its reservation
	QueueWaiting        int           // contacts waiting at or above this: warning
	QueueLongestWait    int           // seconds; longest wait at or above this: warning
	QueueStatsMaxAge    time.Duration // queue stats older than this are ignored (the queue went quiet)
	QueueSilentAfter    time.Duration // no stats for this long while contacts wait: the router has stopped
	TrunkUseMaxAge      time.Duration // calls per trunk older than this are ignored
	PortsPct            float64       // audio ports in use at or above this share: warning
	CPUPct              float64       // processor use at or above this: warning
	MemPct              float64       // memory use at or above this: warning
	TakeoverShown       time.Duration // an unplanned takeover stays an alert for this long
	ValkeyPct           float64       // session store memory at or above this share of its limit
	BackupMaxAge        time.Duration // no successful backup for this long: warning
	RestoreTestMaxAge   time.Duration // no successful restore drill for this long: warning
	LicenceWarnDays     int
	MonitorSourceErrors bool
}

func DefaultThresholds() Thresholds {
	return Thresholds{
		DiskLowPct: 15, DiskCriticalPct: 5, CertWarn: 30 * 24 * time.Hour, PGConnPct: 80, NATSStoragePct: 80,
		QueueWaiting: 10, QueueLongestWait: 300, QueueStatsMaxAge: 5 * time.Minute, QueueSilentAfter: time.Minute,
		TrunkUseMaxAge: 35 * time.Second, ValkeyPct: 80, PortsPct: 80, CPUPct: 85, MemPct: 92, TakeoverShown: 24 * time.Hour,
		BackupMaxAge: 26 * time.Hour, RestoreTestMaxAge: 35 * 24 * time.Hour, LicenceWarnDays: 30, MonitorSourceErrors: true,
	}
}

// Condition is a rule holding for one subject.
type Condition struct {
	TenantID string // "" = the site
	Subject  string
	Summary  string
	Value    string
}

// Rule is one documented alert.
type Rule struct {
	ID       string                                            `json:"id"`
	Severity string                                            `json:"severity"`
	Area     string                                            `json:"area"`
	Title    string                                            `json:"title"`
	When     string                                            `json:"when"`   // the condition in words
	For      time.Duration                                     `json:"-"`      // how long it must hold before firing
	ForText  string                                            `json:"for"`    // same, for the docs and the console
	Action   string                                            `json:"action"` // what to do (runbook)
	Eval     func(s *probe.Snapshot, t Thresholds) []Condition `json:"-"`
}

func site(subject, summary, value string) Condition {
	return Condition{Subject: subject, Summary: summary, Value: value}
}

func pct(v float64) string { return fmt.Sprintf("%.1f%%", v) }

func days(d time.Duration) int { return int(math.Floor(d.Hours() / 24)) }

func dataService(s probe.ServiceStatus) bool { return s.Group == "data" }

// Rules returns the catalogue. Order is the order of docs/ops/alerts.md.
func Rules() []Rule {
	return []Rule{
		{ID: "service_down", Severity: "critical", Area: "Services", Title: "A service is down",
			When: "A ZenConnect service fails its health check (HTTP /healthz, or it is missing from the event bus).", For: time.Minute,
			Action: "Open System status to see which service. `docker compose ps` on the appliance shows if it restarts; its logs are under System > Logs. Restart it with `docker compose up -d <service>`; if it keeps failing, make a support bundle.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				var out []Condition
				for _, x := range s.Services {
					if x.State == probe.Down && !dataService(x) && (!x.Optional || x.SeenUp) {
						out = append(out, site(x.Name, x.Label+" is down: "+nz(x.Detail, "no answer"), x.State))
					}
				}
				return out
			}},
		{ID: "service_degraded", Severity: "warning", Area: "Services", Title: "A service is degraded",
			When: "A service answers but reports that a dependency is not ready (/readyz not ok).", For: 2 * time.Minute,
			Action: "Check the dependency it names (database, event bus, another service) on System status.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				var out []Condition
				for _, x := range s.Services {
					if x.State == probe.Degraded {
						out = append(out, site(x.Name, x.Label+" is degraded: "+nz(x.Detail, "not ready"), x.State))
					}
				}
				return out
			}},
		{ID: "postgres_down", Severity: "critical", Area: "Data", Title: "The database is down",
			When: "PostgreSQL does not answer.", For: 30 * time.Second,
			Action: "Everything stops working without the database. Check the postgres container and the disk; restore from the latest backup only if the data directory is damaged (docs/runbooks/backup-restore.md).",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				if !s.Postgres.Up {
					return []Condition{site("postgres", "PostgreSQL is not answering", "down")}
				}
				return nil
			}},
		{ID: "postgres_connections_high", Severity: "warning", Area: "Data", Title: "Database connections nearly used up",
			When: "Open connections reach 80% of max_connections.", For: 5 * time.Minute,
			Action: "A service may be leaking connections. Find it in System status (connections by service) and restart it; raise max_connections only on a larger appliance.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				p := s.Postgres
				if p.Up && p.MaxConnections > 0 && float64(p.Connections)*100/float64(p.MaxConnections) >= t.PGConnPct {
					v := fmt.Sprintf("%d of %d", p.Connections, p.MaxConnections)
					return []Condition{site("postgres", "Database connections at "+v, v)}
				}
				return nil
			}},
		{ID: "nats_down", Severity: "critical", Area: "Data", Title: "The event bus is down",
			When: "NATS does not answer its health check.", For: 30 * time.Second,
			Action: "Live screens, queues and AI agents depend on the bus. Check the nats container and its disk volume.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				if !s.NATS.Up {
					return []Condition{site("nats", "The event bus (NATS) is not answering", "down")}
				}
				return nil
			}},
		{ID: "nats_storage_high", Severity: "warning", Area: "Data", Title: "Event storage nearly full",
			When: "JetStream storage reaches 80% of what it reserved.", For: 10 * time.Minute,
			Action: "Old events are kept by stream limits; check which stream grows on the NATS monitoring page and free disk space.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				n := s.NATS
				if n.Up && n.StorageReserved > 0 && float64(n.StorageUsed)*100/float64(n.StorageReserved) >= t.NATSStoragePct {
					v := pct(float64(n.StorageUsed) * 100 / float64(n.StorageReserved))
					return []Condition{site("jetstream", "Event storage at "+v, v)}
				}
				return nil
			}},
		{ID: "valkey_down", Severity: "critical", Area: "Data", Title: "The session store is down",
			When: "Valkey does not answer PING.", For: 30 * time.Second,
			Action: "Nobody can sign in to the console while it is down. Check the valkey container.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				for _, x := range s.Services {
					if x.Name == "valkey" && x.State == probe.Down {
						return []Condition{site("valkey", "Valkey is not answering: "+nz(x.Detail, "no answer"), "down")}
					}
				}
				return nil
			}},
		{ID: "session_store_full", Severity: "critical", Area: "Data", Title: "The session store is nearly full",
			When: "The sign-ins in Valkey use 80% of its memory limit, or it has removed some to make room.", For: time.Minute,
			Action: "When it is full nobody can sign in; people already signed in stay. Raise VALKEY_MAXMEMORY (and VALKEY_MEM_LIMIT to twice that) and restart valkey: sign-ins are kept on disk. If it removed sign-ins, its maxmemory-policy must be noeviction.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				v := s.Valkey
				if v.MaxBytes <= 0 {
					return nil
				}
				used := pct(float64(v.UsedBytes) * 100 / float64(v.MaxBytes))
				if v.Evicted > 0 && v.Policy != "noeviction" {
					return []Condition{site("valkey", fmt.Sprintf("The session store removed %d sign-ins to make room (%s full)", v.Evicted, used), used)}
				}
				if float64(v.UsedBytes)*100/float64(v.MaxBytes) >= t.ValkeyPct {
					return []Condition{site("valkey", "The session store is "+used+" full", used)}
				}
				return nil
			}},
		{ID: "disk_space_low", Severity: "warning", Area: "Host", Title: "Disk space low",
			When: "Less than 15% of a disk is free.", For: 5 * time.Minute,
			Action: "Recordings and backups use most space. Check the recording retention, move old backups to other storage, or add disk.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				var out []Condition
				for _, d := range s.Disks {
					if f := d.FreePct(); f < t.DiskLowPct && f >= t.DiskCriticalPct {
						out = append(out, site(d.Name, fmt.Sprintf("Disk %s has %s free", d.Name, pct(f)), pct(f)))
					}
				}
				return out
			}},
		{ID: "disk_space_critical", Severity: "critical", Area: "Host", Title: "Disk nearly full",
			When: "Less than 5% of a disk is free.", For: time.Minute,
			Action: "The database and recordings stop writing when the disk fills. Free space now (old backups first), then fix the cause.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				var out []Condition
				for _, d := range s.Disks {
					if f := d.FreePct(); f < t.DiskCriticalPct {
						out = append(out, site(d.Name, fmt.Sprintf("Disk %s has only %s free", d.Name, pct(f)), pct(f)))
					}
				}
				return out
			}},
		{ID: "server_busy", Severity: "warning", Area: "Host", Title: "The server is close to its limit",
			When: "All processor cores together are 85% busy. Audio starts to break up soon after.", For: 5 * time.Minute,
			Action: "Compare the calls on System > Capacity with the supported size (docs/ops/sizing.md). Move the appliance to a larger server before you add phones, and pause campaigns meanwhile.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				if s.Load != nil && s.Load.CPUPct >= t.CPUPct {
					v := pct(s.Load.CPUPct)
					return []Condition{site("cpu", "The processor is "+v+" busy", v)}
				}
				return nil
			}},
		{ID: "memory_low", Severity: "warning", Area: "Host", Title: "Memory nearly used up",
			When: "92% of the server's memory is in use (not counting what can be freed).", For: 5 * time.Minute,
			Action: "When memory runs out the system stops a service, and calls with it. `docker stats` shows which service uses it; make a support bundle and restart that service in a quiet hour, or add memory.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				if s.Load != nil && s.Load.MemPct() >= t.MemPct {
					v := pct(s.Load.MemPct())
					return []Condition{site("memory", v+" of the memory is in use", v)}
				}
				return nil
			}},
		{ID: "certificate_expiring", Severity: "warning", Area: "Host", Title: "A certificate expires soon",
			When:   "A certificate the appliance serves expires within 30 days.",
			Action: "Renew it (deploy/compose/certs.sh for the built-in ones, or install the company's certificate) and restart the edge.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				var out []Condition
				for _, c := range s.Certs {
					left := c.NotAfter.Sub(s.At)
					if c.Error == "" && left > 0 && left <= t.CertWarn {
						out = append(out, site(c.Name, fmt.Sprintf("Certificate %s expires in %d days", c.Name, days(left)), fmt.Sprintf("%d days", days(left))))
					}
				}
				return out
			}},
		{ID: "certificate_expired", Severity: "critical", Area: "Host", Title: "A certificate has expired",
			When:   "A certificate the appliance serves is past its expiry date.",
			Action: "Phones, browsers and trunks refuse expired certificates. Renew it now.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				var out []Condition
				for _, c := range s.Certs {
					if c.Error == "" && !c.NotAfter.After(s.At) {
						out = append(out, site(c.Name, "Certificate "+c.Name+" expired on "+c.NotAfter.UTC().Format("2006-01-02"), "expired"))
					}
				}
				return out
			}},
		{ID: "certificate_unreadable", Severity: "warning", Area: "Host", Title: "A certificate cannot be read",
			When:   "A certificate file is missing or not a valid certificate.",
			Action: "Check the file in the certs directory; regenerate it with certs.sh.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				var out []Condition
				for _, c := range s.Certs {
					if c.Error != "" {
						out = append(out, site(c.Name, "Certificate "+c.Name+" cannot be read: "+c.Error, "error"))
					}
				}
				return out
			}},
		{ID: "trunk_down", Severity: "critical", Area: "Telephony", Title: "A SIP trunk is down",
			When: "A trunk's registration fails, its carrier stopped answering the regular check, or its line has no link. A trunk that still carries calls is not down.", For: 2 * time.Minute,
			Action: "Calls over this trunk fail or move to the next one in the fallback order. Check Lines > Trunk health for the carrier's answer (e.g. 403 = credentials).",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				var out []Condition
				for _, tr := range s.Trunks {
					if tr.State == "down" || tr.State == "failed" {
						out = append(out, Condition{TenantID: tr.TenantID, Subject: "trunk/" + tr.ID,
							Summary: "Trunk " + tr.Name + " is " + tr.State + nzp(": ", tr.Detail), Value: tr.State})
					}
				}
				return out
			}},
		{ID: "trunk_lines_full", Severity: "warning", Area: "Telephony", Title: "All lines of a SIP trunk are in use",
			When: "The calls on a trunk reach the number the carrier allows (in total, or outgoing).", For: time.Minute,
			Action: "New calls on this trunk are refused until one ends. If it happens often, order more channels from the carrier and raise the trunk's limit. Campaigns leave a share free for normal calls (DIALER_TRUNK_RESERVE_PCT).",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				var out []Condition
				for _, tr := range s.Trunks {
					if tr.UsageAt == nil || s.At.Sub(*tr.UsageAt) > t.TrunkUseMaxAge {
						continue
					}
					v := ""
					if n := tr.In + tr.Out; tr.MaxChannels > 0 && n >= tr.MaxChannels {
						v = fmt.Sprintf("%d of %d calls", n, tr.MaxChannels)
					} else if tr.MaxOutbound > 0 && tr.Out >= tr.MaxOutbound {
						v = fmt.Sprintf("%d of %d outgoing calls", tr.Out, tr.MaxOutbound)
					}
					if v != "" {
						out = append(out, Condition{TenantID: tr.TenantID, Subject: "trunk/" + tr.ID, Summary: "Trunk " + tr.Name + " is full: " + v, Value: v})
					}
				}
				return out
			}},
		{ID: "audio_ports_low", Severity: "warning", Area: "Telephony", Title: "Audio ports nearly used up",
			When: "80% of the audio ports are in use. A new call without a free port is refused (503).", For: 30 * time.Second,
			Action: "Choose the next size with deploy/compose/size.py and open its port range in the firewall (docs/ops/sizing.md).",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				if s.Load != nil && s.Load.PortsPct() >= t.PortsPct {
					v := fmt.Sprintf("%d of %d", s.Load.PortsUsed, s.Load.PortsTotal)
					return []Condition{site("audio_ports", fmt.Sprintf("%s audio ports in use by %d phones and lines", v, s.Load.Legs), v)}
				}
				return nil
			}},
		{ID: "queue_below_target", Severity: "warning", Area: "Contact center", Title: "A queue misses its target",
			When:   "A queue's service level is below its goal, or its abandon rate above its limit (judged by the queue router from 10 contacts a day).",
			Action: "See the wallboard: add agents to the queue or move skills. The alert clears when the queue is on target again.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				var out []Condition
				for _, q := range s.Queues {
					if len(q.BelowTarget) > 0 && s.At.Sub(q.At) <= t.QueueStatsMaxAge {
						out = append(out, Condition{TenantID: q.TenantID, Subject: "queue/" + q.ID,
							Summary: "Queue " + q.Name + " is below target (" + strings.ReplaceAll(strings.Join(q.BelowTarget, ", "), "_", " ") + ")", Value: strings.Join(q.BelowTarget, ",")})
					}
				}
				return out
			}},
		{ID: "queue_waiting_high", Severity: "warning", Area: "Contact center", Title: "Many contacts waiting",
			When: "10 or more contacts wait in a queue, or the longest has waited 5 minutes.", For: 2 * time.Minute,
			Action: "Open the wallboard. Bring agents back from away, or turn on overflow or callbacks for the queue.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				var out []Condition
				for _, q := range s.Queues {
					if s.At.Sub(q.At) <= t.QueueStatsMaxAge && (q.Waiting >= t.QueueWaiting || q.LongestWait >= t.QueueLongestWait) {
						v := fmt.Sprintf("%d waiting, longest %d s", q.Waiting, q.LongestWait)
						out = append(out, Condition{TenantID: q.TenantID, Subject: "queue/" + q.ID, Summary: "Queue " + q.Name + ": " + v, Value: v})
					}
				}
				return out
			}},
		{ID: "queue_no_agents", Severity: "critical", Area: "Contact center", Title: "Contacts waiting with no agent signed in",
			When: "A queue has contacts waiting and no agent logged in to it.", For: 2 * time.Minute,
			Action: "Nobody can answer these contacts. Sign agents in, or set the queue's overflow when no agents.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				var out []Condition
				for _, q := range s.Queues {
					if s.At.Sub(q.At) <= t.QueueStatsMaxAge && q.Waiting > 0 && q.AgentsLoggedIn == 0 {
						v := fmt.Sprintf("%d waiting", q.Waiting)
						out = append(out, Condition{TenantID: q.TenantID, Subject: "queue/" + q.ID, Summary: "Queue " + q.Name + " has " + v + " and no agent logged in", Value: v})
					}
				}
				return out
			}},
		{ID: "queue_updates_stopped", Severity: "critical", Area: "Contact center", Title: "A queue with contacts waiting has gone silent",
			When:   "The queue router reported contacts waiting (it does so every 5 seconds) and then nothing for a minute.",
			Action: "The router may be stuck, and callers may wait without being offered to anyone. Check the acd service and the event bus on System status; `docker compose restart acd` puts waiting calls back in their queues.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				var out []Condition
				for _, q := range s.Queues {
					// after half an hour the calls are gone, or the queue was deleted
					if age := s.At.Sub(q.At); q.Waiting > 0 && age > t.QueueSilentAfter && age < 30*time.Minute {
						out = append(out, Condition{TenantID: q.TenantID, Subject: "queue/" + q.ID,
							Summary: fmt.Sprintf("Queue %s had %d waiting and has sent nothing since %s UTC", q.Name, q.Waiting, q.At.UTC().Format("15:04")), Value: "silent"})
					}
				}
				return out
			}},
		{ID: "ai_provider_failing", Severity: "warning", Area: "AI", Title: "An AI provider is failing",
			When:   "An AI provider key fails its test (AI settings).",
			Action: "AI features fall back to the next model in the list. Check the key and the provider's status in AI settings.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				var out []Condition
				for _, p := range s.AIProviders {
					if p.Status == "failed" {
						out = append(out, Condition{TenantID: p.TenantID, Subject: "ai/" + p.ID,
							Summary: "AI provider " + p.Name + " (" + p.Provider + ") is failing" + nzp(": ", p.Detail), Value: p.Status})
					}
				}
				return out
			}},
		{ID: "connector_down", Severity: "warning", Area: "Integrations", Title: "A connected system is unreachable",
			When: "A connection's health check fails (unreachable, error or sign-in refused).", For: 2 * time.Minute,
			Action: "Screen pops and AI actions on that system stop. Open Integrations for the reason; renew credentials if sign-in was refused.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				var out []Condition
				for _, c := range s.Connectors {
					if c.Status == "unreachable" || c.Status == "error" || c.Status == "auth_failed" {
						out = append(out, Condition{TenantID: c.TenantID, Subject: "connection/" + c.ID,
							Summary: c.Name + " (" + c.Kind + ") is " + strings.ReplaceAll(c.Status, "_", " ") + nzp(": ", c.Detail), Value: c.Status})
					}
				}
				return out
			}},
		{ID: "backup_failed", Severity: "critical", Area: "Backups", Title: "The last backup failed",
			When:   "The latest scheduled backup did not finish.",
			Action: "See System > Backups for the error (often disk space or the backup target not mounted). Run `zenctl backup --scheduled` by hand once fixed.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				if b := s.Backups.LastBackup; b != nil && !b.OK {
					return []Condition{site("backup", "Backup failed: "+nz(b.Error, "unknown error"), "failed")}
				}
				return nil
			}},
		{ID: "backup_overdue", Severity: "warning", Area: "Backups", Title: "No recent backup",
			When:   "No backup has succeeded for 26 hours (backups run daily).",
			Action: "Check that the backup timer runs (`systemctl list-timers zenconnect-backup`) and that the target is mounted.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				b := s.Backups
				if !b.Configured {
					return nil
				}
				if b.LastSuccess == nil {
					return []Condition{site("backup", "No backup has succeeded yet", "never")}
				}
				if age := s.At.Sub(*b.LastSuccess); age > t.BackupMaxAge {
					return []Condition{site("backup", fmt.Sprintf("Last good backup was %d hours ago", int(age.Hours())), fmt.Sprintf("%dh", int(age.Hours())))}
				}
				return nil
			}},
		{ID: "backups_not_configured", Severity: "info", Area: "Backups", Title: "Scheduled backups are not set up",
			When:   "No scheduled backup has ever reported to this appliance.",
			Action: "Set up the backup policy and timers (docs/runbooks/backup-restore.md, section 1).",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				if !s.Backups.Configured {
					return []Condition{site("backup", "Scheduled backups have not run on this appliance", "none")}
				}
				return nil
			}},
		{ID: "restore_test_failed", Severity: "critical", Area: "Backups", Title: "The restore drill failed",
			When:   "The latest monthly restore drill could not restore and check the newest backup.",
			Action: "A backup that does not restore is no backup. See the drill's report on System > Backups, fix it, and run `zenctl restore-test` again.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				if r := s.Backups.LastRestoreTest; r != nil && !r.OK {
					return []Condition{site("restore_test", "Restore drill failed: "+nz(r.Error, "unknown error"), "failed")}
				}
				return nil
			}},
		{ID: "restore_test_overdue", Severity: "warning", Area: "Backups", Title: "No restore drill this month",
			When:   "Backups run but no restore drill has passed for 35 days.",
			Action: "Check the monthly timer (`systemctl list-timers zenconnect-restore-test`) or run `zenctl restore-test`.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				b := s.Backups
				if !b.Configured || b.LastSuccess == nil {
					return nil
				}
				if b.LastRestoreOK == nil {
					return []Condition{site("restore_test", "No restore drill has passed yet", "never")}
				}
				if age := s.At.Sub(*b.LastRestoreOK); age > t.RestoreTestMaxAge {
					return []Condition{site("restore_test", fmt.Sprintf("Last restore drill passed %d days ago", days(age)), fmt.Sprintf("%dd", days(age)))}
				}
				return nil
			}},
		{ID: "standby_not_ready", Severity: "warning", Area: "Standby server", Title: "The standby server could not take over now",
			When: "The other server of the pair does not answer, or its copy of the data is not up to date.", For: 5 * time.Minute,
			Action: "Calls go on, but nothing takes over if this server fails. Run `zenctl ha status` on the standby: it says what it waits for (docs/runbooks/standby-server.md).",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				p := s.Pair
				switch {
				case p == nil || p.Peer.Ready && p.Peer.Reachable:
					return nil
				case !p.Peer.Reachable:
					return []Condition{site("standby", "The standby server "+p.Peer.Name+" does not answer", "gone")}
				}
				return []Condition{site("standby", "The standby server "+p.Peer.Name+" is not ready"+nzp(": ", p.Peer.Role), nz(p.Peer.Role, "not ready"))}
			}},
		{ID: "standby_files_missing", Severity: "warning", Area: "Standby server", Title: "Recordings are on one server only",
			When:   "One of the two servers has recordings, voicemail or call records that it cannot read, so the other has no copy.",
			Action: "The standby takes over all the same, without them. `zenctl ha missing` names them and the server that has them: check its disk soon (docs/runbooks/standby-server.md).",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				if s.Pair == nil {
					return nil
				}
				n := max(s.Pair.Missing, s.Pair.Peer.Missing)
				if n == 0 {
					return nil
				}
				return []Condition{site("files", fmt.Sprintf("Files on one server only: %d", n), fmt.Sprint(n))}
			}},
		{ID: "witness_lost", Severity: "warning", Area: "Standby server", Title: "The witness does not answer",
			When: "The third machine, which decides when the two servers lose sight of each other, cannot be reached.", For: 5 * time.Minute,
			Action: "Calls go on, but as long as it is missing the loss of either server stops everything. Start it, or check TCP port 8120 to it.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				if s.Pair != nil && !s.Pair.Witness.Reachable {
					return []Condition{site("witness", "The witness "+s.Pair.Witness.Name+" does not answer", "gone")}
				}
				return nil
			}},
		{ID: "standby_agent_stopped", Severity: "critical", Area: "Standby server", Title: "The pair's agent does not report",
			When:   "`zenctl ha agent` on the server at work has written no status for a minute.",
			Action: "Without the agent nothing takes over, and this server stops when its lease ends. `systemctl status zenconnect-ha` and `journalctl -u zenconnect-ha`.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				if s.Pair != nil && s.At.Sub(s.Pair.At) > probe.PairMaxAge {
					return []Condition{site("agent", "The pair's agent on "+s.Pair.Node+" has not reported since "+s.Pair.At.UTC().Format("15:04")+" UTC", "silent")}
				}
				return nil
			}},
		{ID: "working_alone", Severity: "critical", Area: "Standby server", Title: "This server works without the others' agreement",
			When:   "An operator told it to go on with `zenctl ha takeover --force --alone`.",
			Action: "If the other server starts to work too, phones reach either of them. Bring the witness or the other server back: this ends by itself then.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				if s.Pair != nil && s.Pair.Alone {
					return []Condition{site("alone", "Server "+s.Pair.Node+" works alone, by order of an operator", "alone")}
				}
				return nil
			}},
		{ID: "standby_took_over", Severity: "warning", Area: "Standby server", Title: "The standby server took over",
			When:   "The server at work failed or was ill within the last 24 hours, and the other one took its place.",
			Action: "Find out why the first server stopped before you need it again. It becomes the standby by itself when it is back.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				if s.Pair == nil || s.Pair.Last == nil {
					return nil
				}
				l := s.Pair.Last
				if l.Reason != "failure" && l.Reason != "sick" && l.Reason != "forced" || s.At.Sub(l.At) > t.TakeoverShown {
					return nil
				}
				return []Condition{site("takeover", fmt.Sprintf("%s took over from %s on %s UTC, after %.0f s without service", l.To, nz(l.From, "the other server"), l.At.UTC().Format("2006-01-02 15:04"), l.Seconds), l.Reason)}
			}},
		{ID: "licence_expiring", Severity: "warning", Area: "Licence", Title: "The licence expires soon, or a limit is near",
			When:   "The licence expires within 30 days, or 90% of a licensed limit is in use.",
			Action: "Ask your supplier for a renewed licence and install it in System > Licence.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				if s.Licence.State == "warning" {
					return []Condition{site("licence", nz(s.Licence.Message, "The licence needs attention"), s.Licence.State)}
				}
				return nil
			}},
		{ID: "licence_breach", Severity: "critical", Area: "Licence", Title: "The licence has expired or a limit is exceeded",
			When:   "The licence is past its expiry date, over a limit, or issued for other hardware. Calls continue; after 30 days nothing more can be added.",
			Action: "Install a new licence in System > Licence. Calls and chats are never cut by the licence.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				if s.Licence.State == "grace" || s.Licence.State == "restricted" {
					return []Condition{site("licence", nz(s.Licence.Message, "The licence is not valid"), s.Licence.State)}
				}
				return nil
			}},
		{ID: "licence_missing", Severity: "info", Area: "Licence", Title: "No licence installed",
			When:   "No licence file is installed (evaluation).",
			Action: "Install the licence file from your supplier in System > Licence.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				if s.Licence.State == "unlicensed" {
					return []Condition{site("licence", "No licence is installed", "unlicensed")}
				}
				return nil
			}},
		{ID: "audit_chain_broken", Severity: "critical", Area: "Security", Title: "The audit log was changed",
			When:   "The latest audit-chain check found a changed, removed or inserted entry.",
			Action: "Treat as a security incident: the check names the first bad entry (Audit log page). Keep the database as it is and compare with the published chain heads.",
			Eval: func(s *probe.Snapshot, _ Thresholds) []Condition {
				var out []Condition
				for _, a := range s.AuditChecks {
					if !a.OK {
						out = append(out, Condition{TenantID: a.TenantID, Subject: "audit_chain", Summary: "Audit check failed: " + nz(a.Problem, "chain broken"), Value: "failed"})
					}
				}
				return out
			}},
		{ID: "monitoring_source_error", Severity: "warning", Area: "Monitoring", Title: "Monitoring cannot read a source",
			When: "The monitor itself cannot read one of its sources (a table, a status file, the bus).", For: 5 * time.Minute,
			Action: "The status shown may be incomplete. The error names the source; check the ops service's logs.",
			Eval: func(s *probe.Snapshot, t Thresholds) []Condition {
				if !t.MonitorSourceErrors {
					return nil
				}
				var out []Condition
				for _, e := range s.CollectErrors {
					src, _, _ := strings.Cut(e, ":")
					out = append(out, site("source/"+src, "Cannot read "+e, "error"))
				}
				return out
			}},
	}
}

func nz(s, d string) string {
	if strings.TrimSpace(s) == "" {
		return d
	}
	return s
}

func nzp(prefix, s string) string {
	if strings.TrimSpace(s) == "" {
		return ""
	}
	return prefix + s
}

// Catalogue returns the rules with ForText filled (for the API and the docs check).
func Catalogue() []Rule {
	rs := Rules()
	for i := range rs {
		if rs[i].For > 0 {
			rs[i].ForText = human(rs[i].For)
		} else {
			rs[i].ForText = "at once"
		}
	}
	return rs
}

func human(d time.Duration) string {
	switch {
	case d%time.Minute != 0:
		return fmt.Sprintf("%d seconds", int(d.Seconds()))
	case d == time.Minute:
		return "1 minute"
	default:
		return fmt.Sprintf("%d minutes", int(d.Minutes()))
	}
}
