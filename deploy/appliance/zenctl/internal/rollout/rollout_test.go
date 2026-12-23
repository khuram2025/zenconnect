package rollout

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
)

// fakeStack plays a phone system on a fake clock. calls says how many calls are up at a time.
type fakeStack struct {
	t        *testing.T
	now      time.Time
	start    time.Time
	services []Service
	calls    func(at time.Duration, gate string) int
	gate     string
	frozen   bool
	log      []string
	failOn   string
	noGate   bool
}

func (f *fakeStack) at() time.Duration { return f.now.Sub(f.start) }
func (f *fakeStack) add(format string, a ...any) {
	f.log = append(f.log, fmt.Sprintf(format, a...))
}
func (f *fakeStack) Services(context.Context) ([]Service, error) { return f.services, nil }
func (f *fakeStack) Replace(_ context.Context, s []string, _ time.Duration) error {
	f.add("replace %s gate=%s frozen=%v", strings.Join(s, ","), f.gate, f.frozen)
	for _, x := range s {
		if x == f.failOn {
			return errors.New("does not start")
		}
	}
	return nil
}
func (f *fakeStack) Pause(_ context.Context, s []string) error {
	f.add("pause %s", strings.Join(s, ","))
	return nil
}
func (f *fakeStack) Resume(_ context.Context, s []string) error {
	f.add("resume %s", strings.Join(s, ","))
	return nil
}
func (f *fakeStack) Calls(context.Context) (int, error) { return f.calls(f.at(), f.gate), nil }
func (f *fakeStack) Gate(_ context.Context, m string) error {
	if f.noGate {
		return ErrNoGate
	}
	if m != f.gate {
		f.add("gate %q", m)
	}
	f.gate = m
	return nil
}
func (f *fakeStack) Freeze(ctx context.Context) (int, error) {
	f.frozen = true
	return f.Calls(ctx)
}
func (f *fakeStack) Unfreeze(context.Context) error { f.frozen = false; return nil }

func setup(t *testing.T, calls func(time.Duration, string) int, changed ...string) (*fakeStack, *Roller) {
	start := time.Date(2026, 1, 2, 3, 0, 0, 0, time.UTC)
	f := &fakeStack{t: t, now: start, start: start, calls: calls}
	for _, n := range []string{"dialer", "freeswitch", "kamailio", "pbx-control", "postgres", "web-admin"} {
		s := Service{Name: n, Running: true}
		for _, c := range changed {
			if c == n {
				s.Changed, s.Why = true, "new image"
			}
		}
		f.services = append(f.services, s)
	}
	r := &Roller{Stack: f, Plan: DefaultPlan(), Now: func() time.Time { return f.now },
		Sleep: func(_ context.Context, d time.Duration) error { f.now = f.now.Add(d); return nil }}
	return f, r
}

func noCalls(time.Duration, string) int { return 0 }

func (f *fakeStack) released(t *testing.T) {
	t.Helper()
	if f.gate != GateOpen || f.frozen {
		t.Errorf("left with gate %q, frozen %v", f.gate, f.frozen)
	}
}

func want(t *testing.T, got, want []string) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got\n  %s\nwant\n  %s", strings.Join(got, "\n  "), strings.Join(want, "\n  "))
	}
}

func TestNothingChanged(t *testing.T) {
	f, r := setup(t, noCalls)
	if _, err := r.Run(context.Background(), Options{}); err != nil {
		t.Fatal(err)
	}
	want(t, f.log, nil)
}

func TestLiveServicesDoNotWait(t *testing.T) {
	f, r := setup(t, func(time.Duration, string) int { return 7 }, "web-admin")
	if _, err := r.Run(context.Background(), Options{}); err != nil {
		t.Fatal(err)
	}
	want(t, f.log, []string{"replace web-admin gate= frozen=false"})
}

func TestOrderAndGate(t *testing.T) {
	// Two calls end after 90 s.
	f, r := setup(t, func(at time.Duration, _ string) int {
		if at < 90*time.Second {
			return 2
		}
		return 0
	}, "web-admin", "kamailio", "freeswitch", "postgres")
	rep, err := r.Run(context.Background(), Options{})
	if err != nil {
		t.Fatal(err)
	}
	want(t, f.log, []string{
		"replace web-admin gate= frozen=false",
		`gate "silent"`,
		"replace kamailio gate=silent frozen=false",
		`gate ""`,
		`gate "hold"`,
		"replace postgres,freeswitch gate=hold frozen=true",
		`gate ""`,
	})
	f.released(t)
	if rep.Waited != 90*time.Second || rep.CallsCut != 0 || len(rep.Untouched) != 0 {
		t.Errorf("report %+v", rep)
	}
}

