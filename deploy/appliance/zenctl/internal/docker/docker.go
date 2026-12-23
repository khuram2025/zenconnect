// Package docker runs an appliance stack with the Docker CLI and Docker Compose v2.
package docker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/appliance"
)

// ImagePrefix names the per-release image tags that build-bundle.sh creates:
// <ImagePrefix>/<service>:<version>.
const ImagePrefix = "zenconnect-appliance"

type Compose struct {
	Dir string
	Cfg *appliance.Config
	Log io.Writer

	emergencyAt time.Time // when the edge last got the emergency numbers
}

func New(log io.Writer) appliance.RuntimeFactory {
	return func(dir string, cfg *appliance.Config) appliance.Runtime {
		return &Compose{Dir: dir, Cfg: cfg, Log: log}
	}
}

func (c *Compose) composeArgs(args ...string) []string {
	a := []string{"compose", "--project-directory", c.Dir, "-p", c.Cfg.Project}
	for _, f := range c.Cfg.ComposeFiles {
		if !filepath.IsAbs(f) {
			f = filepath.Join(c.Dir, f)
		}
		a = append(a, "-f", f)
	}
	return append(a, args...)
}

type ioSpec struct {
	stdin  io.Reader
	stdout io.Writer
}

func (c *Compose) run(ctx context.Context, dir string, s ioSpec, name string, args ...string) error {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Dir = dir
	cmd.Stdin = s.stdin
	var stderr bytes.Buffer
	if s.stdout != nil {
		cmd.Stdout = s.stdout
	} else if c.Log != nil {
		cmd.Stdout = c.Log
	}
	if c.Log != nil {
		cmd.Stderr = io.MultiWriter(c.Log, &limited{b: &stderr, n: 8192})
	} else {
		cmd.Stderr = &limited{b: &stderr, n: 8192}
	}
	if err := cmd.Run(); err != nil {
		// The last line of stderr is the reason; earlier lines are progress output.
		msg := strings.TrimSpace(stderr.String())
		if i := strings.LastIndex(msg, "\n"); i >= 0 {
			msg = strings.TrimSpace(msg[i+1:])
		}
		if msg != "" {
			return fmt.Errorf("%s %s: %w: %s", name, firstArgs(args), err, msg)
		}
		return fmt.Errorf("%s %s: %w", name, firstArgs(args), err)
	}
	return nil
}

func firstArgs(a []string) string {
	// skip the compose prefix so messages stay short
	for i, s := range a {
		if s == "-f" || s == "-p" || s == "--project-directory" {
			continue
		}
		if i > 0 && (a[i-1] == "-f" || a[i-1] == "-p" || a[i-1] == "--project-directory") {
			continue
		}
		if s == "compose" {
			continue
		}
		rest := a[i:]
		if len(rest) > 3 {
			rest = rest[:3]
		}
		return strings.Join(rest, " ")
	}
	return ""
}

type limited struct {
	b *bytes.Buffer
	n int
}

func (l *limited) Write(p []byte) (int, error) {
	if room := l.n - l.b.Len(); room > 0 {
		if len(p) > room {
			l.b.Write(p[:room])
		} else {
			l.b.Write(p)
		}
	}
	return len(p), nil
}

func (c *Compose) docker(ctx context.Context, s ioSpec, args ...string) error {
	// compose gets --project-directory, so docker itself can run from anywhere
	return c.run(ctx, "/", s, "docker", args...)
}

func (c *Compose) LoadImages(ctx context.Context, tarPath string) error {
	return c.docker(ctx, ioSpec{}, "load", "-q", "-i", tarPath)
}

func (c *Compose) RemoveImages(ctx context.Context, version string) error {
	var out bytes.Buffer
	if err := c.docker(ctx, ioSpec{stdout: &out}, "images", "--format", "{{.Repository}}:{{.Tag}}", "--filter", "reference="+ImagePrefix+"/*:"+version); err != nil {
		return err
	}
	// By name: a release shares the images it did not change with other releases.
	names := strings.Fields(out.String())
	if len(names) == 0 {
		return nil
	}
	return c.docker(ctx, ioSpec{}, append([]string{"rmi"}, names...)...)
}

