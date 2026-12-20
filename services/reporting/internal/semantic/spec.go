package semantic

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// Spec is a report query. It is what the report builder saves, what standard
// reports and dashboard widgets are made of, and the only thing an AI model
// may produce when answering a question.
type Spec struct {
	Metrics    []string `json:"metrics"`
	Dimensions []string `json:"dimensions,omitempty"`
	Filters    []Filter `json:"filters,omitempty"`
	Period     Period   `json:"period"`
	// Compare "previous_period" adds each metric for the period of the same
	// length just before, plus the change. Not allowed with a time dimension.
	Compare  string `json:"compare,omitempty"`
	Sort     []Sort `json:"sort,omitempty"`
	Limit    int    `json:"limit,omitempty"`
	TimeZone string `json:"time_zone,omitempty"`
}

// Filter keeps rows whose dimension value is (or is not) one of Values.
type Filter struct {
	Dimension string   `json:"dimension"`
	Op        string   `json:"op,omitempty"` // "in" (default) or "not_in"
	Values    []string `json:"values"`
}

// Period is a preset or an explicit range. From/To are local dates
// (YYYY-MM-DD, both inclusive) or RFC 3339 instants (To exclusive).
type Period struct {
	Preset string `json:"preset,omitempty"`
	From   string `json:"from,omitempty"`
	To     string `json:"to,omitempty"`
}

// Sort orders rows by a metric or dimension of the query.
type Sort struct {
	Field string `json:"field"`
	Desc  bool   `json:"desc,omitempty"`
}

// Limits.
const (
	MaxMetrics    = 12
	MaxDimensions = 3
	MaxFilters    = 10
	MaxValues     = 100
	MaxLimit      = 1000
	DefaultLimit  = 200
	MaxExportRows = 100000
	MaxRangeDays  = 400
)

// Presets lists the period presets with their meaning.
var Presets = map[string]string{
	"today":          "Today so far",
	"yesterday":      "Yesterday",
	"this_week":      "This week so far",
	"last_week":      "The previous full week",
	"this_month":     "This month so far",
	"last_month":     "The previous full month",
	"last_7_days":    "The 7 full days before today",
	"last_30_days":   "The 30 full days before today",
	"last_90_days":   "The 90 full days before today",
	"last_6_months":  "This month so far and the 5 full months before it",
	"last_12_months": "This month so far and the 11 full months before it",
	"this_year":      "This year so far",
	"last_year":      "The previous full year",
}

// PresetOrder is Presets' keys in a sensible display order.
var PresetOrder = []string{"today", "yesterday", "this_week", "last_week", "this_month", "last_month",
	"last_7_days", "last_30_days", "last_90_days", "last_6_months", "last_12_months", "this_year", "last_year"}

// Range is a resolved period: [From, To) in UTC, plus the zone it was resolved in.
type Range struct {
	From     time.Time `json:"from"`
	To       time.Time `json:"to"`
	TimeZone string    `json:"time_zone"`
	Label    string    `json:"label"`
}

// Days returns the range length in days.
func (r Range) Days() float64 { return r.To.Sub(r.From).Hours() / 24 }

// Previous returns the comparable range before r: the same calendar unit for
// presets (yesterday for today, the month before for last_month, ...), the
// same number of local days for whole-day ranges, else the same duration.
func (r Range) Previous(preset string, loc *time.Location) Range {
	f, t := r.From.In(loc), r.To.In(loc)
	shift := func(y, m, d int) Range {
		return Range{From: f.AddDate(y, m, d).UTC(), To: t.AddDate(y, m, d).UTC(), TimeZone: r.TimeZone, Label: "previous period"}
	}
	switch preset {
	case "today", "yesterday":
		return shift(0, 0, -1)
	case "this_week", "last_week":
		return shift(0, 0, -7)
	case "this_month", "last_month":
		return shift(0, -1, 0)
	case "this_year", "last_year":
		return shift(-1, 0, 0)
	case "last_7_days":
		return shift(0, 0, -7)
	case "last_30_days":
		return shift(0, 0, -30)
	case "last_90_days":
		return shift(0, 0, -90)
	case "last_6_months":
		return shift(0, -6, 0)
	case "last_12_months":
		return shift(-1, 0, 0)
	}
	if isMidnight(f) && isMidnight(t) {
		days := 0
		for d := f; d.Before(t); d = d.AddDate(0, 0, 1) {
			days++
		}
		return shift(0, 0, -days)
	}
	d := r.To.Sub(r.From)
	return Range{From: r.From.Add(-d), To: r.From, TimeZone: r.TimeZone, Label: "previous period"}
}

