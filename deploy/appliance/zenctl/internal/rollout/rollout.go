// Package rollout moves a running stack to its new images and settings without cutting calls.
//
// Services that no call passes through are replaced one at a time while calls carry on. The
// services that carry calls are replaced together at a moment when no call is up: new calls
// that arrive in those seconds are held at the edge and go through once the services are back.
// Design and reasons: docs/adr/0045-updates-without-dropped-calls.md.
package rollout

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"strings"
	"time"
)

// Service is one compose service as it runs now, compared with what the files ask for.
type Service struct {
	Name    string
	Running bool
	// Changed: the image or the settings differ from the running container's.
	Changed bool
	// Why says what differs, for the log.
	Why string
}

// Gate modes of the SIP edge.
const (
	GateOpen   = ""       // calls pass
	GateRefuse = "refuse" // new calls get "busy, try again"; emergency numbers still pass
	GateHold   = "hold"   // new calls wait at the edge
	GateSilent = "silent" // new calls get no answer yet, so that phones repeat the request
)

// ErrNoGate: the running edge is older than the gate.
var ErrNoGate = errors.New("the SIP edge has no gate")

// Stack is what a rollout needs from the running stack. Package docker implements it.
type Stack interface {
	Services(ctx context.Context) ([]Service, error)
	// Replace recreates the services from the current files and waits until they are healthy.
	Replace(ctx context.Context, services []string, wait time.Duration) error
	// Pause stops services without removing them, Resume starts them again.
	Pause(ctx context.Context, services []string) error
	Resume(ctx context.Context, services []string) error
	// Calls is the number of calls and meetings that replacing the call services would cut.
	Calls(ctx context.Context) (int, error)
	// Gate sets the edge's gate. The edge opens by itself 45 s after the last Gate call, so
	// that a rollout that dies never leaves the phones dead.
	Gate(ctx context.Context, mode string) error
	// Freeze stops FreeSWITCH from starting any new call (also ones the dialer or a console
	// asks for) and reports how many calls are up after that.
	Freeze(ctx context.Context) (int, error)
	Unfreeze(ctx context.Context) error
}

// Plan sorts services by what replacing them does to calls.
type Plan struct {
	// Quiet services carry calls or hold call state: they are only replaced when no call is up.
	Quiet []string `json:"quiet,omitempty"`
	// Edge services are replaced first, at a moment of their own: the SIP edge then holds the
	// new calls while the quiet services behind it restart.
	Edge []string `json:"edge,omitempty"`
	// Pause are services that start calls by themselves: stopped once new calls are refused.
	Pause []string `json:"pause,omitempty"`
}

// DefaultPlan fits deploy/compose/docker-compose.yml.
func DefaultPlan() Plan {
	return Plan{
		Quiet: []string{"postgres", "valkey", "nats", "freeswitch", "rtpengine", "media-gateway", "pbx-control",
			"ai-gateway", "voice-agent", "livekit", "turn"},
		Edge:  []string{"kamailio", "webphone"},
		Pause: []string{"dialer"},
	}
}

type Options struct {
	// Only limits the rollout to these services (default: every changed one).
	Only []string
	// Recreate replaces the services in Only even when nothing changed.
	Recreate bool
	// MaxWait is how long to wait for a moment without calls (default 30 min).
	MaxWait time.Duration
	// RefuseAfter > 0: after waiting this long, refuse new calls so that the current ones run
	// out. Emergency numbers still pass. 0 = never refuse.
	RefuseAfter time.Duration
	// Force replaces the call services at the end of MaxWait even if calls are up. It cuts them.
	Force bool
	// Wait is the time a service gets to become healthy.
	Wait time.Duration
	// DryRun only reports what would be done.
	DryRun bool
	// Poll is the time between two looks at the number of calls (default 1 s).
	Poll time.Duration
}

// ErrBusy: calls never stopped within MaxWait. Nothing that carries calls was touched.
var ErrBusy = errors.New("calls are still up, the services that carry them were not touched")

