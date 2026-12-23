package ha

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// world is what the two fake servers share: who works, and whose database holds what.
type world struct {
	mu     sync.Mutex
	atWork map[string]bool
	both   bool
}

// fakeSys is a server without Docker. Its database is a number that grows while it works.
type fakeSys struct {
	w    *world
	name string
	dir  string
	peer *fakeSys

	mu      sync.Mutex
	addr    bool
	running bool
	pos     uint64
	primary bool
	dbUp    bool
	link    bool // replication works
	sick    error
	copies  int
	slow    time.Duration // how long the services take to stop

	settings bool // it has a tree of settings too
}

func (f *fakeSys) Init(context.Context) error { return nil }
func (f *fakeSys) AddressUp(context.Context) error {
	f.mu.Lock()
	f.addr = true
	f.mu.Unlock()
	f.w.mu.Lock()
	defer f.w.mu.Unlock()
	f.w.atWork[f.name] = true
	f.w.both = f.w.both || len(f.w.atWork) > 1
	return nil
}
func (f *fakeSys) AddressDown(context.Context) error {
	f.mu.Lock()
	f.addr = false
	f.mu.Unlock()
	f.w.mu.Lock()
	defer f.w.mu.Unlock()
	delete(f.w.atWork, f.name)
	return nil
}
func (f *fakeSys) AddressHeld() bool             { f.mu.Lock(); defer f.mu.Unlock(); return f.addr }
func (f *fakeSys) Prepare(context.Context) error { return nil }
func (f *fakeSys) Start(context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.running = true
	return nil
}
func (f *fakeSys) Stop(_ context.Context, keep bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.running && f.primary && keep {
		f.mu.Unlock()
		time.Sleep(max(f.slow, 2500*time.Millisecond)) // the services stop, and write their last changes
		f.mu.Lock()
		f.pos++
	}
	f.running = false
	if !keep {
		f.dbUp = false
	}
	return nil
}
func (f *fakeSys) Healthy(context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.running {
		return errors.New("stopped")
	}
	return f.sick
}
func (f *fakeSys) Busy() bool       { return false }
func (f *fakeSys) DBSocket() string { return filepath.Join(f.dir, "none") }
func (f *fakeSys) PeerSocket() (string, int) {
	return filepath.Join(f.dir, "peer"), os.Getuid()
}
func (f *fakeSys) DBPrimary(context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.primary, f.dbUp = true, true
	return nil
}
func (f *fakeSys) DBFollow(context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.dbUp = true
	return nil
}
func (f *fakeSys) DBCopy(context.Context, bool) error {
	pos, _, err := f.peer.DBPosition(context.Background())
	if err != nil {
		return err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.pos, f.primary, f.link = pos, false, true
	f.copies++
	return nil
}
func (f *fakeSys) DBPosition(context.Context) (uint64, bool, error) {
	f.mu.Lock()
	if !f.dbUp {
		f.mu.Unlock()
		return 0, false, errors.New("down")
	}
	if f.primary {
		defer f.mu.Unlock()
		if f.running {
			f.pos++
		}
		return f.pos, false, nil
	}
	link := f.link
	f.mu.Unlock()
	if !link {
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.pos, false, nil
	}
	f.peer.mu.Lock()
	pos, ok := f.peer.pos, f.peer.primary && f.peer.dbUp
	f.peer.mu.Unlock()
	f.mu.Lock()
	defer f.mu.Unlock()
	if ok {
		f.pos = pos
	}
	return f.pos, ok, nil
}
func (f *fakeSys) Trees(context.Context) ([]Tree, error) {
	rec := Tree{Name: "rec", Path: filepath.Join(f.dir, "rec"), Rescue: true}
	if f.settings {
		return []Tree{{Name: "set", Path: filepath.Join(f.dir, "set")}, rec}, nil
	}
	return []Tree{rec}, nil
}
func (f *fakeSys) RestoreState(context.Context) error { return nil }
func (f *fakeSys) Images(context.Context) (map[string]string, error) {
	return map[string]string{"x:1": "id"}, nil
}
func (f *fakeSys) SaveImage(context.Context, string, io.Writer) error { return nil }
func (f *fakeSys) LoadImage(context.Context, io.Reader) error         { return nil }

type pair struct {
	t     *testing.T
	w     *world
	sys   map[string]*fakeSys
	node  map[string]*Node
	stop  map[string]context.CancelFunc
	roots map[string]string
	slow  map[string]time.Duration // how far their clocks are behind
	wg    sync.WaitGroup
}

type testLog struct {
	t    *testing.T
	name string
}

func (l testLog) Write(b []byte) (int, error) {
	if os.Getenv("HA_LOG") != "" {
		fmt.Print(l.name, " ", string(b))
	}
	return len(b), nil
}

// newPair starts two servers and a witness that talk over real TLS connections on this machine.
func newPair(t *testing.T) *pair {
	p := &pair{t: t, w: &world{atWork: map[string]bool{}}, sys: map[string]*fakeSys{}, node: map[string]*Node{}, stop: map[string]context.CancelFunc{}, roots: map[string]string{}, slow: map[string]time.Duration{}}
	var ms []Member
	for _, n := range []string{"a", "b", "w"} {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		ms = append(ms, Member{Name: n, Address: l.Addr().String(), Witness: n == "w"})
		l.Close()
		p.roots[n] = t.TempDir()
	}
	c := Config{Name: "a", Members: ms, Floating: "192.0.2.10/24", AddressHook: "/bin/true", TTLSeconds: 3, MaxDataAgeSeconds: 5}
	files, err := Init(p.roots["a"], c)
	if err != nil {
		t.Fatal(err)
	}
	if err := MarkFirst(p.roots["a"]); err != nil {
		t.Fatal(err)
	}
	for i, n := range []string{"b", "w"} {
		if _, err := Join(p.roots[n], files[i], ""); err != nil {
			t.Fatal(err)
		}
	}
	for _, n := range []string{"a", "b"} {
		p.sys[n] = &fakeSys{w: p.w, name: n, dir: p.roots[n]}
		for _, d := range []string{"rec", "set"} {
			if err := os.MkdirAll(filepath.Join(p.roots[n], d), 0o755); err != nil {
				t.Fatal(err)
			}
		}
	}
	p.sys["a"].peer, p.sys["b"].peer = p.sys["b"], p.sys["a"]
	t.Cleanup(func() {
		for _, s := range p.stop {
			s()
		}
		p.wg.Wait()
		if p.w.both {
			t.Error("both servers were at work at the same time")
		}
	})
	return p
}

func (p *pair) start(n string) {
	p.t.Helper()
	cfg, err := LoadConfig(p.roots[n])
	if err != nil {
		p.t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	p.stop[n] = cancel
	p.wg.Add(1)
	if n == "w" {
		go func() { defer p.wg.Done(); RunWitness(ctx, p.roots[n], cfg) }()
		return
	}
	node, err := NewNode(p.roots[n], cfg, p.sys[n], "", testLog{p.t, n})
	if err != nil {
		p.t.Fatal(err)
	}
	if d := p.slow[n]; d != 0 {
		node.clock = func() time.Time { return time.Now().Add(-d) }
	}
	p.node[n] = node
	go func() {
		defer p.wg.Done()
		if err := node.Run(ctx); err != nil && ctx.Err() == nil {
			p.t.Errorf("the agent of %s stopped: %v", n, err)
		}
	}()
}

// off is a power cut.
func (p *pair) off(n string) {
	p.stop[n]()
	p.sys[n].AddressDown(context.Background())
	p.sys[n].Stop(context.Background(), false)
}

func (p *pair) until(what string, f func() bool) {
	p.t.Helper()
	for end := time.Now().Add(25 * time.Second); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
		if f() {
			return
		}
	}
	for n, x := range p.node {
		p.t.Logf("%s: %+v", n, x.Status())
	}
	p.t.Fatalf("not within 25 s: %s", what)
}

func (p *pair) is(n, role string) func() bool {
	return func() bool {
		s := p.node[n].Status()
		return s.Role == role && (role != RoleStandby || s.Ready)
	}
}

func (p *pair) formed() {
	p.t.Helper()
	for _, n := range []string{"w", "a", "b"} {
		p.start(n)
	}
	p.until("a works, b is ready", func() bool { return p.is("a", RoleActive)() && p.is("b", RoleStandby)() })
}

func TestPowerCutAndReturn(t *testing.T) {
	t.Parallel()
	p := newPair(t)
	p.formed()
	put(t, filepath.Join(p.roots["a"], "rec"), "1.wav", "x", 0o600)
	p.off("a")
	put(t, filepath.Join(p.roots["a"], "rec"), "2.wav", "the last moment", 0o600)
	p.until("b takes over", p.is("b", RoleActive))
	if l := p.node["b"].Status().Last; l.Reason != "failure" || l.From != "a" || l.Seconds <= 0 {
		t.Errorf("%+v", l)
	}
	p.start("a")
	p.until("a is the standby", p.is("a", RoleStandby))
	if p.sys["a"].copies != 1 {
		t.Error("a went on with its old database")
	}
	if body(filepath.Join(p.roots["b"], "rec"), "2.wav") != "the last moment" {
		t.Error("the last recording did not come over")
	}
}

func TestSwitchover(t *testing.T) {
	t.Parallel()
	p := newPair(t)
	p.formed()
	if err := p.node["b"].RequestSwitchover(); err == nil {
		t.Error("a standby cannot hand over")
	}
	p.until("a knows that b is ready", func() bool { return p.node["a"].RequestSwitchover() == nil })
	p.until("b works", p.is("b", RoleActive))
	p.until("a follows", p.is("a", RoleStandby))
	if l := p.node["b"].Status().Last; l.Reason != "switchover" {
		t.Errorf("%+v", l)
	}
}

// The services take longer to stop than a copy may be old.
func TestSlowSwitchover(t *testing.T) {
	t.Parallel()
	p := newPair(t)
	p.formed()
	p.sys["a"].mu.Lock()
	p.sys["a"].slow = 8 * time.Second // MaxDataAge is 5
	p.sys["a"].mu.Unlock()
	p.until("a knows that b is ready", func() bool { return p.node["a"].RequestSwitchover() == nil })
	p.until("b works", p.is("b", RoleActive))
	p.until("a follows", p.is("a", RoleStandby))
	if l := p.node["b"].Status().Last; l.Reason != "switchover" {
		t.Errorf("%+v", l)
	}
}

func TestFollowStopping(t *testing.T) {
	primary := &fakeSys{primary: true, dbUp: true, pos: 25}
	replica := &fakeSys{dbUp: true, link: true, pos: 24, peer: primary}
	n := &Node{sys: replica, role: RoleStandby, st: state{Epoch: 1}, pos: 24}
	peer := Status{Role: RoleStopping, Epoch: 1, Position: 26}
	n.follow(context.Background(), peer)
	if n.pos != 25 || !n.st.SyncedAt.IsZero() {
		t.Fatalf("position %d, fresh since %s with a change missing", n.pos, n.st.SyncedAt)
	}
	primary.pos = 26
	n.follow(context.Background(), peer)
	if n.pos != 26 || n.st.SyncedAt.IsZero() {
		t.Fatalf("position %d, fresh since %s with everything here", n.pos, n.st.SyncedAt)
	}
	at := n.st.SyncedAt
	primary.pos = 27
	for what, change := range map[string]func(){
		"the connection is gone": func() { replica.link = false },
		"another epoch":          func() { peer.Epoch++ },
		"not a standby":          func() { n.role = RoleIdle },
		"it was at work itself":  func() { n.st.Primary = true },
	} {
		replica.link, peer.Epoch, n.role, n.st.Primary = true, 1, RoleStandby, false
		change()
		n.follow(context.Background(), peer)
		if n.pos != 26 || n.st.SyncedAt != at || replica.copies != 0 {
			t.Errorf("%s: went on to %d", what, n.pos)
		}
	}
}

func TestStaleStandbyWaits(t *testing.T) {
	t.Parallel()
	p := newPair(t)
	p.formed()
	p.sys["b"].mu.Lock()
	p.sys["b"].link = false
	p.sys["b"].mu.Unlock()
	time.Sleep(6 * time.Second) // longer than MaxDataAge
	p.off("a")
	p.until("b says why it does not start", func() bool { return strings.Contains(strings.Join(p.node["b"].Status().Problems, " "), "not recent") })
	if p.is("b", RoleActive)() {
		t.Fatal("b works on old data")
	}
	if err := p.node["b"].RequestTakeover(false); err != nil {
		t.Fatal(err)
	}
	p.until("b works when told to", p.is("b", RoleActive))
}

func TestNoMajority(t *testing.T) {
	t.Parallel()
	p := newPair(t)
	p.formed()
	p.stop["w"]()
	time.Sleep(4 * time.Second)
	if !p.is("a", RoleActive)() {
		t.Fatal("without the witness the two servers go on")
	}
	p.stop["b"]()
	p.until("a alone stops", func() bool { return p.is("a", RoleIdle)() && !p.sys["a"].AddressHeld() })
	if err := p.node["a"].RequestTakeover(true); err != nil {
		t.Fatal(err)
	}
	p.until("a works alone when told to", p.is("a", RoleActive))
	if !p.node["a"].Status().Alone {
		t.Error("does not say that it is alone")
	}
	p.start("w")
	p.until("with the witness back it is an ordinary majority", func() bool { return !p.node["a"].Status().Alone })
}

func TestAgentRestartKeepsWork(t *testing.T) {
	t.Parallel()
	p := newPair(t)
	p.formed()
	p.stop["a"]()
	time.Sleep(300 * time.Millisecond)
	p.start("a")
	p.until("a goes on", p.is("a", RoleActive))
	if s := p.sys["a"]; !s.running || !s.AddressHeld() {
		t.Error("the restart of the agent stopped the work")
	}
}

func TestWitnessSeesNoData(t *testing.T) {
	t.Parallel()
	p := newPair(t)
	p.formed()
	cfg, _ := LoadConfig(p.roots["w"])
	w, err := Dial(p.roots["w"], cfg, "a")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, err := w.List(ctx, "rec", time.Time{}); err == nil {
		t.Error("the witness can list files")
	}
	if _, _, err := w.dialDatabase(ctx); err == nil {
		t.Error("the witness can reach the database")
	}
	if err := w.Switchover(ctx); err == nil {
		t.Error("the witness can hand over")
	}
	if err := w.Takeover(ctx, true); err == nil {
		t.Error("the witness can make a server take over")
	}
	if _, err := w.Vote(ctx, VoteRequest{Candidate: "b", Epoch: 99}); err == nil {
		t.Error("a machine can vote for another one")
	}
	// Somebody without a certificate of the pair gets nothing at all.
	other := t.TempDir()
	c := *cfg
	c.Name, c.AddressHook = "a", "/bin/true"
	if _, err := Init(other, c); err != nil {
		t.Fatal(err)
	}
	s, err := Dial(other, &c, "b")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Votes(ctx); err == nil {
		t.Error("a certificate of another pair is accepted")
	}
}

// again makes the next copy of files a full one.
func (p *pair) again(n string) {
	p.node[n].mu.Lock()
	defer p.node[n].mu.Unlock()
	p.node[n].filesFullAt = time.Time{}
	p.node[n].st.FilesAt = p.node[n].st.FilesAt.Add(-filesEvery)
}

func only(p *pair, n, on string, paths ...string) func() bool {
	return func() bool {
		m := p.node[n].Missing()
		for _, x := range m {
			if x.OnlyOn != on || !slices.Contains(paths, x.Path) {
				return false
			}
		}
		return len(m) == len(paths) && p.node[n].Status().Missing == len(paths)
	}
}

// Recordings that a cannot read keep b neither from joining nor from taking over. a keeps them when it returns, and
// sends them when it can read them again.
func TestUnreadableRecordings(t *testing.T) {
	t.Parallel()
	p := newPair(t)
	a, b := filepath.Join(p.roots["a"], "rec"), filepath.Join(p.roots["b"], "rec")
	big := strings.Repeat("0123456789", 20<<10)
	put(t, a, "1.wav", "cannot be read", 0o600)
	put(t, a, "2.wav", big, 0o600)
	put(t, a, "3.wav", "good", 0o600)
	broken.Store(filepath.Join(a, "1.wav"), false)
	broken.Store(filepath.Join(a, "2.wav"), true)
	p.formed()
	if body(b, "3.wav") != "good" || body(b, "1.wav") != "-" || body(b, "2.wav") != "-" {
		t.Fatal("the good file is missing, or a bad one was taken")
	}
	if !only(p, "b", "a", "1.wav", "2.wav")() {
		t.Fatalf("%+v", p.node["b"].Missing())
	}
	p.until("a knows of them", func() bool { return p.node["a"].Status().Peer.Missing == 2 })

	broken.Delete(filepath.Join(a, "2.wav"))
	p.again("b")
	p.until("one can be read again", only(p, "b", "a", "1.wav"))
	if body(b, "2.wav") != big {
		t.Fatal("it is not whole")
	}

	p.until("b is ready", func() bool { return p.node["a"].RequestSwitchover() == nil })
	p.until("b works", p.is("b", RoleActive))
	if !only(p, "b", "a", "1.wav")() {
		t.Fatalf("b forgot what a has: %+v", p.node["b"].Missing())
	}
	p.until("a follows", p.is("a", RoleStandby))
	if body(a, "1.wav") != "cannot be read" {
		t.Fatal("a removed the only original")
	}
	p.until("it is on the list of a", only(p, "a", "a", "1.wav"))
	p.until("and no longer on that of b", only(p, "b", ""))

	broken.Delete(filepath.Join(a, "1.wav"))
	p.again("a")
	p.until("a sends it", only(p, "a", ""))
	if body(b, "1.wav") != "cannot be read" {
		t.Fatal("it did not come over")
	}
}

// What a wrote in its last moment cannot be read when it returns.
func TestUnreadableLastMoment(t *testing.T) {
	t.Parallel()
	p := newPair(t)
	p.formed()
	a, b := filepath.Join(p.roots["a"], "rec"), filepath.Join(p.roots["b"], "rec")
	p.off("a")
	put(t, a, "bad.wav", "the last moment", 0o600)
	put(t, a, "good.wav", "the last moment", 0o600)
	broken.Store(filepath.Join(a, "bad.wav"), false)
	p.until("b takes over", p.is("b", RoleActive))
	p.start("a")
	p.until("a is the standby", p.is("a", RoleStandby))
	if body(b, "good.wav") != "the last moment" || body(b, "bad.wav") != "-" || body(a, "bad.wav") != "the last moment" {
		t.Fatal("the good one did not come over, or the only original is gone")
	}
	p.until("it is on the list", only(p, "a", "a", "bad.wav"))
}

// Without a setting or a key the standby is not ready, but the recordings are copied.
func TestUnreadableSetting(t *testing.T) {
	t.Parallel()
	p := newPair(t)
	p.sys["a"].settings, p.sys["b"].settings = true, true
	p.formed()
	put(t, filepath.Join(p.roots["a"], "set"), "key", "secret", 0o600)
	broken.Store(filepath.Join(p.roots["a"], "set", "key"), false)
	put(t, filepath.Join(p.roots["a"], "rec"), "1.wav", "good", 0o600)
	p.until("b is not ready", func() bool {
		s := p.node["b"].Status()
		return s.Role == RoleStandby && !s.Ready && strings.Contains(strings.Join(s.Problems, " "), "set/key")
	})
	p.until("the recording is there", func() bool { return body(filepath.Join(p.roots["b"], "rec"), "1.wav") == "good" })
	broken.Delete(filepath.Join(p.roots["a"], "set", "key"))
	p.until("b is ready again", p.is("b", RoleStandby))
}

// b copies a recording while a writes it, and a cannot read the whole one. Only a has it: b's part never replaces it.
func TestUnreadableRestOfARecording(t *testing.T) {
	t.Parallel()
	p := newPair(t)
	a, b := filepath.Join(p.roots["a"], "rec"), filepath.Join(p.roots["b"], "rec")
	put(t, a, "long.wav", "the beginning", 0o600)
	p.formed()
	put(t, a, "long.wav", "the beginning and the rest", 0o600)
	broken.Store(filepath.Join(a, "long.wav"), false)
	p.again("b")
	p.until("b lacks it", only(p, "b", "a", "long.wav"))
	p.until("b is ready", func() bool { return p.node["a"].RequestSwitchover() == nil })
	p.until("b works", p.is("b", RoleActive))
	p.until("a follows", p.is("a", RoleStandby))
	p.until("it is on the list of a", only(p, "a", "a", "long.wav"))
	if body(a, "long.wav") != "the beginning and the rest" || body(b, "long.wav") != "the beginning" {
		t.Fatalf("a has %q, b has %q", body(a, "long.wav"), body(b, "long.wav"))
	}
	broken.Delete(filepath.Join(a, "long.wav"))
	p.again("a")
	p.until("a sends it", only(p, "a", ""))
	if g := body(b, "long.wav"); g != "the beginning and the rest" {
		t.Fatalf("b has %q", g)
	}
}

// The power goes while a records. b gets the seconds after its last copy when a returns, but not what b changed since.
func TestRestOfARecording(t *testing.T) {
	t.Parallel()
	p := newPair(t)
	a, b := filepath.Join(p.roots["a"], "rec"), filepath.Join(p.roots["b"], "rec")
	put(t, a, "long.wav", "the beginning", 0o600)
	put(t, a, "greeting.wav", "first", 0o600)
	p.formed()
	p.off("a")
	put(t, a, "long.wav", "the beginning and the rest", 0o600)
	put(t, a, "greeting.wav", "second, not copied", 0o600)
	p.until("b takes over", p.is("b", RoleActive))
	put(t, b, "greeting.wav", "third", 0o600)
	p.start("a")
	p.until("a is the standby", p.is("a", RoleStandby))
	for _, d := range []string{a, b} {
		if body(d, "long.wav") != "the beginning and the rest" || body(d, "greeting.wav") != "third" {
			t.Fatalf("%s: %q, %q", d, body(d, "long.wav"), body(d, "greeting.wav"))
		}
	}
	old := fileInfo{Path: "greeting.wav", Size: 5, Mode: 0o600, MTime: 1, UID: os.Getuid(), GID: os.Getgid()}
	if err := p.node["a"].peer.send(context.Background(), "rec", old, strings.NewReader("older")); err == nil || body(b, "greeting.wav") != "third" {
		t.Fatalf("an older file replaced a newer one: %v", err)
	}
}

// The clock of a is a quarter of an hour slow. b copies what is new at once all the same, and gets what a wrote last.
func TestSlowClock(t *testing.T) {
	t.Parallel()
	p := newPair(t)
	p.slow["a"] = 15 * time.Minute
	a, b := filepath.Join(p.roots["a"], "rec"), filepath.Join(p.roots["b"], "rec")
	write := func(name, text string) {
		put(t, a, name, text, 0o600)
		at := time.Now().Add(-p.slow["a"])
		if err := os.Chtimes(filepath.Join(a, name), at, at); err != nil {
			t.Fatal(err)
		}
	}
	p.formed()
	write("one.wav", "one")
	p.node["b"].mu.Lock()
	p.node["b"].st.FilesAt = p.node["b"].st.FilesAt.Add(-filesEvery) // not a full copy
	p.node["b"].mu.Unlock()
	p.until("b has the new recording", func() bool { return body(b, "one.wav") == "one" })
	p.off("a")
	write("one.wav", "one and the rest")
	write("last.wav", "the last moment")
	p.until("b takes over", p.is("b", RoleActive))
	p.start("a")
	p.until("a is the standby", p.is("a", RoleStandby))
	for _, d := range []string{a, b} {
		if body(d, "one.wav") != "one and the rest" || body(d, "last.wav") != "the last moment" {
			t.Fatalf("%s: %q, %q", d, body(d, "one.wav"), body(d, "last.wav"))
		}
	}
}
