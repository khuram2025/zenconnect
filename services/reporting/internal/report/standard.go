package report

import (
	"fmt"
	"sort"

	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
)

// Standard is a prebuilt report: a spec with defaults the caller may adjust
// (period, filters, grain, compare).
type Standard struct {
	Key         string        `json:"key"`
	Title       string        `json:"title"`
	Description string        `json:"description"`
	Category    string        `json:"category"`
	Spec        semantic.Spec `json:"query,omitempty"`
	// Grains lists the time grains the caller may choose (the first is the default);
	// the chosen grain replaces the spec's time dimension.
	Grains []string `json:"grains,omitempty"`
	// List reports return records, not aggregates (call detail, contact detail).
	List    bool     `json:"list"`
	Chart   string   `json:"chart"`
	Filters []string `json:"filters"`
}

func period(p string) semantic.Period { return semantic.Period{Preset: p} }

// StandardReports are the contact center reports every tenant gets.
var StandardReports = []Standard{
	{Key: "queue_performance", Title: "Queue performance", Category: "Queues", Chart: "table",
		Description: "Offered, answered, abandoned, service level, speed of answer and handle time per queue.",
		Spec: semantic.Spec{Metrics: []string{"offered", "answered", "abandoned", "short_abandoned", "overflowed", "service_level_pct",
			"abandon_rate_pct", "asa_seconds", "avg_abandon_wait_seconds", "max_wait_seconds", "aht_seconds"},
			Dimensions: []string{"queue"}, Period: period("yesterday")}},
	{Key: "queue_intervals", Title: "Queue activity by interval", Category: "Queues", Chart: "line",
		Description: "Traffic and service level per 15-minute interval, hour or day, for staffing and intraday review.",
		Grains:      []string{"interval_15m", "hour", "day"},
		Spec: semantic.Spec{Metrics: []string{"offered", "answered", "abandoned", "service_level_pct", "asa_seconds", "aht_seconds"},
			Dimensions: []string{"interval_15m"}, Period: period("yesterday")}},
	{Key: "service_level_trend", Title: "Service level trend", Category: "Queues", Chart: "line",
		Description: "Service level, answered and abandoned contacts per day, week or month.",
		Grains:      []string{"day", "week", "month"},
		Spec: semantic.Spec{Metrics: []string{"service_level_pct", "offered", "answered", "abandoned", "answered_within_sla"},
			Dimensions: []string{"day"}, Period: period("last_30_days")}},
	{Key: "abandonment", Title: "Abandonment by wait time", Category: "Queues", Chart: "bar",
		Description: "How long callers waited before they were answered or hung up.",
		Spec: semantic.Spec{Metrics: []string{"offered", "answered", "abandoned", "short_abandoned"},
			Dimensions: []string{"wait_band"}, Period: period("last_7_days")}},
	{Key: "arrival_pattern", Title: "Arrival pattern by hour of day", Category: "Queues", Chart: "bar",
		Description: "Average traffic shape across the day, for shift planning.",
		Spec: semantic.Spec{Metrics: []string{"offered", "answered", "abandoned", "service_level_pct"},
			Dimensions: []string{"hour_of_day"}, Period: period("last_30_days")}},
	{Key: "agent_performance", Title: "Agent performance", Category: "Agents", Chart: "table",
		Description: "Handled contacts, handle time, missed offers, time in each state and occupancy per agent.",
		Spec: semantic.Spec{Metrics: []string{"handled", "avg_talk_seconds", "avg_acw_seconds", "aht_seconds", "offers", "offers_missed",
			"offer_answer_rate_pct", "logged_in_seconds", "available_seconds", "away_seconds", "occupancy_pct"},
			Dimensions: []string{"agent"}, Period: period("yesterday")}},
	{Key: "agent_away_reasons", Title: "Agent away time by reason", Category: "Agents", Chart: "table",
		Description: "Breaks, meetings, missed offers and other not-ready time per agent.",
		Spec: semantic.Spec{Metrics: []string{"away_seconds"}, Dimensions: []string{"agent", "away_reason"},
			Filters: []semantic.Filter{{Dimension: "agent_state", Values: []string{"away"}}}, Period: period("last_7_days")}},
	{Key: "calls_summary", Title: "Calls by direction", Category: "Calls", Chart: "table",
		Description: "All calls the phone system handled, by day and direction.",
		Grains:      []string{"day", "week", "month"},
		Spec: semantic.Spec{Metrics: []string{"calls", "calls_answered", "calls_menu_only", "calls_unanswered", "avg_call_duration_seconds", "total_call_minutes"},
			Dimensions: []string{"day", "direction"}, Period: period("last_7_days")}},
	{Key: "ai_containment", Title: "AI agent containment", Category: "AI", Chart: "table",
		Description: "Sessions each AI agent finished on its own, handed to a person, or lost.",
		Spec: semantic.Spec{Metrics: []string{"ai_sessions", "ai_contained", "ai_handoffs", "ai_abandoned", "ai_errors",
			"containment_rate_pct", "ai_avg_duration_seconds", "ai_avg_turns"},
			Dimensions: []string{"ai_agent"}, Period: period("last_7_days")}},
	{Key: "ai_handoff_reasons", Title: "AI handoff reasons", Category: "AI", Chart: "bar",
		Description: "Why AI agents handed callers to a person.",
		Spec: semantic.Spec{Metrics: []string{"ai_handoffs"}, Dimensions: []string{"handoff_reason"},
			Filters: []semantic.Filter{{Dimension: "ai_outcome", Values: []string{"handoff"}}}, Period: period("last_7_days")}},
	{Key: "quality_by_agent", Title: "Quality scores by agent", Category: "Quality", Chart: "table",
		Description: "Evaluations, average score, pass rate and auto-fails per agent.",
		Spec: semantic.Spec{Metrics: []string{"evaluations", "avg_quality_score_pct", "quality_pass_rate_pct", "quality_auto_fails",
			"negative_sentiment_pct"}, Dimensions: []string{"agent"}, Period: period("last_30_days")}},
	{Key: "call_detail", Title: "Call detail", Category: "Calls", List: true, Chart: "table",
		Description: "Every call with caller, destination, direction, who answered, duration and hangup cause."},
	{Key: "contact_detail", Title: "Queue contact detail", Category: "Queues", List: true, Chart: "table",
		Description: "Every queue visit with caller, wait, outcome and agent. Use it to drill into any queue figure."},
}

