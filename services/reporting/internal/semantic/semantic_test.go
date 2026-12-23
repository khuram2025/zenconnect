package semantic_test

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
)

var dubai, _ = time.LoadLocation("Asia/Dubai")

func TestResolvePeriod(t *testing.T) {
	now := time.Date(2026, 12, 2, 10, 0, 0, 0, dubai) // a Wednesday
	for _, c := range []struct {
		p        semantic.Period
		ws       int
		from, to string
	}{
		{semantic.Period{Preset: "today"}, 1, "2026-12-02T00:00", "2026-12-03T00:00"},
		{semantic.Period{Preset: "yesterday"}, 1, "2026-12-01T00:00", "2026-12-02T00:00"},
		{semantic.Period{Preset: "last_week"}, 1, "2026-11-23T00:00", "2026-11-30T00:00"},
		{semantic.Period{Preset: "last_week"}, 0, "2026-11-22T00:00", "2026-11-29T00:00"},
		{semantic.Period{Preset: "last_month"}, 1, "2026-11-01T00:00", "2026-12-01T00:00"},
		{semantic.Period{Preset: "last_7_days"}, 1, "2026-11-25T00:00", "2026-12-02T00:00"},
		{semantic.Period{From: "2026-11-01", To: "2026-11-01"}, 1, "2026-11-01T00:00", "2026-11-02T00:00"},
		{semantic.Period{Preset: "last_6_months"}, 1, "2026-07-01T00:00", "2026-12-02T10:00"},
		{semantic.Period{Preset: "last_12_months"}, 1, "2026-01-01T00:00", "2026-12-02T10:00"},
	} {
		r, err := semantic.ResolvePeriod(c.p, now, dubai, c.ws)
		if err != nil {
			t.Fatalf("%+v: %v", c.p, err)
		}
		if f, to := r.From.In(dubai).Format("2006-01-02T15:04"), r.To.In(dubai).Format("2006-01-02T15:04"); f != c.from || (to != c.to && !strings.HasPrefix(c.p.Preset, "today")) {
			t.Errorf("%+v ws=%d: %s - %s, want %s - %s", c.p, c.ws, f, to, c.from, c.to)
		}
	}
	r, _ := semantic.ResolvePeriod(semantic.Period{Preset: "last_6_months"}, now, dubai, 1)
	if prev := r.Previous("last_6_months", dubai); prev.From.In(dubai).Format("2006-01-02") != "2026-01-01" || prev.To.In(dubai).Format("2006-01-02T15:04") != "2026-06-02T10:00" {
		t.Errorf("last_6_months previous = %s - %s", prev.From.In(dubai), prev.To.In(dubai))
	}
	for _, p := range []semantic.Period{{Preset: "someday"}, {Preset: "today", From: "2026-01-01"}, {From: "2026-02-01", To: "2026-01-01"}, {From: "yesterday"}} {
		if _, err := semantic.ResolvePeriod(p, now, dubai, 1); err == nil {
			t.Errorf("%+v accepted", p)
		}
	}
}

func problems(err error) string {
	var ve *semantic.ValidationError
	if !errors.As(err, &ve) {
		return ""
	}
	return ve.Error()
}

