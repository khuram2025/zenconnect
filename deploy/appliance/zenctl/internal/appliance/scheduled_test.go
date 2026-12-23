package appliance

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeRT is a Runtime + DrillRuntime that dumps fixed bytes and "restores" into memory.
type fakeRT struct {
	dumpErr   error
	restored  []byte
	restoreFn func(dump []byte) error
	queries   []string
	closed    bool
	user      string
}

func (f *fakeRT) LoadImages(context.Context, string) error                    { return nil }
func (f *fakeRT) RemoveImages(context.Context, string) error                  { return nil }
func (f *fakeRT) Up(context.Context, []string, time.Duration) error           { return nil }
func (f *fakeRT) Down(context.Context) error                                  { return nil }
func (f *fakeRT) Run(context.Context, []string) error                         { return nil }
func (f *fakeRT) RestoreDatabase(context.Context, io.Reader, io.Reader) error { return nil }
func (f *fakeRT) ImportVolume(context.Context, string, io.Reader) error       { return nil }
func (f *fakeRT) RemoveVolume(context.Context, string) error                  { return nil }
func (f *fakeRT) DumpDatabase(_ context.Context, roles, dump io.Writer) error {
	if f.dumpErr != nil {
		return f.dumpErr
	}
	io.WriteString(roles, "CREATE ROLE zen_app;\n")
	io.WriteString(dump, "PGDMP-fake-dump")
	return nil
}
func (f *fakeRT) ExportVolume(_ context.Context, name string, w io.Writer) error {
	tw := tar.NewWriter(w)
	body := []byte("voicemail of " + name)
	tw.WriteHeader(&tar.Header{Name: "./vm.wav", Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg})
	tw.Write(body)
	return tw.Close()
}
func (f *fakeRT) ScratchDatabase(_ context.Context, user string) (ScratchDB, error) {
	f.user = user
	return f, nil
}
func (f *fakeRT) Restore(_ context.Context, roles, dump io.Reader) error {
	b, _ := io.ReadAll(dump)
	f.restored = b
	if f.restoreFn != nil {
		return f.restoreFn(b)
	}
	return nil
}
func (f *fakeRT) Query(_ context.Context, q string) (string, error) {
	f.queries = append(f.queries, q)
	switch {
	case strings.Contains(q, "pg_tables"):
		return "142\n", nil
	case strings.Contains(q, "relforcerowsecurity"):
		return "120\n", nil
	case strings.Contains(q, "schema_migrations"):
		return "094_config_history\n", nil
	case strings.Contains(q, "string_agg"):
		return "acd_queues=3,tenants=2\n", nil
	}
	return "", errors.New("unexpected query")
}
func (f *fakeRT) Close(context.Context) error { f.closed = true; return nil }

func scheduledSetup(t *testing.T) (*Manager, *fakeRT, *Policy, *time.Time) {
	t.Helper()
	root := t.TempDir()
	stack := filepath.Join(root, "stack")
	write(t, filepath.Join(stack, ConfigName), `{"project":"zctest","compose_files":["docker-compose.yml"],"persistent_files":[".env"],"start":[{"up":[]}],
		"database":{"service":"postgres","user_env":"POSTGRES_USER","db_env":"POSTGRES_DB","volume":"pgdata"},"volumes":["zc_voicemail"],"tool_service":"postgres"}`, 0o644)
	write(t, filepath.Join(stack, ".env"), "POSTGRES_USER=zen_admin\nPOSTGRES_DB=zenconnect\nPOSTGRES_PASSWORD=x\n", 0o600)
	write(t, filepath.Join(root, "state.json"), `{"current":"1.0.0","phase":"idle"}`, 0o600)
	target := filepath.Join(root, "nas")
	os.MkdirAll(target, 0o700)
	pass := filepath.Join(root, "backup.pass")
	write(t, pass, "correct horse battery staple\n", 0o600)
	pol := filepath.Join(root, PolicyName)
	write(t, pol, `{"format":"zenconnect-backup-policy/v1","target_dir":"`+target+`","passphrase_file":"`+pass+`","keep_daily":2,"keep_monthly":1}`, 0o600)
	p, err := LoadPolicy(pol)
	if err != nil {
		t.Fatal(err)
	}
	rt := &fakeRT{}
	now := time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC)
	m := &Manager{Root: root, NewRuntime: func(string, *Config) Runtime { return rt }, Log: io.Discard, Now: func() time.Time { return now }}
	return m, rt, p, &now
}

