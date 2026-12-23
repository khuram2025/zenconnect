package appliance

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/bundle"
	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/rollout"
	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/sign"
	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/version"
)

const Product = "zenconnect"

type Manager struct {
	Root       string // e.g. /opt/zenconnect
	Keys       sign.Keyring
	NewRuntime RuntimeFactory
	Log        io.Writer
	// BinDir receives the zenctl shipped in a bundle after a successful install or update
	// ("" = leave the running binary alone).
	BinDir string
	// KeepPreUpdateBackups is how many automatic pre-update backups to keep (default 3).
	KeepPreUpdateBackups int
	Now                  func() time.Time
	// Interfaces lists this host's addresses (tests override it).
	Interfaces func() ([]net.Addr, error)
}

func (m *Manager) now() time.Time {
	if m.Now != nil {
		return m.Now().UTC()
	}
	return time.Now().UTC()
}

func (m *Manager) logf(format string, a ...any) {
	if m.Log != nil {
		fmt.Fprintf(m.Log, "%s zenctl: %s\n", time.Now().Format("15:04:05"), fmt.Sprintf(format, a...))
	}
}

func (m *Manager) runtime() (Runtime, *Config, error) {
	cfg, err := LoadConfig(m.stackDir())
	if err != nil {
		return nil, nil, err
	}
	return m.NewRuntime(m.stackDir(), cfg), cfg, nil
}

// start runs the release's start steps, then its health checks.
func (m *Manager) start(ctx context.Context, rt Runtime, cfg *Config) error {
	for i, s := range cfg.Start {
		if s.Up != nil {
			what := "all services"
			if len(*s.Up) > 0 {
				what = strings.Join(*s.Up, ", ")
			}
			m.logf("start %d/%d: up %s", i+1, len(cfg.Start), what)
			if err := rt.Up(ctx, *s.Up, cfg.Wait()); err != nil {
				return fmt.Errorf("starting %s: %w", what, err)
			}
			continue
		}
		m.logf("start %d/%d: %s", i+1, len(cfg.Start), strings.Join(s.Run, " "))
		if err := rt.Run(ctx, s.Run); err != nil {
			return fmt.Errorf("%s: %w", strings.Join(s.Run, " "), err)
		}
	}
	for _, h := range cfg.Health {
		m.logf("health: %s", strings.Join(h, " "))
		if err := rt.Run(ctx, h); err != nil {
			return fmt.Errorf("health check %s: %w", strings.Join(h, " "), err)
		}
	}
	return nil
}

// unpack verifies a bundle and unpacks it to releases/<version>, loading its images.
func (m *Manager) unpack(ctx context.Context, rt func(cfg *Config) Runtime, bundlePath string, protect ...string) (*bundle.Manifest, error) {
	man, keyID, err := bundle.ReadManifest(bundlePath, m.Keys)
	if err != nil {
		return nil, fmt.Errorf("bundle rejected: %w", err)
	}
	if man.Product != Product {
		return nil, fmt.Errorf("bundle rejected: product %q is not %s", man.Product, Product)
	}
	dir := m.releaseDir(man.Version)
	for _, p := range protect {
		if p == man.Version {
			return nil, fmt.Errorf("version %s is already installed", man.Version)
		}
	}
	if err := os.RemoveAll(dir); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(dir), 0o755); err != nil {
		return nil, err
	}
	m.logf("verifying and unpacking %s %s (signed by key %s)", man.Product, man.Version, keyID)
	tmp := dir + ".unpacking"
	os.RemoveAll(tmp)
	if _, _, err := bundle.Extract(bundlePath, m.Keys, tmp); err != nil {
		return nil, fmt.Errorf("bundle rejected: %w", err)
	}
	cfg, err := LoadConfig(filepath.Join(tmp, "stack"))
	if err != nil {
		os.RemoveAll(tmp)
		return nil, fmt.Errorf("bundle rejected: %w", err)
	}
	images, _ := filepath.Glob(filepath.Join(tmp, "images", "*.tar"))
	r := rt(cfg)
	for _, img := range images {
		m.logf("loading images %s", filepath.Base(img))
		if err := r.LoadImages(ctx, img); err != nil {
			os.RemoveAll(tmp)
			return nil, fmt.Errorf("loading images: %w", err)
		}
	}
	// The images now live in Docker; keep only the stack and the shipped zenctl.
	os.RemoveAll(filepath.Join(tmp, "images"))
	if err := os.Rename(tmp, dir); err != nil {
		return nil, err
	}
	return man, nil
}