// Report says what a rollout did.
type Report struct {
	Live       []string      `json:"live"`      // replaced while calls went on
	Quiet      []string      `json:"quiet"`     // replaced while no call was up
	Waited     time.Duration `json:"-"`         // time until no call was up
	HeldFor    time.Duration `json:"-"`         // longest time new calls were held
	RefusedFor time.Duration `json:"-"`         // how long new calls were refused
	CallsCut   int           `json:"calls_cut"` // only with Force
	// Untouched is set when a rollout ended early: changed services that still run as before.
	Untouched []string `json:"untouched,omitempty"`
}

// MarshalJSON writes the times in seconds.
func (r Report) MarshalJSON() ([]byte, error) {
	type plain Report
	return json.Marshal(struct {
		plain
		Waited     float64 `json:"waited_s"`
		HeldFor    float64 `json:"held_for_s"`
		RefusedFor float64 `json:"refused_for_s"`
	}{plain(r), secs(r.Waited), secs(r.HeldFor), secs(r.RefusedFor)})
}

func secs(d time.Duration) float64 { return math.Round(d.Seconds()*10) / 10 }

type Roller struct {
	Stack Stack
	Plan  Plan
	Log   io.Writer
	// Now and Sleep are replaced by tests.
	Now   func() time.Time
	Sleep func(context.Context, time.Duration) error
}

const (
	gateRenew = 15 * time.Second // the gate opens by itself after 45 s
	callsLog  = time.Minute
)

func (r *Roller) logf(format string, a ...any) {
	if r.Log != nil {
		fmt.Fprintf(r.Log, "%s rollout: %s\n", r.now().Format("15:04:05"), fmt.Sprintf(format, a...))
	}
}

func (r *Roller) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}

