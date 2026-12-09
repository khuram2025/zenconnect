// Package testpg starts a throwaway PostgreSQL for tests and applies the
// repository's real schema (deploy/compose/initdb and every migration, the
// way migrate.sh does), so row-level security is tested as deployed.
//
// It uses the PostgreSQL server binaries on the machine (GitHub's Ubuntu
// runners ship them). Set RECORDINGS_TEST_PG_ADMIN_URL to use an existing
// server instead; tests skip when neither is available.
package testpg

import (
	"context"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// DB is a ready database.
type DB struct {
	AdminURL string // superuser (migration owner)
	AppURL   string // zen_app, as the service connects
}

func repoRoot() string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Clean(filepath.Join(filepath.Dir(file), "../../../.."))
}

func findBin(name string) string {
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	m, _ := filepath.Glob("/usr/lib/postgresql/*/bin/" + name)
	sort.Strings(m)
	if len(m) > 0 {
		return m[len(m)-1]
	}
	return ""
}

func freePort() int {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 55432
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// Start returns a fresh database with the schema applied.
func Start(t *testing.T) DB {
	t.Helper()
	admin := os.Getenv("RECORDINGS_TEST_PG_ADMIN_URL")
	psql := findBin("psql")
	if psql == "" {
		t.Skip("psql not installed")
	}
	if admin == "" {
		admin = startCluster(t)
	}
	dbname := fmt.Sprintf("zc_it_%d", time.Now().UnixNano())
	run(t, psql, admin, "-c", "CREATE DATABASE "+dbname)
	pu, err := url.Parse(admin)
	if err != nil {
		t.Fatal(err)
	}
	pu.Path = "/" + dbname
	u := pu.String()
	root := repoRoot()
	run(t, psql, u, "-v", "app_user=zen_app", "-v", "app_pass=test-only", "-v", "db_name="+dbname,
		"-f", filepath.Join(root, "deploy/compose/initdb/sql/001_schema.sql"))
	// migrate.sh creates this before applying migrations (008 refers to it).
	run(t, psql, u, "-c", "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())")
	files, _ := filepath.Glob(filepath.Join(root, "deploy/compose/migrations/*.sql"))
	sort.Strings(files)
	for _, f := range files {
		run(t, psql, u, "-1", "-f", f)
	}
	pu.User = url.UserPassword("zen_app", "test-only")
	return DB{AdminURL: u, AppURL: pu.String()}
}

func run(t *testing.T, psql, url string, args ...string) {
	t.Helper()
	cmd := exec.Command(psql, append([]string{url, "-v", "ON_ERROR_STOP=1", "-qX"}, args...)...)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("psql %v: %v\n%s", args, err, out)
	}
}

// startCluster runs initdb + postgres in a temp dir, as the postgres OS
// user when the test runs as root (PostgreSQL refuses to run as root).
func startCluster(t *testing.T) string {
	initdb, pgctl := findBin("initdb"), findBin("pg_ctl")
	if initdb == "" || pgctl == "" {
		t.Skip("PostgreSQL server binaries not installed")
	}
	dir, err := os.MkdirTemp("", "zc-pg-")
	if err != nil {
		t.Fatal(err)
	}
	var prefix []string
	if os.Geteuid() == 0 {
		pu, err := user.Lookup("postgres")
		if err != nil {
			t.Skip("running as root without a postgres OS user")
		}
		uid, _ := strconv.Atoi(pu.Uid)
		gid, _ := strconv.Atoi(pu.Gid)
		_ = os.Chown(dir, uid, gid)
		prefix = []string{"runuser", "-u", "postgres", "--"}
	}
	data := filepath.Join(dir, "data")
	port := freePort()
	sh := func(args ...string) {
		full := append(append([]string{}, prefix...), args...)
		cmd := exec.Command(full[0], full[1:]...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v: %v\n%s", args, err, out)
		}
	}
	sh(initdb, "-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--no-instructions")
	sh(pgctl, "-D", data, "-l", filepath.Join(dir, "log"), "-w", "-o",
		fmt.Sprintf("-p %d -k %s -c listen_addresses=127.0.0.1 -c fsync=off", port, dir), "start")
	t.Cleanup(func() {
		full := append(append([]string{}, prefix...), pgctl, "-D", data, "-m", "immediate", "stop")
		_ = exec.Command(full[0], full[1:]...).Run()
		_ = os.RemoveAll(dir)
	})
	url := fmt.Sprintf("postgres://postgres@127.0.0.1:%d/postgres?sslmode=disable", port)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for {
		c, err := pgx.Connect(ctx, url)
		if err == nil {
			_ = c.Close(ctx)
			return url
		}
		if ctx.Err() != nil {
			t.Fatalf("postgres did not start: %v", err)
		}
		time.Sleep(100 * time.Millisecond)
	}
}