func TestBusyLeavesCallServicesAlone(t *testing.T) {
	f, r := setup(t, func(time.Duration, string) int { return 1 }, "web-admin", "freeswitch", "kamailio")
	rep, err := r.Run(context.Background(), Options{MaxWait: 5 * time.Minute})
	if !errors.Is(err, ErrBusy) {
		t.Fatalf("got %v", err)
	}
	want(t, f.log, []string{"replace web-admin gate= frozen=false"})
	want(t, rep.Untouched, []string{"kamailio", "freeswitch"})
	f.released(t)
}

func TestForceCutsAfterMaxWait(t *testing.T) {
	f, r := setup(t, func(time.Duration, string) int { return 3 }, "freeswitch")
	rep, err := r.Run(context.Background(), Options{MaxWait: time.Minute, Force: true})
	if err != nil || rep.CallsCut != 3 || rep.Waited != time.Minute {
		t.Fatalf("%v %+v", err, rep)
	}
	f.released(t)
}

func TestRefuse(t *testing.T) {
	// New calls keep coming until they are refused; then the last one ends after 3 minutes.
	var since time.Duration
	f, r := setup(t, func(at time.Duration, gate string) int {
		if gate == GateOpen && since == 0 {
			return 5
		}
		if since == 0 {
			since = at
		}
		if at-since < 3*time.Minute {
			return 1
		}
		return 0
	}, "freeswitch", "kamailio")
	rep, err := r.Run(context.Background(), Options{RefuseAfter: 10 * time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	want(t, f.log, []string{
		"pause dialer",
		`gate "refuse"`,
		`gate "silent"`,
		"replace kamailio gate=silent frozen=false",
		`gate "refuse"`, // the new edge starts open: refuse again until the second part is done
		`gate "hold"`,
		"replace freeswitch gate=hold frozen=true",
		`gate "refuse"`,
		`gate ""`,
		"resume dialer",
	})
	if rep.RefusedFor < 3*time.Minute || rep.RefusedFor > 4*time.Minute {
		t.Errorf("refused for %s", rep.RefusedFor)
	}
	f.released(t)
}

func TestCallStartsBetweenCountAndGate(t *testing.T) {
	n := 0
	f, r := setup(t, func(_ time.Duration, gate string) int {
		n++
		if n == 2 { // the look after the gate closed
			return 1
		}
		return 0
	}, "freeswitch")
	rep, err := r.Run(context.Background(), Options{})
	if err != nil || rep.CallsCut != 0 {
		t.Fatalf("%v %+v", err, rep)
	}
	want(t, f.log, []string{`gate "hold"`, `gate ""`, `gate "hold"`, "replace freeswitch gate=hold frozen=true", `gate ""`})
}

func TestFailureOpensTheGate(t *testing.T) {
	f, r := setup(t, noCalls, "freeswitch")
	f.failOn = "freeswitch"
	rep, err := r.Run(context.Background(), Options{})
	if err == nil || !strings.Contains(err.Error(), "does not start") {
		t.Fatalf("got %v", err)
	}
	want(t, rep.Untouched, []string{"freeswitch"})
	f.released(t)
}

func TestEdgeWithoutGate(t *testing.T) {
	f, r := setup(t, noCalls, "kamailio")
	f.noGate = true
	if _, err := r.Run(context.Background(), Options{}); err != nil {
		t.Fatal(err)
	}
	want(t, f.log, []string{"replace kamailio gate= frozen=false"})
}

func TestDownServicesFirst(t *testing.T) {
	f, r := setup(t, func(time.Duration, string) int { return 4 }, "web-admin")
	for i := range f.services {
		if n := f.services[i].Name; n == "postgres" || n == "pbx-control" {
			f.services[i].Running = false
		}
	}
	if _, err := r.Run(context.Background(), Options{}); err != nil {
		t.Fatal(err)
	}
	want(t, f.log, []string{"replace postgres gate= frozen=false", "replace pbx-control gate= frozen=false", "replace web-admin gate= frozen=false"})
}

func TestOnly(t *testing.T) {
	f, r := setup(t, noCalls, "web-admin", "freeswitch")
	if _, err := r.Run(context.Background(), Options{Only: []string{"nope"}}); err == nil {
		t.Error("unknown service accepted")
	}
	if _, err := r.Run(context.Background(), Options{Only: []string{"dialer"}, Recreate: true}); err != nil {
		t.Fatal(err)
	}
	want(t, f.log, []string{"replace dialer gate= frozen=false"})
}
