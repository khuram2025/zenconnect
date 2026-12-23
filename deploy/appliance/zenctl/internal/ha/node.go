package ha

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

// Roles of a server.
const (
	RoleActive   = "active"   // has the lease and the floating address, runs the phone system
	RoleStarting = "starting" // has the lease, the phone system is starting
	RoleStopping = "stopping" // hands over to the other server
	RoleStandby  = "standby"  // follows the server at work
	RoleCopying  = "copying"  // takes a full copy of the database
	RoleIdle     = "idle"     // neither: no majority, or nobody to follow
)

const (
	statusFormat = "zenconnect-ha-status/v1"

	filesEvery   = 10 * time.Second
	filesFull    = 10 * time.Minute
	filesOld     = 2 * time.Minute  // a standby whose files are older is not ready
	followGrace  = time.Minute      // without replication for this long: take a new full copy
	sickAfter    = time.Minute      // phone system down for this long: hand over
	healthyAfter = 3 * time.Minute  // time for the phone system to start
	saveEvery    = 10 * time.Second // writing the time of the last copy to disk
	retryStart   = 30 * time.Second // after a start that failed
	badRounds    = 3                // copies in a row that a recording fails before the pair goes on without it
)

// System is what the agent does to its machine. dockerSystem is the real one.
type System interface {
	// Init prepares directories and the compose file with the pair's settings.
	Init(ctx context.Context) error

	AddressUp(ctx context.Context) error
	AddressDown(ctx context.Context) error
	AddressHeld() bool

	// Prepare creates the containers without starting them, so that starting is quick.
	Prepare(ctx context.Context) error
	Start(ctx context.Context) error
	// Stop stops the stack, all of it or all but the database.
	Stop(ctx context.Context, keepDatabase bool) error
	// Healthy tells whether calls can be made, and if not, why.
	Healthy(ctx context.Context) error
	// Busy: zenctl is changing the stack, so services may be down for a reason.
	Busy() bool

	DBSocket() string // of this server's PostgreSQL
	// PeerSocket is where the agent offers the other server's PostgreSQL to the one here,
	// and the user who may connect there.
	PeerSocket() (path string, uid int)
	// DBPrimary makes the database writable: it starts it if needed and ends its following.
	DBPrimary(ctx context.Context) error
	DBFollow(ctx context.Context) error
	// DBCopy replaces the database with a full copy of the other server's, keeping the old one
	// aside when keep is set.
	DBCopy(ctx context.Context, keep bool) error
	// DBPosition is the position in the log: written (at work) or received (following).
	DBPosition(ctx context.Context) (pos uint64, following bool, err error)

	// Trees are the directories to copy: on a new standby at first only the stack's files.
	Trees(ctx context.Context) ([]Tree, error)
	// RestoreState puts the phone registrations and voicemail lists copied from the other
	// server in place, before the stack starts.
	RestoreState(ctx context.Context) error
	// Images are the images of the stack by name, "" for one that is not here.
	Images(ctx context.Context) (map[string]string, error)
	SaveImage(ctx context.Context, ref string, w io.Writer) error
	LoadImage(ctx context.Context, r io.Reader) error
}

// Takeover is the last time a server started to work.
type Takeover struct {
	At     time.Time `json:"at"`
	From   string    `json:"from,omitempty"`
	To     string    `json:"to"`
	Reason string    `json:"reason"` // failure, switchover, sick, forced, start
	Epoch  uint64    `json:"epoch"`
	// Seconds without service: from the last sign of life of the server before (or the start of
	// the handover) until calls could be made again.
	Seconds float64 `json:"seconds"`
}

type state struct {
	// Epoch says which server's work the data here belongs to.
	Epoch uint64 `json:"data_epoch"`
	// Primary: this server wrote that data itself, it is complete.
	Primary bool `json:"primary"`
	// SyncedAt is the last time the copy was known to have everything.
	SyncedAt time.Time `json:"synced_at"`
	FilesAt  time.Time `json:"files_synced_at"`
	// FilesTo is the same moment on the clock of the other server. The times of its files are from that clock, and
	// what they are compared with must be too.
	FilesTo time.Time `json:"files_synced_to"`
	Last    *Takeover `json:"last_takeover,omitempty"`
	// Missing are recordings and the like that are on one server only, because that one cannot read them.
	Missing []MissingFile `json:"missing,omitempty"`
}

type PeerStatus struct {
	Name      string `json:"name"`
	Reachable bool   `json:"reachable"`
	Role      string `json:"role,omitempty"`
	Ready     bool   `json:"ready"`
	Missing   int    `json:"missing_files,omitempty"`
}

