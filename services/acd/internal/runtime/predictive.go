package runtime

import (
	"context"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/acd/internal/engine"
	"github.com/khuram2025/zenconnect/services/acd/internal/predict"
	"github.com/khuram2025/zenconnect/services/acd/internal/store"
)

// Times of the predictive routing trainer.
const (
	trainEvery = 12 * time.Hour
	// modelLife is how long a model may route without a newer one. After that
	// (training keeps failing) the queue is back to normal routing.
	modelLife  = 48 * time.Hour
	trainRetry = 15 * time.Minute // after a failed training
)

// Trainer keeps the models of queues that use predictive routing up to date
// (ADR 0005 section 14). Queues with the mode off cost nothing.
type Trainer struct {
	Manager *Manager
	Data    interface {
		TrainingSamples(ctx context.Context, tid, queueID, goal string) ([]predict.Sample, error)
		SaveModelRun(ctx context.Context, tid, queueID string, r store.ModelRun) error
	}

	mu   sync.Mutex
	next map[string]time.Time // queue id and goal -> when to train
}

// RunOnce trains the queues that are due.
func (t *Trainer) RunOnce(ctx context.Context) {
	t.mu.Lock()
	defer t.mu.Unlock()
	next := map[string]time.Time{}
	for _, tid := range t.Manager.Tenants() {
		e := t.Manager.Existing(tid)
		if e == nil {
			continue
		}
		for qid, goal := range e.PredictiveQueues() {
			key, now := qid+"/"+goal, t.Manager.clock().Now()
			if due, seen := t.next[key]; seen && now.Before(due) {
				next[key] = due
				continue
			}
			next[key] = now.Add(trainEvery)
			if err := t.train(ctx, tid, qid, goal, e, now); err != nil {
				next[key] = now.Add(trainRetry)
				t.Manager.Log.Error("predictive routing: training failed", "tenant", tid, "queue_id", qid, "err", err)
			}
		}
	}
	t.next = next // queues switched off are forgotten, so switching on again trains at once
}

func (t *Trainer) train(ctx context.Context, tid, qid, goal string, e *engine.Engine, now time.Time) error {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	samples, err := t.Data.TrainingSamples(ctx, tid, qid, goal)
	if err != nil {
		return err
	}
	m := predict.Train(tid, samples, now, modelLife)
	if m.Ready {
		e.SetPredictor(qid, goal, m)
	} else {
		e.SetPredictor(qid, goal, nil)
	}
	t.Manager.Log.Info("predictive routing: trained", "tenant", tid, "queue_id", qid, "goal", goal,
		"samples", m.Samples, "ready", m.Ready, "reason", m.Reason)
	return t.Data.SaveModelRun(ctx, tid, qid, store.ModelRun{Summary: m.Summary, Goal: goal, TrainedAt: now})
}

// Run checks every interval until ctx ends.
func (t *Trainer) Run(ctx context.Context, interval time.Duration) {
	tick := time.NewTicker(interval)
	defer tick.Stop()
	for {
		t.RunOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}
