// Package meter counts tokens and cost per tenant and per conversation and
// enforces the hard caps in a tenant's limits.
//
// Counters live in memory. Every turn is also published as an event
// (zc.<tid>.ai.turn.completed) so a durable consumer can rebuild them; a
// Postgres-backed store is a follow-up.
package meter

import (
	"fmt"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/config"
)

// LimitError says which cap was hit.
type LimitError struct {
	Code   string // budget_exceeded | conversation_cost_exceeded | conversation_turns_exceeded
	Detail string
}

func (e *LimitError) Error() string { return e.Detail }

type tenantUsage struct {
	Month        string  `json:"month"`
	CostUSD      float64 `json:"cost_usd"`
	InputTokens  int64   `json:"input_tokens"`
	OutputTokens int64   `json:"output_tokens"`
	Requests     int64   `json:"requests"`
}

type convUsage struct {
	turns      int
	cost       float64
	toolCalls  int
	perTool    map[string]int
	lastActive time.Time
}

// Meter is safe for concurrent use.
type Meter struct {
	mu      sync.Mutex
	prices  map[string]config.Price
	tenants map[string]*tenantUsage
	convs   map[string]*convUsage
	now     func() time.Time
}

func New(prices map[string]config.Price) *Meter {
	return &Meter{prices: prices, tenants: map[string]*tenantUsage{}, convs: map[string]*convUsage{}, now: time.Now}
}

// SetClock replaces the clock (tests).
func (m *Meter) SetClock(f func() time.Time) { m.now = f }

func month(t time.Time) string { return t.UTC().Format("2006-01") }

func (m *Meter) tenant(id string) *tenantUsage {
	mo := month(m.now())
	t, ok := m.tenants[id]
	if !ok || t.Month != mo {
		t = &tenantUsage{Month: mo}
		m.tenants[id] = t
	}
	return t
}

func (m *Meter) conv(tenant, conv string) *convUsage {
	if conv == "" {
		return &convUsage{perTool: map[string]int{}}
	}
	k := tenant + "/" + conv
	c, ok := m.convs[k]
	if !ok {
		c = &convUsage{perTool: map[string]int{}}
		m.convs[k] = c
	}
	c.lastActive = m.now()
	return c
}

// Check returns a *LimitError if a new turn would break a cap.
func (m *Meter) Check(tenant, conv string, l config.Limits) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	t := m.tenant(tenant)
	if l.MonthlyBudgetUSD > 0 && t.CostUSD >= l.MonthlyBudgetUSD {
		return &LimitError{"budget_exceeded", fmt.Sprintf("monthly AI budget of $%.2f is used up", l.MonthlyBudgetUSD)}
	}
	c := m.conv(tenant, conv)
	if l.MaxCostPerConversationUSD > 0 && c.cost >= l.MaxCostPerConversationUSD {
		return &LimitError{"conversation_cost_exceeded", fmt.Sprintf("conversation reached its cost cap of $%.2f", l.MaxCostPerConversationUSD)}
	}
	if l.MaxTurnsPerConversation > 0 && c.turns >= l.MaxTurnsPerConversation {
		return &LimitError{"conversation_turns_exceeded", fmt.Sprintf("conversation reached its limit of %d AI turns", l.MaxTurnsPerConversation)}
	}
	return nil
}

// Cost prices a usage; priced is false when the pair has no price.
func (m *Meter) Cost(provider, model string, u ai.Usage) (cost float64, priced bool) {
	p, ok := m.prices[provider+"/"+model]
	if !ok {
		return 0, false
	}
	return float64(u.InputTokens)*p.InputPerMTok/1e6 + float64(u.OutputTokens)*p.OutputPerMTok/1e6, true
}

// Record adds a completed turn.
func (m *Meter) Record(tenant, conv string, cost float64, u ai.Usage) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t := m.tenant(tenant)
	t.CostUSD += cost
	t.InputTokens += int64(u.InputTokens)
	t.OutputTokens += int64(u.OutputTokens)
	t.Requests++
	c := m.conv(tenant, conv)
	c.turns++
	c.cost += cost
}

// ToolUsage returns how many tool calls the conversation has had.
func (m *Meter) ToolUsage(tenant, conv, tool string) (total, ofTool int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c := m.conv(tenant, conv)
	return c.toolCalls, c.perTool[tool]
}

// RecordToolCall counts an authorised tool call.
func (m *Meter) RecordToolCall(tenant, conv, tool string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c := m.conv(tenant, conv)
	c.toolCalls++
	c.perTool[tool]++
}

// Snapshot is a tenant's usage this month.
type Snapshot struct {
	Month        string  `json:"month"`
	CostUSD      float64 `json:"cost_usd"`
	InputTokens  int64   `json:"input_tokens"`
	OutputTokens int64   `json:"output_tokens"`
	Requests     int64   `json:"requests"`
	BudgetUSD    float64 `json:"monthly_budget_usd"`
}

func (m *Meter) Snapshot(tenant string, l config.Limits) Snapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	t := m.tenant(tenant)
	return Snapshot{t.Month, t.CostUSD, t.InputTokens, t.OutputTokens, t.Requests, l.MonthlyBudgetUSD}
}

// Sweep forgets conversations idle for longer than ttl.
func (m *Meter) Sweep(ttl time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cut := m.now().Add(-ttl)
	for k, c := range m.convs {
		if c.lastActive.Before(cut) {
			delete(m.convs, k)
		}
	}
}
