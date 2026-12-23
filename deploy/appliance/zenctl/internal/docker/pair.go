package docker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/appliance"
	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/ha"
)

// Pair is what the agent of a pair of servers does to its own machine (ha.System).
type Pair struct {
	*Compose            // with the pair's compose file on top
	base     *Compose   // without it
	root     string     // where zenctl keeps its state
	addr     ha.Address // the floating address
	slot     string     // replication slot this server uses at the other one
	stackOwn bool       // the stack was not installed by zenctl

	mu       sync.Mutex
	prepared string
	mounts   map[string]string
}

const (
	pgUID     = 999 // of the postgres image
	socketDir = "/run/zc-ha"
	// walKeep limits what the server at work keeps for a standby that is away. A standby that
	// missed more takes a full copy.
	walKeep = "4GB"
)

// phones are the services a call needs. They start first and must be healthy.
var phones = []string{"rtpengine", "freeswitch", "kamailio", "media-gateway", "pbx-provisioner", "pbx-control", "acd"}

// NewPair works on the installed appliance (stack = "") or on another compose project.
func NewPair(root string, cfg *ha.Config) (*Pair, error) {
	ac := &appliance.Config{Project: cfg.Project, ComposeFiles: cfg.Files,
		Database: appliance.Database{Service: "postgres", UserEnv: "POSTGRES_USER", DBEnv: "POSTGRES_DB", Volume: "pgdata"}, ToolService: "postgres"}
	dir := cfg.Stack
	if dir == "" {
		dir = filepath.Join(root, "stack")
		c, err := appliance.LoadConfig(dir)
		switch {
		case err == nil:
			ac = c
		case errors.Is(err, os.ErrNotExist):
			// A new standby: the stack comes from the other server.
			ac.Project, ac.ComposeFiles = appliance.Product, []string{"docker-compose.yml", "docker-compose.appliance.yml"}
		default:
			return nil, err
		}
	}
	with := *ac
	with.ComposeFiles = append(append([]string{}, ac.ComposeFiles...), ha.ComposeFile(root))
	return &Pair{Compose: &Compose{Dir: dir, Cfg: &with}, base: &Compose{Dir: dir, Cfg: ac},
		root: root, addr: ha.NewAddress(cfg), slot: "zc_" + strings.ReplaceAll(cfg.Name, "-", "_"), stackOwn: cfg.Stack != "", mounts: map[string]string{}}, nil
}

func (p *Pair) runDir(sub string) string { return filepath.Join(ha.Dir(p.root), "run", sub) }

func (p *Pair) DBSocket() string { return filepath.Join(p.runDir("pg"), ".s.PGSQL.5432") }

// PeerSocket is where the agent offers the other server's database to the one here, and the
// user who may connect there.
func (p *Pair) PeerSocket() (path string, uid int) {
	return filepath.Join(p.runDir("peer"), ".s.PGSQL.5432"), pgUID
}

// stateCopy keeps copies of FreeSWITCH's own small databases (which phones are registered from
// where, voicemail lists) that can be sent to the standby: the files themselves are in use.
const stateCopy = `
import os, sqlite3, time
SRC, OUT = "/fs/db", "/out"
seen = {}
while True:
    for name in sorted(os.listdir(SRC)) if os.path.isdir(SRC) else []:
        if not name.startswith(("core.db", "sofia_reg_", "voicemail_")) or not name.endswith(".db"):
            continue
        path = os.path.join(SRC, name)
        try:
            stamp = [os.stat(path + x).st_mtime_ns if os.path.exists(path + x) else 0 for x in ("", "-wal")]
            if seen.get(name) == stamp:
                continue
            tmp = os.path.join(OUT, "." + name)
            if os.path.exists(tmp):
                os.remove(tmp)
            src, dst = sqlite3.connect(path, timeout=5), sqlite3.connect(tmp)
            with dst:
                src.backup(dst)
            src.close(); dst.close()
            os.replace(tmp, os.path.join(OUT, name))
            seen[name] = stamp
        except Exception as e:
            print(name, e, flush=True)
    time.sleep(3)
`

