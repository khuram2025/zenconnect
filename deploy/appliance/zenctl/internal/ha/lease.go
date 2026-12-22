// Package ha keeps a second server ready and lets it take over when the first one is gone.
//
// Three machines vote: the two servers and a small witness. The server that at least two of them
// have granted the lease runs the phone system and owns the floating address. A server that cannot
// renew its lease stops before the lease runs out, so there are never two at work.
// Design and reasons: docs/adr/0046-standby-server.md.
package ha

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

// Timing of the lease. The holder renews every Renew and gives up Margin before its voters
// would let somebody else have it.
const (
	DefaultTTL = 9 * time.Second
	renewShare = 4 // renew every TTL/4
	marginDiv  = 4 // stop TTL/4 before the end
)

// VoteRequest asks a voter for the lease, or renews it.
type VoteRequest struct {
	Candidate string `json:"candidate"`
	Epoch     uint64 `json:"epoch"`
	// Active: the candidate holds the lease and runs on the current data. The voter remembers
	// the epoch, so that a server with older data can be told later.
	Active bool `json:"active,omitempty"`
	// Release gives the lease back. Next, if set, is the only one that may take it for a while.
	Release bool   `json:"release,omitempty"`
	Next    string `json:"next,omitempty"`
}

// Vote is a voter's answer and what it knows.
type Vote struct {
	Granted bool `json:"granted"`
	// Holder has the lease from this voter, for Remaining longer (0 = it has run out).
	Holder      string `json:"holder,omitempty"`
	Epoch       uint64 `json:"epoch"`
	RemainingMS int64  `json:"remaining_ms"`
	// ActiveNode ran the phone system last, in ActiveEpoch.
	ActiveNode  string `json:"active_node,omitempty"`
	ActiveEpoch uint64 `json:"active_epoch,omitempty"`
}

// Voter grants the lease to one candidate at a time. What it granted is written to disk before it
// is told, and after a restart it grants nothing new for one TTL, because it no longer knows how
// old its last grant is.
type Voter struct {
	path string
	ttl  time.Duration
	now  func() time.Time

	mu       sync.Mutex
	s        voterState
	until    time.Time
	next     string
	nextTill time.Time
}

type voterState struct {
	Holder      string `json:"holder,omitempty"`
	Epoch       uint64 `json:"epoch"`
	ActiveNode  string `json:"active_node,omitempty"`
	ActiveEpoch uint64 `json:"active_epoch,omitempty"`
}

func OpenVoter(path string, ttl time.Duration, now func() time.Time) (*Voter, error) {
	if now == nil {
		now = bootTime
	}
	v := &Voter{path: path, ttl: ttl, now: now}
	b, err := os.ReadFile(path)
	switch {
	case err == nil:
		if err := json.Unmarshal(b, &v.s); err != nil {
			return nil, err
		}
		v.until = now().Add(ttl)
	case !os.IsNotExist(err):
		return nil, err
	}
	return v, nil
}

func (v *Voter) save(s voterState) error {
	b, err := json.Marshal(s)
	if err != nil {
		return err
	}
	if err := writeFile(v.path, b); err != nil {
		return err
	}
	v.s = s
	return nil
}

func (v *Voter) view() Vote {
	r := Vote{Holder: v.s.Holder, Epoch: v.s.Epoch, ActiveNode: v.s.ActiveNode, ActiveEpoch: v.s.ActiveEpoch}
	if left := v.until.Sub(v.now()); left > 0 {
		r.RemainingMS = max(left.Milliseconds(), 1)
	}
	return r
}

// View says what the voter knows without asking for anything.
func (v *Voter) View() Vote {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.view()
}

func (v *Voter) Vote(q VoteRequest) (Vote, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	now := v.now()
	if q.Candidate == "" || q.Epoch == 0 {
		return Vote{}, errors.New("candidate and epoch are required")
	}
	mine := v.s.Holder == q.Candidate && v.s.Epoch == q.Epoch
	if q.Release {
		if mine {
			v.until = now
			if q.Next != "" {
				v.next, v.nextTill = q.Next, now.Add(3*v.ttl)
			}
		}
		return v.view(), nil
	}
	if !mine {
		expired := !now.Before(v.until)
		switch {
		case q.Epoch <= v.s.Epoch,
			!expired && v.s.Holder != q.Candidate,
			now.Before(v.nextTill) && v.next != q.Candidate:
			return v.view(), nil
		}
	}
	s := v.s
	s.Holder, s.Epoch = q.Candidate, q.Epoch
	if q.Active {
		s.ActiveNode, s.ActiveEpoch = q.Candidate, q.Epoch
	}
	if s != v.s {
		if err := v.save(s); err != nil {
			return v.view(), err
		}
	}
	v.until = v.now().Add(v.ttl)
	v.next, v.nextTill = "", time.Time{}
	r := v.view()
	r.Granted = true
	return r, nil
}