func (m *Manager) installBin(ver string) {
	if m.BinDir == "" {
		return
	}
	src := filepath.Join(m.releaseDir(ver), "bin", "zenctl")
	if _, err := os.Stat(src); err != nil {
		return
	}
	dst := filepath.Join(m.BinDir, "zenctl")
	tmp := dst + ".new"
	if err := copyFile(src, tmp, 0o755); err != nil {
		m.logf("warning: could not install zenctl %s: %v", ver, err)
		return
	}
	if err := os.Rename(tmp, dst); err != nil {
		m.logf("warning: could not install zenctl %s: %v", ver, err)
	}
}

// Install puts the first release on a fresh appliance. set holds .env values to use instead
// of generated ones (for example SIP_IP on a host with no default route).
func (m *Manager) Install(ctx context.Context, bundlePath string, set map[string]string) error {
	unlock, err := m.lock()
	if err != nil {
		return err
	}
	defer unlock()
	st, err := m.LoadState()
	if err != nil {
		return err
	}
	if st.Current != "" {
		return fmt.Errorf("ZenConnect %s is already installed; use `zenctl update`", st.Current)
	}
	man, err := m.unpack(ctx, func(cfg *Config) Runtime { return m.NewRuntime(m.stackDir(), cfg) }, bundlePath)
	if err != nil {
		return err
	}
	st.Phase, st.Target, st.LastError = PhaseInstalling, man.Version, ""
	if err := m.saveState(st); err != nil {
		return err
	}
	fail := func(err error) error {
		st.Phase, st.LastError = PhaseFailed, err.Error()
		st.record(Event{Time: m.now(), Action: "install", To: man.Version, Result: "failed", Detail: err.Error()})
		m.saveState(st)
		return fmt.Errorf("install of %s failed: %w", man.Version, err)
	}
	if err := SyncStack(filepath.Join(m.releaseDir(man.Version), "stack"), m.stackDir(), mustConfig(m.releaseDir(man.Version))); err != nil {
		return fail(err)
	}
	rt, cfg, err := m.runtime()
	if err != nil {
		return fail(err)
	}
	if len(set) > 0 {
		if err := SetEnv(filepath.Join(m.stackDir(), ".env"), set); err != nil {
			return fail(err)
		}
	}
	for _, h := range cfg.FirstInstall {
		m.logf("first install: %s", strings.Join(h, " "))
		if err := rt.Run(ctx, h); err != nil {
			return fail(fmt.Errorf("%s: %w", strings.Join(h, " "), err))
		}
	}
	if err := m.start(ctx, rt, cfg); err != nil {
		return fail(err)
	}
	st.Current, st.Previous, st.Phase, st.Target = man.Version, "", PhaseIdle, ""
	st.record(Event{Time: m.now(), Action: "install", To: man.Version, Result: "ok"})
	if err := m.saveState(st); err != nil {
		return err
	}
	m.installBin(man.Version)
	m.logf("installed ZenConnect %s", man.Version)
	return nil
}

func mustConfig(releaseDir string) *Config {
	cfg, err := LoadConfig(filepath.Join(releaseDir, "stack"))
	if err != nil {
		// unpack already validated it; a failure here means the disk changed under us
		panic(err)
	}
	return cfg
}

type UpdateOptions struct {
	AllowDowngrade bool
	// Rolling replaces the services without stopping the stack, so that no call is cut
	// (nil = stop everything, switch, start). See rolling.go.
	Rolling *rollout.Options
}

// ErrRolledBack wraps an update failure after which the previous release was restored.
var ErrRolledBack = errors.New("update failed and the previous release was restored")