func (c *Compose) Up(ctx context.Context, services []string, wait time.Duration) error {
	secs := int(wait.Seconds())
	args := c.composeArgs("up", "-d", "--no-build", "--pull", "never", "--remove-orphans", "--wait", "--wait-timeout", strconv.Itoa(secs))
	return c.docker(ctx, ioSpec{}, append(args, services...)...)
}

func (c *Compose) Down(ctx context.Context) error {
	return c.docker(ctx, ioSpec{}, c.composeArgs("down", "--remove-orphans", "--timeout", "30")...)
}

func (c *Compose) Run(ctx context.Context, argv []string) error {
	if len(argv) == 0 {
		return errors.New("empty command")
	}
	return c.run(ctx, c.Dir, ioSpec{}, argv[0], argv[1:]...)
}

func (c *Compose) env() (user, db string, err error) {
	env, err := appliance.ReadEnv(filepath.Join(c.Dir, ".env"))
	if err != nil {
		return "", "", err
	}
	user, db = env[c.Cfg.Database.UserEnv], env[c.Cfg.Database.DBEnv]
	if user == "" || db == "" {
		return "", "", fmt.Errorf(".env has no %s or %s", c.Cfg.Database.UserEnv, c.Cfg.Database.DBEnv)
	}
	return user, db, nil
}

func (c *Compose) exec(ctx context.Context, s ioSpec, args ...string) error {
	return c.docker(ctx, s, c.composeArgs(append([]string{"exec", "-T", c.Cfg.Database.Service}, args...)...)...)
}

func (c *Compose) DumpDatabase(ctx context.Context, roles, dump io.Writer) error {
	user, db, err := c.env()
	if err != nil {
		return err
	}
	if err := c.exec(ctx, ioSpec{stdout: roles}, "pg_dumpall", "-U", user, "--roles-only", "--no-role-passwords"); err != nil {
		return err
	}
	return c.exec(ctx, ioSpec{stdout: dump}, "pg_dump", "-U", user, "-d", db, "-Fc")
}

func (c *Compose) RestoreDatabase(ctx context.Context, roles, dump io.Reader) error {
	user, db, err := c.env()
	if err != nil {
		return err
	}
	qi := func(s string) string { return `"` + strings.ReplaceAll(s, `"`, `""`) + `"` }
	if err := c.exec(ctx, ioSpec{}, "psql", "-U", user, "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt",
		"-c", "DROP DATABASE IF EXISTS "+qi(db)+" WITH (FORCE)",
		"-c", "CREATE DATABASE "+qi(db)+" OWNER "+qi(user)+" TEMPLATE template0"); err != nil {
		return err
	}
	// Roles: recreate the ones the dump refers to. Existing roles (the superuser, roles made at
	// first boot) report "already exists", which is expected; passwords are set again by the
	// stack's start steps (migrate.sh).
	var sql bytes.Buffer
	if _, err := io.Copy(&sql, roles); err != nil {
		return err
	}
	filtered := filterRoles(sql.String(), user)
	if err := c.exec(ctx, ioSpec{stdin: strings.NewReader(filtered), stdout: io.Discard}, "psql", "-U", user, "-d", "postgres", "-q"); err != nil {
		return err
	}
	return c.exec(ctx, ioSpec{stdin: dump}, "pg_restore", "-U", user, "-d", db, "--exit-on-error", "--no-comments")
}

// filterRoles turns CREATE ROLE x; into a guarded form so existing roles do not abort, and
// leaves the superuser alone.
func filterRoles(sql, superuser string) string {
	var out []string
	for _, line := range strings.Split(sql, "\n") {
		l := strings.TrimSpace(line)
		if strings.HasPrefix(l, "CREATE ROLE ") {
			name := strings.TrimSuffix(strings.TrimPrefix(l, "CREATE ROLE "), ";")
			bare := strings.Trim(name, `"`)
			if bare == superuser {
				continue
			}
			lit := "'" + strings.ReplaceAll(bare, "'", "''") + "'"
			out = append(out, fmt.Sprintf("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = %s) THEN CREATE ROLE %s; END IF; END $$;", lit, name))
			continue
		}
		if strings.HasPrefix(l, "ALTER ROLE ") {
			rest := strings.TrimPrefix(l, "ALTER ROLE ")
			if strings.Trim(strings.Fields(rest)[0], `"`) == superuser {
				continue
			}
		}
		out = append(out, line)
	}
	return strings.Join(out, "\n")
}

