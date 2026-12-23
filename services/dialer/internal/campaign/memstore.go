package campaign

import (
	"container/heap"
	"context"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/compliance"
)

// MemStore is an in-memory Store for tests and the simulator. It ignores
// tenants except for packs.
type MemStore struct {
	mu        sync.Mutex
	Campaigns map[string]*Campaign
	Records   map[string]*Record
	Attempts  map[string]*Attempt
	DNC       map[string]DNCEntry // list|phone
	Packs     map[string]compliance.Pack
	Trunk     *Trunk // OutboundTrunk's answer
	TrunkErr  error

	pending map[string]*recQueue // campaign -> pending records
	byPhone map[string][]*Attempt
	hours   map[string]*[24]HourStat
}

// recQueue holds pending records in two heaps: by due time, and (once due)
// by claim order. Entries are checked against the record when popped.
type recQueue struct {
	timer recHeap
	ready recHeap
}

type recEntry struct {
	r   *Record
	at  time.Time
	ver *Record // the record object this entry was pushed for
}

type recHeap struct {
	items []recEntry
	less  func(a, b recEntry) bool
}

func (h *recHeap) Len() int           { return len(h.items) }
func (h *recHeap) Less(i, j int) bool { return h.less(h.items[i], h.items[j]) }
func (h *recHeap) Swap(i, j int)      { h.items[i], h.items[j] = h.items[j], h.items[i] }
func (h *recHeap) Push(x any)         { h.items = append(h.items, x.(recEntry)) }
func (h *recHeap) Pop() any {
	e := h.items[len(h.items)-1]
	h.items = h.items[:len(h.items)-1]
	return e
}

func claimLess(a, b *Record) bool {
	if (a.CallbackAt != nil) != (b.CallbackAt != nil) {
		return a.CallbackAt != nil
	}
	if a.Priority != b.Priority {
		return a.Priority > b.Priority
	}
	if !a.NextAttemptAt.Equal(b.NextAttemptAt) {
		return a.NextAttemptAt.Before(b.NextAttemptAt)
	}
	return a.ID < b.ID
}

func newRecQueue() *recQueue {
	return &recQueue{
		timer: recHeap{less: func(a, b recEntry) bool { return a.at.Before(b.at) }},
		ready: recHeap{less: func(a, b recEntry) bool { return claimLess(a.r, b.r) }},
	}
}

// NewMemStore returns an empty store.
func NewMemStore() *MemStore {
	return &MemStore{Campaigns: map[string]*Campaign{}, Records: map[string]*Record{}, Attempts: map[string]*Attempt{},
		DNC: map[string]DNCEntry{}, Packs: map[string]compliance.Pack{},
		pending: map[string]*recQueue{}, byPhone: map[string][]*Attempt{}, hours: map[string]*[24]HourStat{}}
}

func (m *MemStore) RunningCampaigns(_ context.Context, _ string) ([]Campaign, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []Campaign
	for _, c := range m.Campaigns {
		if c.Status == StatusRunning || c.Status == StatusPaused {
			out = append(out, *c)
		}
	}
	return out, nil
}

func (m *MemStore) ClaimRecords(_ context.Context, _, campaignID string, now time.Time, n int, forExt string) ([]Record, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	q := m.pending[campaignID]
	if q == nil {
		return nil, nil
	}
	valid := func(e recEntry) bool { cur := m.Records[e.r.ID]; return cur == e.ver && cur.Status == RecPending }
	for q.timer.Len() > 0 && !q.timer.items[0].at.After(now) {
		e := heap.Pop(&q.timer).(recEntry)
		if valid(e) {
			heap.Push(&q.ready, e)
		}
	}
	var out []Record
	var skipped []recEntry
	for len(out) < n && q.ready.Len() > 0 {
		e := heap.Pop(&q.ready).(recEntry)
		if !valid(e) {
			continue
		}
		if forExt != "" && e.r.CallbackExtension != "" && e.r.CallbackExtension != forExt {
			skipped = append(skipped, e)
			continue
		}
		e.r.Status = RecDialing
		out = append(out, cloneRecord(e.r))
	}
	for _, e := range skipped {
		heap.Push(&q.ready, e)
	}
	return out, nil
}

func cloneRecord(r *Record) Record {
	c := *r
	if r.OutcomeCounts != nil {
		c.OutcomeCounts = map[string]int{}
		for k, v := range r.OutcomeCounts {
			c.OutcomeCounts[k] = v
		}
	}
	return c
}

func (m *MemStore) SaveRecord(_ context.Context, _ string, r *Record) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	c := cloneRecord(r)
	m.Records[r.ID] = &c
	if c.Status == RecPending {
		q := m.pending[r.CampaignID]
		if q == nil {
			q = newRecQueue()
			m.pending[r.CampaignID] = q
		}
		heap.Push(&q.timer, recEntry{r: &c, at: c.NextAttemptAt, ver: &c})
	}
	return nil
}

func (m *MemStore) GetRecord(_ context.Context, _, id string) (*Record, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.Records[id]
	if !ok {
		return nil, ErrNotFound
	}
	c := cloneRecord(r)
	return &c, nil
}