func isMidnight(t time.Time) bool {
	return t.Hour() == 0 && t.Minute() == 0 && t.Second() == 0 && t.Nanosecond() == 0
}

// ValidationError lists every problem with a spec, by field.
type ValidationError struct {
	Problems []FieldError `json:"errors"`
}

// FieldError is one problem.
type FieldError struct {
	Field   string `json:"field"`
	Message string `json:"message"`
}

func (e *ValidationError) Error() string {
	parts := make([]string, len(e.Problems))
	for i, p := range e.Problems {
		parts[i] = p.Field + ": " + p.Message
	}
	return "invalid report query: " + strings.Join(parts, "; ")
}

func (e *ValidationError) add(field, format string, args ...any) {
	e.Problems = append(e.Problems, FieldError{Field: field, Message: fmt.Sprintf(format, args...)})
}

// ParseSpec decodes JSON strictly: unknown fields and trailing data are errors.
func ParseSpec(b []byte) (Spec, error) {
	var s Spec
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&s); err != nil {
		return s, &ValidationError{Problems: []FieldError{{Field: "query", Message: err.Error()}}}
	}
	if dec.More() {
		return s, &ValidationError{Problems: []FieldError{{Field: "query", Message: "trailing data after the query"}}}
	}
	return s, nil
}

// Options are tenant settings that affect a query.
type Options struct {
	TimeZone  string // tenant default
	WeekStart int    // 0 = Sunday ... 6 = Saturday
	Now       time.Time
	// Export raises the row limit to MaxExportRows.
	Export bool
	// Scope limits the rows to a supervisor's queues (nil: the whole company).
	Scope *Scope
}

// Scope is what a supervisor limited to their own queues may see (migration 115): calls and contacts through
// these queues, or handled by these agent extensions.
type Scope struct {
	Queues     []string
	Extensions []string
	Agents     []string // acd agent ids of those extensions
}

// Plan is a validated query, ready to compile.
type Plan struct {
	Spec      Spec
	Sources   []string // in metric order
	TimeDim   string   // "" or one of TimeGrains
	Range     Range
	Previous  *Range
	Loc       *time.Location
	WeekStart int
	Limit     int
	Now       time.Time
	Scope     *Scope
}

