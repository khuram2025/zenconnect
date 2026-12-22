// Package appliance installs, updates, rolls back, backs up and restores a ZenConnect stack
// on one appliance host. It is driven by the release's stack/appliance.json, so the same
// logic works for any compose stack (the real one and the small test stack).
package appliance

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/rollout"
)

const ConfigName = "appliance.json"

// Step is one start-up step: bring services up (all of them when Up is an empty list), or run
// a command in the stack directory.
type Step struct {
	Up  *[]string `json:"up,omitempty"`
	Run []string  `json:"run,omitempty"`
}

type Database struct {
	Service string `json:"service"`  // compose service running PostgreSQL
	UserEnv string `json:"user_env"` // .env key holding the superuser name
	DBEnv   string `json:"db_env"`   // .env key holding the database name
	Volume  string `json:"volume"`   // volume holding the data directory (recreated on restore)
}

type Config struct {
	Project      string   `json:"project"`
	ComposeFiles []string `json:"compose_files"`
	// PersistentFiles are files or directories in the stack directory that belong to the
	// site, not the release: an update never overwrites them, a release only seeds them when
	// they are missing, backups carry them and a restore replaces them. Mode 0600 (dirs 0700).
	PersistentFiles []string `json:"persistent_files"`
	// PreservePaths are generated at run time and survive a release switch.
	PreservePaths []string   `json:"preserve_paths"`
	FirstInstall  [][]string `json:"first_install"`
	Start         []Step     `json:"start"`
	Health        [][]string `json:"health"`
	WaitSeconds   int        `json:"wait_timeout_seconds"`
	Database      Database   `json:"database"`
	Volumes       []string   `json:"volumes"`
	// AddressKeys are .env keys holding this host's own IP address; restore onto new hardware
	// replaces them when the old address is not on this host.
	AddressKeys []string `json:"address_keys"`
	// ToolService is the compose service whose image provides tar for volume backups.
	ToolService string `json:"tool_service"`
	// Rollout sorts the services by what replacing them does to calls (default: the ones of the
	// ZenConnect stack).
	Rollout *rollout.Plan `json:"rollout,omitempty"`
	// RollingBlocked is set by a release whose database changes the release before it cannot work
	// with. It says why; such a release only installs with the stack stopped.
	RollingBlocked string `json:"rolling_blocked,omitempty"`
}

func (c *Config) RolloutPlan() rollout.Plan {
	if c.Rollout != nil {
		return *c.Rollout
	}
	return rollout.DefaultPlan()
}

func LoadConfig(stackDir string) (*Config, error) {
	b, err := os.ReadFile(filepath.Join(stackDir, ConfigName))
	if err != nil {
		return nil, err
	}
	c := &Config{}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(c); err != nil {
		return nil, fmt.Errorf("%s: %w", ConfigName, err)
	}
	return c, c.validate()
}

func (c *Config) validate() error {
	var errs []string
	if c.Project == "" {
		errs = append(errs, "project is required")
	}
	if len(c.ComposeFiles) == 0 {
		errs = append(errs, "compose_files is required")
	}
	if len(c.Start) == 0 {
		errs = append(errs, "start is required")
	}
	if c.Database.Service == "" || c.Database.UserEnv == "" || c.Database.DBEnv == "" || c.Database.Volume == "" {
		errs = append(errs, "database.service, user_env, db_env and volume are required")
	}
	if c.ToolService == "" {
		errs = append(errs, "tool_service is required")
	}
	for _, p := range append(append([]string{}, c.PersistentFiles...), c.PreservePaths...) {
		if p == "" || filepath.IsAbs(p) || strings.Contains(p, "..") {
			errs = append(errs, fmt.Sprintf("bad path %q", p))
		}
	}
	for _, s := range c.Start {
		if (s.Up == nil) == (len(s.Run) == 0) {
			errs = append(errs, "each start step needs exactly one of up or run")
		}
	}
	if len(errs) > 0 {
		return errors.New(ConfigName + ": " + strings.Join(errs, "; "))
	}
	return nil
}

func (c *Config) Wait() time.Duration {
	if c.WaitSeconds <= 0 {
		return 5 * time.Minute
	}
	return time.Duration(c.WaitSeconds) * time.Second
}

// ReadEnv parses KEY=VALUE lines (no quoting, like the stack's .env).
func ReadEnv(path string) (map[string]string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	env := map[string]string{}
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if ok {
			env[k] = v
		}
	}
	return env, nil
}

// SetEnv sets keys in a KEY=VALUE file, replacing existing lines and appending new ones.
func SetEnv(path string, set map[string]string) error {
	b, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	lines := strings.Split(strings.TrimRight(string(b), "\n"), "\n")
	if len(b) == 0 {
		lines = nil
	}
	done := map[string]bool{}
	for i, line := range lines {
		k, _, ok := strings.Cut(line, "=")
		if v, want := set[k]; ok && want {
			lines[i] = k + "=" + v
			done[k] = true
		}
	}
	for _, k := range sortedKeys(set) {
		if !done[k] {
			lines = append(lines, k+"="+set[k])
		}
	}
	return writeFileAtomic(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600)
}
