package engine

import (
	"context"
	"time"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/events"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// Hourly topic surges (build plan P2-14). Every TopicCheckEvery the engine compares each topic's last hour
// with the same hour on the 7 days before and raises a signal once per topic and hour.

// Surge thresholds: a new spike is at least SurgeMinCount in the hour and three times the usual level
// (or a topic that is usually absent); rising is at least RisingMinCount and twice the usual level.
const (
	SurgeMinCount  = 10
	RisingMinCount = 8
)

// SurgeSignal judges a topic's last hour against its usual level for that hour; "" means nothing to raise.
func SurgeSignal(count int, baseline float64) string {
	switch {
	case count >= SurgeMinCount && (baseline < 1 || float64(count) >= 3*baseline):
		return "new_spike"
	case count >= RisingMinCount && baseline >= 1 && float64(count) >= 2*baseline:
		return "rising"
	}
	return ""
}

// SurgeCheck raises the surges of the hour ending at now for one company (topics folded through its
// managed list) and publishes zc.<tid>.insight.topic_signal for each new one.
func (e *Engine) SurgeCheck(ctx context.Context, tid string, now time.Time) ([]store.TopicSignal, error) {
	hours, err := e.Store.HourTopics(ctx, tid, now)
	if err != nil || len(hours) == 0 {
		return nil, err
	}
	managed, err := e.Store.ManagedTopics(ctx, tid)
	if err != nil {
		return nil, err
	}
	m := map[string]store.ManagedTopic{}
	for _, t := range managed {
		m[t.Key] = t
	}
	agg := map[string]*store.HourTopic{}
	var order []string
	for _, h := range hours {
		key := h.Key
		if t, ok := m[key]; ok && t.MergedInto != nil && *t.MergedInto != "" {
			key = *t.MergedInto
		}
		if t, ok := m[key]; ok && t.Hidden {
			continue
		}
		a := agg[key]
		if a == nil {
			a = &store.HourTopic{Key: key}
			agg[key] = a
			order = append(order, key)
		}
		a.Count += h.Count
		a.Baseline += h.Baseline
	}
	var raised []store.TopicSignal
	for _, key := range order {
		a := agg[key]
		sig := SurgeSignal(a.Count, a.Baseline)
		if sig == "" {
			continue
		}
		s, ok, err := e.Store.RaiseSignal(ctx, tid, store.TopicSignal{Topic: key, Signal: sig, HourStart: now.UTC().Truncate(time.Hour),
			WindowCount: a.Count, Baseline: a.Baseline})
		if err != nil {
			return raised, err
		}
		if !ok {
			continue
		}
		label := key
		if t, ok := m[key]; ok && t.DisplayName != nil {
			label = *t.DisplayName
		}
		e.Pub.Publish(tid, events.Event{Name: "topic_signal", Data: map[string]any{
			"signal_id": s.ID, "topic": key, "label": label, "signal": sig, "window_count": a.Count,
			"baseline": a.Baseline, "window_end": now.UTC().Format(time.RFC3339), "hour_start": s.HourStart.UTC().Format(time.RFC3339),
		}})
		raised = append(raised, s)
	}
	return raised, nil
}

// topicLoop runs SurgeCheck for every company with conversations.
func (e *Engine) topicLoop(ctx context.Context) {
	if e.TopicCheckEvery <= 0 {
		return
	}
	t := time.NewTicker(e.TopicCheckEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		tenants, err := e.Store.Tenants(ctx)
		if err != nil {
			continue
		}
		for _, tid := range tenants {
			if s, err := e.SurgeCheck(ctx, tid, time.Now()); err != nil && ctx.Err() == nil {
				e.Log.Warn("topic surge check", "tenant", tid, "err", err)
			} else if len(s) > 0 {
				e.Log.Info("topic surge", "tenant", tid, "signals", len(s))
			}
		}
	}
}
