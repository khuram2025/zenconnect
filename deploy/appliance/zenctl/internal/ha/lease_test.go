package ha

import (
	"context"
	"errors"
	"math/rand"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

type clock struct{ t time.Time }

func (c *clock) now() time.Time { return c.t }

type link struct {
	v    **Voter
	down func() bool
	lose func() bool // the answer gets lost after the voter counted the vote
}

func (l link) Vote(_ context.Context, q VoteRequest) (Vote, error) {
	if l.down() || *l.v == nil {
		return Vote{}, errors.New("unreachable")
	}
	r, err := (*l.v).Vote(q)
	if l.lose() {
		return Vote{}, errors.New("answer lost")
	}
	return r, err
}

const ttl = 9 * time.Second

func open(t *testing.T, path string, c *clock) *Voter {
	t.Helper()
	v, err := OpenVoter(path, ttl, c.now)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func grant(t *testing.T, v *Voter, who string, epoch uint64) bool {
	t.Helper()
	r, err := v.Vote(VoteRequest{Candidate: who, Epoch: epoch})
	if err != nil {
		t.Fatal(err)
	}
	return r.Granted
}

func TestVoter(t *testing.T) {
	c := &clock{time.Unix(1000, 0)}
	p := filepath.Join(t.TempDir(), "vote.json")
	v := open(t, p, c)
	if !grant(t, v, "a", 1) || grant(t, v, "b", 2) {
		t.Fatal("two holders")
	}
	c.t = c.t.Add(ttl)
	if !grant(t, v, "a", 1) {
		t.Fatal("the holder may renew while nobody else came")
	}
	c.t = c.t.Add(ttl)
	if grant(t, v, "b", 1) || !grant(t, v, "b", 2) {
		t.Fatal("a new holder needs a new epoch")
	}
	if grant(t, v, "a", 1) {
		t.Fatal("the old holder renewed an old epoch")
	}
	// After a restart the grant may still be running at the holder.
	v = open(t, p, c)
	if grant(t, v, "a", 3) || !grant(t, v, "b", 2) {
		t.Fatal("restart forgot the grant")
	}
	v.Vote(VoteRequest{Candidate: "b", Epoch: 2, Release: true, Next: "a"})
	if grant(t, v, "c", 3) || !grant(t, v, "a", 3) {
		t.Fatal("handed over to the wrong one")
	}
	if _, err := v.Vote(VoteRequest{Candidate: "", Epoch: 9}); err == nil {
		t.Fatal("vote for nobody")
	}
}

func TestVoterRemembersActive(t *testing.T) {
	c := &clock{time.Unix(1000, 0)}
	p := filepath.Join(t.TempDir(), "vote.json")
	v := open(t, p, c)
	v.Vote(VoteRequest{Candidate: "a", Epoch: 4, Active: true})
	c.t = c.t.Add(ttl)
	grant(t, v, "b", 5) // took the lease, never got to work
	if r := open(t, p, c).View(); r.ActiveNode != "a" || r.ActiveEpoch != 4 || r.Epoch != 5 {
		t.Fatalf("%+v", r)
	}
}

// Whatever breaks, two servers never hold the lease at the same moment: random partitions, lost
// answers, voters that restart, elections at the same time.
func TestNeverTwoHolders(t *testing.T) {
	for seed := int64(1); seed <= 80; seed++ {
		r := rand.New(rand.NewSource(seed))
		var mu sync.Mutex // the voters are asked at the same time
		lost := rand.New(rand.NewSource(-seed))
		c := &clock{time.Unix(1000, 0)}
		dir := t.TempDir()
		names := []string{"a", "b", "w"}
		voters := map[string]*(*Voter){}
		cut := map[[2]string]bool{}
		loss := 0.0
		for _, n := range names {
			v := open(t, filepath.Join(dir, n), c)
			voters[n] = &v
		}
		leases := map[string]*Lease{}
		for _, n := range names[:2] {
			l := &Lease{Name: n, Voters: map[string]Asker{}, TTL: ttl, Now: c.now}
			for _, m := range names {
				l.Voters[m] = link{voters[m], func() bool { return cut[[2]string{n, m}] }, func() bool {
					mu.Lock()
					defer mu.Unlock()
					return n != m && lost.Float64() < loss
				}}
			}
			leases[n] = l
		}
		held := 0
		for step := 0; step < 400; step++ {
			c.t = c.t.Add(time.Duration(r.Intn(1500)) * time.Millisecond)
			switch r.Intn(25) {
			case 0:
				a, b := names[r.Intn(2)], names[r.Intn(3)]
				if a != b {
					cut[[2]string{a, b}] = !cut[[2]string{a, b}]
				}
			case 1:
				n := names[r.Intn(3)]
				*voters[n] = open(t, filepath.Join(dir, n), c)
			case 2:
				loss = r.Float64() * 0.5
			case 3:
				cut = map[[2]string]bool{}
			}
			for _, n := range names[:2] {
				l := leases[n]
				if _, ok := l.Held(); ok {
					l.Renew(context.Background(), 0)
					if r.Intn(60) == 0 {
						l.Release(context.Background(), "")
					}
				} else if r.Intn(3) == 0 {
					top := uint64(0)
					for m := range voters {
						if !cut[[2]string{n, m}] {
							top = max(top, (*voters[m]).View().Epoch)
						}
					}
					l.Take(context.Background(), top+1)
				}
			}
			_, a := leases["a"].Held()
			_, b := leases["b"].Held()
			if a && b {
				t.Fatalf("seed %d step %d: both hold the lease", seed, step)
			}
			if a || b {
				held++
			}
		}
		if held < 100 {
			t.Errorf("seed %d: held in only %d of 400 steps", seed, held)
		}
	}
}

func TestAlone(t *testing.T) {
	c := &clock{time.Unix(1000, 0)}
	dir := t.TempDir()
	others := false
	voters := map[string]*Voter{}
	for _, n := range []string{"a", "b", "w"} {
		voters[n] = open(t, filepath.Join(dir, n), c)
	}
	l := &Lease{Name: "b", Voters: map[string]Asker{}, TTL: ttl, Now: c.now}
	never := func() bool { return false }
	for n, v := range voters {
		l.Voters[n] = link{&v, func() bool { return n != "b" && !others }, never}
	}
	ctx := context.Background()
	if l.Take(ctx, 1) {
		t.Fatal("one of three is no majority")
	}
	l.SetAlone(true)
	if !l.Take(ctx, 2) {
		t.Fatal("told to go alone")
	}
	// The others come back and one of them has voted for a: b must not go on.
	voters["w"].Vote(VoteRequest{Candidate: "a", Epoch: 3})
	voters["a"].Vote(VoteRequest{Candidate: "a", Epoch: 3})
	others = true
	c.t = c.t.Add(2 * time.Second)
	if l.Renew(ctx, 0) {
		t.Fatal("went on against a majority")
	}
	// Nobody else holds it any more: a normal majority again.
	c.t = c.t.Add(2 * ttl)
	if !l.Take(ctx, 4) || l.Alone() {
		t.Fatal("still alone")
	}
}
