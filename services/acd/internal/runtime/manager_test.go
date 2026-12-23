package runtime

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/acd/internal/engine"
	"github.com/khuram2025/zenconnect/services/acd/internal/store"
)

// Restart and call checks with fakes for the database and pbx-control.
// Synthetic data only.

const tid = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"

type fakeConfigs struct {
	cfg  engine.Config
	live store.LiveState
}

func (f *fakeConfigs) TenantsWithConfig(context.Context) ([]string, error) {
	return []string{tid}, nil
}

func (f *fakeConfigs) LoadConfig(context.Context, string) (engine.Config, error) { return f.cfg, nil }

func (f *fakeConfigs) LoadLive(context.Context, string, time.Time) (store.LiveState, error) {
	return f.live, nil
}

type discard struct{}

func (discard) Publish(string, engine.Event)                     {}
func (discard) Send(string, engine.Command, func(string))        {}
func (discard) SaveContact(string, engine.ContactRecord)         {}
func (discard) SaveAgentStatus(string, engine.AgentStatusRecord) {}

type fakeClock struct{ t time.Time }

func (c *fakeClock) Now() time.Time { return c.t }

// fakePBX knows the calls in alive; silent means it does not answer.
type fakePBX struct {
	alive  map[string]bool
	silent bool
	asked  [][]string
}

func (p *fakePBX) CallsAlive(_ context.Context, _ string, ids []string) ([]string, bool) {
	p.asked = append(p.asked, ids)
	if p.silent {
		return nil, false
	}
	var out []string
	for _, id := range ids {
		if p.alive[id] {
			out = append(out, id)
		}
	}
	return out, true
}

func callUUID(i int) string { return fmt.Sprintf("00000000-0000-4000-8000-%012d", i) }

// restarted loads a tenant whose n agents were each on a connected call.
func restarted(t *testing.T, n int, demo bool) (*engine.Engine, *Manager, *fakePBX, *fakeClock) {
	t.Helper()
	clk := &fakeClock{t: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)}
	answered := clk.t.Add(-time.Minute)
	f, pbx := &fakeConfigs{}, &fakePBX{alive: map[string]bool{}}
	q := engine.QueueConfig{ID: "q1", Name: "sales", DisplayName: "Sales", Number: "8000", Strategy: engine.LongestIdle,
		RingTimeoutSeconds: 15, WrapUpSeconds: 10, Enabled: true, Members: map[string]bool{}}
	for i := 0; i < n; i++ {
		aid, cid := fmt.Sprintf("a%d", i), fmt.Sprintf("k%d", i)
		q.Members[aid] = true
		f.cfg.Agents = append(f.cfg.Agents, engine.AgentConfig{ID: aid, Extension: fmt.Sprint(2000 + i), Enabled: true})
		f.live.Agents = append(f.live.Agents, engine.AgentStatusRecord{AgentID: aid, State: engine.OnCall, ContactID: cid, Since: answered})
		f.live.Contacts = append(f.live.Contacts, engine.ContactRecord{ID: cid, QueueID: "q1", CallID: callUUID(i),
			Status: engine.StatusConnected, AgentID: aid, Attempts: 1, AnsweredAt: &answered, EnqueuedAt: answered, QueueEnteredAt: answered})
		pbx.alive[callUUID(i)] = true
	}
	f.cfg.Queues, f.cfg.Demo = []engine.QueueConfig{q}, demo
	m := &Manager{Configs: f, Publisher: discard{}, Commander: discard{}, Persister: discard{}, Calls: pbx, Clock: clk,
		Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	if err := m.LoadAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	return m.Existing(tid), m, pbx, clk
}

func stateOf(e *engine.Engine, id string) engine.AgentState {
	v, _ := e.Agent(id)
	return v.State
}

func TestRestartKeepsConnectedCallsAndClosesDeadOnes(t *testing.T) {
	e, m, pbx, clk := restarted(t, 2, false)
	if stateOf(e, "a0") != engine.OnCall || stateOf(e, "a1") != engine.OnCall {
		t.Fatalf("after restart a0=%s a1=%s, want on_call", stateOf(e, "a0"), stateOf(e, "a1"))
	}
	delete(pbx.alive, callUUID(1)) // ended while the ACD was down
	m.CheckCalls(context.Background())
	if stateOf(e, "a1") != engine.OnCall {
		t.Fatal("closed after one check")
	}
	clk.t = clk.t.Add(engine.CallCheckInterval)
	m.CheckCalls(context.Background())
	if stateOf(e, "a0") != engine.OnCall || stateOf(e, "a1") != engine.WrapUp {
		t.Fatalf("after two checks a0=%s a1=%s", stateOf(e, "a0"), stateOf(e, "a1"))
	}
}

func TestCallCheckWithoutAnswerReleasesNobody(t *testing.T) {
	e, m, pbx, clk := restarted(t, 1, false)
	pbx.silent = true
	for i := 0; i < 5; i++ {
		m.CheckCalls(context.Background())
		clk.t = clk.t.Add(engine.CallCheckInterval)
	}
	if len(pbx.asked) != 5 || stateOf(e, "a0") != engine.OnCall {
		t.Fatalf("asked %d times, a0 = %s", len(pbx.asked), stateOf(e, "a0"))
	}
}

func TestCallCheckAsksAtMost200AtOnce(t *testing.T) {
	_, m, pbx, _ := restarted(t, 450, false)
	m.CheckCalls(context.Background())
	seen := map[string]bool{}
	for _, ids := range pbx.asked {
		if len(ids) > callsPerCheck {
			t.Fatalf("asked about %d calls at once", len(ids))
		}
		for _, id := range ids {
			seen[id] = true
		}
	}
	if len(pbx.asked) != 3 || len(seen) != 450 {
		t.Fatalf("%d requests about %d calls", len(pbx.asked), len(seen))
	}
}

func TestDemoCompanyIsNotChecked(t *testing.T) {
	_, m, pbx, _ := restarted(t, 1, true)
	m.CheckCalls(context.Background())
	if len(pbx.asked) != 0 {
		t.Fatalf("asked about demo calls: %v", pbx.asked)
	}
}