func (p *Pair) Init(ctx context.Context) error {
	for _, d := range []string{"pg", "peer"} {
		if err := os.MkdirAll(p.runDir(d), 0o700); err != nil {
			return err
		}
		if err := os.Chown(p.runDir(d), pgUID, pgUID); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(p.runDir("state"), 0o700); err != nil {
		return err
	}
	if !p.here() {
		return nil
	}
	return p.writeCompose(ctx)
}

// here tells whether the stack's files are on this server. A new standby gets them first.
func (p *Pair) here() bool {
	_, err := os.Stat(filepath.Join(p.Dir, p.base.Cfg.ComposeFiles[0]))
	return err == nil
}

// writeCompose makes the compose file with the pair's settings from the stack's own files.
func (p *Pair) writeCompose(ctx context.Context) error { return p.base.writePairCompose(ctx, p.root) }

func (c *Compose) writePairCompose(ctx context.Context, root string) error {
	var out bytes.Buffer
	if err := c.docker(ctx, ioSpec{stdout: &out}, c.composeArgs("config", "--format", "json")...); err != nil {
		return err
	}
	b, err := pairCompose(out.Bytes(), c.Cfg.Database.Service, ha.Dir(root))
	if err != nil {
		return err
	}
	f := ha.ComposeFile(root)
	if old, err := os.ReadFile(f); err == nil && bytes.Equal(old, b) {
		return nil
	}
	return os.WriteFile(f, b, 0o600)
}

// InPair makes the other zenctl commands use the pair's compose file on a server that is part of
// a pair, fresh from the files they work with.
func InPair(root string, f appliance.RuntimeFactory) appliance.RuntimeFactory {
	return func(dir string, cfg *appliance.Config) appliance.Runtime {
		if rt, ok := f(dir, cfg).(*Compose); ok && ha.Configured(root) {
			return rt.inPair(root)
		}
		return f(dir, cfg)
	}
}

func (c *Compose) inPair(root string) *Compose {
	if err := c.writePairCompose(context.Background(), root); err != nil && c.Log != nil {
		fmt.Fprintf(c.Log, "zenctl: the pair's compose file is not up to date: %v\n", err)
	}
	with := *c.Cfg
	with.ComposeFiles = append(append([]string{}, c.Cfg.ComposeFiles...), ha.ComposeFile(root))
	return &Compose{Dir: c.Dir, Cfg: &with, Log: c.Log}
}

// UsePair does the same for one compose project.
func (c *Compose) UsePair(root string) *Compose {
	if !ha.Configured(root) {
		return c
	}
	return c.inPair(root)
}

func pairCompose(model []byte, db, haDir string) ([]byte, error) {
	var m struct {
		Services map[string]struct {
			Image   string   `json:"image"`
			Command []string `json:"command"`
		} `json:"services"`
	}
	if err := json.Unmarshal(model, &m); err != nil {
		return nil, err
	}
	run := filepath.Join(haDir, "run")
	out := map[string]map[string]any{}
	for n := range m.Services {
		// Not "unless-stopped": after a power cut Docker would start the phone system before
		// anybody asked whether the other server is at work.
		out[n] = map[string]any{"restart": "on-failure"}
	}
	cmd := m.Services[db].Command
	if len(cmd) == 0 {
		cmd = []string{"postgres"}
	}
	esc := make([]string, len(cmd))
	for i, a := range cmd {
		esc[i] = strings.ReplaceAll(a, "$", "$$")
	}
	out[db]["command"] = append(esc,
		"-c", "unix_socket_directories=/var/run/postgresql,"+socketDir+"/pg",
		"-c", "max_slot_wal_keep_size="+walKeep,
		"-c", "wal_sender_timeout=10s", "-c", "wal_receiver_timeout=10s", "-c", "wal_retrieve_retry_interval=1s")
	out[db]["volumes"] = []string{filepath.Join(run, "pg") + ":" + socketDir + "/pg", filepath.Join(run, "peer") + ":" + socketDir + "/peer"}
	if fs, ok := out["freeswitch"]; ok {
		fs["environment"] = map[string]string{"FS_SWITCHNAME": "zenconnect"}
	}
	if ctl, ok := m.Services["pbx-control"]; ok {
		out["pair-state"] = map[string]any{
			"image": ctl.Image, "restart": "on-failure", "network_mode": "none", "mem_limit": "48m", "init": true, "user": "0",
			"command": []string{"python", "-u", "-c", stateCopy},
			"volumes": []string{"fsdata:/fs", filepath.Join(run, "state") + ":/out"},
		}
	}
	return json.MarshalIndent(map[string]any{"services": out}, "", "  ")
}

func (p *Pair) AddressUp(ctx context.Context) error   { return p.addr.Up(ctx) }
func (p *Pair) AddressDown(ctx context.Context) error { return p.addr.Down(ctx) }
func (p *Pair) AddressHeld() bool                     { return p.addr.Held() }

func (p *Pair) Busy() bool { return appliance.Busy(p.root) }

// Prepare creates containers for the current files and images, without starting any.
func (p *Pair) Prepare(ctx context.Context) error {
	if err := p.writeCompose(ctx); err != nil {
		return err
	}
	h, err := p.hashes(ctx, nil)
	if err != nil {
		return err
	}
	imgs, err := p.Images(ctx)
	if err != nil {
		return err
	}
	b, _ := json.Marshal([]any{h, imgs}) // maps are written in order
	p.mu.Lock()
	same := p.prepared == string(b)
	p.mu.Unlock()
	if same {
		return nil
	}
	if err := p.quiet(ctx, p.composeArgs("create", "--no-build", "--pull", "never", "--remove-orphans")...); err != nil {
		return err
	}
	p.mu.Lock()
	p.prepared = string(b)
	p.mu.Unlock()
	return nil
}

// quiet runs docker without its progress output in the agent's log.
func (p *Pair) quiet(ctx context.Context, args ...string) error {
	out, err := exec.CommandContext(ctx, "docker", args...).CombinedOutput()
	if err != nil {
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		return fmt.Errorf("docker %s: %w: %s", firstArgs(args), err, lines[len(lines)-1])
	}
	return nil
}

func (p *Pair) name(service string) string { return p.Cfg.Project + "-" + service + "-1" }

// Start starts the containers directly: compose would wait for each health check in turn, 5 to
// 10 seconds apart. The services connect to each other when they are there.
func (p *Pair) Start(ctx context.Context) error {
	if err := p.Prepare(ctx); err != nil {
		return err
	}
	have, err := p.containers(ctx)
	if err != nil {
		return err
	}
	groups := [][]string{{"valkey", "nats"}, phones, nil}
	placed := map[string]bool{}
	for _, g := range groups {
		for _, s := range g {
			placed[s] = true
		}
	}
	for s := range have {
		if !placed[s] {
			groups[2] = append(groups[2], s)
		}
	}
	sort.Strings(groups[2])
	var errs []error
	for _, g := range groups {
		var names []string
		for _, s := range g {
			if h, ok := have[s]; ok && h.State != "running" {
				names = append(names, h.ID)
			}
		}
		if len(names) == 0 {
			continue
		}
		if err := p.quiet(ctx, append([]string{"start"}, names...)...); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (p *Pair) Stop(ctx context.Context, keepDatabase bool) error {
	have, err := p.containers(ctx)
	if err != nil {
		return err
	}
	var first, db []string
	for s, h := range have {
		if h.State != "running" && h.State != "restarting" {
			continue
		}
		if s != p.Cfg.Database.Service {
			first = append(first, h.ID)
		} else if !keepDatabase {
			db = append(db, h.ID)
		}
	}
	// All at once (docker stops the containers of one command at the same time); the database
	// last, because the others still write their last lines.
	var errs []error
	for _, g := range [][]string{first, db} {
		if len(g) > 0 {
			errs = append(errs, p.quiet(ctx, append([]string{"stop", "--timeout", "10"}, g...)...))
		}
	}
	return errors.Join(errs...)
}

func (p *Pair) Healthy(ctx context.Context) error {
	have, err := p.containers(ctx)
	if err != nil {
		return err
	}
	need := append([]string{p.Cfg.Database.Service, "nats"}, phones...)
	errs := make(chan error, len(need))
	n := 0
	for _, s := range need {
		h, ok := have[s]
		if !ok {
			if _, err := os.Stat(ha.ComposeFile(p.root)); err == nil && s != p.Cfg.Database.Service {
				continue // not part of this stack
			}
			return fmt.Errorf("%s has no container", s)
		}
		if h.State != "running" {
			return fmt.Errorf("%s is %s", s, h.State)
		}
		if h.Health == "" || h.Health == "healthy" {
			continue
		}
		// Docker looks only every few seconds after a start: ask now.
		n++
		go func() {
			probe, id, err := p.healthProbe(ctx, s)
			if err == nil && len(probe) > 0 {
				c, cancel := context.WithTimeout(ctx, 5*time.Second)
				defer cancel()
				err = exec.CommandContext(c, "docker", append([]string{"exec", id}, probe...)...).Run()
			}
			if err != nil {
				err = fmt.Errorf("%s does not answer", s)
			}
			errs <- err
		}()
	}
	for range n {
		err = errors.Join(err, <-errs)
	}
	return err
}

// ---- database

func (p *Pair) ask(ctx context.Context, socket, sql string) ([]string, error) {
	user, _, err := p.env()
	if err != nil {
		return nil, err
	}
	return ha.Query(ctx, socket, user, sql)
}

func (p *Pair) startDB(ctx context.Context) error {
	db := p.Cfg.Database.Service
	have, err := p.containers(ctx)
	if err != nil {
		return err
	}
	if have[db].State == "running" {
		return nil
	}
	if err := p.writeCompose(ctx); err != nil {
		return err
	}
	return p.quiet(ctx, p.composeArgs("up", "-d", "--no-build", "--pull", "never", "--no-deps", db)...)
}

func (p *Pair) DBFollow(ctx context.Context) error { return p.startDB(ctx) }

func (p *Pair) DBPrimary(ctx context.Context) error {
	if err := p.startDB(ctx); err != nil {
		return err
	}
	for end := time.Now().Add(2 * time.Minute); ; {
		row, err := p.ask(ctx, p.DBSocket(), "SELECT CASE WHEN pg_is_in_recovery() THEN pg_promote(true, 60) END, pg_is_in_recovery()")
		if err == nil && len(row) == 2 && row[1] == "f" {
			return nil
		}
		if err == nil {
			err = errors.New("PostgreSQL still follows the other server")
		}
		if time.Now().After(end) || ctx.Err() != nil {
			return err
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func (p *Pair) DBPosition(ctx context.Context) (uint64, bool, error) {
	row, err := p.ask(ctx, p.DBSocket(), `SELECT CASE WHEN pg_is_in_recovery() THEN coalesce(pg_last_wal_receive_lsn(), '0/0') ELSE pg_current_wal_lsn() END,
		EXISTS (SELECT 1 FROM pg_stat_wal_receiver WHERE status = 'streaming')`)
	if err != nil {
		return 0, false, err
	}
	if len(row) != 2 {
		return 0, false, errors.New("unexpected answer from PostgreSQL")
	}
	pos, err := ha.ParseLSN(row[0])
	return pos, row[1] == "t", err
}

func (p *Pair) hasVolume(ctx context.Context, volume string) bool {
	p.mu.Lock()
	_, ok := p.mounts[volume]
	p.mu.Unlock()
	if ok {
		return true
	}
	m, err := p.model(ctx)
	if err != nil {
		return false
	}
	_, ok = m.Volumes[volume]
	return ok
}

// mount is where a volume's files are on this machine.
func (p *Pair) mount(ctx context.Context, volume string) (string, error) {
	p.mu.Lock()
	m, ok := p.mounts[volume]
	p.mu.Unlock()
	if ok {
		return m, nil
	}
	name, err := p.volumeName(ctx, volume)
	if err != nil {
		return "", err
	}
	if !p.volumeExists(ctx, name) {
		if err := p.docker(ctx, ioSpec{stdout: io.Discard}, "volume", "create",
			"--label", "com.docker.compose.project="+p.Cfg.Project, "--label", "com.docker.compose.volume="+volume, name); err != nil {
			return "", err
		}
	}
	var b bytes.Buffer
	if err := p.docker(ctx, ioSpec{stdout: &b}, "volume", "inspect", "--format", "{{.Mountpoint}}", name); err != nil {
		return "", err
	}
	m = strings.TrimSpace(b.String())
	if fi, err := os.Stat(m); err != nil || !fi.IsDir() {
		return "", fmt.Errorf("the files of volume %s are not on this machine (%s)", name, m)
	}
	p.mu.Lock()
	p.mounts[volume] = m
	p.mu.Unlock()
	return m, nil
}

func empty(dir string) error {
	es, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, e := range es {
		if err := os.RemoveAll(filepath.Join(dir, e.Name())); err != nil {
			return err
		}
	}
	return nil
}

func (p *Pair) DBCopy(ctx context.Context, keep bool) error {
	data, err := p.mount(ctx, p.Cfg.Database.Volume)
	if err != nil {
		return err
	}
	if keep {
		// One old copy stays, for changes that did not reach the other server.
		old := filepath.Join(ha.Dir(p.root), "database-before")
		if err := move(data, old); err != nil {
			return fmt.Errorf("setting the old database aside: %w", err)
		}
	}
	if err := empty(data); err != nil {
		return err
	}
	// Sign-ins and events under way belong to the time before.
	for _, v := range []string{"valkeydata", "natsdata"} {
		m, err := p.mount(ctx, v)
		if err != nil {
			return err
		}
		if err := empty(m); err != nil {
			return err
		}
	}
	user, _, err := p.env()
	if err != nil {
		return err
	}
	socket, _ := p.PeerSocket()
	if _, err := p.ask(ctx, socket, "SELECT count(pg_drop_replication_slot(slot_name)) FROM pg_replication_slots WHERE slot_name = '"+p.slot+"'"); err != nil {
		return err
	}
	img, err := p.toolImage(ctx)
	if err != nil {
		return err
	}
	vol, err := p.volumeName(ctx, p.Cfg.Database.Volume)
	if err != nil {
		return err
	}
	if err := os.Chown(data, pgUID, pgUID); err != nil {
		return err
	}
	return p.quiet(ctx, "run", "--rm", "--network", "none", "--user", strconv.Itoa(pgUID),
		"-v", vol+":/var/lib/postgresql/data", "-v", p.runDir("peer")+":"+socketDir+"/peer",
		"--entrypoint", "pg_basebackup", img, "-h", socketDir+"/peer", "-U", user, "-D", "/var/lib/postgresql/data",
		"-R", "-X", "stream", "-C", "-S", p.slot, "--checkpoint=fast")
}

// move puts the contents of a directory into another one, whose old contents go.
func move(from, to string) error {
	if err := os.RemoveAll(to); err != nil {
		return err
	}
	if err := os.MkdirAll(to, 0o700); err != nil {
		return err
	}
	es, err := os.ReadDir(from)
	if err != nil {
		return err
	}
	for _, e := range es {
		a, b := filepath.Join(from, e.Name()), filepath.Join(to, e.Name())
		if err := os.Rename(a, b); err != nil {
			// Another file system: copy, which needs the space twice for a moment.
			if out, err := exec.Command("cp", "-a", a, b).CombinedOutput(); err != nil {
				return fmt.Errorf("%w: %s", err, out)
			}
		}
	}
	return nil
}

// ---- files

func (p *Pair) Trees(ctx context.Context) ([]ha.Tree, error) {
	out := []ha.Tree{{Name: "state", Path: p.runDir("state")}}
	if p.stackOwn {
		out = append(out, ha.Tree{Name: "stack", Path: p.Dir})
	} else {
		// The whole appliance directory: stack, releases, zenctl's state and policy.
		out = append(out, ha.Tree{Name: "appliance", Path: p.root, Skip: []string{"ha", "backups", "tmp", ".lock"}})
	}
	if !p.here() {
		return out, nil
	}
	if _, err := os.Stat(ha.ComposeFile(p.root)); err != nil {
		if err := p.writeCompose(ctx); err != nil {
			return nil, err
		}
	}
	for _, t := range []ha.Tree{{Name: "zc_recordings", Rescue: true}, {Name: "zc_voicemail", Rescue: true}, {Name: "fsdata", Skip: []string{"db"}},
		{Name: "zc_cdr_spool", Rescue: true, SameNames: true}} { // call records the database refused (cdr-recovery)
		if t.SameNames && !p.hasVolume(ctx, t.Name) {
			continue // a stack from before cdr-recovery
		}
		m, err := p.mount(ctx, t.Name)
		if err != nil {
			return nil, err
		}
		t.Path = m
		out = append(out, t)
	}
	return out, nil
}

func (p *Pair) RestoreState(ctx context.Context) error {
	fs, err := p.mount(ctx, "fsdata")
	if err != nil {
		return err
	}
	owner, err := os.Stat(fs)
	if err != nil {
		return err
	}
	uid, gid := ha.Owner(owner)
	db := filepath.Join(fs, "db")
	if err := os.MkdirAll(db, 0o750); err != nil {
		return err
	}
	if err := os.Chown(db, uid, gid); err != nil {
		return err
	}
	es, err := os.ReadDir(p.runDir("state"))
	if err != nil {
		return err
	}
	for _, e := range es {
		if strings.HasPrefix(e.Name(), ".") || !e.Type().IsRegular() {
			continue
		}
		b, err := os.ReadFile(filepath.Join(p.runDir("state"), e.Name()))
		if err != nil {
			return err
		}
		to := filepath.Join(db, e.Name())
		for _, x := range []string{"", "-wal", "-shm", "-journal"} {
			os.Remove(to + x)
		}
		if err := os.WriteFile(to, b, 0o640); err != nil {
			return err
		}
		if err := os.Chown(to, uid, gid); err != nil {
			return err
		}
	}
	return nil
}

// ---- software

func (p *Pair) Images(ctx context.Context) (map[string]string, error) {
	m, err := p.model(ctx)
	if err != nil {
		return nil, err
	}
	out := map[string]string{}
	for _, s := range m.Services {
		out[s.Image] = ""
	}
	var b bytes.Buffer
	if err := p.docker(ctx, ioSpec{stdout: &b}, "image", "ls", "--no-trunc", "--format", "{{.Repository}}:{{.Tag}} {{.ID}}"); err != nil {
		return nil, err
	}
	for _, line := range strings.Split(b.String(), "\n") {
		ref, id, _ := strings.Cut(strings.TrimSpace(line), " ")
		if _, ok := out[ref]; ok {
			out[ref] = id
		}
	}
	return out, nil
}

func (p *Pair) SaveImage(ctx context.Context, ref string, w io.Writer) error {
	return p.docker(ctx, ioSpec{stdout: w}, "save", ref)
}

func (p *Pair) LoadImage(ctx context.Context, r io.Reader) error {
	return p.docker(ctx, ioSpec{stdin: r, stdout: io.Discard}, "load", "-q")
}

var _ ha.System = (*Pair)(nil)
