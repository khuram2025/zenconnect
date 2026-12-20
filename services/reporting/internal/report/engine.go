// Package report runs report specs against the database, and holds the
// standard reports and prebuilt dashboards.
package report

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
)

// ErrBusy is returned when too many report queries are already running.
var ErrBusy = errors.New("too many report queries are running; try again shortly")

// ErrTimeout is returned when a query hits its statement timeout.
var ErrTimeout = errors.New("the report took too long; narrow the period or remove a dimension")

// Engine runs specs. Concurrency is capped so reports cannot starve the call
// path of database CPU on a small appliance.
type Engine struct {
	Store   *store.Store
	Catalog *semantic.Catalog
	// Slots limits concurrent report queries (default 2).
	Slots chan struct{}
	// Timeout for interactive queries (default 15 s); exports and schedules get 4x.
	Timeout time.Duration
	Now     func() time.Time
}

// NewEngine returns an engine with defaults.
func NewEngine(st *store.Store, slots int, timeout time.Duration) *Engine {
	if slots <= 0 {
		slots = 2
	}
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	return &Engine{Store: st, Catalog: semantic.Default, Slots: make(chan struct{}, slots), Timeout: timeout, Now: time.Now}
}

// RunOptions tune one run.
type RunOptions struct {
	Export bool          // raise the row limit and the timeout
	Wait   time.Duration // how long to wait for a free slot (default 5 s)
}

type scopeKey struct{}

// WithScope marks ctx as a supervisor's limited to their own queues (migration 115): every plan made with it
// keeps to those queues and agents.
func WithScope(ctx context.Context, s *semantic.Scope) context.Context {
	return context.WithValue(ctx, scopeKey{}, s)
}

// ScopeFrom is the scope set by WithScope, or nil for the whole company.
func ScopeFrom(ctx context.Context) *semantic.Scope {
	s, _ := ctx.Value(scopeKey{}).(*semantic.Scope)
	return s
}

// Plan validates spec with the tenant's settings (and the caller's scope, if any).
func (e *Engine) Plan(ctx context.Context, tenantID string, spec semantic.Spec, export bool) (*semantic.Plan, error) {
	st, err := e.Store.Settings(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	return e.Catalog.Validate(spec, semantic.Options{TimeZone: st.TimeZone, WeekStart: st.WeekStart, Now: e.Now(), Export: export, Scope: ScopeFrom(ctx)})
}

// Run validates, compiles and executes spec for one tenant.
func (e *Engine) Run(ctx context.Context, tenantID string, spec semantic.Spec, o RunOptions) (*semantic.Result, error) {
	p, err := e.Plan(ctx, tenantID, spec, o.Export)
	if err != nil {
		return nil, err
	}
	return e.RunPlan(ctx, tenantID, p, o)
}

// RunPlan executes an already validated plan.
func (e *Engine) RunPlan(ctx context.Context, tenantID string, p *semantic.Plan, o RunOptions) (*semantic.Result, error) {
	release, err := e.acquire(ctx, o.Wait)
	if err != nil {
		return nil, err
	}
	defer release()
	timeout := e.Timeout
	if o.Export {
		timeout *= 4
	}
	var cur, prev []semantic.RawRow
	err = e.Store.ReadReport(ctx, tenantID, timeout, func(tx pgx.Tx) error {
		q := e.Catalog.Compile(p, p.Range)
		var err error
		if cur, err = store.Rows(ctx, tx, q.SQL, q.Args...); err != nil {
			return err
		}
		if p.Previous != nil {
			q := e.Catalog.Compile(p, *p.Previous)
			if prev, err = store.Rows(ctx, tx, q.SQL, q.Args...); err != nil {
				return err
			}
		}
		return nil
	})
	if store.IsTimeout(err) {
		return nil, ErrTimeout
	}
	if err != nil {
		return nil, err
	}
	return e.Catalog.Shape(p, cur, prev), nil
}

func (e *Engine) acquire(ctx context.Context, wait time.Duration) (func(), error) {
	if wait <= 0 {
		wait = 5 * time.Second
	}
	t := time.NewTimer(wait)
	defer t.Stop()
	select {
	case e.Slots <- struct{}{}:
		return func() { <-e.Slots }, nil
	case <-t.C:
		return nil, ErrBusy
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
