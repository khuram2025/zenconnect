// Package meter counts tokens and cost per tenant, per AI agent, per feature
// and per conversation, and enforces the hard caps in a tenant's limits and
// the company's daily budgets (build plan P2-19, ADR 0028).
//
// Counters live in memory for speed. With a Store (Postgres, migration 095)
// every completed turn is also added to ai_usage_daily, batched about once a
// second, and a tenant's month and today are read back the first time the
// tenant is seen after a start, so usage survives a restart. Conversation
// counters (turns, cost and tool calls of one conversation) stay in memory.
//
// Days are UTC days. Budgets apply to the current UTC day.
package meter

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/config"
)

// LimitError says which cap was hit.
type LimitError struct {
	Code   string // budget_exceeded | daily_budget_exceeded | conversation_cost_exceeded | conversation_turns_exceeded
	Detail string
	// Budget is set for daily_budget_exceeded.
	Budget *BudgetState
}

func (e *LimitError) Error() string { return e.Detail }

// ErrRejected is returned by a Store for increments it can never accept
// (a value the table refuses); they are dropped instead of retried.
var ErrRejected = errors.New("usage rows rejected")

// Budget is one daily budget a company set (ai_budgets).
type Budget struct {
	Scope    string  `json:"scope"`    // company | agent | feature
	ScopeID  string  `json:"scope_id"` // "" for company, else the agent or feature id
	DailyUSD float64 `json:"daily_usd"`
	Action   string  `json:"action"` // stop | warn
	WarnPct  int     `json:"warn_pct"`
	Note     string  `json:"note,omitempty"`
}

// BudgetState is a budget with today's spend.
type BudgetState struct {
	Budget
	SpentUSD float64 `json:"spent_usd"`
	// State is ok, warning (spend reached warn_pct) or reached (spend reached the budget).
	State string `json:"state"`
	// Stopped is true when the budget is reached and its action is stop.
	Stopped bool `json:"stopped"`
}

// Turn is one completed model turn.
type Turn struct {
	Tenant, Conversation  string
	Agent, Feature, Route string
	Provider, Model       string
	Cost                  float64
	Priced                bool
	Usage                 ai.Usage
}

// Row is one ai_usage_daily increment.
type Row struct {
	Day                       string // YYYY-MM-DD
	Agent, Feature, Route     string
	Provider, Model           string
	Requests, Unpriced        int64
	InputTokens, OutputTokens int64
	CostUSD                   float64
}

func (r Row) key() string {
	return strings.Join([]string{r.Day, r.Agent, r.Feature, r.Route, r.Provider, r.Model}, "\x00")
}

// Totals is what a Store knows about a tenant's month and day.
type Totals struct {
	MonthCost                 float64
	MonthIn, MonthOut, MonthN int64
	DayCost                   float64
	DayAgent, DayFeature      map[string]float64
}

// Hit is the first warning or stop of a budget on a day.
type Hit struct {
	Day    string
	Budget BudgetState
	Kind   string // warning | stopped
}

// Store keeps usage and budgets durably.
type Store interface {
	Totals(ctx context.Context, tenant, month, day string) (Totals, error)
	Add(ctx context.Context, tenant string, rows []Row) error
	Budgets(ctx context.Context, tenant string) ([]Budget, error)
	// RecordHit stores a hit and reports whether it is the first of its kind today.
	RecordHit(ctx context.Context, tenant string, h Hit) (bool, error)
}

type tenantUsage struct {
	month, day           string
	monthCost            float64
	monthIn, monthOut    int64
	monthReq             int64
	dayCost              float64
	dayAgent, dayFeature map[string]float64
	loaded               bool      // the store's totals are in
	loadTried            time.Time // last failed load
	budgets              []Budget
	budgetsAt            time.Time
	hits                 map[string]bool // scope/id/kind seen today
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
	dbMu    sync.Mutex // orders store loads against flushes
	prices  map[string]config.Price
	tenants map[string]*tenantUsage
	convs   map[string]*convUsage
	pending map[string]map[string]*Row // tenant -> row key -> increment not yet in the store
	now     func() time.Time

	store      Store
	budgetTTL  time.Duration
	retryAfter time.Duration
	onHit      func(tenant string, h Hit)
	onError    func(what string, err error)
}