func TestValidateRefusesWhatTheCatalogDoesNotHave(t *testing.T) {
	c := semantic.Default
	o := semantic.Options{TimeZone: "UTC", WeekStart: 1, Now: time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)}
	week := semantic.Period{Preset: "last_week"}
	for name, s := range map[string]semantic.Spec{
		"no metrics":          {Period: week},
		"unknown metric":      {Metrics: []string{"revenue"}, Period: week},
		"sql in metric":       {Metrics: []string{"offered) FROM web_users --"}, Period: week},
		"unknown dimension":   {Metrics: []string{"offered"}, Dimensions: []string{"caller_number"}, Period: week},
		"mixed sources":       {Metrics: []string{"offered", "ai_sessions"}, Dimensions: []string{"agent_state"}, Period: week},
		"two time dims":       {Metrics: []string{"offered"}, Dimensions: []string{"day", "hour"}, Period: week},
		"compare with time":   {Metrics: []string{"offered"}, Dimensions: []string{"day"}, Compare: "previous_period", Period: week},
		"15m over 31 days":    {Metrics: []string{"offered"}, Dimensions: []string{"interval_15m"}, Period: semantic.Period{Preset: "last_90_days"}},
		"filter on time":      {Metrics: []string{"offered"}, Filters: []semantic.Filter{{Dimension: "day", Values: []string{"x"}}}, Period: week},
		"bad filter op":       {Metrics: []string{"offered"}, Filters: []semantic.Filter{{Dimension: "queue", Op: "like", Values: []string{"%"}}}, Period: week},
		"sort by unknown":     {Metrics: []string{"offered"}, Sort: []semantic.Sort{{Field: "1"}}, Period: week},
		"bad time zone":       {Metrics: []string{"offered"}, Period: week, TimeZone: "Mars/Base"},
		"too many metrics":    {Metrics: []string{"offered", "answered", "abandoned", "short_abandoned", "overflowed", "answered_within_sla", "service_level_pct", "abandon_rate_pct", "answer_rate_pct", "asa_seconds", "max_wait_seconds", "handled", "aht_seconds"}, Period: week},
		"range over 400 days": {Metrics: []string{"offered"}, Period: semantic.Period{From: "2024-01-01", To: "2026-01-01"}},
	} {
		if _, err := c.Validate(s, o); problems(err) == "" {
			t.Errorf("%s: accepted (%v)", name, err)
		}
	}
	if _, err := c.Validate(semantic.Spec{Metrics: []string{"offered", "service_level_pct"}, Dimensions: []string{"queue", "day"},
		Filters: []semantic.Filter{{Dimension: "queue", Values: []string{"sales"}}}, Period: week}, o); err != nil {
		t.Fatalf("valid spec refused: %v", err)
	}
}

// Every metric compiles on its own and with each dimension its source has;
// values only ever travel as parameters.
func TestEveryMetricAndDimensionCompiles(t *testing.T) {
	c := semantic.Default
	o := semantic.Options{TimeZone: "Asia/Dubai", WeekStart: 1, Now: time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)}
	n := 0
	for _, m := range c.MetricOrder {
		dims := append([]string{""}, c.SourceDims(c.Metrics[m].Source)...)
		for _, d := range dims {
			s := semantic.Spec{Metrics: []string{m}, Period: semantic.Period{Preset: "last_7_days"},
				Filters: []semantic.Filter{}}
			if d != "" {
				s.Dimensions = []string{d}
			}
			p, err := c.Validate(s, o)
			if err != nil {
				t.Fatalf("%s by %s: %v", m, d, err)
			}
			q := c.Compile(p, p.Range)
			if q.SQL == "" || strings.Contains(q.SQL, "Asia/Dubai") {
				t.Fatalf("%s by %s: values must be parameters:\n%s", m, d, q.SQL)
			}
			n++
		}
	}
	t.Logf("%d metric/dimension pairs compile", n)
	// Filter values stay parameters.
	p, err := c.Validate(semantic.Spec{Metrics: []string{"offered"}, Period: semantic.Period{Preset: "today"},
		Filters: []semantic.Filter{{Dimension: "queue", Values: []string{"x'); DROP TABLE cdrs; --"}}}}, o)
	if err != nil {
		t.Fatal(err)
	}
	q := c.Compile(p, p.Range)
	if strings.Contains(q.SQL, "DROP") {
		t.Fatal("filter value inlined into SQL")
	}
}

func TestToolSchemaListsTheCatalog(t *testing.T) {
	s := semantic.Default.ToolSchema()
	props := s["properties"].(map[string]any)
	enum := props["metrics"].(map[string]any)["items"].(map[string]any)["enum"].([]any)
	want := 0
	for _, m := range semantic.Default.MetricOrder {
		if !semantic.Default.Metrics[m].NotForAI {
			want++
		}
	}
	if len(enum) != want {
		t.Fatalf("schema lists %d metrics, catalog has %d for the AI planner", len(enum), want)
	}
	if s["additionalProperties"] != false {
		t.Fatal("schema must refuse unknown fields")
	}
}

// An empty period gives [] (not null) for rows, labels and values.
func TestEmptyResultEncodesEmptyLists(t *testing.T) {
	o := semantic.Options{TimeZone: "UTC", WeekStart: 1, Now: time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)}
	for _, dims := range [][]string{{"queue"}, {"agent", "hour"}, nil} {
		p, err := semantic.Default.Validate(semantic.Spec{Metrics: []string{"offered"}, Dimensions: dims, Period: semantic.Period{Preset: "today"}}, o)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := json.Marshal(semantic.Default.Shape(p, nil, nil))
		for _, bad := range []string{`"rows":null`, `"labels":null`, `"values":null`, `"series":null`, `"columns":null`} {
			if strings.Contains(string(b), bad) {
				t.Errorf("%v: %s in %s", dims, bad, b)
			}
		}
	}
}
