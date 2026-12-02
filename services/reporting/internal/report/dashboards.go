package report

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
)

// Widget is one tile of a dashboard: a spec and how to draw it. The
// dashboard's period replaces the widget's own unless the widget pins one.
type Widget struct {
	Key   string        `json:"key"`
	Title string        `json:"title"`
	Viz   string        `json:"viz"` // kpi, line, bar, table
	Spec  semantic.Spec `json:"query"`
	// Width in a 12-column grid.
	Width int `json:"width"`
	// PinPeriod keeps the widget's own period (e.g. a 30-day trend on a "today" board).
	PinPeriod bool `json:"pin_period,omitempty"`
}

// Dashboard is a set of widgets.
type Dashboard struct {
	Key         string   `json:"key"`
	ID          string   `json:"id,omitempty"` // custom dashboards
	Title       string   `json:"title"`
	Description string   `json:"description"`
	Builtin     bool     `json:"builtin"`
	Widgets     []Widget `json:"widgets"`
}

var trend30 = semantic.Period{Preset: "last_30_days"}

// Dashboards are the prebuilt dashboards.
var Dashboards = []Dashboard{
	{Key: "contact_center", Title: "Contact center overview", Builtin: true,
		Description: "Service level, traffic and handle time across all queues.",
		Widgets: []Widget{
			{Key: "kpis", Title: "Key figures", Viz: "kpi", Width: 12, Spec: semantic.Spec{
				Metrics: []string{"offered", "service_level_pct", "abandon_rate_pct", "asa_seconds", "aht_seconds"}, Compare: "previous_period"}},
			{Key: "sl_trend", Title: "Service level, last 30 days", Viz: "line", Width: 8, PinPeriod: true, Spec: semantic.Spec{
				Metrics: []string{"service_level_pct"}, Dimensions: []string{"day"}, Period: trend30}},
			{Key: "by_queue", Title: "Contacts by queue", Viz: "bar", Width: 4, Spec: semantic.Spec{
				Metrics: []string{"offered", "answered", "abandoned"}, Dimensions: []string{"queue"}}},
			{Key: "by_hour", Title: "Traffic by hour of day", Viz: "bar", Width: 6, Spec: semantic.Spec{
				Metrics: []string{"offered", "abandoned"}, Dimensions: []string{"hour_of_day"}}},
			{Key: "queues", Title: "Queues", Viz: "table", Width: 6, Spec: semantic.Spec{
				Metrics: []string{"offered", "service_level_pct", "asa_seconds", "abandon_rate_pct"}, Dimensions: []string{"queue"}}},
		}},
	{Key: "agents", Title: "Agent overview", Builtin: true,
		Description: "Occupancy, handle time and missed offers per agent.",
		Widgets: []Widget{
			{Key: "kpis", Title: "Key figures", Viz: "kpi", Width: 12, Spec: semantic.Spec{
				Metrics: []string{"handled", "aht_seconds", "occupancy_pct", "offers_missed"}, Compare: "previous_period"}},
			{Key: "agents", Title: "Agents", Viz: "table", Width: 12, Spec: semantic.Spec{
				Metrics:    []string{"handled", "aht_seconds", "offers_missed", "logged_in_seconds", "away_seconds", "occupancy_pct"},
				Dimensions: []string{"agent"}}},
			{Key: "occupancy_trend", Title: "Occupancy, last 30 days", Viz: "line", Width: 12, PinPeriod: true, Spec: semantic.Spec{
				Metrics: []string{"occupancy_pct"}, Dimensions: []string{"day"}, Period: trend30}},
		}},
	{Key: "ai_agents", Title: "AI agents", Builtin: true,
		Description: "How much the AI voice agents resolve on their own, and why they hand over.",
		Widgets: []Widget{
			{Key: "kpis", Title: "Key figures", Viz: "kpi", Width: 12, Spec: semantic.Spec{
				Metrics: []string{"ai_sessions", "containment_rate_pct", "handoff_rate_pct", "ai_avg_duration_seconds"}, Compare: "previous_period"}},
			{Key: "containment_trend", Title: "Containment, last 30 days", Viz: "line", Width: 8, PinPeriod: true, Spec: semantic.Spec{
				Metrics: []string{"containment_rate_pct"}, Dimensions: []string{"day"}, Period: trend30}},
			{Key: "handoff_reasons", Title: "Handoff reasons", Viz: "bar", Width: 4, Spec: semantic.Spec{
				Metrics: []string{"ai_handoffs"}, Dimensions: []string{"handoff_reason"},
				Filters: []semantic.Filter{{Dimension: "ai_outcome", Values: []string{"handoff"}}}}},
			{Key: "by_agent", Title: "By AI agent", Viz: "table", Width: 12, Spec: semantic.Spec{
				Metrics: []string{"ai_sessions", "containment_rate_pct", "ai_handoffs", "ai_abandoned"}, Dimensions: []string{"ai_agent"}}},
		}},
	{Key: "quality", Title: "Quality", Builtin: true,
		Description: "Evaluation scores, pass rate and customer sentiment.",
		Widgets: []Widget{
			{Key: "kpis", Title: "Key figures", Viz: "kpi", Width: 12, Spec: semantic.Spec{
				Metrics: []string{"evaluations", "avg_quality_score_pct", "quality_pass_rate_pct", "negative_sentiment_pct"}, Compare: "previous_period"}},
			{Key: "score_trend", Title: "Average score by week", Viz: "line", Width: 6, PinPeriod: true, Spec: semantic.Spec{
				Metrics: []string{"avg_quality_score_pct"}, Dimensions: []string{"week"}, Period: semantic.Period{Preset: "last_90_days"}}},
			{Key: "by_agent", Title: "By agent", Viz: "table", Width: 6, Spec: semantic.Spec{
				Metrics: []string{"evaluations", "avg_quality_score_pct", "quality_pass_rate_pct"}, Dimensions: []string{"agent"}}},
		}},
}