func New(prices map[string]config.Price) *Meter {
	return &Meter{prices: prices, tenants: map[string]*tenantUsage{}, convs: map[string]*convUsage{},
		pending: map[string]map[string]*Row{}, now: time.Now, budgetTTL: 15 * time.Second, retryAfter: 30 * time.Second}
}

// UseStore makes usage durable. onHit is told about the first warning and
// stop of each budget per day; onError about store failures (both may be nil).
func (m *Meter) UseStore(s Store, onHit func(string, Hit), onError func(string, error)) {
	m.store, m.onHit, m.onError = s, onHit, onError
}

// SetBudgetTTL sets how long budgets are cached (tests).
func (m *Meter) SetBudgetTTL(d time.Duration) { m.budgetTTL = d }

// SetClock replaces the clock (tests).
func (m *Meter) SetClock(f func() time.Time) { m.now = f }

func month(t time.Time) string { return t.UTC().Format("2006-01") }
func day(t time.Time) string   { return t.UTC().Format("2006-01-02") }

// NextReset is when today's budgets start again (the next UTC midnight).
func (m *Meter) NextReset() time.Time {
	n := m.now().UTC()
	return time.Date(n.Year(), n.Month(), n.Day()+1, 0, 0, 0, 0, time.UTC)
}

func (m *Meter) fail(what string, err error) {
	if m.onError != nil && err != nil {
		m.onError(what, err)
	}
}

// tenant returns the tenant's counters, rolling the month and day over. m.mu held.
func (m *Meter) tenant(id string) *tenantUsage {
	now := m.now()
	mo, d := month(now), day(now)
	t, ok := m.tenants[id]
	if !ok {
		t = &tenantUsage{month: mo, day: d, dayAgent: map[string]float64{}, dayFeature: map[string]float64{}, hits: map[string]bool{}}
		m.tenants[id] = t
	}
	if t.month != mo {
		t.month, t.monthCost, t.monthIn, t.monthOut, t.monthReq = mo, 0, 0, 0, 0
	}
	if t.day != d {
		t.day, t.dayCost, t.dayAgent, t.dayFeature, t.hits = d, 0, map[string]float64{}, map[string]float64{}, map[string]bool{}
	}
	return t
}

// load reads the tenant's month and today from the store once per process
// (and again after a failed attempt, at most every retryAfter).
func (m *Meter) load(ctx context.Context, tid string) {
	if m.store == nil {
		return
	}
	m.mu.Lock()
	t := m.tenant(tid)
	skip := t.loaded || (!t.loadTried.IsZero() && m.now().Sub(t.loadTried) < m.retryAfter)
	mo, d := t.month, t.day
	m.mu.Unlock()
	if skip {
		return
	}
	m.dbMu.Lock()
	defer m.dbMu.Unlock()
	lctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	tot, err := m.store.Totals(lctx, tid, mo, d)
	m.mu.Lock()
	defer m.mu.Unlock()
	t = m.tenant(tid)
	if err != nil {
		t.loadTried = m.now()
		m.fail("load usage", err)
		return
	}
	if t.loaded || t.month != mo || t.day != d {
		return
	}
	// The store has every flushed turn; add the ones still waiting to be written.
	t.monthCost, t.monthIn, t.monthOut, t.monthReq = tot.MonthCost, tot.MonthIn, tot.MonthOut, tot.MonthN
	t.dayCost, t.dayAgent, t.dayFeature = tot.DayCost, copyMap(tot.DayAgent), copyMap(tot.DayFeature)
	for _, r := range m.pending[tid] {
		if !strings.HasPrefix(r.Day, mo) {
			continue
		}
		t.monthCost += r.CostUSD
		t.monthIn += r.InputTokens
		t.monthOut += r.OutputTokens
		t.monthReq += r.Requests
		if r.Day == d {
			t.dayCost += r.CostUSD
			t.dayAgent[r.Agent] += r.CostUSD
			t.dayFeature[r.Feature] += r.CostUSD
		}
	}
	t.loaded = true
}

func copyMap(in map[string]float64) map[string]float64 {
	out := map[string]float64{}
	for k, v := range in {
		out[k] = v
	}
	return out
}

