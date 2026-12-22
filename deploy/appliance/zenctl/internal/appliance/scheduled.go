package appliance

import (
	"archive/tar"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Scheduled backups and the monthly restore drill (build plan P6-03).
//
// A policy file (default <root>/backup-policy.json) names the customer's backup target: a local
// directory, usually a mounted NAS share or a second disk. Backups are always encrypted. Each run
// writes a status file under <root>/backups/status/runs/ (format zenconnect-backup-run/v1); the
// ops service reads that directory, shows the runs on System > Backups and raises the
// backup_failed, backup_overdue, restore_test_failed and restore_test_overdue alerts.
// deploy/appliance/systemd has the timers (daily backup, monthly drill).

const (
	PolicyFormat  = "zenconnect-backup-policy/v1"
	RunFormat     = "zenconnect-backup-run/v1"
	PolicyName    = "backup-policy.json"
	DefaultDrill  = 2 * time.Hour
	scheduledGlob = "zenconnect-*.zcbackup"
)

// Policy is the scheduled backup policy.
type Policy struct {
	Format string `json:"format"`
	// TargetDir receives the backup files (must exist: a mount point that is missing is an error,
	// not a reason to fill the system disk).
	TargetDir string `json:"target_dir"`
	// PassphraseFile holds the encryption passphrase (mode 0600 or stricter). Keep a copy off the
	// appliance: without it a backup cannot be restored.
	PassphraseFile string `json:"passphrase_file"`
	KeepDaily      int    `json:"keep_daily"`   // newest backups to keep (default 7)
	KeepMonthly    int    `json:"keep_monthly"` // plus the newest backup of each of the last N months (default 3)
	// MinFreePct: refuse to start when the target has less free space (default 5).
	MinFreePct float64 `json:"min_free_pct"`
	// DrillMaxMinutes is the restore drill's time target (default 120).
	DrillMaxMinutes int `json:"drill_max_minutes"`
	// KeepRuns is how many status files to keep (default 400).
	KeepRuns int `json:"keep_runs"`
}

// LoadPolicy reads and checks a policy file.
func LoadPolicy(path string) (*Policy, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("no backup policy at %s (see docs/runbooks/backup-restore.md, section 1)", path)
		}
		return nil, err
	}
	p := &Policy{}
	dec := json.NewDecoder(strings.NewReader(string(b)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(p); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if p.Format != PolicyFormat {
		return nil, fmt.Errorf("%s: format must be %q", path, PolicyFormat)
	}
	if !filepath.IsAbs(p.TargetDir) || !filepath.IsAbs(p.PassphraseFile) {
		return nil, fmt.Errorf("%s: target_dir and passphrase_file must be absolute paths", path)
	}
	if p.KeepDaily == 0 {
		p.KeepDaily = 7
	}
	var present map[string]json.RawMessage
	_ = json.Unmarshal(b, &present)
	if _, ok := present["keep_monthly"]; !ok {
		p.KeepMonthly = 3 // 0 is a valid choice (no monthly copies), so only a missing value gets the default
	}
	if p.MinFreePct == 0 {
		p.MinFreePct = 5
	}
	if p.DrillMaxMinutes == 0 {
		p.DrillMaxMinutes = int(DefaultDrill / time.Minute)
	}
	if p.KeepRuns == 0 {
		p.KeepRuns = 400
	}
	if p.KeepDaily < 1 || p.KeepDaily > 365 || p.KeepMonthly < 0 || p.KeepMonthly > 120 || p.MinFreePct < 0 || p.MinFreePct > 90 || p.DrillMaxMinutes < 1 {
		return nil, fmt.Errorf("%s: keep_daily 1-365, keep_monthly 0-120, min_free_pct 0-90, drill_max_minutes >= 1", path)
	}
	return p, nil
}

// readPassphrase reads the policy's passphrase file, refusing one others can read.
func (p *Policy) readPassphrase() (string, error) {
	st, err := os.Stat(p.PassphraseFile)
	if err != nil {
		return "", fmt.Errorf("passphrase file: %w", err)
	}
	if st.Mode().Perm()&0o077 != 0 {
		return "", fmt.Errorf("passphrase file %s must not be readable by others (chmod 600)", p.PassphraseFile)
	}
	b, err := os.ReadFile(p.PassphraseFile)
	if err != nil {
		return "", err
	}
	pass := strings.TrimRight(string(b), "\r\n")
	if len(pass) < 12 {
		return "", errors.New("the backup passphrase must have at least 12 characters")
	}
	return pass, nil
}

// RunStatus is one scheduled backup or restore drill, as ops reads it.
type RunStatus struct {
	Format     string         `json:"format"`
	ID         string         `json:"id"`
	Kind       string         `json:"kind"` // backup, restore_test, restore
	StartedAt  time.Time      `json:"started_at"`
	FinishedAt *time.Time     `json:"finished_at"`
	OK         bool           `json:"ok"`
	Error      string         `json:"error"`
	File       string         `json:"file"`
	SizeBytes  int64          `json:"size_bytes"`
	SHA256     string         `json:"sha256"`
	Encrypted  *bool          `json:"encrypted"`
	DurationMS int64          `json:"duration_ms"`
	Report     map[string]any `json:"report"`
}

func (m *Manager) StatusDir() string { return filepath.Join(m.backupDir(), "status") }

// PolicyPath is the default policy file.
func (m *Manager) PolicyPath() string { return filepath.Join(m.Root, PolicyName) }

func newRunID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b[:])
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