// Update moves the appliance to the release in bundlePath. Before it touches anything it
// verifies the bundle and takes a full backup. If the new release does not come up healthy
// it restores the previous release and that backup.
func (m *Manager) Update(ctx context.Context, bundlePath string, opt UpdateOptions) error {
	unlock, err := m.lock()
	if err != nil {
		return err
	}
	defer unlock()
	st, err := m.LoadState()
	if err != nil {
		return err
	}
	if st.Current == "" {
		return errors.New("nothing installed yet; use `zenctl install`")
	}
	if st.Phase != PhaseIdle {
		return fmt.Errorf("appliance is in phase %q; run `zenctl recover` first", st.Phase)
	}
	from := st.Current
	man, _, err := bundle.ReadManifest(bundlePath, m.Keys)
	if err != nil {
		return fmt.Errorf("bundle rejected: %w", err)
	}
	if older, err := version.Less(man.Version, from); err != nil {
		return err
	} else if (older || man.Version == from) && !opt.AllowDowngrade {
		return fmt.Errorf("bundle %s is not newer than installed %s (use --allow-downgrade to force)", man.Version, from)
	}
	if man.MinFromVersion != "" {
		if older, _ := version.Less(from, man.MinFromVersion); older {
			return fmt.Errorf("bundle %s needs at least %s installed first (installed: %s)", man.Version, man.MinFromVersion, from)
		}
	}
	oldRT, oldCfg, err := m.runtime()
	if err != nil {
		return err
	}
	if _, err := m.unpack(ctx, func(cfg *Config) Runtime { return m.NewRuntime(m.stackDir(), cfg) }, bundlePath, from); err != nil {
		return err
	}

	if err := os.MkdirAll(m.backupDir(), 0o700); err != nil {
		return err
	}
	if opt.Rolling != nil {
		if _, ok := oldRT.(rollout.Stack); !ok {
			return errors.New("this runtime cannot update without stopping the stack")
		}
		if why := mustConfig(m.releaseDir(man.Version)).RollingBlocked; why != "" {
			return fmt.Errorf("%s cannot be installed while calls go on (%s): leave out --rolling and pick a quiet hour", man.Version, why)
		}
	}
	backup := filepath.Join(m.backupDir(), fmt.Sprintf("pre-update-%s-to-%s-%s.zcbackup", from, man.Version, m.now().Format("20060102T150405Z")))
	m.logf("taking pre-update backup %s", backup)
	if _, err := m.writeBackup(ctx, oldRT, oldCfg, from, backup, ""); err != nil {
		return fmt.Errorf("pre-update backup failed, nothing was changed: %w", err)
	}

	st.Phase, st.Target, st.Backup, st.LastError, st.Rolling = PhaseUpdating, man.Version, backup, "", opt.Rolling != nil
	if err := m.saveState(st); err != nil {
		return err
	}

	m.logf("switching %s -> %s", from, man.Version)
	if opt.Rolling != nil {
		err = m.rollTo(ctx, man.Version, *opt.Rolling)
	} else {
		err = m.switchTo(ctx, oldRT, man.Version)
	}
	if err == nil {
		st.Previous, st.Current, st.Phase, st.Target, st.Rolling = from, man.Version, PhaseIdle, "", false
		st.record(Event{Time: m.now(), Action: "update", From: from, To: man.Version, Result: "ok"})
		if err := m.saveState(st); err != nil {
			return err
		}
		m.installBin(man.Version)
		m.prune(ctx, st)
		m.logf("updated %s -> %s", from, man.Version)
		return nil
	}

	m.logf("update to %s failed: %v", man.Version, err)
	m.logf("rolling back to %s", from)
	if rbErr := m.rollback(ctx, st, err); rbErr != nil {
		return fmt.Errorf("update to %s failed (%v) and rollback failed: %w", man.Version, err, rbErr)
	}
	return fmt.Errorf("%w: %s -> %s: %v", ErrRolledBack, from, man.Version, err)
}

func (m *Manager) switchTo(ctx context.Context, oldRT Runtime, to string) error {
	if err := oldRT.Down(ctx); err != nil {
		return fmt.Errorf("stopping current release: %w", err)
	}
	if err := SyncStack(filepath.Join(m.releaseDir(to), "stack"), m.stackDir(), mustConfig(m.releaseDir(to))); err != nil {
		return err
	}
	rt, cfg, err := m.runtime()
	if err != nil {
		return err
	}
	return m.start(ctx, rt, cfg)
}