// budgets returns the tenant's budgets, refreshed from the store every budgetTTL.
func (m *Meter) budgets(ctx context.Context, tid string) []Budget {
	m.mu.Lock()
	t := m.tenant(tid)
	fresh := m.store == nil || (!t.budgetsAt.IsZero() && m.now().Sub(t.budgetsAt) < m.budgetTTL)
	b := t.budgets
	m.mu.Unlock()
	if fresh {
		return b
	}
	lctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	got, err := m.store.Budgets(lctx, tid)
	m.mu.Lock()
	defer m.mu.Unlock()
	t = m.tenant(tid)
	t.budgetsAt = m.now()
	if err != nil {
		m.fail("load budgets", err)
		return t.budgets // keep the last known list
	}
	t.budgets = got
	return got
}

// ForgetBudgets makes the next check read the tenant's budgets again.
func (m *Meter) ForgetBudgets(tid string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if t, ok := m.tenants[tid]; ok {
		t.budgetsAt = time.Time{}
	}
}

func (t *tenantUsage) spent(b Budget) float64 {
	switch b.Scope {
	case "company":
		return t.dayCost
	case "agent":
		return t.dayAgent[b.ScopeID]
	case "feature":
		return t.dayFeature[b.ScopeID]
	}
	return 0
}

func state(b Budget, spent float64) BudgetState {
	s := BudgetState{Budget: b, SpentUSD: spent, State: "ok"}
	switch {
	case spent >= b.DailyUSD:
		s.State, s.Stopped = "reached", b.Action == "stop"
	case spent >= b.DailyUSD*float64(b.WarnPct)/100:
		s.State = "warning"
	}
	return s
}

// Budgets returns the tenant's budgets with today's spend.
func (m *Meter) Budgets(ctx context.Context, tid string) []BudgetState {
	m.load(ctx, tid)
	bs := m.budgets(ctx, tid)
	m.mu.Lock()
	defer m.mu.Unlock()
	t := m.tenant(tid)
	out := make([]BudgetState, 0, len(bs))
	for _, b := range bs {
		out = append(out, state(b, t.spent(b)))
	}
	return out
}

// CompanyStopped returns the company budget when it has stopped the AI for today.
func (m *Meter) CompanyStopped(ctx context.Context, tid string) *BudgetState {
	for _, b := range m.Budgets(ctx, tid) {
		if b.Scope == "company" && b.Stopped {
			return &b
		}
	}
	return nil
}

// Check returns a *LimitError if a new turn would break a cap: the monthly
// budget from the policy file, a daily budget of the company, the AI agent
// or the feature, or a conversation cap.
func (m *Meter) Check(ctx context.Context, tenant, conv, agent, feature string, l config.Limits) error {
	m.load(ctx, tenant)
	bs := m.budgets(ctx, tenant)
	m.mu.Lock()
	h, err := m.check(tenant, conv, agent, feature, l, bs)
	m.mu.Unlock()
	if h != nil {
		// A budget can be used up before any turn of today crossed it here (spend from before a restart,
		// or a budget lowered below today's spend): the first refused turn reports the stop.
		m.hit(ctx, tenant, *h)
	}
	return err
}