// writeRun stores a status file atomically (0644: it holds no secrets, and ops reads it) and keeps
// the newest keep files.
// RestorePart is one part of a restore with the time it took.
type RestorePart struct {
	Name    string  `json:"name"` // unpack, stop, files, database, start, checks
	Seconds float64 `json:"seconds"`
}

// restoreParts times the parts of a restore one after another.
type restoreParts struct {
	list []RestorePart
	last time.Time
}

func newRestoreParts() *restoreParts { return &restoreParts{last: time.Now()} }

// done ends the part that ran since the last call.
func (s *restoreParts) done(name string) {
	now := time.Now()
	s.list = append(s.list, RestorePart{Name: name, Seconds: math.Round(now.Sub(s.last).Seconds()*10) / 10})
	s.last = now
}

func (m *Manager) writeRun(rs *RunStatus, keep int) error {
	dir := filepath.Join(m.StatusDir(), "runs")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(rs, "", "  ")
	name := rs.StartedAt.UTC().Format("20060102T150405Z") + "-" + rs.Kind + "-" + rs.ID[:8] + ".json"
	tmp := filepath.Join(dir, "."+name+".tmp")
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmp, filepath.Join(dir, name)); err != nil {
		return err
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*.json"))
	sort.Strings(files)
	for len(files) > keep && keep > 0 {
		os.Remove(files[0])
		files = files[1:]
	}
	return nil
}

func freePct(dir string) (float64, error) {
	total, free, err := diskSpace(dir)
	if err != nil || total == 0 {
		return 100, err
	}
	return float64(free) * 100 / float64(total), nil
}

