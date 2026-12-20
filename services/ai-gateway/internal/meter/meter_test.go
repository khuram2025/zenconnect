package meter

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/config"
)

// memStore is an in-memory Store with the same additive semantics as Postgres.
type memStore struct {
	mu      sync.Mutex
	rows    map[string]map[string]Row // tenant -> key -> row
	budgets map[string][]Budget
	hits    map[string]bool
	failAdd error
	adds    int
}

func newMem() *memStore {
	return &memStore{rows: map[string]map[string]Row{}, budgets: map[string][]Budget{}, hits: map[string]bool{}}
}

func (s *memStore) Totals(_ context.Context, tid, month, day string) (Totals, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := Totals{DayAgent: map[string]float64{}, DayFeature: map[string]float64{}}
	for _, r := range s.rows[tid] {
		if strings.HasPrefix(r.Day, month) {
			t.MonthCost += r.CostUSD
			t.MonthIn += r.InputTokens
			t.MonthOut += r.OutputTokens
			t.MonthN += r.Requests
		}
		if r.Day == day {
			t.DayCost += r.CostUSD
			t.DayAgent[r.Agent] += r.CostUSD
			t.DayFeature[r.Feature] += r.CostUSD
		}
	}
	return t, nil
}

func (s *memStore) Add(_ context.Context, tid string, rows []Row) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.adds++
	if s.failAdd != nil {
		return s.failAdd
	}
	if s.rows[tid] == nil {
		s.rows[tid] = map[string]Row{}
	}
	for _, r := range rows {
		have := s.rows[tid][r.key()]
		if have.Day == "" {
			have = Row{Day: r.Day, Agent: r.Agent, Feature: r.Feature, Route: r.Route, Provider: r.Provider, Model: r.Model}
		}
		have.Requests += r.Requests
		have.Unpriced += r.Unpriced
		have.InputTokens += r.InputTokens
		have.OutputTokens += r.OutputTokens
		have.CostUSD += r.CostUSD
		s.rows[tid][r.key()] = have
	}
	return nil
}

func (s *memStore) Budgets(_ context.Context, tid string) ([]Budget, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Budget{}, s.budgets[tid]...), nil
}

func (s *memStore) RecordHit(_ context.Context, tid string, h Hit) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := tid + h.Day + h.Budget.Scope + h.Budget.ScopeID + h.Kind
	if s.hits[k] {
		return false, nil
	}
	s.hits[k] = true
	return true, nil
}

var prices = map[string]config.Price{"p/m": {InputPerMTok: 1_000_000}} // $1 per input token

func turn(agent, feature string, in int) Turn {
	return Turn{Tenant: "t1", Conversation: "c-" + agent, Agent: agent, Feature: feature, Route: "voice-fast", Provider: "p", Model: "m",
		Cost: float64(in), Priced: true, Usage: ai.Usage{InputTokens: in, OutputTokens: 1}}
}

func clock(t *time.Time) func() time.Time { return func() time.Time { return *t } }

