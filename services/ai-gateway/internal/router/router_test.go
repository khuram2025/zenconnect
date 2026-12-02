package router

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/config"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/providers"
)

func setup(t *testing.T) (*Router, map[string]*providers.Mock) {
	t.Helper()
	mocks := map[string]*providers.Mock{
		"cloud-a": providers.NewMock("cloud-a", ai.Cloud),
		"cloud-b": providers.NewMock("cloud-b", ai.Cloud),
		"local":   providers.NewMock("local", ai.Local),
	}
	provs := map[string]ai.Provider{}
	cfgs := map[string]config.ProviderConfig{"keyless": {Type: "anthropic"}}
	for n, m := range mocks {
		provs[n] = m
		cfgs[n] = config.ProviderConfig{Type: "mock", Locality: string(m.Locality())}
	}
	return New(provs, map[string]string{"keyless": "no key"}, cfgs), mocks
}

func route(names ...string) config.Route {
	r := config.Route{AttemptTimeoutMS: 500, FirstTokenTimeoutMS: 100}
	for _, n := range names {
		r.Targets = append(r.Targets, config.Target{Provider: n, Model: "m"})
	}
	return r
}

func prep(t config.Target, _ ai.Locality) ai.Request {
	return ai.Request{Model: t.Model, Messages: []ai.Message{{Role: "user", Content: "hi"}}}
}

func TestFailover(t *testing.T) {
	r, m := setup(t)
	m["cloud-a"].FailStatus = 503
	resp, attempts, err := r.Run(context.Background(), route("keyless", "cloud-a", "cloud-b"), false, prep, nil)
	if err != nil || resp.Provider != "cloud-b" {
		t.Fatalf("err=%v resp=%+v", err, resp)
	}
	want := []string{SkippedNoProvider, Failed, OK}
	for i, a := range attempts {
		if a.Outcome != want[i] {
			t.Errorf("attempt %d = %s, want %s", i, a.Outcome, want[i])
		}
	}
}

func TestOnPremOnly(t *testing.T) {
	r, _ := setup(t)
	resp, attempts, err := r.Run(context.Background(), route("cloud-a", "local"), true, prep, nil)
	if err != nil || resp.Provider != "local" || attempts[0].Outcome != SkippedOnPrem {
		t.Fatalf("err=%v resp=%+v attempts=%+v", err, resp, attempts)
	}
	if _, _, err := r.Run(context.Background(), route("cloud-a"), true, prep, nil); !errors.Is(err, ErrAllFailed) {
		t.Fatalf("cloud-only route with on-prem tenant: %v", err)
	}
}

func TestTimeoutFailsOver(t *testing.T) {
	r, m := setup(t)
	m["cloud-a"].Latency = 2 * time.Second
	start := time.Now()
	resp, attempts, err := r.Run(context.Background(), route("cloud-a", "local"), false, prep, nil)
	if err != nil || resp.Provider != "local" || attempts[0].Outcome != TimedOut {
		t.Fatalf("err=%v attempts=%+v", err, attempts)
	}
	if el := time.Since(start); el > time.Second {
		t.Errorf("failover took %s", el)
	}
}

func TestCircuitBreaker(t *testing.T) {
	r, m := setup(t)
	now := time.Unix(1000, 0)
	r.now = func() time.Time { return now }
	m["cloud-a"].FailStatus = 500
	for i := 0; i < 3; i++ {
		r.Run(context.Background(), route("cloud-a", "local"), false, prep, nil)
	}
	if c := m["cloud-a"].Calls(); c != 3 {
		t.Fatalf("calls before open = %d", c)
	}
	_, attempts, _ := r.Run(context.Background(), route("cloud-a", "local"), false, prep, nil)
	if attempts[0].Outcome != SkippedOpen || m["cloud-a"].Calls() != 3 {
		t.Fatalf("circuit did not open: %+v", attempts)
	}
	// After the cooldown one probe goes through; success closes the circuit.
	now = now.Add(31 * time.Second)
	m["cloud-a"].FailStatus = 0
	resp, _, _ := r.Run(context.Background(), route("cloud-a", "local"), false, prep, nil)
	if resp.Provider != "cloud-a" {
		t.Fatalf("probe not sent: %+v", resp)
	}
	for _, s := range r.Statuses() {
		if s.Name == "cloud-a" && s.Circuit != "closed" {
			t.Errorf("circuit = %s", s.Circuit)
		}
		if s.Name == "keyless" && (s.Available || s.Reason == "") {
			t.Errorf("keyless status: %+v", s)
		}
	}
}

// stallThenStream emits nothing for a while (first-token timeout) or fails
// after the first delta (mid-stream failure).
type stallProvider struct {
	*providers.Mock
	stall   time.Duration
	failMid bool
}

func (s *stallProvider) Stream(ctx context.Context, req ai.Request, emit func(string) error) (*ai.Response, error) {
	if s.failMid {
		_ = emit("Hel")
		return nil, &ai.ProviderError{Provider: s.Name(), Status: 500, Message: "connection reset"}
	}
	select {
	case <-time.After(s.stall):
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return s.Mock.Stream(ctx, req, emit)
}

func TestStreamFirstTokenTimeout(t *testing.T) {
	r, m := setup(t)
	r.providers["slow"] = &stallProvider{Mock: providers.NewMock("slow", ai.Cloud), stall: time.Second}
	var got string
	resp, attempts, err := r.Run(context.Background(), route("slow", "local"), false, prep, func(d string) error { got += d; return nil })
	if err != nil || resp.Provider != "local" || attempts[0].Outcome != TimedOut || got != "mock reply: hi" {
		t.Fatalf("err=%v got=%q attempts=%+v", err, got, attempts)
	}
	_ = m
}

func TestNoFailoverMidStream(t *testing.T) {
	r, _ := setup(t)
	r.providers["flaky"] = &stallProvider{Mock: providers.NewMock("flaky", ai.Cloud), failMid: true}
	_, _, err := r.Run(context.Background(), route("flaky", "local"), false, prep, func(string) error { return nil })
	if !errors.Is(err, ErrStreamBroken) {
		t.Fatalf("err = %v", err)
	}
}

func TestCallerCancelStopsChain(t *testing.T) {
	r, m := setup(t)
	m["cloud-a"].Latency = time.Second
	ctx, cancel := context.WithCancel(context.Background())
	go func() { time.Sleep(50 * time.Millisecond); cancel() }()
	_, _, err := r.Run(ctx, route("cloud-a", "local"), false, prep, nil)
	if !errors.Is(err, context.Canceled) || m["local"].Calls() != 0 {
		t.Fatalf("err=%v local calls=%d", err, m["local"].Calls())
	}
}