// Status is what `zenctl ha status` shows and what the console's health checks read.
type Status struct {
	Format   string    `json:"format"`
	At       time.Time `json:"at"`
	Node     string    `json:"node"`
	Role     string    `json:"role"`
	Epoch    uint64    `json:"epoch"`
	Address  string    `json:"floating_address"`
	Position uint64    `json:"position,omitempty"`
	// Ready: this standby would take over by itself now.
	Ready    bool     `json:"ready"`
	Problems []string `json:"problems,omitempty"`
	// Missing counts the files that are on one server only, because that one cannot read them. They do not keep a
	// standby from taking over. `zenctl ha missing` names them.
	Missing int `json:"missing_files,omitempty"`
	// Behind is what the standby's database still has to receive, in bytes.
	Behind   uint64            `json:"behind_bytes"`
	SyncedAt *time.Time        `json:"synced_at,omitempty"`
	FilesAt  *time.Time        `json:"files_synced_at,omitempty"`
	FilesTo  *time.Time        `json:"files_synced_to,omitempty"` // the same on the clock of the server copied from
	Peer     PeerStatus        `json:"peer"`
	Witness  PeerStatus        `json:"witness"`
	Alone    bool              `json:"alone,omitempty"`
	Last     *Takeover         `json:"last_takeover,omitempty"`
	Images   map[string]string `json:"images,omitempty"`
}

// Node is the agent on one of the two servers.
type Node struct {
	cfg    *Config
	root   string
	sys    System
	log    io.Writer
	voter  *Voter
	lease  *Lease
	peer   *Peer
	wit    *Peer
	status string // also written here, for the ops service ("" = nowhere)

	mu       sync.Mutex
	st       state
	role     string
	problems []string
	epochUp  uint64 // the epoch this server is at work in, 0 before that
	pos      uint64
	behind   uint64
	peerSt   Status
	peerOK   bool
	witOK    bool
	images   map[string]string
	imagesOK bool
	filesErr string
	lastSeen time.Time // the other server at work
	handover bool
	force    bool

	filesBusy   bool
	filesFullAt time.Time
	clock       func() time.Time // time.Now, but for tests
	troubleAt   time.Time        // since when following, or the phone system, does not work
	savedAt     time.Time
	retryAt     time.Time
	waitVote    time.Time
	imagesAt    time.Time

	// of the time this server is at work; only the main loop uses them
	stopLease context.CancelFunc
	workCtx   context.Context
}

func (n *Node) logf(format string, a ...any) {
	fmt.Fprintf(n.log, "%s ha: %s\n", time.Now().Format("2006-01-02 15:04:05"), fmt.Sprintf(format, a...))
}

func statePath(root string) string { return filepath.Join(Dir(root), "state.json") }

func loadState(root string) (state, error) {
	var s state
	b, err := os.ReadFile(statePath(root))
	if os.IsNotExist(err) {
		return s, nil
	}
	if err != nil {
		return s, err
	}
	return s, json.Unmarshal(b, &s)
}

// saveState is called with n.mu held.
func (n *Node) saveState() error {
	b, err := json.MarshalIndent(n.st, "", "  ")
	if err != nil {
		return err
	}
	n.savedAt = time.Now()
	return writeFile(statePath(n.root), b)
}

// MarkFirst says that this server's data is the pair's data: set by init.
func MarkFirst(root string) error {
	b, _ := json.Marshal(state{Primary: true})
	return writeFile(statePath(root), b)
}

type localVoter struct{ v *Voter }

func (l localVoter) Vote(_ context.Context, q VoteRequest) (Vote, error) { return l.v.Vote(q) }

func NewNode(root string, cfg *Config, sys System, statusFile string, log io.Writer) (*Node, error) {
	_, client, err := tlsConfigs(root)
	if err != nil {
		return nil, err
	}
	v, err := OpenVoter(filepath.Join(Dir(root), "vote.json"), cfg.ttl(), nil)
	if err != nil {
		return nil, err
	}
	st, err := loadState(root)
	if err != nil {
		return nil, err
	}
	n := &Node{cfg: cfg, root: root, sys: sys, log: log, voter: v, st: st, role: RoleIdle, status: statusFile, clock: time.Now,
		peer: newPeer(cfg.other(), client(cfg.other().Name)), wit: newPeer(cfg.witness(), client(cfg.witness().Name))}
	n.lease = &Lease{Name: cfg.Name, TTL: cfg.ttl(), Voters: map[string]Asker{
		cfg.Name: localVoter{v}, n.peer.member.Name: n.peer, n.wit.member.Name: n.wit}}
	return n, nil
}

func (n *Node) isActive() bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.role == RoleActive || n.role == RoleStarting && n.epochUp != 0 || n.role == RoleStopping
}

func (n *Node) setRole(r string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.role != r {
		n.logf("%s -> %s", n.role, r)
	}
	n.role = r
}

func (n *Node) setProblems(p ...string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.problems = p
}