func TestUsageSurvivesRestart(t *testing.T) {
	ctx := context.Background()
	st := newMem()
	now := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	m := New(prices)
	m.SetClock(clock(&now))
	m.UseStore(st, nil, nil)
	m.Record(ctx, turn("noor", "voice_agent", 3))
	m.Record(ctx, turn("noor", "voice_agent", 2))
	m.Record(ctx, turn("", "copilot", 4))
	if err := m.Flush(ctx); err != nil {
		t.Fatal(err)
	}
	if m.Pending() != 0 {
		t.Fatalf("pending after flush: %d", m.Pending())
	}
	// A turn that is not flushed yet when the "restart" happens is lost from this
	// process only; the store has the rest.
	m2 := New(prices)
	m2.SetClock(clock(&now))
	m2.UseStore(st, nil, nil)
	snap := m2.Snapshot(ctx, "t1", config.Limits{})
	if snap.CostUSD != 9 || snap.Requests != 3 || snap.InputTokens != 9 || snap.Today.CostUSD != 9 || snap.Today.ByAgent["noor"] != 5 || snap.Today.ByFeature["copilot"] != 4 {
		t.Fatalf("after restart: %+v", snap)
	}
	if !snap.Durable {
		t.Fatal("durable should be true with a store")
	}
	// Turns recorded before the first read are counted once, not twice.
	m3 := New(prices)
	m3.SetClock(clock(&now))
	m3.UseStore(st, nil, nil)
	m3.Record(ctx, turn("noor", "voice_agent", 1)) // loads 9 from the store, then adds 1
	if got := m3.Snapshot(ctx, "t1", config.Limits{}).CostUSD; got != 10 {
		t.Fatalf("load + pending = %v, want 10", got)
	}
	_ = m3.Flush(ctx)
	m4 := New(prices)
	m4.SetClock(clock(&now))
	m4.UseStore(st, nil, nil)
	if got := m4.Snapshot(ctx, "t1", config.Limits{}).CostUSD; got != 10 {
		t.Fatalf("store after second flush = %v, want 10", got)
	}
	// Next month starts at zero; the next day keeps the month but not the day.
	now = now.Add(24 * time.Hour)
	if s := m4.Snapshot(ctx, "t1", config.Limits{}); s.CostUSD != 10 || s.Today.CostUSD != 0 {
		t.Fatalf("next day: %+v", s)
	}
	now = time.Date(2027, 1, 1, 0, 0, 1, 0, time.UTC)
	if s := m4.Snapshot(ctx, "t1", config.Limits{}); s.CostUSD != 0 || s.Month != "2027-01" {
		t.Fatalf("next month: %+v", s)
	}
}

func TestFlushFailureKeepsIncrements(t *testing.T) {
	ctx := context.Background()
	st := newMem()
	m := New(prices)
	m.UseStore(st, nil, nil)
	m.Record(ctx, turn("noor", "voice_agent", 2))
	st.failAdd = errors.New("db down")
	if err := m.Flush(ctx); err == nil {
		t.Fatal("want an error")
	}
	m.Record(ctx, turn("noor", "voice_agent", 3))
	if m.Pending() != 1 {
		t.Fatalf("pending = %d, want the merged row", m.Pending())
	}
	st.failAdd = nil
	if err := m.Flush(ctx); err != nil {
		t.Fatal(err)
	}
	tot, _ := st.Totals(ctx, "t1", time.Now().UTC().Format("2006-01"), time.Now().UTC().Format("2006-01-02"))
	if tot.DayCost != 5 || tot.MonthN != 2 {
		t.Fatalf("store = %+v", tot)
	}
	// A batch the store can never accept is dropped, not retried forever.
	m.Record(ctx, turn("noor", "voice_agent", 1))
	st.failAdd = ErrRejected
	_ = m.Flush(ctx)
	if m.Pending() != 0 {
		t.Fatal("a rejected batch must not be requeued")
	}
}