func isDir(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

// ScheduledBackup runs one backup under the policy, prunes old ones and writes the status file
// (also when it fails). It returns the status and the error that made it fail.
func (m *Manager) ScheduledBackup(ctx context.Context, p *Policy) (*RunStatus, error) {
	start := m.now().UTC()
	rs := &RunStatus{Format: RunFormat, ID: newRunID(), Kind: "backup", StartedAt: start, Report: map[string]any{}}
	enc := true
	rs.Encrypted = &enc
	err := func() error {
		if !isDir(p.TargetDir) {
			return fmt.Errorf("backup target %s is not there (not mounted?)", p.TargetDir)
		}
		if f, err := freePct(p.TargetDir); err == nil && f < p.MinFreePct {
			return fmt.Errorf("backup target %s has only %.1f%% free (policy needs %.0f%%)", p.TargetDir, f, p.MinFreePct)
		}
		pass, err := p.readPassphrase()
		if err != nil {
			return err
		}
		host, _ := os.Hostname()
		name := fmt.Sprintf("zenconnect-%s-%s.zcbackup", sanitizeHost(host), start.Format("20060102T150405Z"))
		out := filepath.Join(p.TargetDir, name)
		bm, err := m.Backup(ctx, out, pass)
		if err != nil {
			return err
		}
		sum, n, err := sha256File(out)
		if err != nil {
			return err
		}
		rs.File, rs.SizeBytes, rs.SHA256 = name, n, sum
		rs.Report["version"] = bm.Version
		rs.Report["files"] = len(bm.Files)
		removed := pruneScheduled(p.TargetDir, p.KeepDaily, p.KeepMonthly)
		rs.Report["pruned"] = len(removed)
		return nil
	}()
	end := m.now().UTC()
	rs.FinishedAt, rs.DurationMS, rs.OK = &end, end.Sub(start).Milliseconds(), err == nil
	if err != nil {
		rs.Error = oneLine(err.Error())
	}
	if werr := m.writeRun(rs, p.KeepRuns); werr != nil && err == nil {
		err = fmt.Errorf("backup written but its status could not be saved: %w", werr)
	}
	return rs, err
}

var hostRE = regexp.MustCompile(`[^A-Za-z0-9-]+`)

func sanitizeHost(h string) string {
	h = strings.Trim(hostRE.ReplaceAllString(h, "-"), "-")
	if h == "" {
		return "appliance"
	}
	if len(h) > 40 {
		h = h[:40]
	}
	return h
}

func oneLine(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if len(s) > 900 {
		s = s[:900]
	}
	return s
}

var stampRE = regexp.MustCompile(`-(\d{8}T\d{6}Z)\.zcbackup$`)

// scheduledFiles lists the target's scheduled backups, newest first.
func scheduledFiles(dir string) []string {
	files, _ := filepath.Glob(filepath.Join(dir, scheduledGlob))
	var out []string
	for _, f := range files {
		if stampRE.MatchString(f) {
			out = append(out, f)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return stampRE.FindStringSubmatch(out[i])[1] > stampRE.FindStringSubmatch(out[j])[1]
	})
	return out
}

// pruneScheduled keeps the newest keepDaily backups plus the newest of each of the last
// keepMonthly months, and removes the other scheduled backups (never other files).
func pruneScheduled(dir string, keepDaily, keepMonthly int) []string {
	files := scheduledFiles(dir)
	keep := map[string]bool{}
	for i, f := range files {
		if i < keepDaily {
			keep[f] = true
		}
	}
	months := map[string]bool{}
	for _, f := range files {
		month := stampRE.FindStringSubmatch(f)[1][:6]
		if !months[month] && len(months) < keepMonthly {
			months[month] = true
			keep[f] = true
		}
	}
	var removed []string
	for _, f := range files {
		if !keep[f] && os.Remove(f) == nil {
			removed = append(removed, filepath.Base(f))
		}
	}
	return removed
}

// ScratchDB is a throwaway, network-less PostgreSQL the restore drill restores into.
type ScratchDB interface {
	Restore(ctx context.Context, roles, dump io.Reader) error
	Query(ctx context.Context, sql string) (string, error)
	Close(ctx context.Context) error
}

// DrillRuntime starts scratch databases (the docker runtime does; tests use a fake).
type DrillRuntime interface {
	ScratchDatabase(ctx context.Context, superuser string) (ScratchDB, error)
}

// Tables whose rows the drill counts (those that exist in the backup).
var drillTables = []string{"tenants", "web_users", "sip_subscribers", "sip_trunks", "did_numbers", "acd_queues",
	"acd_agents", "ivr_flows", "ai_agents", "cdrs", "rpt_conversations", "audit_log", "cfg_changes"}

// RestoreTest restores the newest scheduled backup into a scratch database, checks it and writes
// the status file. It fails when the restore or a check fails, or when it took longer than the
// policy's drill target.
func (m *Manager) RestoreTest(ctx context.Context, p *Policy, file string) (*RunStatus, error) {
	start := m.now().UTC()
	rs := &RunStatus{Format: RunFormat, ID: newRunID(), Kind: "restore_test", StartedAt: start, Report: map[string]any{}}
	target := time.Duration(p.DrillMaxMinutes) * time.Minute
	rs.Report["target_minutes"] = p.DrillMaxMinutes
	err := func() error {
		if file == "" {
			files := scheduledFiles(p.TargetDir)
			if len(files) == 0 {
				return fmt.Errorf("no scheduled backup in %s to test", p.TargetDir)
			}
			file = files[0]
		}
		rs.File = filepath.Base(file)
		pass, err := p.readPassphrase()
		if err != nil {
			return err
		}
		enc := IsEncryptedBackup(file)
		rs.Encrypted = &enc
		if sum, n, err := sha256File(file); err == nil {
			rs.SHA256, rs.SizeBytes = sum, n
		}
		t0, parts := time.Now(), newRestoreParts()
		defer func() { rs.Report["steps"] = parts.list }()
		dir, bm, err := extractBackup(file, pass, filepath.Join(m.Root, "tmp"))
		if err != nil {
			return fmt.Errorf("unpack: %w", err)
		}
		defer os.RemoveAll(dir)
		rs.Report["backup_version"] = bm.Version
		rs.Report["backup_created"] = bm.Created
		rs.Report["unpack_seconds"] = int(time.Since(t0).Seconds())
		parts.done("unpack")

		// Site files the new hardware needs.
		env, err := ReadEnv(filepath.Join(dir, "config", ".env"))
		if err != nil {
			return errors.New("the backup has no .env: a restore onto new hardware would not start")
		}
		cfg, cerr := LoadConfig(m.stackDir())
		superuser := ""
		if cerr == nil {
			superuser = env[cfg.Database.UserEnv]
		}
		if superuser == "" {
			superuser = env["POSTGRES_USER"]
		}
		if superuser == "" {
			return errors.New("the backup's .env names no database superuser")
		}

		// Volumes: every tar must read to the end.
		vols := map[string]any{}
		vfiles, _ := filepath.Glob(filepath.Join(dir, "volumes", "*.tar"))
		for _, vf := range vfiles {
			n, size, err := checkTar(vf)
			if err != nil {
				return fmt.Errorf("volume %s: %w", filepath.Base(vf), err)
			}
			vols[strings.TrimSuffix(filepath.Base(vf), ".tar")] = map[string]int64{"files": int64(n), "bytes": size}
		}
		rs.Report["volumes"] = vols
		parts.done("files")

		// Database: restore into a scratch PostgreSQL, then count.
		rt, _, err := m.runtime()
		if err != nil {
			return err
		}
		dr, ok := rt.(DrillRuntime)
		if !ok {
			return errors.New("this runtime cannot start a scratch database")
		}
		t1 := time.Now()
		db, err := dr.ScratchDatabase(ctx, superuser)
		if err != nil {
			return fmt.Errorf("scratch database: %w", err)
		}
		defer db.Close(context.WithoutCancel(ctx))
		roles, err := os.Open(filepath.Join(dir, "db", "roles.sql"))
		if err != nil {
			return err
		}
		defer roles.Close()
		dump, err := os.Open(filepath.Join(dir, "db", "database.dump"))
		if err != nil {
			return err
		}
		defer dump.Close()
		if err := db.Restore(ctx, roles, dump); err != nil {
			return fmt.Errorf("database restore: %w", err)
		}
		rs.Report["db_restore_seconds"] = int(time.Since(t1).Seconds())
		parts.done("database")
		checks, err := drillChecks(ctx, db)
		parts.done("checks")
		for k, v := range checks {
			rs.Report[k] = v
		}
		if err != nil {
			return err
		}
		return nil
	}()
	end := m.now().UTC()
	took := end.Sub(start)
	rs.FinishedAt, rs.DurationMS = &end, took.Milliseconds()
	rs.Report["within_target"] = took <= target
	if err == nil && took > target {
		err = fmt.Errorf("the drill took %s, longer than the %s target", took.Round(time.Second), target)
	}
	rs.OK = err == nil
	if err != nil {
		rs.Error = oneLine(err.Error())
	}
	if werr := m.writeRun(rs, p.KeepRuns); werr != nil && err == nil {
		err = fmt.Errorf("drill passed but its status could not be saved: %w", werr)
	}
	return rs, err
}

func checkTar(p string) (int, int64, error) {
	f, err := os.Open(p)
	if err != nil {
		return 0, 0, err
	}
	defer f.Close()
	tr := tar.NewReader(f)
	n, size := 0, int64(0)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return n, size, nil
		}
		if err != nil {
			return n, size, err
		}
		c, err := io.Copy(io.Discard, tr)
		if err != nil {
			return n, size, err
		}
		if h.Typeflag == tar.TypeReg {
			n++
			size += c
		}
	}
}

