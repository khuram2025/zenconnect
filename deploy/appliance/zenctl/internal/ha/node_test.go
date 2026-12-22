package ha

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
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
	return []Tree{{Name: "rec", Path: filepath.Join(f.dir, "rec"), Rescue: true}}, nil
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
	p := &pair{t: t, w: &world{atWork: map[string]bool{}}, sys: map[string]*fakeSys{}, node: map[string]*Node{}, stop: map[string]context.CancelFunc{}, roots: map[string]string{}}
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
		if err := os.MkdirAll(filepath.Join(p.roots[n], "rec"), 0o755); err != nil {
			t.Fatal(err)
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
	p.until("b works and a follows", func() bool { return p.is("b", RoleActive)() && p.is("a", RoleStandby)() })
	if l := p.node["b"].Status().Last; l.Reason != "switchover" {
		t.Errorf("%+v", l)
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