func (r *Roller) sleep(ctx context.Context, d time.Duration) error {
	if r.Sleep != nil {
		return r.Sleep(ctx, d)
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// split picks the services to replace, in the order of the plan.
func (r *Roller) split(all []Service, opt Options) (live, edge, quiet []string, err error) {
	for _, want := range opt.Only {
		found := false
		for _, s := range all {
			found = found || s.Name == want
		}
		if !found {
			return nil, nil, nil, fmt.Errorf("no service %q in this stack", want)
		}
	}
	pick, down := map[string]bool{}, map[string]bool{}
	for _, s := range all {
		if len(opt.Only) > 0 && !contains(opt.Only, s.Name) {
			continue
		}
		if s.Changed || !s.Running || opt.Recreate {
			why := s.Why
			switch {
			case !s.Running:
				why = "not running"
			case !s.Changed:
				why = "asked for"
			}
			r.logf("%s: %s", s.Name, why)
			switch {
			case !contains(r.Plan.Quiet, s.Name) && !contains(r.Plan.Edge, s.Name):
				live = append(live, s.Name)
			case !s.Running:
				down[s.Name] = true
			default:
				pick[s.Name] = true
			}
		}
	}
	// A service that is down carries no call, and others may need it: start it first.
	var first []string
	for _, n := range append(append([]string{}, r.Plan.Quiet...), r.Plan.Edge...) {
		if down[n] {
			first = append(first, n)
		}
	}
	live = append(first, live...)
	for _, n := range r.Plan.Quiet {
		if pick[n] {
			quiet = append(quiet, n)
		}
	}
	for _, n := range r.Plan.Edge {
		if pick[n] {
			edge = append(edge, n)
		}
	}
	return live, edge, quiet, nil
}

// Run brings every changed service up to date.
func (r *Roller) Run(ctx context.Context, opt Options) (*Report, error) {
	if opt.MaxWait <= 0 {
		opt.MaxWait = 30 * time.Minute
	}
	if opt.Wait <= 0 {
		opt.Wait = 5 * time.Minute
	}
	if opt.Poll <= 0 {
		opt.Poll = time.Second
	}
	rep := &Report{}
	all, err := r.Stack.Services(ctx)
	if err != nil {
		return rep, err
	}
	live, edge, quiet, err := r.split(all, opt)
	if err != nil {
		return rep, err
	}
	calls := append(append([]string{}, edge...), quiet...)
	rep.Untouched = append(append([]string{}, live...), calls...)
	if len(rep.Untouched) == 0 {
		r.logf("every service is up to date")
		return rep, nil
	}
	r.logf("replaced while calls go on: %s", orNone(live))
	r.logf("replaced at a moment without calls: %s", orNone(calls))
	if opt.DryRun {
		return rep, nil
	}
	for _, s := range live {
		r.logf("replacing %s", s)
		if err := r.Stack.Replace(ctx, []string{s}, opt.Wait); err != nil {
			return rep, fmt.Errorf("replacing %s: %w", s, err)
		}
		rep.Live = append(rep.Live, s)
		rep.Untouched = rep.Untouched[1:]
	}
	if len(calls) == 0 {
		return rep, nil
	}
	var paused []string
	for _, s := range all {
		if s.Running && contains(r.Plan.Pause, s.Name) {
			paused = append(paused, s.Name)
		}
	}
	return rep, r.quiet(ctx, opt, rep, edge, quiet, paused)
}

func orNone(l []string) string {
	if len(l) == 0 {
		return "none"
	}
	return strings.Join(l, ", ")
}

// quietRun is the part of a rollout that needs moments without calls.
type quietRun struct {
	r     *Roller
	opt   Options
	rep   *Report
	pause []string
	start time.Time

	mode      string // what the gate is set to
	base      string // what it goes back to between moments: open, or refuse once calls are refused
	gateAt    time.Time
	paused    bool
	frozen    bool
	refusedAt time.Time
	logAt     time.Time
}

// quiet replaces the edge and then the other services that carry calls, each at a moment when
// no call is up. Whatever happens, the gate is open and paused services run when it returns.
//
// The edge goes first and by itself. A held call lives in the edge's memory, so the edge cannot
// restart while it holds calls: it stays silent instead, and phones repeat an unanswered INVITE
// for up to 32 s. The new edge then holds the calls while the services behind it restart.
func (r *Roller) quiet(ctx context.Context, opt Options, rep *Report, edge, quiet, pause []string) (err error) {
	q := &quietRun{r: r, opt: opt, rep: rep, pause: pause, start: r.now()}
	defer func() {
		// Clean up even when the caller was interrupted.
		cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Minute)
		defer cancel()
		err = errors.Join(err, q.release(cctx))
	}()
	if err := q.replace(ctx, edge, GateSilent); err != nil {
		return err
	}
	return q.replace(ctx, quiet, GateHold)
}

func (q *quietRun) gate(ctx context.Context, m string) error {
	err := q.r.Stack.Gate(ctx, m)
	if errors.Is(err, ErrNoGate) {
		q.r.logf("the running edge is from before the gate: a call that starts in the next seconds may fail and has to be made again")
		err = nil
	}
	if err != nil {
		return fmt.Errorf("setting the gate at the SIP edge: %w", err)
	}
	q.mode, q.gateAt = m, q.r.now()
	return nil
}

func (q *quietRun) release(ctx context.Context) error {
	var errs []error
	if q.frozen {
		if e := q.r.Stack.Unfreeze(ctx); e != nil {
			errs = append(errs, fmt.Errorf("letting FreeSWITCH take calls again: %w", e))
		}
	}
	if q.mode != GateOpen {
		if e := q.r.Stack.Gate(ctx, GateOpen); e != nil {
			q.r.logf("warning: could not open the gate, it opens by itself within 45 s: %v", e)
		}
	}
	if q.paused {
		if e := q.r.Stack.Resume(ctx, q.pause); e != nil {
			errs = append(errs, fmt.Errorf("starting %s again: %w", strings.Join(q.pause, ", "), e))
		}
	}
	if !q.refusedAt.IsZero() {
		q.rep.RefusedFor = q.r.now().Sub(q.refusedAt)
	}
	return errors.Join(errs...)
}

// close waits until no call is up and returns with new calls stopped: at the edge, and for
// GateHold also in FreeSWITCH.
func (q *quietRun) close(ctx context.Context, mode string) error {
	for {
		n, err := q.r.Stack.Calls(ctx)
		if err != nil {
			return fmt.Errorf("counting calls: %w", err)
		}
		waited := q.r.now().Sub(q.start)
		force := false
		if n > 0 && waited >= q.opt.MaxWait {
			if !q.opt.Force {
				return fmt.Errorf("%w: %d up after %s", ErrBusy, n, waited.Round(time.Second))
			}
			q.r.logf("%d still up after %s: cut now, as asked", n, waited.Round(time.Second))
			force = true
		}
		if n == 0 || force {
			// Stop new calls, then look again: one may have started since the count.
			if err := q.gate(ctx, mode); err != nil {
				return err
			}
			if mode == GateHold {
				q.frozen = true
				n, err = q.r.Stack.Freeze(ctx)
			} else {
				// FreeSWITCH keeps running: calls that reach the new edge go straight through.
				n, err = q.r.Stack.Calls(ctx)
			}
			if err != nil {
				return fmt.Errorf("stopping new calls: %w", err)
			}
			if n == 0 || force {
				q.rep.Waited, q.rep.CallsCut = waited, q.rep.CallsCut+n
				return nil
			}
			if err := q.open(ctx); err != nil {
				return err
			}
		}
		if q.logAt.IsZero() || q.r.now().Sub(q.logAt) >= callsLog {
			q.r.logf("waiting for a moment without calls: %d up", n)
			q.logAt = q.r.now()
		}
		if q.opt.RefuseAfter > 0 && waited >= q.opt.RefuseAfter && q.base != GateRefuse {
			q.r.logf("refusing new calls so that the current %d can finish; emergency numbers still pass", n)
			if len(q.pause) > 0 {
				q.paused = true
				if err := q.r.Stack.Pause(ctx, q.pause); err != nil {
					return fmt.Errorf("stopping %s: %w", strings.Join(q.pause, ", "), err)
				}
			}
			q.base, q.refusedAt = GateRefuse, q.r.now()
			if err := q.gate(ctx, q.base); err != nil {
				return err
			}
		}
		if q.mode != GateOpen && q.r.now().Sub(q.gateAt) >= gateRenew {
			if err := q.gate(ctx, q.mode); err != nil {
				return err
			}
		}
		if err := q.r.sleep(ctx, q.opt.Poll); err != nil {
			return err
		}
	}
}

// open lets new calls in again (or refuses them again, once that has begun).
func (q *quietRun) open(ctx context.Context) error {
	if q.frozen {
		if err := q.r.Stack.Unfreeze(ctx); err != nil {
			return fmt.Errorf("letting FreeSWITCH take calls again: %w", err)
		}
		q.frozen = false
	}
	return q.gate(ctx, q.base)
}

// replace replaces a group of services at a moment without calls. mode is what the gate does
// with calls that arrive meanwhile.
func (q *quietRun) replace(ctx context.Context, group []string, mode string) error {
	if len(group) == 0 {
		return nil
	}
	if err := q.close(ctx, mode); err != nil {
		return err
	}
	q.r.logf("no call is up: replacing %s", strings.Join(group, ", "))
	began := q.r.now()
	stop := q.keepGate(ctx, mode)
	err := q.r.Stack.Replace(ctx, group, q.opt.Wait)
	stop()
	if held := q.r.now().Sub(began); held > q.rep.HeldFor {
		q.rep.HeldFor = held
	}
	if err != nil {
		return fmt.Errorf("replacing %s: %w", strings.Join(group, ", "), err)
	}
	q.rep.Quiet = append(q.rep.Quiet, group...)
	q.rep.Untouched = q.rep.Untouched[len(group):]
	return q.open(ctx)
}

// keepGate renews the gate while services restart. The edge itself may be the one restarting,
// so a failure is not worth a message unless calls are being held.
func (q *quietRun) keepGate(ctx context.Context, mode string) (stop func()) {
	if mode != GateHold {
		return func() {}
	}
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(gateRenew)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				if e := q.r.Stack.Gate(ctx, mode); e != nil && ctx.Err() == nil {
					q.r.logf("warning: could not renew the gate: %v", e)
				}
			}
		}
	}()
	return func() { cancel(); <-done }
}