func runs(t *testing.T, m *Manager) []RunStatus {
	t.Helper()
	files, _ := filepath.Glob(filepath.Join(m.StatusDir(), "runs", "*.json"))
	var out []RunStatus
	for _, f := range files {
		var r RunStatus
		b, _ := os.ReadFile(f)
		if err := json.Unmarshal(b, &r); err != nil {
			t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

func TestScheduledBackupEncryptsPrunesAndReports(t *testing.T) {
	m, _, p, now := scheduledSetup(t)
	ctx := context.Background()
	// Older backups of other days and months, and an unrelated file that must survive pruning.
	for _, stamp := range []string{"20260901T020000Z", "20261101T020000Z", "20261214T020000Z", "20261215T020000Z"} {
		write(t, filepath.Join(p.TargetDir, "zenconnect-old-"+stamp+".zcbackup"), "x", 0o600)
	}
	write(t, filepath.Join(p.TargetDir, "customer-notes.txt"), "keep me", 0o600)

	rs, err := m.ScheduledBackup(ctx, p)
	if err != nil {
		t.Fatal(err)
	}
	if !rs.OK || rs.File == "" || len(rs.SHA256) != 64 || rs.Encrypted == nil || !*rs.Encrypted || rs.FinishedAt == nil {
		t.Fatalf("status: %+v", rs)
	}
	if !IsEncryptedBackup(filepath.Join(p.TargetDir, rs.File)) {
		t.Fatal("scheduled backup not encrypted")
	}
	left := scheduledFiles(p.TargetDir)
	// keep_daily 2 (today, 15 Dec) + keep_monthly 1 (December, already kept): 2 files.
	if len(left) != 2 || !strings.HasSuffix(left[0], rs.File) || !strings.Contains(left[1], "20261215") {
		t.Fatalf("after pruning: %v", left)
	}
	if _, err := os.Stat(filepath.Join(p.TargetDir, "customer-notes.txt")); err != nil {
		t.Fatal("pruning removed a file that is not a scheduled backup")
	}
	rr := runs(t, m)
	if len(rr) != 1 || rr[0].Format != RunFormat || rr[0].Kind != "backup" || !rr[0].OK || rr[0].ID != rs.ID {
		t.Fatalf("status files: %+v", rr)
	}
	// The status file is world-readable (ops reads it) and holds no secret.
	st, _ := os.Stat(filepath.Join(m.StatusDir(), "runs"))
	if st.Mode().Perm()&0o005 != 0o005 {
		t.Errorf("runs dir mode %v", st.Mode())
	}
	b, _ := json.Marshal(rr)
	if strings.Contains(string(b), "correct horse") {
		t.Fatal("passphrase in status")
	}

	// The drill restores the newest backup into the scratch database and passes.
	*now = now.Add(time.Hour)
	rt := m.NewRuntime("", nil).(*fakeRT)
	dr, err := m.RestoreTest(ctx, p, "")
	if err != nil {
		t.Fatalf("drill: %v", err)
	}
	if !dr.OK || dr.File != rs.File || string(rt.restored) != "PGDMP-fake-dump" || !rt.closed || rt.user != "zen_admin" {
		t.Fatalf("drill: %+v restored=%q closed=%v user=%q", dr, rt.restored, rt.closed, rt.user)
	}
	if dr.Report["tables"] != 142 || dr.Report["within_target"] != true {
		t.Fatalf("report: %+v", dr.Report)
	}
	if s := dr.Report["steps"].([]RestorePart); len(s) != 4 || s[2].Name != "database" {
		t.Fatalf("steps: %+v", s)
	}
	if rows := dr.Report["rows"].(map[string]int); rows["tenants"] != 2 {
		t.Fatalf("rows: %+v", dr.Report["rows"])
	}
	if vols := dr.Report["volumes"].(map[string]any); vols["zc_voicemail"] == nil {
		t.Fatalf("volumes: %+v", dr.Report["volumes"])
	}
}

// A restore of the whole server is written down with its time, also when it fails.
func TestRestoreIsTimed(t *testing.T) {
	ctx := context.Background()
	m, _, p, now := scheduledSetup(t)
	rs, err := m.ScheduledBackup(ctx, p)
	if err != nil {
		t.Fatal(err)
	}
	m.Now = func() time.Time { *now = now.Add(20 * time.Second); return *now }
	file := filepath.Join(p.TargetDir, rs.File)
	if err := m.Restore(ctx, file, "correct horse battery staple", nil); err != nil {
		t.Fatal(err)
	}
	rr := runs(t, m)
	r := rr[len(rr)-1]
	if r.Kind != "restore" || !r.OK || r.File != rs.File || r.DurationMS < 20_000 || r.Encrypted == nil || !*r.Encrypted || r.Report["backup_version"] != "1.0.0" {
		t.Fatalf("run: %+v", r)
	}
	var names []string
	for _, s := range r.Report["steps"].([]any) {
		names = append(names, s.(map[string]any)["name"].(string))
	}
	if got := strings.Join(names, " "); got != "unpack stop files database start" {
		t.Fatalf("steps: %s", got)
	}

	if err := m.Restore(ctx, file, "not the passphrase", nil); err == nil {
		t.Fatal("restored with a wrong passphrase")
	}
	rr = runs(t, m)
	if r := rr[len(rr)-1]; len(rr) != 3 || r.OK || !strings.Contains(r.Error, "passphrase") {
		t.Fatalf("failed run: %+v", rr)
	}
}

func TestScheduledBackupFailuresAreReported(t *testing.T) {
	ctx := context.Background()

	// Target not mounted.
	m, _, p, _ := scheduledSetup(t)
	os.RemoveAll(p.TargetDir)
	if rs, err := m.ScheduledBackup(ctx, p); err == nil || rs.OK || !strings.Contains(rs.Error, "not mounted") {
		t.Fatalf("missing target: %v %+v", err, rs)
	}

	// Database dump fails.
	m, rt, p, now := scheduledSetup(t)
	rt.dumpErr = errors.New("pg_dump: connection refused")
	*now = now.Add(time.Second)
	if rs, err := m.ScheduledBackup(ctx, p); err == nil || rs.OK || !strings.Contains(rs.Error, "connection refused") {
		t.Fatalf("dump failure: %v %+v", err, rs)
	}
	if rr := runs(t, m); len(rr) != 1 || rr[0].OK {
		t.Fatalf("failed run not recorded: %+v", rr)
	}

	// Passphrase file readable by others.
	m, _, p, _ = scheduledSetup(t)
	os.Chmod(p.PassphraseFile, 0o644)
	if rs, err := m.ScheduledBackup(ctx, p); err == nil || !strings.Contains(rs.Error, "chmod 600") {
		t.Fatalf("open passphrase: %v %+v", err, rs)
	}

	// The drill fails on a restore error, on a damaged backup, and on the time target.
	m, rt, p, now = scheduledSetup(t)
	if _, err := m.ScheduledBackup(ctx, p); err != nil {
		t.Fatal(err)
	}
	rt.restoreFn = func([]byte) error { return errors.New("pg_restore: error: could not execute query") }
	if dr, err := m.RestoreTest(ctx, p, ""); err == nil || dr.OK || !strings.Contains(dr.Error, "database restore") || !rt.closed {
		t.Fatalf("restore failure: %v %+v", err, dr)
	}
	rt.restoreFn, rt.closed = nil, false
	files := scheduledFiles(p.TargetDir)
	f, _ := os.OpenFile(files[0], os.O_WRONLY|os.O_APPEND, 0)
	f.Write(bytes.Repeat([]byte{0}, 64))
	f.Close()
	if dr, err := m.RestoreTest(ctx, p, ""); err == nil || dr.OK || !strings.Contains(dr.Error, "unpack") {
		t.Fatalf("damaged backup: %v %+v", err, dr)
	}
	// Too slow: the clock moves 3 hours during the drill.
	m2, _, p2, now2 := scheduledSetup(t)
	if _, err := m2.ScheduledBackup(ctx, p2); err != nil {
		t.Fatal(err)
	}
	calls := 0
	m2.Now = func() time.Time { calls++; return now2.Add(time.Duration(calls) * 3 * time.Hour) }
	if dr, err := m2.RestoreTest(ctx, p2, ""); err == nil || dr.OK || dr.Report["within_target"] != false || !strings.Contains(dr.Error, "target") {
		t.Fatalf("slow drill: %v %+v", err, dr)
	}
	_ = now
}

func TestLoadPolicy(t *testing.T) {
	dir := t.TempDir()
	for _, bad := range []string{
		`{}`,
		`{"format":"zenconnect-backup-policy/v1","target_dir":"rel","passphrase_file":"/x"}`,
		`{"format":"zenconnect-backup-policy/v1","target_dir":"/t","passphrase_file":"/x","keep_daily":-1}`,
		`{"format":"zenconnect-backup-policy/v1","target_dir":"/t","passphrase_file":"/x","extra":1}`,
	} {
		p := filepath.Join(dir, "p.json")
		os.WriteFile(p, []byte(bad), 0o600)
		if _, err := LoadPolicy(p); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
	if _, err := LoadPolicy(filepath.Join(dir, "missing.json")); err == nil || !strings.Contains(err.Error(), "runbooks") {
		t.Errorf("missing policy: %v", err)
	}
}