// Validate checks s against the catalog and resolves its period.
func (c *Catalog) Validate(s Spec, o Options) (*Plan, error) {
	ve := &ValidationError{}
	p := &Plan{Spec: s, WeekStart: o.WeekStart, Now: o.Now, Scope: o.Scope}
	if p.Now.IsZero() {
		p.Now = time.Now()
	}

	// Metrics and their sources.
	if len(s.Metrics) == 0 {
		ve.add("metrics", "name at least one metric")
	}
	if len(s.Metrics) > MaxMetrics {
		ve.add("metrics", "at most %d metrics", MaxMetrics)
	}
	seen := map[string]bool{}
	for i, m := range s.Metrics {
		def, ok := c.Metrics[m]
		if !ok {
			ve.add(fmt.Sprintf("metrics[%d]", i), "unknown metric %q", m)
			continue
		}
		if seen[m] {
			ve.add(fmt.Sprintf("metrics[%d]", i), "metric %q is listed twice", m)
			continue
		}
		seen[m] = true
		if o.Scope != nil && c.Sources[def.Source].Scope == nil {
			ve.add(fmt.Sprintf("metrics[%d]", i), "%s is not available to supervisors limited to their own queues", def.Label)
			continue
		}
		if !contains(p.Sources, def.Source) {
			p.Sources = append(p.Sources, def.Source)
		}
	}

	// Dimensions: every source in the query must support each one.
	if len(s.Dimensions) > MaxDimensions {
		ve.add("dimensions", "at most %d dimensions", MaxDimensions)
	}
	for i, d := range s.Dimensions {
		def, ok := c.Dimensions[d]
		f := fmt.Sprintf("dimensions[%d]", i)
		if !ok {
			ve.add(f, "unknown dimension %q", d)
			continue
		}
		if seen["dim:"+d] {
			ve.add(f, "dimension %q is listed twice", d)
			continue
		}
		seen["dim:"+d] = true
		if def.Kind == DimTime {
			if p.TimeDim != "" {
				ve.add(f, "only one time dimension per query (%s and %s)", p.TimeDim, d)
				continue
			}
			p.TimeDim = d
		}
		for _, src := range p.Sources {
			if !c.supports(src, d) {
				ve.add(f, "dimension %q is not available for %s metrics", d, c.Sources[src].Label)
			}
		}
	}

	// Filters.
	if len(s.Filters) > MaxFilters {
		ve.add("filters", "at most %d filters", MaxFilters)
	}
	for i, fl := range s.Filters {
		f := fmt.Sprintf("filters[%d]", i)
		def, ok := c.Dimensions[fl.Dimension]
		if !ok {
			ve.add(f, "unknown dimension %q", fl.Dimension)
			continue
		}
		if def.Kind != DimAttribute {
			ve.add(f, "filter on %q is not supported; use the period instead", fl.Dimension)
			continue
		}
		if fl.Op != "" && fl.Op != "in" && fl.Op != "not_in" {
			ve.add(f, "op must be \"in\" or \"not_in\"")
		}
		if len(fl.Values) == 0 || len(fl.Values) > MaxValues {
			ve.add(f, "give between 1 and %d values", MaxValues)
		}
		for _, v := range fl.Values {
			if len(v) > 200 {
				ve.add(f, "values must be at most 200 characters")
				break
			}
		}
		for _, src := range p.Sources {
			if !c.supports(src, fl.Dimension) {
				ve.add(f, "filter %q is not available for %s metrics", fl.Dimension, c.Sources[src].Label)
			}
		}
	}

	// Compare.
	switch s.Compare {
	case "":
	case "previous_period":
		if p.TimeDim != "" {
			ve.add("compare", "compare is not available with a time dimension (%s); the chart already shows the trend", p.TimeDim)
		}
	default:
		ve.add("compare", "must be empty or \"previous_period\"")
	}

	// Time zone and period.
	tz := s.TimeZone
	if tz == "" {
		tz = o.TimeZone
	}
	if tz == "" {
		tz = "UTC"
	}
	loc, err := time.LoadLocation(tz)
	if err != nil || tz == "Local" {
		ve.add("time_zone", "unknown time zone %q (use an IANA name such as Asia/Dubai)", tz)
		loc = time.UTC
	}
	p.Loc = loc
	rng, err := ResolvePeriod(s.Period, p.Now, loc, o.WeekStart)
	if err != nil {
		ve.add("period", "%s", err.Error())
	} else {
		rng.TimeZone = tz
		p.Range = rng
		if rng.Days() > MaxRangeDays {
			ve.add("period", "at most %d days", MaxRangeDays)
		}
		switch p.TimeDim {
		case "interval_15m":
			if rng.Days() > 31 {
				ve.add("period", "15-minute intervals are limited to 31 days; use hour or day")
			}
		case "hour":
			if rng.Days() > 92 {
				ve.add("period", "hourly rows are limited to 92 days; use day")
			}
		}
		if s.Compare == "previous_period" {
			prev := rng.Previous(s.Period.Preset, loc)
			p.Previous = &prev
		}
	}

	// Sort and limit.
	for i, so := range s.Sort {
		if !contains(s.Metrics, so.Field) && !contains(s.Dimensions, so.Field) {
			ve.add(fmt.Sprintf("sort[%d]", i), "sort by one of the query's metrics or dimensions, not %q", so.Field)
		}
	}
	if len(s.Sort) > 3 {
		ve.add("sort", "at most 3 sort fields")
	}
	max := MaxLimit
	if o.Export {
		max = MaxExportRows
	}
	switch {
	case s.Limit < 0 || s.Limit > max:
		ve.add("limit", "between 1 and %d", max)
	case s.Limit == 0:
		p.Limit = DefaultLimit
		if o.Export {
			p.Limit = MaxExportRows
		}
	default:
		p.Limit = s.Limit
	}

	if len(ve.Problems) > 0 {
		return nil, ve
	}
	return p, nil
}

