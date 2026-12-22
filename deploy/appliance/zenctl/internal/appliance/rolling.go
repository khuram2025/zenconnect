package appliance

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/rollout"
)

// An update without stopping the stack: put the new release's files in place, run its setup
// steps (migrations) next to the running release, then roll the services over. Migrations only
// add, so the old release's services keep working on the new schema, during the update and after
// an undo (ADR 0045).

// roll runs the release's setup steps and brings the changed services up to date.
func (m *Manager) roll(ctx context.Context, opt rollout.Options, steps bool) (*rollout.Report, error) {
	rt, cfg, err := m.runtime()
	if err != nil {
		return nil, err
	}
	stack, ok := rt.(rollout.Stack)
	if !ok {
		return nil, errors.New("this runtime cannot replace services one by one")
	}
	if steps {
		for _, s := range cfg.Start {
			if s.Up != nil {
				continue
			}
			m.logf("setup: %s", strings.Join(s.Run, " "))
			if err := rt.Run(ctx, s.Run); err != nil {
				return nil, fmt.Errorf("%s: %w", strings.Join(s.Run, " "), err)
			}
		}
	}
	if opt.Wait <= 0 {
		opt.Wait = cfg.Wait()
	}
	r := &rollout.Roller{Stack: stack, Plan: cfg.RolloutPlan(), Log: m.Log}
	rep, err := r.Run(ctx, opt)
	if err != nil {
		return rep, err
	}
	for _, h := range cfg.Health {
		m.logf("health: %s", strings.Join(h, " "))
		if err := rt.Run(ctx, h); err != nil {
			return rep, fmt.Errorf("health check %s: %w", strings.Join(h, " "), err)
		}
	}
	return rep, nil
}

func (m *Manager) rollTo(ctx context.Context, to string, opt rollout.Options) error {
	if err := SyncStack(filepath.Join(m.releaseDir(to), "stack"), m.stackDir(), mustConfig(m.releaseDir(to))); err != nil {
		return err
	}
	rep, err := m.roll(ctx, opt, true)
	if err != nil {
		return err
	}
	m.logf("calls went on while %d services were replaced; %d more were replaced at a moment without calls (waited %s, new calls held for up to %s)",
		len(rep.Live), len(rep.Quiet), rep.Waited.Round(time.Second), rep.HeldFor.Round(time.Second))
	return nil
}

// rollBackTo puts the release's services back, again without cutting calls. A phone service that
// is broken carries no calls, so it does not wait long.
func (m *Manager) rollBackTo(ctx context.Context, to string) error {
	if err := SyncStack(filepath.Join(m.releaseDir(to), "stack"), m.stackDir(), mustConfig(m.releaseDir(to))); err != nil {
		return err
	}
	rt, cfg, err := m.runtime()
	if err != nil {
		return err
	}
	if stack, ok := rt.(rollout.Stack); ok {
		all, err := stack.Services(ctx)
		if err != nil {
			return err
		}
		for _, s := range all {
			if s.Name == cfg.Database.Service && !s.Running {
				// After a power cut nothing runs and no call is up: an ordinary start.
				return m.start(ctx, rt, cfg)
			}
		}
	}
	_, err = m.roll(ctx, rollout.Options{}, false)
	return err
}

// Rollout applies changed images and settings of the installed release (for example a new size
// in .env) without cutting calls.
func (m *Manager) Rollout(ctx context.Context, opt rollout.Options) (*rollout.Report, error) {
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
		return nil, fmt.Errorf("cannot roll out: installed=%q phase=%q", st.Current, st.Phase)
	}
	return m.roll(ctx, opt, false)
}