func (m *Meter) check(tenant, conv, agent, feature string, l config.Limits, bs []Budget) (*Hit, error) {
	t := m.tenant(tenant)
	if l.MonthlyBudgetUSD > 0 && t.monthCost >= l.MonthlyBudgetUSD {
		return nil, &LimitError{Code: "budget_exceeded", Detail: fmt.Sprintf("monthly AI budget of $%.2f is used up", l.MonthlyBudgetUSD)}
	}
	for _, b := range bs {
		if b.Action != "stop" || (b.Scope == "agent" && b.ScopeID != agent) || (b.Scope == "feature" && b.ScopeID != feature) {
			continue
		}
		if s := state(b, t.spent(b)); s.Stopped {
			what := "the company's"
			switch b.Scope {
			case "agent":
				what = "AI agent " + b.ScopeID + "'s"
			case "feature":
				what = "the " + b.ScopeID + " feature's"
			}
			var h *Hit
			if k := b.Scope + "/" + b.ScopeID + "/stopped"; !t.hits[k] {
				t.hits[k] = true
				h = &Hit{Day: t.day, Budget: s, Kind: "stopped"}
			}
			return h, &LimitError{Code: "daily_budget_exceeded", Budget: &s,
				Detail: fmt.Sprintf("%s daily AI budget of $%.2f is used up until midnight UTC", what, b.DailyUSD)}
		}
	}
	c := m.conv(tenant, conv)
	if l.MaxCostPerConversationUSD > 0 && c.cost >= l.MaxCostPerConversationUSD {
		return nil, &LimitError{Code: "conversation_cost_exceeded", Detail: fmt.Sprintf("conversation reached its cost cap of $%.2f", l.MaxCostPerConversationUSD)}
	}
	if l.MaxTurnsPerConversation > 0 && c.turns >= l.MaxTurnsPerConversation {
		return nil, &LimitError{Code: "conversation_turns_exceeded", Detail: fmt.Sprintf("conversation reached its limit of %d AI turns", l.MaxTurnsPerConversation)}
	}
	return nil, nil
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

// Cost prices a usage; priced is false when the pair has no price.
func (m *Meter) Cost(provider, model string, u ai.Usage) (cost float64, priced bool) {
	p, ok := m.prices[provider+"/"+model]
	if !ok {
		return 0, false
	}
	return float64(u.InputTokens)*p.InputPerMTok/1e6 + float64(u.OutputTokens)*p.OutputPerMTok/1e6, true
}

// Record adds a completed turn, queues it for the store and reports budgets
// that this turn took past their warning level or their limit for the first
// time today.
func (m *Meter) Record(ctx context.Context, tr Turn) {
	m.load(ctx, tr.Tenant)
	bs := m.budgets(ctx, tr.Tenant)
	m.mu.Lock()
	t := m.tenant(tr.Tenant)
	before := make([]BudgetState, len(bs))
	for i, b := range bs {
		before[i] = state(b, t.spent(b))
	}
	t.monthCost += tr.Cost
	t.monthIn += int64(tr.Usage.InputTokens)
	t.monthOut += int64(tr.Usage.OutputTokens)
	t.monthReq++
	t.dayCost += tr.Cost
	t.dayAgent[tr.Agent] += tr.Cost
	t.dayFeature[tr.Feature] += tr.Cost
	c := m.conv(tr.Tenant, tr.Conversation)
	c.turns++
	c.cost += tr.Cost
	if m.store != nil && tr.Provider != "" {
		r := Row{Day: t.day, Agent: tr.Agent, Feature: tr.Feature, Route: tr.Route, Provider: tr.Provider, Model: tr.Model}
		p := m.pending[tr.Tenant]
		if p == nil {
			p = map[string]*Row{}
			m.pending[tr.Tenant] = p
		}
		have, ok := p[r.key()]
		if !ok {
			have = &r
			p[r.key()] = have
		}
		have.Requests++
		if !tr.Priced {
			have.Unpriced++
		}
		have.InputTokens += int64(tr.Usage.InputTokens)
		have.OutputTokens += int64(tr.Usage.OutputTokens)
		have.CostUSD += tr.Cost
	}
	var hits []Hit
	for i, b := range bs {
		after := state(b, t.spent(b))
		for _, kind := range crossed(before[i].State, after.State) {
			k := b.Scope + "/" + b.ScopeID + "/" + kind
			if t.hits[k] {
				continue
			}
			t.hits[k] = true
			hits = append(hits, Hit{Day: t.day, Budget: after, Kind: kind})
		}
	}
	m.mu.Unlock()
	for _, h := range hits {
		m.hit(ctx, tr.Tenant, h)
	}
}

// crossed lists the levels passed going from one state to another.
func crossed(from, to string) []string {
	rank := map[string]int{"ok": 0, "warning": 1, "reached": 2}
	var out []string
	if rank[from] < 1 && rank[to] >= 1 {
		out = append(out, "warning")
	}
	if rank[from] < 2 && rank[to] >= 2 {
		out = append(out, "stopped")
	}
	return out
}

func (m *Meter) hit(ctx context.Context, tid string, h Hit) {
	if h.Kind == "stopped" && !h.Budget.Stopped {
		h.Kind = "reached" // a warn-only budget: reported, nothing is stopped
	}
	first := true
	if m.store != nil {
		kind := h.Kind
		if kind == "reached" {
			kind = "stopped"
		}
		hh := h
		hh.Kind = kind
		lctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		var err error
		first, err = m.store.RecordHit(lctx, tid, hh)
		cancel()
		if err != nil {
			m.fail("record budget hit", err)
			first = true
		}
	}
	if first && m.onHit != nil {
		m.onHit(tid, h)
	}
}

// Flush writes queued increments to the store. Increments the store refuses
// stay queued for the next flush.
func (m *Meter) Flush(ctx context.Context) error {
	if m.store == nil {
		return nil
	}
	m.dbMu.Lock()
	defer m.dbMu.Unlock()
	m.mu.Lock()
	batch := m.pending
	m.pending = map[string]map[string]*Row{}
	m.mu.Unlock()
	tids := make([]string, 0, len(batch))
	for tid := range batch {
		tids = append(tids, tid)
	}
	sort.Strings(tids)
	var firstErr error
	for _, tid := range tids {
		rows := make([]Row, 0, len(batch[tid]))
		for _, r := range batch[tid] {
			rows = append(rows, *r)
		}
		sort.Slice(rows, func(i, j int) bool { return rows[i].key() < rows[j].key() })
		if err := m.store.Add(ctx, tid, rows); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			if !errors.Is(err, ErrRejected) {
				m.requeue(tid, rows)
			}
		}
	}
	return firstErr
}