// drillChecks queries the restored database: tables exist, the app role and its row-level
// security are there, and the main tables have rows (counted, reported).
func drillChecks(ctx context.Context, db ScratchDB) (map[string]any, error) {
	out := map[string]any{}
	q := func(sql string) (string, error) { return db.Query(ctx, sql) }
	tables, err := q("SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")
	if err != nil {
		return out, fmt.Errorf("check tables: %w", err)
	}
	nt, _ := strconv.Atoi(strings.TrimSpace(tables))
	out["tables"] = nt
	if nt == 0 {
		return out, errors.New("the restored database has no tables")
	}
	if v, err := q("SELECT count(*) FROM pg_class WHERE relkind = 'r' AND relforcerowsecurity"); err == nil {
		out["forced_rls_tables"], _ = strconv.Atoi(strings.TrimSpace(v))
	}
	if v, err := q("SELECT coalesce(max(version), '') FROM schema_migrations"); err == nil {
		out["schema"] = strings.TrimSpace(v)
	}
	// Exact row counts of the main tables that exist.
	list := "'" + strings.Join(drillTables, "','") + "'"
	v, err := q(`SELECT string_agg(t || '=' || (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM public.%I', t), false, true, '')))[1]::text, ',' ORDER BY t)
		FROM unnest(ARRAY[` + list + `]) AS t WHERE to_regclass('public.' || t) IS NOT NULL`)
	if err != nil {
		return out, fmt.Errorf("count rows: %w", err)
	}
	rows := map[string]int{}
	total := 0
	for _, kv := range strings.Split(strings.TrimSpace(v), ",") {
		k, val, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		n, _ := strconv.Atoi(val)
		rows[k] = n
		total += n
	}
	out["rows"] = rows
	out["rows_counted"] = total
	return out, nil
}