type composeModel struct {
	Services map[string]struct {
		Image string `json:"image"`
	} `json:"services"`
	Volumes map[string]struct {
		Name string `json:"name"`
	} `json:"volumes"`
}

func (c *Compose) model(ctx context.Context) (*composeModel, error) {
	var out bytes.Buffer
	if err := c.docker(ctx, ioSpec{stdout: &out}, c.composeArgs("config", "--format", "json")...); err != nil {
		return nil, err
	}
	m := &composeModel{}
	if err := json.Unmarshal(out.Bytes(), m); err != nil {
		return nil, err
	}
	return m, nil
}

// volumeName is the Docker volume behind compose volume v: <project>_<v>, or the name the
// compose file gives it (e.g. a volume shared under a fixed name).
func (c *Compose) volumeName(ctx context.Context, v string) (string, error) {
	m, err := c.model(ctx)
	if err != nil {
		return "", err
	}
	if vol, ok := m.Volumes[v]; ok && vol.Name != "" {
		return vol.Name, nil
	}
	return c.Cfg.Project + "_" + v, nil
}

func (c *Compose) toolImage(ctx context.Context) (string, error) {
	m, err := c.model(ctx)
	if err != nil {
		return "", err
	}
	img := m.Services[c.Cfg.ToolService].Image
	if img == "" {
		return "", fmt.Errorf("service %s has no image", c.Cfg.ToolService)
	}
	return img, nil
}

func (c *Compose) volumeExists(ctx context.Context, name string) bool {
	return c.docker(ctx, ioSpec{stdout: io.Discard}, "volume", "inspect", name) == nil
}

func (c *Compose) ExportVolume(ctx context.Context, v string, w io.Writer) error {
	name, err := c.volumeName(ctx, v)
	if err != nil {
		return err
	}
	if !c.volumeExists(ctx, name) {
		return fmt.Errorf("volume %s does not exist", name)
	}
	img, err := c.toolImage(ctx)
	if err != nil {
		return err
	}
	return c.docker(ctx, ioSpec{stdout: w}, "run", "--rm", "--network", "none", "--user", "0", "-v", name+":/v:ro", "--entrypoint", "tar", img,
		"--numeric-owner", "-C", "/v", "-cf", "-", ".")
}

func (c *Compose) ImportVolume(ctx context.Context, v string, r io.Reader) error {
	name, err := c.volumeName(ctx, v)
	if err != nil {
		return err
	}
	img, err := c.toolImage(ctx)
	if err != nil {
		return err
	}
	if err := c.RemoveVolume(ctx, v); err != nil {
		return err
	}
	if err := c.docker(ctx, ioSpec{stdout: io.Discard}, "volume", "create",
		"--label", "com.docker.compose.project="+c.Cfg.Project, "--label", "com.docker.compose.volume="+v, name); err != nil {
		return err
	}
	return c.docker(ctx, ioSpec{stdin: r}, "run", "--rm", "-i", "--network", "none", "--user", "0", "-v", name+":/v", "--entrypoint", "tar", img,
		"--numeric-owner", "-C", "/v", "-xpf", "-")
}

func (c *Compose) RemoveVolume(ctx context.Context, v string) error {
	name, err := c.volumeName(ctx, v)
	if err != nil {
		return err
	}
	if !c.volumeExists(ctx, name) {
		return nil
	}
	return c.docker(ctx, ioSpec{stdout: io.Discard}, "volume", "rm", "-f", name)
}

var _ appliance.Runtime = (*Compose)(nil)
