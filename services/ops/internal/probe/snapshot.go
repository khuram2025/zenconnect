// Package probe collects the appliance's state: every service's health, the data plane, disk,
// certificates, and (from the database and the event bus) trunks, queues, AI providers, connectors,
// backups, the licence and the audit chain. The result is a Snapshot that the alert rules read and the
// System status page shows.
package probe

import "time"

// Service states.
const (
	Up       = "up"
	Degraded = "degraded"
	Down     = "down"
	Unknown  = "unknown"
)

// ServiceStatus is one service's health.
type ServiceStatus struct {
	Name      string  `json:"name"`
	Group     string  `json:"group"` // data, telephony, contact_center, ai, apps
	Label     string  `json:"label"`
	Check     string  `json:"check"` // http, bus, sip, resp, host, ng, stun
	State     string  `json:"state"`
	Detail    string  `json:"detail,omitempty"`
	LatencyMS float64 `json:"latency_ms"`
	Optional  bool    `json:"optional,omitempty"` // only alert when it was seen up before (profiles, optional services)
	SeenUp    bool    `json:"-"`
}

// Disk is a filesystem the appliance writes to.
type Disk struct {
	Name       string `json:"name"`
	Path       string `json:"-"`
	TotalBytes uint64 `json:"total_bytes"`
	FreeBytes  uint64 `json:"free_bytes"`
}

// FreePct is the free share in percent.
func (d Disk) FreePct() float64 {
	if d.TotalBytes == 0 {
		return 100
	}
	return float64(d.FreeBytes) * 100 / float64(d.TotalBytes)
}

// Cert is a certificate the appliance serves.
type Cert struct {
	Name     string    `json:"name"`
	Subject  string    `json:"subject"`
	NotAfter time.Time `json:"not_after"`
	Error    string    `json:"error,omitempty"`
}

// Trunk is one company's SIP trunk.
type Trunk struct {
	TenantID string    `json:"tenant_id"`
	ID       string    `json:"id"`
	Name     string    `json:"name"`
	State    string    `json:"state"` // up, down, degraded, registering, failed, unknown (sip_trunk_status, trunk_samples)
	Detail   string    `json:"detail,omitempty"`
	Since    time.Time `json:"since"`
	// Call limits (0 = none) and the calls in progress, reported by the phone system every 10 s.
	MaxChannels int        `json:"max_channels,omitempty"`
	MaxOutbound int        `json:"max_outbound,omitempty"`
	In          int        `json:"calls_in"`
	Out         int        `json:"calls_out"`
	UsageAt     *time.Time `json:"usage_at,omitempty"` // nil: never reported
}

// TrunkUse is the calls in progress on one trunk (zc.<tid>.pbx.trunk.usage).
type TrunkUse struct {
	In, Out int
	At      time.Time
}

// Queue is the latest stats event of one queue.
type Queue struct {
	TenantID       string    `json:"tenant_id"`
	ID             string    `json:"id"`
	Name           string    `json:"name"`
	Waiting        int       `json:"waiting"`
	LongestWait    int       `json:"longest_wait_seconds"`
	AgentsLoggedIn int       `json:"agents_logged_in"`
	BelowTarget    []string  `json:"below_target"`
	At             time.Time `json:"at"`
}