// rollback returns to st.Current using st.Backup. cause is recorded in the state.
func (m *Manager) rollback(ctx context.Context, st *State, cause error) error {
	from, to := st.Current, st.Target
	st.Phase = PhaseRollingBack
	if err := m.saveState(st); err != nil {
		return err
	}
	var err error
	if st.Rolling {
		err = m.rollBackTo(ctx, from)
	} else {
		if rt, _, err := m.runtime(); err == nil {
			if err := rt.Down(ctx); err != nil {
				m.logf("warning: stopping failed release: %v", err)
			}
		}
		err = SyncStack(filepath.Join(m.releaseDir(from), "stack"), m.stackDir(), mustConfig(m.releaseDir(from)))
		if err == nil {
			err = m.restoreFrom(ctx, st.Backup, "", nil, false, nil)
		}
	}
	if err != nil {
		st.Phase, st.LastError = PhaseFailed, fmt.Sprintf("rollback to %s failed: %v (update error: %v)", from, err, cause)
		st.record(Event{Time: m.now(), Action: "rollback", From: to, To: from, Result: "failed", Detail: err.Error()})
		m.saveState(st)
		return err
	}
	st.Phase, st.Target, st.Rolling = PhaseIdle, "", false
	st.LastError = fmt.Sprintf("update to %s failed and was rolled back: %v", to, cause)
	st.record(Event{Time: m.now(), Action: "rollback", From: to, To: from, Result: "ok", Detail: fmt.Sprint(cause)})
	if err := m.saveState(st); err != nil {
		return err
	}
	// The failed release's files are not needed any more.
	if to != "" && to != st.Current && to != st.Previous {
		os.RemoveAll(m.releaseDir(to))
	}
	m.logf("rolled back to %s", from)
	return nil
}

// Recover finishes or undoes an operation interrupted by a crash or power cut. Safe to run at
// every boot.
func (m *Manager) Recover(ctx context.Context) error {
	unlock, err := m.lock()
	if err != nil {
		return err
	}
	defer unlock()
	st, err := m.LoadState()
	if err != nil {
		return err
	}
	switch st.Phase {
	case PhaseIdle:
		return nil
	case PhaseUpdating, PhaseRollingBack:
		m.logf("an update to %s was interrupted; rolling back to %s", st.Target, st.Current)
		return m.rollback(ctx, st, errors.New("update interrupted (crash or power loss)"))
	case PhaseInstalling:
		st.Phase, st.LastError = PhaseFailed, "install was interrupted; run `zenctl install` again"
		m.saveState(st)
		return errors.New(st.LastError)
	case PhaseRestoring:
		return fmt.Errorf("a restore was interrupted; run `zenctl restore` again (%s)", st.LastError)
	default:
		return fmt.Errorf("appliance is in phase %q: %s", st.Phase, st.LastError)
	}
}

// Start recovers if needed, then starts the installed release (used at boot).
func (m *Manager) Start(ctx context.Context) error {
	if err := m.Recover(ctx); err != nil {
		return err
	}
	unlock, err := m.lock()
	if err != nil {
		return err
	}
	defer unlock()
	st, err := m.LoadState()
	if err != nil || st.Current == "" {
		return err
	}
	rt, cfg, err := m.runtime()
	if err != nil {
		return err
	}
	return m.start(ctx, rt, cfg)
}

func (m *Manager) Stop(ctx context.Context) error {
	unlock, err := m.lock()
	if err != nil {
		return err
	}
	defer unlock()
	rt, _, err := m.runtime()
	if err != nil {
		return err
	}
	return rt.Down(ctx)
}

// Backup writes a full backup of the running appliance to out.
func (m *Manager) Backup(ctx context.Context, out, passphrase string) (*BackupManifest, error) {
	unlock, err := m.lock()
	if err != nil {
		return nil, err
	}
	defer unlock()
	st, err := m.LoadState()
	if err != nil {
		return nil, err
	}
	if st.Current == "" || st.Phase != PhaseIdle {
		return nil, fmt.Errorf("cannot back up: installed=%q phase=%q", st.Current, st.Phase)
	}
	rt, cfg, err := m.runtime()
	if err != nil {
		return nil, err
	}
	out, err = filepath.Abs(out)
	if err != nil {
		return nil, err
	}
	bm, err := m.writeBackup(ctx, rt, cfg, st.Current, out, passphrase)
	if err == nil {
		st.record(Event{Time: m.now(), Action: "backup", Result: "ok", Detail: out})
		m.saveState(st)
	}
	return bm, err
}