func (c *Catalog) supports(src, dim string) bool {
	d := c.Dimensions[dim]
	if d == nil {
		return false
	}
	if d.Kind != DimAttribute {
		return true
	}
	_, ok := c.Sources[src].Dims[dim]
	return ok
}

// ResolvePeriod turns a period into a UTC range using the tenant's zone.
func ResolvePeriod(p Period, now time.Time, loc *time.Location, weekStart int) (Range, error) {
	if p.Preset != "" && (p.From != "" || p.To != "") {
		return Range{}, fmt.Errorf("give a preset or from/to, not both")
	}
	n := now.In(loc)
	day := time.Date(n.Year(), n.Month(), n.Day(), 0, 0, 0, 0, loc)
	r := func(f, t time.Time, label string) (Range, error) {
		return Range{From: f.UTC(), To: t.UTC(), Label: label}, nil
	}
	weekStartOf := func(d time.Time) time.Time {
		back := (int(d.Weekday()) - weekStart + 7) % 7
		return d.AddDate(0, 0, -back)
	}
	switch p.Preset {
	case "":
	case "today":
		return r(day, n, "today")
	case "yesterday":
		return r(day.AddDate(0, 0, -1), day, "yesterday")
	case "this_week":
		return r(weekStartOf(day), n, "this week")
	case "last_week":
		ws := weekStartOf(day)
		return r(ws.AddDate(0, 0, -7), ws, "last week")
	case "this_month":
		return r(time.Date(n.Year(), n.Month(), 1, 0, 0, 0, 0, loc), n, "this month")
	case "last_month":
		m := time.Date(n.Year(), n.Month(), 1, 0, 0, 0, 0, loc)
		return r(m.AddDate(0, -1, 0), m, "last month")
	case "last_7_days":
		return r(day.AddDate(0, 0, -7), day, "last 7 days")
	case "last_30_days":
		return r(day.AddDate(0, 0, -30), day, "last 30 days")
	case "last_90_days":
		return r(day.AddDate(0, 0, -90), day, "last 90 days")
	case "last_6_months":
		m := time.Date(n.Year(), n.Month(), 1, 0, 0, 0, 0, loc)
		return r(m.AddDate(0, -5, 0), n, "last 6 months")
	case "last_12_months":
		m := time.Date(n.Year(), n.Month(), 1, 0, 0, 0, 0, loc)
		return r(m.AddDate(0, -11, 0), n, "last 12 months")
	case "this_year":
		return r(time.Date(n.Year(), 1, 1, 0, 0, 0, 0, loc), n, "this year")
	case "last_year":
		y := time.Date(n.Year(), 1, 1, 0, 0, 0, 0, loc)
		return r(y.AddDate(-1, 0, 0), y, "last year")
	default:
		return Range{}, fmt.Errorf("unknown preset %q", p.Preset)
	}
	if p.From == "" || p.To == "" {
		return Range{}, fmt.Errorf("give a preset, or both from and to")
	}
	from, fromDate, err := parseBound(p.From, loc)
	if err != nil {
		return Range{}, fmt.Errorf("from: %v", err)
	}
	to, toDate, err := parseBound(p.To, loc)
	if err != nil {
		return Range{}, fmt.Errorf("to: %v", err)
	}
	if toDate {
		to = to.AddDate(0, 0, 1) // dates are inclusive
	}
	if !to.After(from) {
		return Range{}, fmt.Errorf("to must be after from")
	}
	label := p.From + " to " + p.To
	if fromDate && toDate && p.From == p.To {
		label = p.From
	}
	return r(from, to, label)
}

func parseBound(s string, loc *time.Location) (time.Time, bool, error) {
	if t, err := time.ParseInLocation("2006-01-02", s, loc); err == nil {
		return t, true, nil
	}
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		return time.Time{}, false, fmt.Errorf("use YYYY-MM-DD or an RFC 3339 time")
	}
	return t, false, nil
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}