func init() {
	for i := range StandardReports {
		s := &StandardReports[i]
		if s.List {
			s.Filters = listFilters[s.Key]
			continue
		}
		// Filters: dimensions every source of the report supports.
		p, err := semantic.Default.Validate(s.Spec, semantic.Options{})
		if err != nil {
			panic(fmt.Sprintf("standard report %s: %v", s.Key, err))
		}
		for _, d := range semantic.Default.DimOrder {
			def := semantic.Default.Dimensions[d]
			if def.Kind != semantic.DimAttribute {
				continue
			}
			ok := true
			for _, src := range p.Sources {
				if !contains(semantic.Default.SourceDims(src), d) {
					ok = false
				}
			}
			if ok {
				s.Filters = append(s.Filters, d)
			}
		}
	}
}

// StandardByKey finds a standard report.
func StandardByKey(key string) (Standard, bool) {
	for _, s := range StandardReports {
		if s.Key == key {
			return s, true
		}
	}
	return Standard{}, false
}

// Params adjust a standard report.
type Params struct {
	Period   semantic.Period
	TimeZone string
	Grain    string
	Compare  string
	Filters  map[string][]string
	Limit    int
	Sort     []semantic.Sort
}

// SpecFor builds the spec of a standard report with the caller's adjustments.
func (s Standard) SpecFor(p Params) (semantic.Spec, error) {
	spec := s.Spec
	spec.Dimensions = append([]string(nil), s.Spec.Dimensions...)
	spec.Filters = append([]semantic.Filter(nil), s.Spec.Filters...)
	if p.Period.Preset != "" || p.Period.From != "" || p.Period.To != "" {
		spec.Period = p.Period
	}
	if p.TimeZone != "" {
		spec.TimeZone = p.TimeZone
	}
	if p.Grain != "" {
		if !contains(s.Grains, p.Grain) {
			return spec, fmt.Errorf("grain must be one of %v", s.Grains)
		}
		for i, d := range spec.Dimensions {
			if contains(semantic.TimeGrains, d) {
				spec.Dimensions[i] = p.Grain
			}
		}
	}
	spec.Compare = p.Compare
	keys := make([]string, 0, len(p.Filters))
	for k := range p.Filters {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		spec.Filters = append(spec.Filters, semantic.Filter{Dimension: k, Values: p.Filters[k]})
	}
	if p.Limit > 0 {
		spec.Limit = p.Limit
	}
	if len(p.Sort) > 0 {
		spec.Sort = p.Sort
	}
	return spec, nil
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}