// Restore replaces this appliance's data and configuration with a backup, for example on new
// hardware after `zenctl install` of the same or a newer release. set overrides .env values;
// address keys (SIP_IP) that are not on this host are replaced with this host's address.
func (m *Manager) Restore(ctx context.Context, backupPath, passphrase string, set map[string]string) error {
	unlock, err := m.lock()
	if err != nil {
		return err
	}
	defer unlock()
	st, err := m.LoadState()
	if err != nil {
		return err
	}
	if st.Current == "" {
		return errors.New("install ZenConnect first (`zenctl install <bundle>`), then restore the backup")
	}
	if st.Phase != PhaseIdle && st.Phase != PhaseRestoring && st.Phase != PhaseFailed {
		return fmt.Errorf("appliance is in phase %q; run `zenctl recover` first", st.Phase)
	}
	st.Phase, st.LastError = PhaseRestoring, ""
	if err := m.saveState(st); err != nil {
		return err
	}
	run := &RunStatus{Format: RunFormat, ID: newRunID(), Kind: "restore", StartedAt: m.now().UTC(), File: filepath.Base(backupPath), Report: map[string]any{}}
	enc := IsEncryptedBackup(backupPath)
	run.Encrypted = &enc
	if fi, err := os.Stat(backupPath); err == nil {
		run.SizeBytes = fi.Size()
	}
	err = m.restoreFrom(ctx, backupPath, passphrase, set, true, run.Report)
	// The time to recover, for System > Backups. It does not decide whether the restore worked.
	end := m.now().UTC()
	run.FinishedAt, run.DurationMS, run.OK = &end, end.Sub(run.StartedAt).Milliseconds(), err == nil
	if err != nil {
		run.Error = oneLine(err.Error())
	}
	if werr := m.writeRun(run, 0); werr != nil {
		m.logf("the restore's time could not be written down: %v", werr)
	}
	if err != nil {
		st.LastError = err.Error()
		st.record(Event{Time: m.now(), Action: "restore", To: st.Current, Result: "failed", Detail: err.Error()})
		m.saveState(st)
		return err
	}
	st.Phase = PhaseIdle
	st.record(Event{Time: m.now(), Action: "restore", To: st.Current, Result: "ok", Detail: backupPath})
	return m.saveState(st)
}

// restoreFrom replaces config, volumes and database from a backup and starts the stack in the
// stack directory. newHost enables the address fix-up for restores onto other hardware. report, when
// given, gets what was restored and how long each part took.
func (m *Manager) restoreFrom(ctx context.Context, backupPath, passphrase string, set map[string]string, newHost bool, report map[string]any) error {
	parts := newRestoreParts()
	defer func() {
		if report != nil {
			report["steps"] = parts.list
		}
	}()
	dir, bm, err := extractBackup(backupPath, passphrase, filepath.Join(m.Root, "tmp"))
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	parts.done("unpack")
	if report != nil {
		report["backup_version"], report["backup_created"] = bm.Version, bm.Created
	}
	st, _ := m.LoadState()
	if st != nil && st.Current != "" {
		if newer, err := version.Less(st.Current, bm.Version); err == nil && newer && newHost {
			return fmt.Errorf("backup is from %s but %s is installed; install %s or newer first", bm.Version, st.Current, bm.Version)
		}
	}
	m.logf("restoring backup of %s from %s (%s)", bm.Version, bm.Created.Format(time.RFC3339), bm.Hostname)
	rt, cfg, err := m.runtime()
	if err != nil {
		return err
	}
	if err := rt.Down(ctx); err != nil {
		return fmt.Errorf("stopping stack: %w", err)
	}
	parts.done("stop")
	for _, p := range cfg.PersistentFiles {
		src := filepath.Join(dir, "config", p)
		if _, err := os.Stat(src); err != nil {
			continue
		}
		if err := replaceSiteData(src, filepath.Join(m.stackDir(), p)); err != nil {
			return err
		}
	}
	envPath := filepath.Join(m.stackDir(), ".env")
	fix := map[string]string{}
	if newHost && len(cfg.AddressKeys) > 0 {
		if env, err := ReadEnv(envPath); err == nil {
			for _, k := range cfg.AddressKeys {
				if _, given := set[k]; given || env[k] == "" || m.isLocalAddress(env[k]) {
					continue
				}
				addr, err := primaryIPv4()
				if err != nil {
					return fmt.Errorf("%s=%s is not an address of this host and none could be detected; pass --set %s=<address>", k, env[k], k)
				}
				m.logf("%s was %s (old hardware); using %s", k, env[k], addr)
				fix[k] = addr
			}
		}
	}
	for k, v := range set {
		fix[k] = v
	}
	if len(fix) > 0 {
		if err := SetEnv(envPath, fix); err != nil {
			return err
		}
	}

	if err := rt.RemoveVolume(ctx, cfg.Database.Volume); err != nil {
		return fmt.Errorf("removing database volume: %w", err)
	}
	for _, v := range cfg.Volumes {
		f, err := os.Open(filepath.Join(dir, "volumes", v+".tar"))
		if os.IsNotExist(err) {
			m.logf("backup has no volume %s; leaving it empty", v)
			if err := rt.RemoveVolume(ctx, v); err != nil {
				return err
			}
			continue
		}
		if err != nil {
			return err
		}
		m.logf("restoring volume %s", v)
		err = rt.ImportVolume(ctx, v, f)
		f.Close()
		if err != nil {
			return fmt.Errorf("volume %s: %w", v, err)
		}
	}
	parts.done("files")
	m.logf("restoring database")
	if err := rt.Up(ctx, []string{cfg.Database.Service}, cfg.Wait()); err != nil {
		return fmt.Errorf("starting database: %w", err)
	}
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
	if err := rt.RestoreDatabase(ctx, roles, dump); err != nil {
		return fmt.Errorf("database restore: %w", err)
	}
	parts.done("database")
	err = m.start(ctx, rt, cfg)
	parts.done("start")
	return err
}