// Connector is one company's connection to an outside system.
type Connector struct {
	TenantID string `json:"tenant_id"`
	ID       string `json:"id"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
	Status   string `json:"status"` // ok, unreachable, error, auth_failed, unchecked
	Detail   string `json:"detail,omitempty"`
}

// AIProvider is a configured AI provider key (tenant "" = the site's).
type AIProvider struct {
	TenantID string `json:"tenant_id,omitempty"`
	ID       string `json:"id"`
	Name     string `json:"name"`
	Provider string `json:"provider"`
	Status   string `json:"status"` // untested, ok, failed
	Detail   string `json:"detail,omitempty"`
}

// AuditCheck is a company's latest audit-chain check (074).
type AuditCheck struct {
	TenantID string    `json:"tenant_id"`
	OK       bool      `json:"ok"`
	At       time.Time `json:"at"`
	Problem  string    `json:"problem,omitempty"`
}

// BackupRun is a scheduled backup or restore drill (ops_backup_runs, written by zenctl on the host).
type BackupRun struct {
	ID         string         `json:"id"`
	Kind       string         `json:"kind"` // backup, restore_test, takeover
	StartedAt  time.Time      `json:"started_at"`
	FinishedAt *time.Time     `json:"finished_at,omitempty"`
	OK         bool           `json:"ok"`
	Error      string         `json:"error,omitempty"`
	FileName   string         `json:"file_name,omitempty"`
	SizeBytes  int64          `json:"size_bytes,omitempty"`
	SHA256     string         `json:"sha256,omitempty"`
	Encrypted  *bool          `json:"encrypted,omitempty"`
	DurationMS int64          `json:"duration_ms,omitempty"`
	Report     map[string]any `json:"report,omitempty"`
}

// Backups is what the alerts need to know about backups.
type Backups struct {
	Configured      bool       `json:"configured"` // a schedule has written at least one status
	LastBackup      *BackupRun `json:"last_backup,omitempty"`
	LastSuccess     *time.Time `json:"last_success,omitempty"`
	LastRestoreTest *BackupRun `json:"last_restore_test,omitempty"`
	LastRestoreOK   *time.Time `json:"last_restore_ok,omitempty"`
	LastRecovery    *BackupRun `json:"last_recovery,omitempty"` // a whole server restored from a backup
}

// LicenceInfo is the part of the licence status the alerts read.
type LicenceInfo struct {
	State    string `json:"state"`
	DaysLeft *int   `json:"days_left,omitempty"`
	Message  string `json:"message,omitempty"`
}

// Postgres, NATS and Valkey figures.
type Postgres struct {
	Up             bool  `json:"up"`
	Connections    int   `json:"connections"`
	MaxConnections int   `json:"max_connections"`
	SizeBytes      int64 `json:"size_bytes"`
}

// Valkey holds the console's sign-ins. MaxBytes 0 = no limit set, or the figures could not be read.
type Valkey struct {
	UsedBytes int64  `json:"used_bytes"`
	MaxBytes  int64  `json:"max_bytes"`
	Policy    string `json:"policy"`
	Evicted   int64  `json:"evicted"` // sign-ins removed to make room since it started
}

type NATS struct {
	Up              bool     `json:"up"`
	JetStream       bool     `json:"jetstream"`
	StorageUsed     int64    `json:"storage_used"`
	StorageReserved int64    `json:"storage_reserved"`
	Connections     int      `json:"connections"`
	Clients         []string `json:"clients"`
}

// Snapshot is the appliance's state at one moment.
type Snapshot struct {
	At          time.Time       `json:"at"`
	Services    []ServiceStatus `json:"services"`
	Postgres    Postgres        `json:"postgres"`
	NATS        NATS            `json:"nats"`
	Valkey      Valkey          `json:"valkey"`
	Disks       []Disk          `json:"disks"`
	Certs       []Cert          `json:"certificates"`
	Trunks      []Trunk         `json:"trunks"`
	Queues      []Queue         `json:"queues"`
	Connectors  []Connector     `json:"connectors"`
	AIProviders []AIProvider    `json:"ai_providers"`
	AuditChecks []AuditCheck    `json:"audit_checks"`
	Backups     Backups         `json:"backups"`
	Licence     LicenceInfo     `json:"licence"`
	// Load: nil when the host-network helper is not used or does not report.
	Load *Load `json:"load,omitempty"`
	// Pair: nil without a standby server.
	Pair *Pair `json:"pair,omitempty"`
	// Errors while collecting (a source that could not be read is reported, not guessed).
	CollectErrors []string `json:"collect_errors,omitempty"`
	// CompaniesUnread: trunks, connectors, AI providers and audit checks could not be read this time. Their
	// absence says nothing, so their alerts stay as they are.
	CompaniesUnread bool `json:"-"`
	// PairUnread: the same for the pair.
	PairUnread bool `json:"-"`
}