func (m *MemStore) SaveAttempt(_ context.Context, _ string, a *Attempt) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	c := *a
	if old, ok := m.Attempts[a.ID]; ok {
		if c.AIOutcome == "" && old.AIOutcome != "" { // the AI result is written on its own (SaveAIResult)
			c.AIOutcome, c.AIFlowOutcome, c.AIHandoffReason, c.AISummary = old.AIOutcome, old.AIFlowOutcome, old.AIHandoffReason, old.AISummary
			c.AIDisclosed, c.AIEndedAt = old.AIDisclosed, old.AIEndedAt
			if c.AISessionID == "" {
				c.AISessionID = old.AISessionID
			}
		}
		if old.CRMStatus != "" && old.CRMStatus != "pending" {
			c.CRMStatus, c.CRMRef, c.CRMWrittenAt, c.CRMError = old.CRMStatus, old.CRMRef, old.CRMWrittenAt, old.CRMError
		}
		*old = c
		return nil
	}
	m.Attempts[a.ID] = &c
	m.byPhone[a.Phone] = append(m.byPhone[a.Phone], &c)
	return nil
}

func (m *MemStore) GetAttempt(_ context.Context, _, id string) (*Attempt, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	a, ok := m.Attempts[id]
	if !ok {
		return nil, ErrNotFound
	}
	c := *a
	return &c, nil
}

func (m *MemStore) OpenAttempts(_ context.Context, _, campaignID string) ([]Attempt, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []Attempt
	for _, a := range m.Attempts {
		if a.CampaignID == campaignID && a.Outcome == "" {
			out = append(out, *a)
		}
	}
	return out, nil
}

func (m *MemStore) NumberHistory(_ context.Context, _, phone string, now time.Time) (compliance.History, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var h compliance.History
	since := now.Add(-8 * 24 * time.Hour)
	for _, a := range m.byPhone[phone] {
		if a.DialedAt == nil || a.DialedAt.Before(since) || neverPlaced(a) {
			continue
		}
		h.Attempts = append(h.Attempts, *a.DialedAt)
		if a.Abandoned && a.DialedAt.After(h.LastAbandon) {
			h.LastAbandon = *a.DialedAt
		}
		if a.Outcome == OutMachine && a.DialedAt.After(h.LastMachine) {
			h.LastMachine = *a.DialedAt
		}
	}
	return h, nil
}

func (m *MemStore) IsDNC(_ context.Context, _, phone string, lists []string, now time.Time) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, l := range lists {
		if e, ok := m.DNC[l+"|"+phone]; ok && (e.ExpiresAt == nil || e.ExpiresAt.After(now)) {
			return true, nil
		}
	}
	return false, nil
}

func (m *MemStore) AddDNC(_ context.Context, _ string, e DNCEntry) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.DNC[e.List+"|"+e.Phone] = e
	return nil
}

func (m *MemStore) PackFor(_ context.Context, _, country, fallback string) (compliance.Pack, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if country == "" {
		country = fallback
	}
	for _, k := range []string{country, "*"} {
		if k == "" {
			continue
		}
		if p, ok := m.Packs[k]; ok {
			return p, nil
		}
		if p, ok := compliance.Builtin(k); ok {
			return p, nil
		}
	}
	p, _ := compliance.Builtin("*")
	return p, nil
}

func (m *MemStore) LiveAnswers(_ context.Context, _, campaignID string, since time.Time) ([]LiveAnswer, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []LiveAnswer
	for _, a := range m.Attempts {
		if a.CampaignID == campaignID && a.AnsweredAt != nil && a.AnsweredAt.After(since) &&
			(a.Outcome == OutConnected || a.Outcome == OutAbandoned || a.Outcome == OutCallerHungUp) {
			out = append(out, LiveAnswer{At: *a.AnsweredAt, Abandoned: a.Abandoned})
		}
	}
	return out, nil
}

func (m *MemStore) SetCampaignStatus(_ context.Context, _, id, status, reason string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if c, ok := m.Campaigns[id]; ok {
		c.Status, c.StatusReason = status, reason
	}
	return nil
}

// ContactHours implements Store.
func (m *MemStore) ContactHours(_ context.Context, _, phone string) ([24]HourStat, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if h := m.hours[phone]; h != nil {
		return *h, nil
	}
	return [24]HourStat{}, nil
}

// RecordDialHour implements Store.
func (m *MemStore) RecordDialHour(_ context.Context, _, phone string, at time.Time, answered bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	h := m.hours[phone]
	if h == nil {
		h = &[24]HourStat{}
		m.hours[phone] = h
	}
	hr := at.UTC().Hour()
	h[hr].Dials++
	if answered {
		h[hr].Answers++
	}
	return nil
}

// OutboundTrunk implements Store.
func (m *MemStore) OutboundTrunk(_ context.Context, _ string) (*Trunk, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.Trunk, m.TrunkErr
}

// SaveAIResult implements Store.
func (m *MemStore) SaveAIResult(_ context.Context, _, attemptID string, r AIResult) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	a, ok := m.Attempts[attemptID]
	if !ok {
		return ErrNotFound
	}
	if r.Provisional && a.AIOutcome != "" {
		return nil
	}
	applyAIResult(a, r)
	return nil
}