// Asker reaches one voter.
type Asker interface {
	Vote(ctx context.Context, q VoteRequest) (Vote, error)
}

// Lease is a server's side: it holds the lease while more than half of the voters renewed it.
type Lease struct {
	Name   string
	Voters map[string]Asker
	TTL    time.Duration
	Now    func() time.Time

	mu    sync.Mutex
	epoch uint64
	until time.Time
	// alone: an operator said that the other machines are off. The lease then needs only this
	// machine's own vote, until a majority is back or somebody else turns out to hold it.
	alone bool
}

func (l *Lease) now() time.Time {
	if l.Now != nil {
		return l.Now()
	}
	return bootTime()
}

// bootTime counts from the start of the machine. Unlike the wall clock nobody can set it, and
// unlike Go's own steady clock it goes on while the machine is suspended.
func bootTime() time.Time {
	var ts unix.Timespec
	if err := unix.ClockGettime(unix.CLOCK_BOOTTIME, &ts); err != nil {
		panic(err) // Linux has it since 2.6.39
	}
	return time.Unix(ts.Unix())
}

type answer struct {
	from string
	vote Vote
	err  error
}

// ask puts the question to every voter at once and returns what came back in time.
func (l *Lease) ask(ctx context.Context, q VoteRequest) []answer {
	ctx, cancel := context.WithTimeout(ctx, l.TTL/6)
	defer cancel()
	ch := make(chan answer, len(l.Voters))
	for n, v := range l.Voters {
		go func() {
			r, err := v.Vote(ctx, q)
			ch <- answer{n, r, err}
		}()
	}
	var out []answer
	for range l.Voters {
		out = append(out, <-ch)
	}
	return out
}

func (l *Lease) majority(as []answer) bool {
	n, own, taken := 0, false, false
	for _, a := range as {
		switch {
		case a.err != nil:
		case a.vote.Granted:
			n++
			own = own || a.from == l.Name
		case a.vote.RemainingMS > 0 && a.vote.Holder != l.Name:
			taken = true
		}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if n > len(l.Voters)/2 {
		l.alone = false
		return true
	}
	return l.alone && own && !taken
}

// SetAlone lets this machine's own vote be enough.
func (l *Lease) SetAlone(on bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.alone = on
}

func (l *Lease) Alone() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.alone
}

// valid until: counted from before the question, so it always ends before the voters' own count.
func (l *Lease) hold(epoch uint64, asked time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.epoch = epoch
	l.until = asked.Add(l.TTL - l.TTL/marginDiv)
}

// Held returns the epoch while the lease is valid.
func (l *Lease) Held() (uint64, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.epoch, l.epoch != 0 && l.now().Before(l.until)
}

// Take asks for the lease with a new epoch. On failure it gives back what it got.
func (l *Lease) Take(ctx context.Context, epoch uint64) bool {
	t := l.now()
	if l.majority(l.ask(ctx, VoteRequest{Candidate: l.Name, Epoch: epoch})) {
		l.hold(epoch, t)
		return true
	}
	l.ask(ctx, VoteRequest{Candidate: l.Name, Epoch: epoch, Release: true})
	return false
}

// Renew extends the lease. It returns false when fewer than half of the voters agreed; the lease
// is still valid then until it runs out. active is the epoch this server is at work in, 0 while
// it is still starting.
func (l *Lease) Renew(ctx context.Context, active uint64) bool {
	epoch, held := l.Held()
	if !held {
		return false
	}
	t := l.now()
	as := l.ask(ctx, VoteRequest{Candidate: l.Name, Epoch: epoch, Active: active == epoch})
	if !l.majority(as) {
		return false
	}
	l.hold(epoch, t)
	// A voter that granted its vote to somebody else in the same election would refuse for good:
	// move on to an epoch that all of them accept.
	next := epoch
	for _, a := range as {
		if a.err == nil && !a.vote.Granted && a.vote.RemainingMS == 0 && a.vote.Epoch >= next {
			next = a.vote.Epoch + 1
		}
	}
	if next > epoch {
		t = l.now()
		if l.majority(l.ask(ctx, VoteRequest{Candidate: l.Name, Epoch: next})) {
			l.hold(next, t)
		}
	}
	return true
}

// Release gives the lease back, for next if given.
func (l *Lease) Release(ctx context.Context, next string) {
	l.mu.Lock()
	epoch := l.epoch
	l.epoch, l.until = 0, time.Time{}
	l.mu.Unlock()
	if epoch != 0 {
		l.ask(ctx, VoteRequest{Candidate: l.Name, Epoch: epoch, Release: true, Next: next})
	}
}

func writeFile(path string, b []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(b); err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	if err := os.Rename(f.Name(), path); err != nil {
		return err
	}
	d, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}
