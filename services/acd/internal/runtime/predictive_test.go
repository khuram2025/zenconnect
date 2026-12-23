package runtime

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/acd/internal/engine"
	"github.com/khuram2025/zenconnect/services/acd/internal/predict"
	"github.com/khuram2025/zenconnect/services/acd/internal/store"
)

type fakeHistory struct {
	fail  bool
	reads int
	runs  []store.ModelRun
}

func (h *fakeHistory) TrainingSamples(context.Context, string, string, string) ([]predict.Sample, error) {
	h.reads++
	if h.fail {
		return nil, errors.New("database away")
	}
	return nil, nil
}

func (h *fakeHistory) SaveModelRun(_ context.Context, _, _ string, r store.ModelRun) error {
	h.runs = append(h.runs, r)
	return nil
}

func TestTrainerSchedule(t *testing.T) {
	clk := &fakeClock{t: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)}
	q := engine.QueueConfig{ID: "q1", Name: "sales", Enabled: true}
	cfgs := &fakeConfigs{cfg: engine.Config{Queues: []engine.QueueConfig{q}}}
	m := &Manager{Configs: cfgs, Publisher: discard{}, Commander: discard{}, Persister: discard{}, Clock: clk,
		Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	ctx := context.Background()
	if err := m.LoadAll(ctx); err != nil {
		t.Fatal(err)
	}
	h := &fakeHistory{}
	tr := &Trainer{Manager: m, Data: h}
	step := func(what string, after time.Duration, want int) {
		t.Helper()
		clk.t = clk.t.Add(after)
		tr.RunOnce(ctx)
		if h.reads != want {
			t.Fatalf("%s: %d trainings, want %d", what, h.reads, want)
		}
	}
	setMode := func(mode string) {
		cfgs.cfg.Queues[0].PredictiveMode = mode
		if err := m.Reload(ctx, tid); err != nil {
			t.Fatal(err)
		}
	}
	step("mode off", 0, 0)
	setMode(engine.PredictiveShadow)
	step("switched on", time.Minute, 1)
	step("not due", time.Hour, 1)
	step("due", trainEvery, 2)
	h.fail = true
	step("due, fails", trainEvery, 3)
	step("too early to retry", time.Minute, 3)
	h.fail = false
	step("retry", trainRetry, 4)
	setMode(engine.PredictiveOff)
	step("off again", trainEvery, 4)
	setMode(engine.PredictiveOn)
	step("on again trains at once", time.Minute, 5)
	if len(h.runs) != 4 || h.runs[0].Ready || h.runs[0].Reason != predict.ReasonNotEnoughCalls || h.runs[0].Goal != engine.GoalResolution {
		t.Errorf("runs: %+v", h.runs)
	}
}