// DashboardByKey finds a prebuilt dashboard.
func DashboardByKey(key string) (Dashboard, bool) {
	for _, d := range Dashboards {
		if d.Key == key {
			return d, true
		}
	}
	return Dashboard{}, false
}

// ValidateWidgets checks a custom dashboard's widgets.
func ValidateWidgets(ws []Widget) error {
	ve := &semantic.ValidationError{}
	if len(ws) == 0 || len(ws) > 24 {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "widgets", Message: "between 1 and 24 widgets"})
	}
	keys := map[string]bool{}
	for i, w := range ws {
		f := fmt.Sprintf("widgets[%d]", i)
		if w.Key == "" || len(w.Key) > 40 || keys[w.Key] {
			ve.Problems = append(ve.Problems, semantic.FieldError{Field: f + ".key", Message: "unique key of 1-40 characters"})
		}
		keys[w.Key] = true
		if w.Viz != "kpi" && w.Viz != "line" && w.Viz != "bar" && w.Viz != "table" {
			ve.Problems = append(ve.Problems, semantic.FieldError{Field: f + ".viz", Message: "kpi, line, bar or table"})
		}
		if w.Width < 0 || w.Width > 12 {
			ve.Problems = append(ve.Problems, semantic.FieldError{Field: f + ".width", Message: "0-12"})
		}
		if len(w.Title) > 120 {
			ve.Problems = append(ve.Problems, semantic.FieldError{Field: f + ".title", Message: "at most 120 characters"})
		}
		spec := w.Spec
		if spec.Period.Preset == "" && spec.Period.From == "" {
			spec.Period = semantic.Period{Preset: "today"}
		}
		if _, err := semantic.Default.Validate(spec, semantic.Options{}); err != nil {
			var v *semantic.ValidationError
			if errors.As(err, &v) {
				for _, p := range v.Problems {
					ve.Problems = append(ve.Problems, semantic.FieldError{Field: f + ".query." + p.Field, Message: p.Message})
				}
			}
		}
	}
	if len(ve.Problems) > 0 {
		return ve
	}
	return nil
}

// WidgetResult is one widget's data, or its error.
type WidgetResult struct {
	Widget
	Result *semantic.Result `json:"result,omitempty"`
	Error  string           `json:"error,omitempty"`
}

// RunDashboard runs every widget with the dashboard period.
func (e *Engine) RunDashboard(ctx context.Context, tenantID string, d Dashboard, per semantic.Period, tz string) []WidgetResult {
	out := make([]WidgetResult, len(d.Widgets))
	for i, w := range d.Widgets {
		spec := w.Spec
		if !w.PinPeriod || (spec.Period.Preset == "" && spec.Period.From == "") {
			spec.Period = per
		}
		if tz != "" {
			spec.TimeZone = tz
		}
		res, err := e.Run(ctx, tenantID, spec, RunOptions{Wait: 30 * time.Second})
		out[i] = WidgetResult{Widget: w, Result: res}
		if err != nil {
			out[i].Error = err.Error()
		}
	}
	return out
}