func (n *Node) Status() Status {
	n.mu.Lock()
	defer n.mu.Unlock()
	epoch, _ := n.lease.Held()
	if epoch == 0 {
		epoch = n.st.Epoch
	}
	s := Status{Format: statusFormat, At: n.clock().UTC(), Node: n.cfg.Name, Role: n.role, Epoch: epoch, Address: n.cfg.Floating,
		Position: n.pos, Behind: n.behind, Last: n.st.Last, Images: n.images, Alone: n.lease.Alone(),
		Peer:     PeerStatus{Name: n.peer.member.Name, Reachable: n.peerOK, Role: n.peerSt.Role, Ready: n.peerSt.Ready, Missing: n.peerSt.Missing},
		Missing:  len(n.missing()),
		Witness:  PeerStatus{Name: n.wit.member.Name, Reachable: n.witOK},
		Problems: append([]string{}, n.problems...)}
	if n.role == RoleActive && n.epochUp != 0 {
		s.Epoch = n.epochUp
	}
	if !n.peerOK {
		s.Peer.Role, s.Peer.Ready, s.Peer.Missing = "", false, 0
	}
	if !n.st.SyncedAt.IsZero() {
		t := n.st.SyncedAt
		s.SyncedAt = &t
	}
	if !n.st.FilesAt.IsZero() {
		t := n.st.FilesAt
		s.FilesAt = &t
	}
	if !n.st.FilesTo.IsZero() {
		t := n.st.FilesTo
		s.FilesTo = &t
	}
	if n.role == RoleStandby {
		if n.filesErr != "" {
			s.Problems = append(s.Problems, n.filesErr)
		} else if time.Since(n.st.FilesAt) > filesOld {
			s.Problems = append(s.Problems, "recordings and settings are not copied yet")
		}
		if !n.imagesOK {
			s.Problems = append(s.Problems, "the software here is not the same as on the server at work yet")
		}
		s.Ready = len(s.Problems) == 0 && n.fresh()
	}
	return s
}

// fresh: the copy here is recent enough to go on with. Called with n.mu held.
func (n *Node) fresh() bool {
	return n.st.Epoch != 0 && !n.st.Primary && time.Since(n.st.SyncedAt) < n.cfg.maxDataAge()
}

// RequestSwitchover asks the server at work to hand over.
func (n *Node) RequestSwitchover() error {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.role != RoleActive {
		return fmt.Errorf("%s is not at work (%s)", n.cfg.Name, n.role)
	}
	if !n.peerOK || !n.peerSt.Ready {
		return fmt.Errorf("%s is not ready to take over", n.peer.member.Name)
	}
	n.handover = true
	return nil
}

// RequestTakeover makes this server take over with the data it has. alone also does without the
// other machines' votes.
func (n *Node) RequestTakeover(alone bool) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	switch {
	case n.role == RoleActive || n.role == RoleStarting:
		return errors.New("this server is at work already")
	case n.role == RoleCopying:
		return errors.New("the database copy here is incomplete")
	case n.peerOK && n.peerSt.Role == RoleActive:
		return fmt.Errorf("%s is at work: use switchover", n.peer.member.Name)
	case n.st.Epoch == 0 && !n.st.Primary:
		return errors.New("there is no complete copy of the database here")
	}
	n.force = true
	if alone {
		n.lease.SetAlone(true)
	}
	return nil
}

// Serve answers the other machines until ctx ends.
func serve(ctx context.Context, root string, cfg *Config, h *handler) error {
	server, _, err := tlsConfigs(root)
	if err != nil {
		return err
	}
	_, port, err := net.SplitHostPort(cfg.self().Address)
	if err != nil {
		return err
	}
	s := &http.Server{Addr: ":" + port, Handler: h.routes(), TLSConfig: server, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: time.Minute}
	go func() { <-ctx.Done(); s.Close() }()
	if err := s.ListenAndServeTLS("", ""); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// RunWitness votes and does nothing else.
func RunWitness(ctx context.Context, root string, cfg *Config) error {
	v, err := OpenVoter(filepath.Join(Dir(root), "vote.json"), cfg.ttl(), nil)
	if err != nil {
		return err
	}
	return serve(ctx, root, cfg, &handler{voter: v, config: cfg})
}

// Run is the agent. When it ends it leaves the phone system as it is: a new agent that starts
// within the lease goes on without anybody noticing, and otherwise the guard stops it.
func (n *Node) Run(ctx context.Context) error {
	if err := n.sys.Init(ctx); err != nil {
		return err
	}
	failed := make(chan error, 1)
	go func() { failed <- serve(ctx, n.root, n.cfg, &handler{n: n, voter: n.voter, config: n.cfg}) }()
	socket, uid := n.sys.PeerSocket()
	if err := n.peer.serveDatabase(ctx, socket, uid); err != nil {
		return err
	}
	go n.watch(ctx)
	n.resume(ctx)
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case err := <-failed:
			return err
		case <-t.C:
			n.tick(ctx)
		}
	}
}

// resume goes on where the agent before this one stopped, if the lease is still this server's.
func (n *Node) resume(ctx context.Context) {
	n.mu.Lock()
	st := n.st
	n.mu.Unlock()
	if st.Primary && st.Epoch != 0 && n.sys.AddressHeld() && n.lease.Take(ctx, st.Epoch) {
		n.mu.Lock()
		n.epochUp = st.Epoch
		n.mu.Unlock()
		n.setRole(RoleActive)
		n.keepLease(ctx)
		return
	}
	// Docker may have started containers when the machine did.
	n.stopWork(ctx, "starting without the lease")
}

func (n *Node) stopWork(ctx context.Context, why string) {
	n.logf("%s: taking down the floating address and the stack", why)
	if err := n.sys.AddressDown(ctx); err != nil {
		n.logf("taking down the address: %v", err)
	}
	if err := n.sys.Stop(ctx, false); err != nil {
		n.logf("stopping the stack: %v", err)
	}
}