func (m *Meter) requeue(tid string, rows []Row) {
	m.mu.Lock()
	defer m.mu.Unlock()
	p := m.pending[tid]
	if p == nil {
		p = map[string]*Row{}
		m.pending[tid] = p
	}
	for _, r := range rows {
		r := r
		if have, ok := p[r.key()]; ok {
			have.Requests += r.Requests
			have.Unpriced += r.Unpriced
			have.InputTokens += r.InputTokens
			have.OutputTokens += r.OutputTokens
			have.CostUSD += r.CostUSD
		} else {
			p[r.key()] = &r
		}
	}
}

// Pending counts queued increments (tests, metrics).
func (m *Meter) Pending() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, p := range m.pending {
		n += len(p)
	}
	return n
}

// Run flushes every interval until ctx ends, then flushes once more.
func (m *Meter) Run(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			fctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			m.fail("final usage flush", m.Flush(fctx))
			cancel()
			return
		case <-t.C:
			m.fail("usage flush", m.Flush(ctx))
		}
	}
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

// Snapshot is a tenant's usage this month and today.
type Snapshot struct {
	Month        string  `json:"month"`
	CostUSD      float64 `json:"cost_usd"`
	InputTokens  int64   `json:"input_tokens"`
	OutputTokens int64   `json:"output_tokens"`
	Requests     int64   `json:"requests"`
	BudgetUSD    float64 `json:"monthly_budget_usd"`
	Today        Today   `json:"today"`
	// Durable is false when usage is kept in memory only (no database).
	Durable bool `json:"durable"`
}

// Today is the current UTC day's spend.
type Today struct {
	Day       string             `json:"day"`
	CostUSD   float64            `json:"cost_usd"`
	ByAgent   map[string]float64 `json:"by_agent"`
	ByFeature map[string]float64 `json:"by_feature"`
	ResetsAt  time.Time          `json:"resets_at"`
}

func (m *Meter) Snapshot(ctx context.Context, tenant string, l config.Limits) Snapshot {
	m.load(ctx, tenant)
	m.mu.Lock()
	defer m.mu.Unlock()
	t := m.tenant(tenant)
	return Snapshot{
		Month: t.month, CostUSD: t.monthCost, InputTokens: t.monthIn, OutputTokens: t.monthOut, Requests: t.monthReq,
		BudgetUSD: l.MonthlyBudgetUSD, Durable: m.store != nil,
		Today: Today{Day: t.day, CostUSD: t.dayCost, ByAgent: copyMap(t.dayAgent), ByFeature: copyMap(t.dayFeature), ResetsAt: m.NextReset()},
	}
}

// ConversationUsage is the in-memory usage of conversations whose id starts
// with a prefix (a test call "test:<id>" and its ":fast" / ":brief" side
// conversations).
type ConversationUsage struct {
	Conversations int     `json:"conversations"`
	Turns         int     `json:"turns"`
	CostUSD       float64 `json:"cost_usd"`
	ToolCalls     int     `json:"tool_calls"`
}

func (m *Meter) Conversations(tenant, prefix string) ConversationUsage {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out ConversationUsage
	k := tenant + "/" + prefix
	for key, c := range m.convs {
		if strings.HasPrefix(key, k) {
			out.Conversations++
			out.Turns += c.turns
			out.CostUSD += c.cost
			out.ToolCalls += c.toolCalls
		}
	}
	return out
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
