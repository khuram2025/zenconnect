package semantic

import (
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Column describes one result column.
type Column struct {
	Key    string `json:"key"`
	Label  string `json:"label"`
	Kind   string `json:"kind"` // "dimension" or "metric"
	Unit   Unit   `json:"unit,omitempty"`
	Entity string `json:"entity,omitempty"`
}

// Series is one line or bar series, ready for a chart component.
type Series struct {
	Key    string     `json:"key"`
	Label  string     `json:"label"`
	Unit   Unit       `json:"unit"`
	Values []*float64 `json:"values"`
}

// Chart is a chart-ready view of a result.
type Chart struct {
	Type   string   `json:"type"` // kpi, line, bar, table
	X      string   `json:"x,omitempty"`
	Labels []string `json:"labels"`
	Series []Series `json:"series"`
}

// Result is what every report endpoint returns.
type Result struct {
	Spec        Spec             `json:"query"`
	Explanation string           `json:"explanation"`
	Period      Range            `json:"period"`
	Previous    *Range           `json:"previous_period,omitempty"`
	Columns     []Column         `json:"columns"`
	Rows        []map[string]any `json:"rows"`
	Totals      map[string]any   `json:"totals"`
	Truncated   bool             `json:"truncated"`
	Chart       *Chart           `json:"chart"`
	GeneratedAt time.Time        `json:"generated_at"`
}

// RawRow is one database row keyed by column name.
type RawRow map[string]any

var weekdays = []string{"Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"}

// Shape turns raw rows into a Result. prev holds the previous-period rows when
// the plan compares periods.
func (c *Catalog) Shape(p *Plan, raw []RawRow, prev []RawRow) *Result {
	r := &Result{Spec: p.Spec, Period: p.Range, Previous: p.Previous, GeneratedAt: p.Now.UTC(), Totals: map[string]any{}}
	r.Explanation = c.Explain(p)
	for _, d := range p.Spec.Dimensions {
		def := c.Dimensions[d]
		r.Columns = append(r.Columns, Column{Key: d, Label: def.Label, Kind: "dimension", Entity: def.Entity})
	}
	for _, m := range p.Spec.Metrics {
		def := c.Metrics[m]
		r.Columns = append(r.Columns, Column{Key: m, Label: def.Label, Kind: "metric", Unit: def.Unit})
	}

	prevByKey := map[string]RawRow{}
	var prevTotals RawRow
	for _, row := range prev {
		if toInt(row["_g"]) != 0 {
			prevTotals = row
			continue
		}
		prevByKey[c.rowKey(p, row)] = row
	}

	for _, row := range raw {
		if toInt(row["_g"]) != 0 {
			for _, m := range p.Spec.Metrics {
				r.Totals[m] = num(row["m_"+m])
			}
			if p.Previous != nil {
				addCompare(p, r.Totals, row, prevTotals)
			}
			continue
		}
		if len(r.Rows) >= p.Limit {
			r.Truncated = true
			continue
		}
		out := map[string]any{}
		for i, d := range p.Spec.Dimensions {
			key := fmt.Sprintf("d_%d", i+1)
			v, _ := row[key].(string)
			def := c.Dimensions[d]
			if def.Entity != "" {
				out[d+"_id"] = nullable(v)
				lbl, _ := row[key+"_label"].(string)
				out[d] = nullable(lbl)
				continue
			}
			out[d] = c.dimLabel(d, v)
		}
		for _, m := range p.Spec.Metrics {
			out[m] = num(row["m_"+m])
		}
		if p.Previous != nil {
			addCompare(p, out, row, prevByKey[c.rowKey(p, row)])
		}
		r.Rows = append(r.Rows, out)
	}
	if len(p.Spec.Dimensions) == 0 {
		// A query without dimensions is one row: the totals.
		row := map[string]any{}
		for k, v := range r.Totals {
			row[k] = v
		}
		r.Rows = []map[string]any{row}
	}
	if len(p.Spec.Dimensions) == 1 && c.Dimensions[p.TimeDim] != nil && p.Spec.Dimensions[0] == p.TimeDim && len(p.Spec.Sort) == 0 && !r.Truncated {
		r.Rows = c.fillTime(p, r.Rows)
	}
	if p.Previous != nil {
		for _, m := range p.Spec.Metrics {
			def := c.Metrics[m]
			r.Columns = append(r.Columns,
				Column{Key: m + "_previous", Label: def.Label + " (previous)", Kind: "metric", Unit: def.Unit},
				Column{Key: m + "_change", Label: def.Label + " change", Kind: "metric", Unit: def.Unit})
		}
	}
	r.Chart = c.chart(p, r)
	nonNilSlices(r)
	return r
}

// nonNilSlices makes empty lists encode as [] rather than null (openapi.yaml).
func nonNilSlices(r *Result) {
	if r.Rows == nil {
		r.Rows = []map[string]any{}
	}
	if r.Columns == nil {
		r.Columns = []Column{}
	}
	if r.Chart == nil {
		return
	}
	if r.Chart.Labels == nil {
		r.Chart.Labels = []string{}
	}
	if r.Chart.Series == nil {
		r.Chart.Series = []Series{}
	}
	for i := range r.Chart.Series {
		if r.Chart.Series[i].Values == nil {
			r.Chart.Series[i].Values = []*float64{}
		}
	}
}

func addCompare(p *Plan, out map[string]any, cur, prev RawRow) {
	for _, m := range p.Spec.Metrics {
		pv := (*float64)(nil)
		if prev != nil {
			pv = num(prev["m_"+m])
		}
		out[m+"_previous"] = pv
		cv := num(cur["m_"+m])
		if cv != nil && pv != nil {
			d := round1(*cv - *pv)
			out[m+"_change"] = &d
		} else {
			out[m+"_change"] = nil
		}
	}
}

func (c *Catalog) rowKey(p *Plan, row RawRow) string {
	parts := make([]string, len(p.Spec.Dimensions))
	for i := range p.Spec.Dimensions {
		v, ok := row[fmt.Sprintf("d_%d", i+1)].(string)
		if !ok {
			v = "\x00null"
		}
		parts[i] = v
	}
	return strings.Join(parts, "\x1f")
}

func (c *Catalog) dimLabel(d, v string) any {
	if v == "" {
		return nil
	}
	switch d {
	case "day_of_week":
		if n, err := strconv.Atoi(v); err == nil && n >= 0 && n < 7 {
			return weekdays[n]
		}
	case "hour_of_day":
		if n, err := strconv.Atoi(v); err == nil {
			return fmt.Sprintf("%02d:00", n)
		}
	}
	return v
}

// fillTime adds empty buckets so a time series has no gaps.
func (c *Catalog) fillTime(p *Plan, rows []map[string]any) []map[string]any {
	labels := TimeLabels(p)
	if labels == nil || len(labels) > 5000 {
		return rows
	}
	have := map[string]map[string]any{}
	for _, r := range rows {
		if s, ok := r[p.TimeDim].(string); ok {
			have[s] = r
		}
	}
	out := make([]map[string]any, 0, len(labels))
	for _, l := range labels {
		if r, ok := have[l]; ok {
			out = append(out, r)
			delete(have, l)
			continue
		}
		r := map[string]any{p.TimeDim: l}
		for _, m := range p.Spec.Metrics {
			if c.Metrics[m].Additive {
				z := 0.0
				r[m] = &z
			} else {
				r[m] = (*float64)(nil)
			}
		}
		out = append(out, r)
	}
	for _, r := range rows { // anything outside the generated labels (should not happen)
		if s, ok := r[p.TimeDim].(string); ok {
			if _, left := have[s]; left {
				out = append(out, r)
			}
		}
	}
	return out
}

// TimeLabels lists every bucket label of the plan's time dimension, formatted
// like the SQL does.
func TimeLabels(p *Plan) []string {
	if p.TimeDim == "" {
		return nil
	}
	pp := &Plan{Spec: Spec{Dimensions: []string{p.TimeDim}}, WeekStart: p.WeekStart}
	_, start := bucketGrain(pp)
	from := p.Range.From.In(p.Loc)
	to := p.Range.To.In(p.Loc)
	t := start(from)
	var out []string
	for i := 0; t.Before(to) && i < 10000; i++ {
		switch p.TimeDim {
		case "interval_15m":
			out = append(out, t.Format("2006-01-02 15:04"))
			t = t.Add(15 * time.Minute)
		case "hour":
			out = append(out, t.Format("2006-01-02 15:00"))
			t = t.Add(time.Hour)
		case "day":
			out = append(out, t.Format("2006-01-02"))
			t = t.AddDate(0, 0, 1)
		case "week":
			out = append(out, t.Format("2006-01-02"))
			t = t.AddDate(0, 0, 7)
		case "month":
			out = append(out, t.Format("2006-01"))
			t = t.AddDate(0, 1, 0)
		}
	}
	return out
}

func (c *Catalog) chart(p *Plan, r *Result) *Chart {
	series := func(rows []map[string]any) []Series {
		var out []Series
		for _, m := range p.Spec.Metrics {
			def := c.Metrics[m]
			s := Series{Key: m, Label: def.Label, Unit: def.Unit}
			for _, row := range rows {
				v, _ := row[m].(*float64)
				s.Values = append(s.Values, v)
			}
			out = append(out, s)
		}
		return out
	}
	label := func(row map[string]any, d string) string {
		if v, ok := row[d].(string); ok {
			return v
		}
		if v, ok := row[d].(*string); ok && v != nil {
			return *v
		}
		return "(none)"
	}
	nd := len(p.Spec.Dimensions)
	switch {
	case nd == 0:
		return &Chart{Type: "kpi", Series: series(r.Rows)}
	case nd == 1:
		d := p.Spec.Dimensions[0]
		ch := &Chart{Type: "bar", X: d, Series: series(r.Rows)}
		if c.Dimensions[d].Kind == DimTime {
			ch.Type = "line"
		}
		for _, row := range r.Rows {
			ch.Labels = append(ch.Labels, label(row, d))
		}
		return ch
	case nd == 2 && p.TimeDim != "" && len(p.Spec.Metrics) == 1:
		// One line per value of the other dimension (top 10 by total).
		other := p.Spec.Dimensions[0]
		if other == p.TimeDim {
			other = p.Spec.Dimensions[1]
		}
		m := p.Spec.Metrics[0]
		labels := TimeLabels(p)
		idx := map[string]int{}
		for i, l := range labels {
			idx[l] = i
		}
		byOther := map[string][]*float64{}
		sum := map[string]float64{}
		for _, row := range r.Rows {
			o := label(row, other)
			t := label(row, p.TimeDim)
			if _, ok := byOther[o]; !ok {
				vals := make([]*float64, len(labels))
				if c.Metrics[m].Additive {
					for i := range vals {
						z := 0.0
						vals[i] = &z
					}
				}
				byOther[o] = vals
			}
			if i, ok := idx[t]; ok {
				v, _ := row[m].(*float64)
				byOther[o][i] = v
				if v != nil {
					sum[o] += math.Abs(*v)
				}
			}
		}
		keys := make([]string, 0, len(byOther))
		for k := range byOther {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool {
			if sum[keys[i]] != sum[keys[j]] {
				return sum[keys[i]] > sum[keys[j]]
			}
			return keys[i] < keys[j]
		})
		if len(keys) > 10 {
			keys = keys[:10]
		}
		ch := &Chart{Type: "line", X: p.TimeDim, Labels: labels}
		for _, k := range keys {
			ch.Series = append(ch.Series, Series{Key: m, Label: k, Unit: c.Metrics[m].Unit, Values: byOther[k]})
		}
		return ch
	}
	return &Chart{Type: "table", Series: []Series{}}
}

// Explain describes a plan in one sentence for people (and for checking what an AI chose).
func (c *Catalog) Explain(p *Plan) string {
	var ms []string
	for _, m := range p.Spec.Metrics {
		ms = append(ms, c.Metrics[m].Label)
	}
	s := strings.Join(ms, ", ")
	if len(p.Spec.Dimensions) > 0 {
		var ds []string
		for _, d := range p.Spec.Dimensions {
			ds = append(ds, strings.ToLower(c.Dimensions[d].Label))
		}
		s += " by " + strings.Join(ds, " and ")
	}
	s += ", " + p.Range.Label + " (" + p.Range.TimeZone + ")"
	for _, f := range p.Spec.Filters {
		op := "is"
		if f.Op == "not_in" {
			op = "is not"
		}
		s += fmt.Sprintf(", where %s %s %s", strings.ToLower(c.Dimensions[f.Dimension].Label), op, strings.Join(f.Values, " or "))
	}
	if p.Previous != nil {
		s += ", compared with the previous period"
	}
	return s
}

func num(v any) *float64 {
	var f float64
	switch x := v.(type) {
	case nil:
		return nil
	case float64:
		f = x
	case float32:
		f = float64(x)
	case int64:
		f = float64(x)
	case int32:
		f = float64(x)
	case int:
		f = float64(x)
	default:
		return nil
	}
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return nil
	}
	return &f
}

func toInt(v any) int {
	switch x := v.(type) {
	case int32:
		return int(x)
	case int64:
		return int(x)
	case int:
		return x
	}
	return 0
}

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func round1(f float64) float64 { return math.Round(f*10) / 10 }