func (m *Manager) isLocalAddress(a string) bool {
	ip := net.ParseIP(a)
	if ip == nil {
		return false
	}
	ifs := m.Interfaces
	if ifs == nil {
		ifs = net.InterfaceAddrs
	}
	addrs, err := ifs()
	if err != nil {
		return true // cannot tell; keep what the backup had
	}
	for _, ad := range addrs {
		if n, ok := ad.(*net.IPNet); ok && n.IP.Equal(ip) {
			return true
		}
	}
	return false
}

// primaryIPv4 picks the address used for the default route, else the first non-loopback IPv4.
func primaryIPv4() (string, error) {
	if c, err := net.Dial("udp4", "192.0.2.1:9"); err == nil { // no packet is sent
		defer c.Close()
		if a, ok := c.LocalAddr().(*net.UDPAddr); ok && !a.IP.IsLoopback() {
			return a.IP.String(), nil
		}
	}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return "", err
	}
	for _, ad := range addrs {
		if n, ok := ad.(*net.IPNet); ok && n.IP.To4() != nil && !n.IP.IsLoopback() && !n.IP.IsLinkLocalUnicast() {
			return n.IP.String(), nil
		}
	}
	return "", errors.New("no IPv4 address found")
}

// prune keeps the current and previous releases and the newest pre-update backups.
func (m *Manager) prune(ctx context.Context, st *State) {
	entries, _ := os.ReadDir(filepath.Join(m.Root, "releases"))
	rt, _, _ := m.runtime()
	for _, e := range entries {
		v := e.Name()
		if v == st.Current || v == st.Previous {
			continue
		}
		m.logf("pruning release %s", v)
		os.RemoveAll(m.releaseDir(v))
		if rt != nil && !strings.Contains(v, ".unpacking") {
			if err := rt.RemoveImages(ctx, v); err != nil {
				m.logf("warning: removing images of %s: %v", v, err)
			}
		}
	}
	keep := m.KeepPreUpdateBackups
	if keep <= 0 {
		keep = 3
	}
	old, _ := filepath.Glob(filepath.Join(m.backupDir(), "pre-update-*.zcbackup"))
	sort.Slice(old, func(i, j int) bool {
		a, _ := os.Stat(old[i])
		b, _ := os.Stat(old[j])
		return a.ModTime().After(b.ModTime())
	})
	for i, p := range old {
		if i >= keep {
			os.Remove(p)
		}
	}
}