func TestDailyBudgets(t *testing.T) {
	ctx := context.Background()
	st := newMem()
	st.budgets["t1"] = []Budget{
		{Scope: "company", DailyUSD: 20, Action: "stop", WarnPct: 50},
		{Scope: "agent", ScopeID: "noor", DailyUSD: 5, Action: "stop", WarnPct: 80},
		{Scope: "feature", ScopeID: "copilot", DailyUSD: 3, Action: "warn", WarnPct: 80},
	}
	var hits []Hit
	var mu sync.Mutex
	m := New(prices)
	m.UseStore(st, func(_ string, h Hit) { mu.Lock(); hits = append(hits, h); mu.Unlock() }, nil)
	lim := config.Limits{}
	if err := m.Check(ctx, "t1", "c1", "noor", "voice_agent", lim); err != nil {
		t.Fatal(err)
	}
	m.Record(ctx, turn("noor", "voice_agent", 4)) // noor 4/5: warning
	m.Record(ctx, turn("noor", "voice_agent", 1)) // noor 5/5: stopped
	err := m.Check(ctx, "t1", "c2", "noor", "voice_agent", lim)
	var le *LimitError
	if !errors.As(err, &le) || le.Code != "daily_budget_exceeded" || le.Budget == nil || le.Budget.Scope != "agent" {
		t.Fatalf("noor should be stopped: %v", err)
	}
	// Other agents and features still run.
	if err := m.Check(ctx, "t1", "c3", "sami", "voice_agent", lim); err != nil {
		t.Fatal(err)
	}
	// A warn-only budget never stops.
	m.Record(ctx, turn("", "copilot", 4))
	if err := m.Check(ctx, "t1", "c4", "", "copilot", lim); err != nil {
		t.Fatalf("warn budget stopped the copilot: %v", err)
	}
	// Company: 9/20 -> warning at 50% was crossed at 10? Not yet. Push it over.
	m.Record(ctx, turn("sami", "voice_agent", 11)) // 20/20
	if err := m.Check(ctx, "t1", "c5", "sami", "chat_bot", lim); err == nil {
		t.Fatal("company budget should stop every feature")
	}
	if m.CompanyStopped(ctx, "t1") == nil {
		t.Fatal("CompanyStopped")
	}
	got := map[string]int{}
	for _, h := range hits {
		got[h.Budget.Scope+"/"+h.Kind]++
	}
	want := map[string]int{"agent/warning": 1, "agent/stopped": 1, "feature/warning": 1, "feature/reached": 1, "company/warning": 1, "company/stopped": 1}
	for k, n := range want {
		if got[k] != n {
			t.Fatalf("hits %v, want %v", got, want)
		}
	}
	// Another gateway (or a restart) does not publish the same hit again.
	m2 := New(prices)
	var again []Hit
	m2.UseStore(st, func(_ string, h Hit) { again = append(again, h) }, nil)
	_ = m.Flush(ctx)
	m2.Record(ctx, turn("noor", "voice_agent", 1))
	if len(again) != 0 {
		t.Fatalf("hits published twice: %+v", again)
	}
	// Budgets are cached; ForgetBudgets reads them again.
	st.mu.Lock()
	st.budgets["t1"] = nil
	st.mu.Unlock()
	if err := m.Check(ctx, "t1", "c6", "noor", "voice_agent", lim); err == nil {
		t.Fatal("cached budgets should still apply")
	}
	m.ForgetBudgets("t1")
	if err := m.Check(ctx, "t1", "c6", "noor", "voice_agent", lim); err != nil {
		t.Fatalf("budget removed: %v", err)
	}
}

func TestMonthlyCapWithoutStore(t *testing.T) {
	ctx := context.Background()
	m := New(prices)
	m.Record(ctx, turn("noor", "voice_agent", 10))
	err := m.Check(ctx, "t1", "c", "noor", "voice_agent", config.Limits{MonthlyBudgetUSD: 10})
	var le *LimitError
	if !errors.As(err, &le) || le.Code != "budget_exceeded" {
		t.Fatalf("got %v", err)
	}
	if m.Snapshot(ctx, "t1", config.Limits{}).Durable {
		t.Fatal("no store: not durable")
	}
	if c := m.Conversations("t1", "c-noor"); c.Turns != 1 || c.CostUSD != 10 {
		t.Fatalf("conversation usage %+v", c)
	}
}

// A budget that is already used up when the gateway starts (spend stored before a restart) is reported by
// the first refused turn, once.
func TestStopReportedByRefusedTurn(t *testing.T) {
	ctx := context.Background()
	st := newMem()
	day := time.Now().UTC().Format("2006-01-02")
	st.rows["t1"] = map[string]Row{"x": {Day: day, Agent: "noor", Feature: "voice_agent", Route: "r", Provider: "p", Model: "m", Requests: 1, CostUSD: 7}}
	st.budgets["t1"] = []Budget{{Scope: "agent", ScopeID: "noor", DailyUSD: 5, Action: "stop", WarnPct: 80}}
	var hits []Hit
	m := New(prices)
	m.UseStore(st, func(_ string, h Hit) { hits = append(hits, h) }, nil)
	for i := 0; i < 3; i++ {
		if err := m.Check(ctx, "t1", "c1", "noor", "voice_agent", config.Limits{}); err == nil {
			t.Fatal("noor should be stopped")
		}
	}
	if len(hits) != 1 || hits[0].Kind != "stopped" || hits[0].Budget.SpentUSD != 7 {
		t.Fatalf("hits %+v, want one stop", hits)
	}
	if !st.hits["t1"+day+"agentnoorstopped"] || len(st.hits) != 1 {
		t.Fatalf("stop not stored: %v", st.hits)
	}
}
