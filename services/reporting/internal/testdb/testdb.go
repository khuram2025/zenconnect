// Package testdb creates throw-away databases with the real ZenConnect schema
// (initdb 001 plus every migration, in order) for the reporting service's
// tests. It needs REPORTING_TEST_PG_URL, a superuser URL such as
// postgres://ci_admin@/postgres?host=/tmp/pg&port=55433; ci.sh starts a local
// cluster and sets it. Without it, database tests are skipped.
package testdb

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// AppPassword is the zen_app password in test databases.
const AppPassword = "test-app-pass"

var counter atomic.Int64

// DB is one fresh database.
type DB struct {
	Name     string
	AdminURL string // superuser, this database
	AppURL   string // zen_app, this database
	Admin    *pgx.Conn
}

// RepoRoot finds the repository root from this source file.
func RepoRoot() string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Clean(filepath.Join(filepath.Dir(file), "../../../.."))
}

// New creates a database with the full schema, or skips the test.
func New(t testing.TB) *DB {
	t.Helper()
	base := os.Getenv("REPORTING_TEST_PG_URL")
	if base == "" {
		t.Skip("REPORTING_TEST_PG_URL not set: database test skipped (ci.sh starts PostgreSQL)")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	root, err := pgx.Connect(ctx, base)
	if err != nil {
		t.Fatalf("connect admin: %v", err)
	}
	defer root.Close(ctx)
	// Roles and grants are cluster-wide: test binaries running in parallel
	// would race on them ("tuple concurrently updated"), so set up one
	// database at a time.
	if _, err := root.Exec(ctx, "SELECT pg_advisory_lock(72710042)"); err != nil {
		t.Fatalf("lock: %v", err)
	}
	defer func() { _, _ = root.Exec(context.Background(), "SELECT pg_advisory_unlock(72710042)") }()
	name := fmt.Sprintf("rpt_test_%d_%d_%d", os.Getpid(), time.Now().UnixNano()%1e9, counter.Add(1))
	if _, err := root.Exec(ctx, "CREATE DATABASE "+name); err != nil {
		t.Fatalf("create database: %v", err)
	}
	u, err := url.Parse(base)
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + name
	adminURL := u.String()
	app := *u
	app.User = url.UserPassword("zen_app", AppPassword)
	db := &DB{Name: name, AdminURL: adminURL, AppURL: app.String()}

	admin, err := pgx.Connect(ctx, adminURL)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	db.Admin = admin
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		_ = admin.Close(ctx)
		if r, err := pgx.Connect(ctx, base); err == nil {
			_, _ = r.Exec(ctx, "DROP DATABASE IF EXISTS "+name+" WITH (FORCE)")
			_ = r.Close(ctx)
		}
	})
	if err := applySchema(ctx, admin, name); err != nil {
		t.Fatalf("schema: %v", err)
	}
	return db
}

var createApp = regexp.MustCompile(`(?s)CREATE ROLE zen_app LOGIN PASSWORD '[^']*'\s*[^;]*;`)

func applySchema(ctx context.Context, c *pgx.Conn, name string) error {
	root := RepoRoot()
	b, err := os.ReadFile(filepath.Join(root, "deploy/compose/initdb/sql/001_schema.sql"))
	if err != nil {
		return err
	}
	sql := strings.NewReplacer(`:"app_user"`, "zen_app", `:'app_pass'`, "'"+AppPassword+"'", `:"db_name"`, name).Replace(string(b))
	var exists bool
	if err := c.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zen_app')").Scan(&exists); err != nil {
		return err
	}
	if exists {
		// Roles are cluster-wide; an earlier test database already created it.
		sql = createApp.ReplaceAllString(sql, "ALTER ROLE zen_app PASSWORD '"+AppPassword+"';")
	}
	if _, err := c.Exec(ctx, sql); err != nil {
		return fmt.Errorf("001_schema.sql: %w", err)
	}
	if _, err := c.Exec(ctx, `CREATE TABLE schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
		return err
	}
	dir := filepath.Join(root, "deploy/compose/migrations")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	var files []string
	for _, e := range entries {
		if regexp.MustCompile(`^\d{3}_.*\.sql$`).MatchString(e.Name()) {
			files = append(files, e.Name())
		}
	}
	sort.Strings(files)
	for _, f := range files {
		b, err := os.ReadFile(filepath.Join(dir, f))
		if err != nil {
			return err
		}
		v := strings.TrimSuffix(f, ".sql")
		if _, err := c.Exec(ctx, "BEGIN; "+string(b)+"; INSERT INTO schema_migrations (version) VALUES ('"+v+"'); COMMIT;"); err != nil {
			_, _ = c.Exec(ctx, "ROLLBACK")
			return fmt.Errorf("%s: %w", f, err)
		}
	}
	return nil
}

// Tenant creates a tenant and returns its id.
func (db *DB) Tenant(t testing.TB, slug string) string {
	t.Helper()
	var id string
	if err := db.Admin.QueryRow(context.Background(), `INSERT INTO tenants (slug, name, sip_domain) VALUES ($1, $1, $2) RETURNING id::text`,
		slug, slug+".test").Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// Exec runs SQL as the superuser.
func (db *DB) Exec(t testing.TB, sql string, args ...any) {
	t.Helper()
	if _, err := db.Admin.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("%v\n%s", err, sql)
	}
}