// watch looks at the other two machines every second and writes the status file.
func (n *Node) watch(ctx context.Context) {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		c, cancel := context.WithTimeout(ctx, 2*time.Second)
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			s, err := n.peer.Status(c)
			n.mu.Lock()
			defer n.mu.Unlock()
			n.peerOK = err == nil
			if err == nil {
				n.peerSt = s
				if s.Role == RoleActive {
					n.lastSeen = time.Now()
				}
			}
		}()
		go func() {
			defer wg.Done()
			_, err := n.wit.Votes(c)
			n.mu.Lock()
			defer n.mu.Unlock()
			n.witOK = err == nil
		}()
		wg.Wait()
		cancel()
		if n.status != "" {
			if b, err := json.MarshalIndent(n.Status(), "", "  "); err == nil {
				if err := writeStatus(n.status, b); err != nil {
					n.logf("writing %s: %v", n.status, err)
				}
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// writeStatus replaces the file without forcing it to disk: it is written every second.
func writeStatus(path string, b []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(path+".new", b, 0o644); err != nil {
		return err
	}
	return os.Rename(path+".new", path)
}

func (n *Node) tick(ctx context.Context) {
	n.mu.Lock()
	role, peerOK, peer := n.role, n.peerOK, n.peerSt
	n.mu.Unlock()
	switch {
	case role == RoleActive:
		n.work(ctx)
	case peerOK && (peer.Role == RoleActive || peer.Role == RoleStarting || peer.Role == RoleStopping):
		n.follow(ctx, peer)
	default:
		n.campaign(ctx)
	}
}

// campaign tries to take over: nobody is at work as far as this server can see.
func (n *Node) campaign(ctx context.Context) {
	now := time.Now()
	if now.Before(n.retryAt) || now.Before(n.waitVote) {
		return
	}
	c, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	views := []Vote{n.voter.View()}
	// At the same time: the one that is gone must not use up the other one's time.
	got := make(chan *Vote, 2)
	for _, p := range []*Peer{n.peer, n.wit} {
		go func() {
			if v, err := p.Votes(c); err == nil {
				got <- &v
			} else {
				got <- nil
			}
		}()
	}
	for range 2 {
		if v := <-got; v != nil {
			views = append(views, *v)
		}
	}
	var top, active uint64
	var from string
	free := 0
	for _, v := range views {
		top = max(top, v.Epoch, v.ActiveEpoch)
		if v.ActiveEpoch > active {
			active, from = v.ActiveEpoch, v.ActiveNode
		}
		if v.RemainingMS == 0 || v.Holder == n.cfg.Name {
			free++
		}
	}
	n.mu.Lock()
	st, force, fresh, lastSeen, peerOK := n.st, n.force, n.fresh(), n.lastSeen, n.peerOK
	n.mu.Unlock()
	alone := n.lease.Alone()
	if len(views) < 2 && !alone {
		n.setProblems("neither the other server nor the witness answers: this server does not start work by itself")
		return
	}
	reason := "failure"
	if peerOK {
		reason = "switchover" // the other server is well and gave its work up
	}
	switch {
	case force:
		reason = "forced"
	case st.Primary && st.Epoch >= active:
		reason = "start"
	case fresh && st.Epoch >= active:
	case st.Epoch == 0 && !st.Primary:
		n.setProblems("there is no complete copy of the database here yet")
		return
	default:
		n.setProblems(fmt.Sprintf("nobody is at work, but the copy here is not recent (last complete %s): start %s, or run `zenctl ha takeover --force` to go on with this copy",
			st.SyncedAt.Format(time.RFC3339), from))
		return
	}
	if free < 2 && !(alone && free == len(views)) {
		return // the lease still runs somewhere
	}
	if !n.lease.Take(ctx, top+1) {
		n.waitVote = time.Now().Add(time.Second + time.Duration(rand.Int63n(int64(2*time.Second))))
		return
	}
	n.setProblems()
	if from == n.cfg.Name {
		from = ""
	}
	began := time.Now()
	if from != "" && !lastSeen.IsZero() {
		began = lastSeen
	}
	n.start(ctx, reason, from, began)
}

// keepLease renews the lease in the background. When it is lost, work stops at once.
func (n *Node) keepLease(ctx context.Context) {
	n.writeLease()
	if n.stopLease != nil {
		n.stopLease()
	}
	ctx, n.stopLease = context.WithCancel(ctx)
	work, lost := context.WithCancel(ctx)
	n.workCtx = work
	go func() {
		defer lost()
		t := time.NewTicker(n.cfg.ttl() / renewShare)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
			n.mu.Lock()
			up, role := n.epochUp, n.role
			n.mu.Unlock()
			if n.lease.Renew(ctx, up) {
				n.writeLease()
				if e, _ := n.lease.Held(); up != 0 && e != up {
					// The epoch moved on: the data here belongs to the new one.
					n.mu.Lock()
					n.st.Epoch, n.epochUp = e, e
					err := n.saveState()
					n.mu.Unlock()
					if err != nil {
						n.logf("saving the state: %v", err)
					}
				}
				continue
			}
			e, held := n.lease.Held()
			if held || ctx.Err() != nil {
				continue // still time to try again
			}
			if e == 0 || role == RoleIdle || role == RoleStandby {
				return // given back on purpose
			}
			n.mu.Lock()
			n.epochUp = 0
			n.mu.Unlock()
			lost() // whatever is being started or stopped right now
			n.setRole(RoleIdle)
			n.stopWork(ctx, "the lease is lost")
			return
		}
	}()
}

// leaseFile tells the guard until when this server may work, in time since the machine started.
func leaseFile(root string) string { return filepath.Join(Dir(root), "run", "lease") }

func (n *Node) writeLease() {
	n.lease.mu.Lock()
	until := n.lease.until
	n.lease.mu.Unlock()
	if err := writeStatus(leaseFile(n.root), fmt.Appendf(nil, "%s %d\n", bootID(), until.UnixNano())); err != nil {
		n.logf("writing the lease for the guard: %v", err)
	}
}

func bootID() string {
	b, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil || len(b) < 36 {
		return "unknown"
	}
	return string(b[:36])
}

// start brings this server to work. It has the lease.
func (n *Node) start(ctx context.Context, reason, from string, began time.Time) {
	n.setRole(RoleStarting)
	agent := ctx
	n.keepLease(ctx)
	ctx = n.workCtx
	fail := func(what string, err error) {
		ctx := agent
		if _, held := n.lease.Held(); !held {
			// The lease went meanwhile. Stop once more: something may have started after that.
			n.setRole(RoleIdle)
			n.stopWork(ctx, "the lease is lost")
			return
		}
		n.logf("%s: %v", what, err)
		n.mu.Lock()
		n.epochUp = 0
		n.mu.Unlock()
		n.setRole(RoleIdle)
		n.lease.Release(ctx, "")
		n.stopWork(ctx, "this server cannot start")
		n.setProblems(fmt.Sprintf("starting failed: %s: %v", what, err))
		n.retryAt = time.Now().Add(retryStart)
	}
	n.mu.Lock()
	copied, peerOK := !n.st.Primary, n.peerOK
	n.mu.Unlock()
	if copied && peerOK {
		// The other server still answers (a handover): take the last files along.
		c, cancel := context.WithTimeout(ctx, 10*time.Second)
		if err := n.pullFiles(c, false); err != nil {
			n.logf("the last files from %s: %v", n.peer.member.Name, err)
		}
		cancel()
	}
	if err := n.sys.DBPrimary(ctx); err != nil {
		fail("the database", err)
		return
	}
	epoch, held := n.lease.Held()
	if !held {
		fail("the lease", errors.New("lost"))
		return
	}
	n.mu.Lock()
	n.st.Epoch, n.st.Primary, n.force, n.handover = epoch, true, false, false
	// The other server finds by itself what cannot be read here. What it alone has stays on the list until it returns.
	n.st.Missing = slices.DeleteFunc(n.st.Missing, func(m MissingFile) bool { return m.OnlyOn == n.cfg.Name })
	for i := range n.st.Missing {
		n.st.Missing[i].Rounds = max(n.st.Missing[i].Rounds, badRounds)
	}
	err := n.saveState()
	n.epochUp = epoch
	n.mu.Unlock()
	if err != nil {
		fail("saving the state", err)
		return
	}
	if copied {
		if err := n.sys.RestoreState(ctx); err != nil {
			n.logf("phone registrations from before: %v", err) // phones register again by themselves
		}
	}
	if err := n.sys.AddressUp(ctx); err != nil {
		fail("the floating address", err)
		return
	}
	if err := n.sys.Start(ctx); err != nil {
		n.logf("starting the stack: %v", err) // one service may fail: the check below decides
	}
	for t := time.Now(); ; {
		if err = n.sys.Healthy(ctx); err == nil {
			break
		}
		if agent.Err() != nil {
			return
		}
		if _, held := n.lease.Held(); !held {
			fail("the lease", errors.New("lost"))
			return
		}
		if time.Since(t) > healthyAfter {
			fail("the phone system", err)
			return
		}
		time.Sleep(500 * time.Millisecond)
	}
	took := time.Since(began)
	n.mu.Lock()
	n.st.Last = &Takeover{At: time.Now().UTC(), From: from, To: n.cfg.Name, Reason: reason, Epoch: epoch, Seconds: float64(took.Milliseconds()) / 1000}
	err = n.saveState()
	n.mu.Unlock()
	if err != nil {
		n.logf("saving the state: %v", err)
	}
	n.setRole(RoleActive)
	n.logf("at work (%s), %.1f s without service", reason, took.Seconds())
}

// work looks after the phone system on the server at work.
func (n *Node) work(ctx context.Context) {
	if _, held := n.lease.Held(); !held {
		return // keepLease stops the work
	}
	pos, _, perr := n.sys.DBPosition(ctx)
	var images map[string]string
	var err error
	if time.Since(n.imagesAt) > filesEvery {
		if images, err = n.sys.Images(ctx); err == nil {
			n.imagesAt = time.Now()
		}
	}
	sick := n.sys.Healthy(ctx)
	if n.sys.Busy() {
		sick = nil
	}
	n.mu.Lock()
	if perr == nil {
		n.pos = pos
	}
	if images != nil {
		n.images = images
	}
	if sick == nil {
		n.troubleAt = time.Time{}
	} else if n.troubleAt.IsZero() {
		n.troubleAt = time.Now()
	}
	since, ready, hand := n.troubleAt, n.peerOK && n.peerSt.Ready, n.handover
	if ready && n.peerSt.Epoch == n.epochUp && len(n.st.Missing) > 0 {
		// The other server is back. It sent what it could, and has the rest on its own list.
		n.logf("%s has returned: %d files that were only there are now on its list, or lost with its disk", n.peer.member.Name, len(n.st.Missing))
		n.st.Missing = nil
		if err := n.saveState(); err != nil {
			n.logf("saving the state: %v", err)
		}
	}
	n.mu.Unlock()
	switch {
	case hand:
		n.handOver(ctx, "switchover")
	case sick != nil:
		n.setProblems(fmt.Sprintf("calls cannot be made here: %v", sick))
		if time.Since(since) > sickAfter && ready {
			n.logf("calls cannot be made here for %s: %v", time.Since(since).Round(time.Second), sick)
			n.handOver(ctx, "sick")
		}
	default:
		n.setProblems()
	}
}

// handOver stops the work here and gives the lease to the other server when it has everything.
func (n *Node) handOver(ctx context.Context, reason string) {
	n.mu.Lock()
	n.handover = false
	n.mu.Unlock()
	n.logf("handing over to %s (%s)", n.peer.member.Name, reason)
	n.setRole(RoleStopping)
	if err := n.sys.Stop(ctx, true); err != nil {
		n.logf("stopping the stack: %v", err)
	}
	pos, _, err := n.sys.DBPosition(ctx)
	if err == nil {
		n.mu.Lock()
		n.pos = pos
		n.mu.Unlock()
		err = fmt.Errorf("%s has not received the last changes", n.peer.member.Name)
		for end := time.Now().Add(15 * time.Second); time.Now().Before(end); time.Sleep(200 * time.Millisecond) {
			if s, e := n.peer.Status(ctx); e == nil && s.Role == RoleStandby && s.Position >= pos {
				err = nil
				break
			}
		}
	}
	if err != nil && reason != "sick" {
		n.logf("not handing over: %v", err)
		if err := n.sys.Start(ctx); err != nil {
			n.logf("starting the stack again: %v", err)
		}
		n.setRole(RoleActive)
		return
	}
	n.mu.Lock()
	n.epochUp = 0
	n.mu.Unlock()
	if err := n.sys.AddressDown(ctx); err != nil {
		n.logf("taking down the address: %v", err)
	}
	if err := n.sys.Stop(ctx, false); err != nil {
		n.logf("stopping the database: %v", err)
	}
	n.setRole(RoleIdle)
	n.waitVote = time.Now().Add(4 * n.cfg.ttl())
	n.lease.Release(ctx, n.peer.member.Name)
}

// follow keeps this server a copy of the one at work.
func (n *Node) follow(ctx context.Context, peer Status) {
	if peer.Role == RoleStopping {
		n.lastChanges(ctx, peer) // it may be handing over, and waits until this copy is complete
		return
	}
	if peer.Role != RoleActive || time.Now().Before(n.retryAt) {
		return // it starts or stops: wait and see
	}
	n.mu.Lock()
	st := n.st
	n.mu.Unlock()
	if st.Primary || st.Epoch == 0 && st.SyncedAt.IsZero() {
		n.join(ctx, peer, st)
		return
	}
	if err := n.sys.DBFollow(ctx); err != nil {
		n.setProblems(fmt.Sprintf("the database does not start: %v", err))
		n.lostTrack(ctx, peer)
		return
	}
	n.setRole(RoleStandby)
	pos, following, err := n.sys.DBPosition(ctx)
	if err != nil || !following {
		n.setProblems("the database does not follow the server at work")
		n.lostTrack(ctx, peer)
	} else {
		n.setProblems()
		n.mu.Lock()
		n.troubleAt = time.Time{}
		n.pos = pos
		n.behind = 0
		if peer.Position > pos {
			n.behind = peer.Position - pos
		}
		if n.behind == 0 {
			n.st.SyncedAt = time.Now().UTC()
			if n.st.Epoch != peer.Epoch || time.Since(n.savedAt) > saveEvery {
				n.st.Epoch = peer.Epoch
				if err := n.saveState(); err != nil {
					n.logf("saving the state: %v", err)
				}
			}
		}
		n.mu.Unlock()
	}
	n.mu.Lock()
	due := !n.filesBusy && time.Since(n.st.FilesAt) > filesEvery
	if due {
		n.filesBusy = true
	}
	full := time.Since(n.filesFullAt) > filesFull
	n.mu.Unlock()
	if due {
		go n.syncFiles(ctx, full)
	}
}

// lastChanges goes on saying how far the copy is while the server at work stops. It writes until its
// last service is down, and hands over when this server says that it has all of it. Stopping may take
// longer than a copy may be old, so the copy stays fresh as long as the changes still stream in. It
// does not once they stop: the other server may have gone back to work and written more.
func (n *Node) lastChanges(ctx context.Context, peer Status) {
	n.mu.Lock()
	follows := n.role == RoleStandby && !n.st.Primary && n.st.Epoch == peer.Epoch
	n.mu.Unlock()
	if !follows {
		return
	}
	pos, following, err := n.sys.DBPosition(ctx)
	if err != nil || !following {
		return
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	n.pos = pos
	if pos >= peer.Position {
		n.behind = 0
		n.st.SyncedAt = time.Now().UTC()
	}
}

// lostTrack takes a new full copy when following did not work for a while: the server at work no
// longer has the changes this one missed, or the copy is damaged.
func (n *Node) lostTrack(ctx context.Context, peer Status) {
	n.mu.Lock()
	if n.troubleAt.IsZero() {
		n.troubleAt = time.Now()
	}
	long := time.Since(n.troubleAt) > followGrace
	st := n.st
	n.mu.Unlock()
	if long {
		n.join(ctx, peer, st)
	}
}

// join makes this server a standby with a full copy.
func (n *Node) join(ctx context.Context, peer Status, st state) {
	n.setRole(RoleCopying)
	n.retryAt = time.Now().Add(retryStart) // if this fails
	n.logf("taking a full copy from %s", n.peer.member.Name)
	if err := n.sys.Stop(ctx, false); err != nil {
		n.setProblems(fmt.Sprintf("stopping the stack: %v", err))
		return
	}
	if st.Primary && st.Epoch != 0 {
		// This server was at work. What it recorded in its last moments may not be on the other.
		since := time.Time{}
		if at := cmp.Or(peer.FilesTo, peer.FilesAt); at != nil { // before the first, the clocks were taken to agree
			since = at.Add(-5 * time.Minute)
		}
		// And recordings that this server could not read then may still be only here.
		lacks, err := n.peer.Missing(ctx)
		if err == nil {
			n.mu.Lock()
			lacks = append(lacks, n.st.Missing...)
			n.mu.Unlock()
			err = n.rescueFiles(ctx, since, lacks)
		}
		if err != nil {
			n.setProblems(fmt.Sprintf("sending what only this server has: %v", err))
			return
		}
	}
	// Settings first: the database starts with them.
	err := n.pullFiles(ctx, true)
	for i := 1; i < badRounds && errors.As(err, new(*badFiles)) && ctx.Err() == nil; i++ {
		time.Sleep(time.Second)
		err = n.pullFiles(ctx, true) // the last one goes on without the recordings that still cannot be read
	}
	if err != nil {
		n.setProblems(fmt.Sprintf("copying files: %v", err))
		return
	}
	if err := n.pullImages(ctx, peer); err != nil {
		n.setProblems(fmt.Sprintf("copying software: %v", err))
		return
	}
	n.mu.Lock()
	n.st = state{Last: n.st.Last, FilesAt: n.st.FilesAt, FilesTo: n.st.FilesTo, Missing: n.st.Missing} // from here on the old data is gone
	err = n.saveState()
	n.mu.Unlock()
	if err == nil {
		err = n.sys.DBCopy(ctx, st.Primary && st.Epoch != 0)
	}
	if err != nil {
		n.setProblems(fmt.Sprintf("copying the database: %v", err))
		return
	}
	n.mu.Lock()
	n.st.SyncedAt = time.Unix(1, 0).UTC() // a copy is here; when it is complete, following shows
	n.troubleAt = time.Time{}
	err = n.saveState()
	n.mu.Unlock()
	if err != nil {
		n.logf("saving the state: %v", err)
	}
	n.retryAt = time.Time{}
	n.logf("the full copy is here")
}

// missing are the files known to be on one server only. Called with n.mu held.
func (n *Node) missing() []MissingFile {
	var out []MissingFile
	for _, m := range n.st.Missing {
		if m.OnlyOn == n.cfg.Name || m.Rounds >= badRounds {
			out = append(out, m)
		}
	}
	return out
}

// Missing names them.
func (n *Node) Missing() []MissingFile {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.missing()
}

// found: the other server could send a file after all.
func (n *Node) found(tree, path string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	k := len(n.st.Missing)
	n.st.Missing = slices.DeleteFunc(n.st.Missing, func(m MissingFile) bool { return m.Tree == tree && m.Path == path })
	if len(n.st.Missing) == k {
		return
	}
	if err := n.saveState(); err != nil {
		n.logf("saving the state: %v", err)
	}
}

// rescueFiles sends the server at work what changed here after since, and those of the files in lacks that are here.
// What cannot be read stays here, on the list of missing files: pull does not remove it, and a later call tries again.
func (n *Node) rescueFiles(ctx context.Context, since time.Time, lacks []MissingFile) error {
	trees, err := n.sys.Trees(ctx)
	if err != nil {
		return err
	}
	var kept []MissingFile
	for _, t := range trees {
		if !t.Rescue {
			continue
		}
		t.lost = map[string]bool{}
		before := map[string]MissingFile{}
		for _, m := range lacks {
			if m.Tree == t.Name && m.OnlyOn == n.cfg.Name {
				t.lost[m.Path], before[m.Path] = true, m
			}
		}
		sent, err := t.rescue(ctx, n.peer, n.cfg.Name, since, n.peer.send)
		if sent > 0 {
			n.logf("sent %d files of %s that only this server had", sent, t.Name)
		}
		var bad *badFiles
		if err != nil && !errors.As(err, &bad) {
			return fmt.Errorf("%s: %w", t.Name, err)
		}
		if bad == nil {
			continue
		}
		for i, e := range bad.files {
			m, known := before[e.Path]
			if !known {
				m = MissingFile{Since: time.Now().UTC()}
				n.logf("%s/%s is only on this server, and cannot be read: %v", t.Name, e.Path, bad.whys[i])
			}
			m.Tree, m.Path, m.Size, m.OnlyOn, m.Why = t.Name, e.Path, e.Size, n.cfg.Name, bad.whys[i].Error()
			kept = append(kept, m)
		}
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	n.st.Missing = append(slices.DeleteFunc(n.st.Missing, func(m MissingFile) bool { return m.OnlyOn == n.cfg.Name }), kept...)
	return n.saveState()
}

func (n *Node) pullFiles(ctx context.Context, full bool) error {
	began := time.Now().UTC()
	peer, err := n.peer.Status(ctx)
	if err != nil {
		return err
	}
	n.mu.Lock()
	since := n.st.FilesTo
	before := slices.Clone(n.st.Missing)
	n.mu.Unlock()
	if since.IsZero() {
		full = true
	}
	type file struct{ tree, path string }
	failed := map[file]MissingFile{} // in earlier copies
	kept := map[string]map[string]bool{}
	for _, m := range before {
		if m.OnlyOn != n.cfg.Name {
			failed[file{m.Tree, m.Path}] = m
			continue
		}
		if kept[m.Tree] == nil {
			kept[m.Tree] = map[string]bool{}
		}
		kept[m.Tree][m.Path] = true
	}
	var now []MissingFile
	var unsettled error
	done := map[string]bool{}
	for again := true; again; {
		again = false
		trees, err := n.sys.Trees(ctx)
		if err != nil {
			return err
		}
		for _, t := range trees {
			if done[t.Name] {
				continue
			}
			// The pair can go on without a recording, but not without a setting or a key.
			t.keep = kept[t.Name]
			t.settled = func(p string) bool { return t.Rescue && failed[file{t.Name, p}].Rounds+1 >= badRounds }
			// A file may have been in writing, and a clock may have been set: look back a minute.
			_, err := t.pull(ctx, n.peer, since.Add(-time.Minute), full)
			var bad *badFiles
			if err != nil && !errors.As(err, &bad) {
				return err
			}
			if bad != nil {
				open := &badFiles{tree: t.Name}
				for i, e := range bad.files {
					if !t.settled(e.Path) {
						open.add(e, bad.whys[i])
					}
					if !t.Rescue {
						continue
					}
					m, ok := failed[file{t.Name, e.Path}]
					if !ok {
						m = MissingFile{Tree: t.Name, Path: e.Path, OnlyOn: n.peer.member.Name, Since: began}
					}
					m.Size, m.Why = e.Size, bad.whys[i].Error()
					if m.Rounds++; m.Rounds == badRounds {
						n.logf("%s/%s cannot be read on %s, going on without it: %s", t.Name, e.Path, m.OnlyOn, m.Why)
					}
					now = append(now, m)
					delete(failed, file{t.Name, e.Path})
				}
				if unsettled == nil {
					unsettled = open.orNil()
				}
			}
			done[t.Name], again = true, true // a new standby knows the other trees once it has the stack
		}
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	n.st.Missing = slices.DeleteFunc(n.st.Missing, func(m MissingFile) bool {
		if m.OnlyOn == n.cfg.Name {
			return false
		}
		// Copied, or gone there too. A list of what changed does not say it of files that were given up before.
		_, left := failed[file{m.Tree, m.Path}]
		return !left || full || m.Rounds < badRounds
	})
	n.st.Missing = append(n.st.Missing, now...)
	if len(n.st.Missing) > 0 || len(before) > 0 {
		if err := n.saveState(); err != nil {
			return err
		}
	}
	if unsettled != nil {
		return unsettled // the next copy looks at the same files again
	}
	n.st.FilesAt, n.st.FilesTo = began, peer.At
	if full {
		n.filesFullAt = began
	}
	return nil
}

// pullImages fetches the images of the stack that are not here, or not the same.
func (n *Node) pullImages(ctx context.Context, peer Status) error {
	here, err := n.sys.Images(ctx)
	if err != nil {
		return err
	}
	for ref, id := range peer.Images {
		if here[ref] == id {
			continue
		}
		n.logf("copying image %s", ref)
		r, err := n.peer.image(ctx, ref)
		if err != nil {
			return err
		}
		err = n.sys.LoadImage(ctx, r)
		r.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

// onlyHere are the files that this server has, cannot read, and could not send.
func (n *Node) onlyHere() []MissingFile {
	return slices.DeleteFunc(n.Missing(), func(m MissingFile) bool { return m.OnlyOn != n.cfg.Name })
}

func (n *Node) syncFiles(ctx context.Context, full bool) {
	n.mu.Lock()
	peer := n.peerSt
	n.mu.Unlock()
	err := n.pullFiles(ctx, full)
	if own := n.onlyHere(); err == nil && full && len(own) > 0 {
		if e := n.rescueFiles(ctx, time.Now().Add(24*time.Hour), own); e != nil { // nothing but these
			n.logf("sending what only this server has: %v", e)
		}
	}
	if err == nil {
		err = n.pullImages(ctx, peer)
	}
	if err == nil {
		err = n.sys.Prepare(ctx)
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	n.filesBusy = false
	n.imagesOK = err == nil && len(peer.Images) > 0
	n.filesErr = ""
	if err != nil {
		n.filesErr = fmt.Sprintf("copying files and software: %v", err)
	}
}
