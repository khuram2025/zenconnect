package appliance

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func write(t *testing.T, p, body string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestSyncStackKeepsSiteFiles(t *testing.T) {
	dir := t.TempDir()
	rel1, rel2, work := filepath.Join(dir, "r1"), filepath.Join(dir, "r2"), filepath.Join(dir, "work")
	cfg := &Config{PersistentFiles: []string{".env", "tenants.json"}, PreservePaths: []string{"gen"}}

	write(t, filepath.Join(rel1, "docker-compose.yml"), "v1", 0o644)
	write(t, filepath.Join(rel1, "old-only.sh"), "x", 0o755)
	write(t, filepath.Join(rel1, "tenants.json"), "default tenants", 0o644)
	if err := SyncStack(rel1, work, cfg); err != nil {
		t.Fatal(err)
	}
	if st, _ := os.Stat(filepath.Join(work, "old-only.sh")); st.Mode().Perm() != 0o755 {
		t.Fatal("exec bit lost")
	}
	if st, _ := os.Stat(filepath.Join(work, "tenants.json")); st.Mode().Perm() != 0o600 {
		t.Fatal("seeded site file should be 0600")
	}
	// Site edits and generated output.
	write(t, filepath.Join(work, ".env"), "SECRET=1\n", 0o600)
	write(t, filepath.Join(work, "tenants.json"), "customer tenants", 0o600)
	write(t, filepath.Join(work, "gen", "dir.xml"), "rendered", 0o644)

	write(t, filepath.Join(rel2, "docker-compose.yml"), "v2", 0o644)
	write(t, filepath.Join(rel2, "tenants.json"), "new defaults", 0o644)
	write(t, filepath.Join(rel2, "sub", "new.conf"), "n", 0o644)
	if err := SyncStack(rel2, work, cfg); err != nil {
		t.Fatal(err)
	}
	if got := read(t, filepath.Join(work, "docker-compose.yml")); got != "v2" {
		t.Errorf("release file not updated: %q", got)
	}
	if _, err := os.Stat(filepath.Join(work, "old-only.sh")); !os.IsNotExist(err) {
		t.Error("file removed from the release still present")
	}
	if got := read(t, filepath.Join(work, ".env")); got != "SECRET=1\n" {
		t.Errorf(".env changed: %q", got)
	}
	if got := read(t, filepath.Join(work, "tenants.json")); got != "customer tenants" {
		t.Errorf("site tenants overwritten: %q", got)
	}
	if got := read(t, filepath.Join(work, "gen", "dir.xml")); got != "rendered" {
		t.Errorf("preserved path lost: %q", got)
	}
	if got := read(t, filepath.Join(work, "sub", "new.conf")); got != "n" {
		t.Errorf("new file missing: %q", got)
	}
}

func TestSetEnv(t *testing.T) {
	p := filepath.Join(t.TempDir(), ".env")
	write(t, p, "# comment\nA=1\nSIP_IP=auto\n", 0o600)
	if err := SetEnv(p, map[string]string{"SIP_IP": "192.0.2.5", "NEW": "x"}); err != nil {
		t.Fatal(err)
	}
	got := read(t, p)
	if got != "# comment\nA=1\nSIP_IP=192.0.2.5\nNEW=x\n" {
		t.Fatalf("got %q", got)
	}
	env, _ := ReadEnv(p)
	if env["SIP_IP"] != "192.0.2.5" || env["A"] != "1" {
		t.Fatalf("ReadEnv %v", env)
	}
	if st, _ := os.Stat(p); st.Mode().Perm() != 0o600 {
		t.Fatal("mode")
	}
}

func TestConfigValidation(t *testing.T) {
	dir := t.TempDir()
	write(t, filepath.Join(dir, ConfigName), `{"project":"p","compose_files":["c.yml"],"start":[{"up":[]},{"run":["x"],"up":[]}],
	  "database":{"service":"db","user_env":"U","db_env":"D","volume":"v"},"tool_service":"db","persistent_files":["../etc/passwd"]}`, 0o644)
	_, err := LoadConfig(dir)
	if err == nil || !strings.Contains(err.Error(), "exactly one") || !strings.Contains(err.Error(), "bad path") {
		t.Fatalf("want validation errors, got %v", err)
	}
	// The real stack's config must load.
	if _, err := LoadConfig(filepath.Join("..", "..", "..", "stack")); err != nil {
		t.Fatalf("deploy/appliance/stack/appliance.json: %v", err)
	}
	if _, err := LoadConfig(filepath.Join("..", "..", "..", "test", "ministack")); err != nil {
		t.Fatalf("ministack appliance.json: %v", err)
	}
}

func TestSafeRel(t *testing.T) {
	for _, p := range []string{"../x", "/x", "a/../b", "./a", ""} {
		if safeRel(p) {
			t.Errorf("%q should be unsafe", p)
		}
	}
	if !safeRel("volumes/fsdata.tar") {
		t.Error("normal path rejected")
	}
}
