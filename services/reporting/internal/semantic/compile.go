package semantic

import (
	"fmt"
	"sort"
	"strings"
	"time"
)

// Query is compiled SQL with its bind arguments. Column names are d_1..d_n
// for dimensions (plus d_n_label for entity dimensions), m_<metric> for
// metrics and _g (0 for detail rows, 1 for the totals row).
type Query struct {
	SQL  string
	Args []any
}

type builder struct {
	args  []any
	named map[string]string
}

// lazy returns a function that adds the value as a typed parameter the first
// time it is used, so the SQL never carries a parameter it does not reference.
func (b *builder) lazy(name string, v any, typ string) func() string {
	return func() string {
		if p, ok := b.named[name]; ok {
			return p
		}
		if b.named == nil {
			b.named = map[string]string{}
		}
		p := b.arg(v) + "::" + typ
		b.named[name] = p
		return p
	}
}

func (b *builder) arg(v any) string {
	b.args = append(b.args, v)
	return fmt.Sprintf("$%d", len(b.args))
}

// Compile turns a validated plan into SQL for the given range (the plan's own
// range, or its previous range for comparisons).
func (c *Catalog) Compile(p *Plan, rng Range) Query {
	b := &builder{}
	tz := b.lazy("tz", rng.TimeZone, "text")
	from := b.lazy("from", rng.From, "timestamptz")
	to := b.lazy("to", rng.To, "timestamptz")
	now := b.lazy("now", p.Now.UTC(), "timestamptz")
	weekOff := b.lazy("week", fmt.Sprintf("%d days", p.WeekStart-1), "interval")
	nd := len(p.Spec.Dimensions)

	// Filters: SQL per source, built once per source alias.
	subs := make([]string, 0, len(p.Sources))
	aliases := make([]string, 0, len(p.Sources))
	for i, src := range p.Sources {
		alias := fmt.Sprintf("x%d", i)
		aliases = append(aliases, alias)
		subs = append(subs, c.sourceQuery(b, p, src, rng, tz, from, to, now, weekOff))
	}

	// Join the per-source results on all dimensions and the grouping flag.
	var sb strings.Builder
	sb.WriteString("SELECT ")
	var cols []string
	for i := 1; i <= nd; i++ {
		cols = append(cols, fmt.Sprintf("%s AS d_%d", coalesceCol(aliases, fmt.Sprintf("d_%d", i)), i))
	}
	for _, m := range p.Spec.Metrics {
		def := c.Metrics[m]
		alias := aliases[indexOf(p.Sources, def.Source)]
		cols = append(cols, fmt.Sprintf("%s.m_%s::float8 AS m_%s", alias, m, m))
	}
	cols = append(cols, coalesceCol(aliases, "_g")+" AS _g")
	sb.WriteString(strings.Join(cols, ", "))
	sb.WriteString(" FROM ")
	for i, sq := range subs {
		if i == 0 {
			fmt.Fprintf(&sb, "(%s) %s", sq, aliases[0])
			continue
		}
		fmt.Fprintf(&sb, " FULL JOIN (%s) %s ON ", sq, aliases[i])
		var on []string
		prev := aliases[:i]
		for d := 1; d <= nd; d++ {
			on = append(on, fmt.Sprintf("%s IS NOT DISTINCT FROM %s.d_%d", coalesceCol(prev, fmt.Sprintf("d_%d", d)), aliases[i], d))
		}
		on = append(on, fmt.Sprintf("%s = %s._g", coalesceCol(prev, "_g"), aliases[i]))
		sb.WriteString(strings.Join(on, " AND "))
	}
	joined := sb.String()

	// Outer query: labels for entity dimensions, ordering, limit.
	var outer strings.Builder
	outer.WriteString("SELECT j.*")
	var lj []string
	for i, d := range p.Spec.Dimensions {
		switch c.Dimensions[d].Entity {
		case "queue":
			fmt.Fprintf(&outer, ", coalesce(e%d.display_name, j.d_%d) AS d_%d_label", i+1, i+1, i+1)
			lj = append(lj, fmt.Sprintf("LEFT JOIN acd_queues e%d ON e%d.id::text = j.d_%d", i+1, i+1, i+1))
		case "agent":
			fmt.Fprintf(&outer, ", coalesce(e%d.display_name, j.d_%d) AS d_%d_label", i+1, i+1, i+1)
			lj = append(lj, fmt.Sprintf("LEFT JOIN acd_agents e%d ON e%d.id::text = j.d_%d", i+1, i+1, i+1))
		case "extension":
			// "201 · Front desk" when the extension has a name, else the number.
			fmt.Fprintf(&outer, ", coalesce(j.d_%[1]d || nullif(' · ' || e%[1]d.display_name, ' · '), j.d_%[1]d) AS d_%[1]d_label", i+1)
			lj = append(lj, fmt.Sprintf("LEFT JOIN LATERAL (SELECT display_name FROM sip_subscribers WHERE username = j.d_%[1]d LIMIT 1) e%[1]d ON true", i+1))
		case "trunk":
			fmt.Fprintf(&outer, ", coalesce(e%d.name, j.d_%d) AS d_%d_label", i+1, i+1, i+1)
			lj = append(lj, fmt.Sprintf("LEFT JOIN sip_trunks e%d ON e%d.id::text = j.d_%d", i+1, i+1, i+1))
		}
	}
	fmt.Fprintf(&outer, " FROM (%s) j ", joined)
	outer.WriteString(strings.Join(lj, " "))
	outer.WriteString(" ORDER BY j._g DESC")
	for _, o := range c.orderBy(p) {
		outer.WriteString(", " + o)
	}
	fmt.Fprintf(&outer, " LIMIT %d", p.Limit+2) // totals row + one extra to detect truncation
	return Query{SQL: outer.String(), Args: b.args}
}

// sourceQuery builds one source's grouped subquery.
func (c *Catalog) sourceQuery(b *builder, p *Plan, src string, rng Range, tz, from, to, now, weekOff func() string) string {
	s := c.Sources[src]
	var metrics []*Metric
	needs := map[string]bool{}
	for _, m := range p.Spec.Metrics {
		def := c.Metrics[m]
		if def.Source == src {
			metrics = append(metrics, def)
			for _, n := range def.Needs {
				needs[n] = true
			}
		}
	}
	fields := strings.Fields(s.From)
	alias := fields[len(fields)-1]
	dimExprs := make([]string, len(p.Spec.Dimensions))
	for i, d := range p.Spec.Dimensions {
		def := c.Dimensions[d]
		switch def.Kind {
		case DimTime, DimCyclic:
			var local string
			if s.Interval {
				local = alias + ".b_local"
			} else {
				local = fmt.Sprintf("(%s AT TIME ZONE %s)", s.TimeCol, tz())
			}
			dimExprs[i] = timeExpr(d, local, weekOff)
		default:
			sd := s.Dims[d]
			dimExprs[i] = sd.Expr + "::text"
			for _, n := range sd.Needs {
				needs[n] = true
			}
		}
	}
	var where []string
	for _, f := range p.Spec.Filters {
		sd := s.Dims[f.Dimension]
		for _, n := range sd.Needs {
			needs[n] = true
		}
		vals := b.arg(f.Values)
		var cond string
		if sd.Filter != "" {
			lower := make([]string, len(f.Values))
			for i, v := range f.Values {
				lower[i] = strings.ToLower(v)
			}
			cond = fmt.Sprintf(sd.Filter, alias, vals+"::text[]", b.arg(lower)+"::text[]")
		} else {
			cond = fmt.Sprintf("%s::text = ANY(%s::text[])", sd.Expr, vals)
		}
		if f.Op == "not_in" {
			cond = fmt.Sprintf("NOT coalesce(%s, false)", cond)
		}
		where = append(where, "("+cond+")")
	}
	if p.Scope != nil && s.Scope != nil {
		for _, n := range s.Scope.Needs {
			needs[n] = true
		}
		expr := s.Scope.Expr
		for _, v := range []struct {
			key  string
			vals []string
		}{{"{q}", p.Scope.Queues}, {"{e}", p.Scope.Extensions}, {"{a}", p.Scope.Agents}} {
			if strings.Contains(expr, v.key) {
				vals := v.vals
				if vals == nil {
					vals = []string{}
				}
				expr = strings.ReplaceAll(expr, v.key, b.lazy("scope"+v.key, vals, "text[]")())
			}
		}
		where = append(where, "("+expr+")")
	}

	var q strings.Builder
	q.WriteString("SELECT ")
	var cols []string
	for i, e := range dimExprs {
		cols = append(cols, fmt.Sprintf("%s AS d_%d", e, i+1))
	}
	for _, m := range metrics {
		cols = append(cols, fmt.Sprintf("%s AS m_%s", m.Expr, m.Name))
	}
	if len(dimExprs) > 0 {
		cols = append(cols, fmt.Sprintf("CASE WHEN GROUPING(%s) = 0 THEN 0 ELSE 1 END AS _g", strings.Join(dimExprs, ", ")))
	} else {
		cols = append(cols, "1 AS _g")
	}
	q.WriteString(strings.Join(cols, ", "))

	if s.Interval {
		// Split intervals across buckets; the subquery keeps the source alias so
		// metric and dimension expressions read the same as for event sources.
		step, start := bucketGrain(p)
		var buckets string
		if step == "" {
			buckets = fmt.Sprintf("SELECT NULL::timestamp AS b_local, %s AS b_start, %s AS b_end", from(), to())
		} else {
			first := b.arg(start(rng.From.In(p.Loc)).Format("2006-01-02 15:04:05"))
			st := b.arg(step)
			buckets = fmt.Sprintf(`SELECT g AS b_local, greatest(g AT TIME ZONE %[1]s, %[2]s) AS b_start,
				least((g + %[5]s::interval) AT TIME ZONE %[1]s, %[3]s) AS b_end
				FROM generate_series(%[4]s::timestamp, (%[3]s AT TIME ZONE %[1]s) - interval '1 microsecond', %[5]s::interval) g`,
				tz(), from(), to(), first, st)
		}
		inner := []string{
			fmt.Sprintf("%[1]s.started_at < %[2]s", alias, to()),
			fmt.Sprintf("(%[1]s.ended_at IS NULL OR %[1]s.ended_at > %[2]s)", alias, from()),
			// Intervals longer than 7 days are clipped (an agent left logged in for a week).
			fmt.Sprintf("(%[1]s.started_at >= %[2]s - interval '7 days' OR %[1]s.ended_at IS NULL)", alias, from()),
		}
		inner = append(inner, where...)
		fmt.Fprintf(&q, ` FROM (SELECT %[1]s.*, bk.b_local,
			extract(epoch FROM least(coalesce(%[1]s.ended_at, %[2]s), bk.b_end) - greatest(%[1]s.started_at, bk.b_start)) AS _dur
			FROM %[3]s JOIN (%[4]s) bk ON %[1]s.started_at < bk.b_end AND coalesce(%[1]s.ended_at, %[2]s) > bk.b_start
			WHERE %[5]s) %[1]s`, alias, now(), s.From, buckets, strings.Join(inner, " AND "))
	} else {
		fmt.Fprintf(&q, " FROM %s", s.From)
		var js []string
		for n := range needs {
			js = append(js, n)
		}
		sort.Strings(js)
		period := strings.NewReplacer("{from}", from(), "{to}", to()) // joins may bound themselves to the period
		for _, n := range js {
			q.WriteString(" " + period.Replace(s.Joins[n]))
		}
		conds := []string{fmt.Sprintf("%s >= %s", s.TimeCol, from()), fmt.Sprintf("%s < %s", s.TimeCol, to())}
		conds = append(conds, where...)
		q.WriteString(" WHERE " + strings.Join(conds, " AND "))
	}
	if len(dimExprs) > 0 {
		fmt.Fprintf(&q, " GROUP BY GROUPING SETS ((%s), ())", strings.Join(dimExprs, ", "))
	}
	return q.String()
}

// timeExpr formats a local timestamp expression for a time or cyclic dimension.
func timeExpr(dim, local string, weekOff func() string) string {
	switch dim {
	case "interval_15m":
		return fmt.Sprintf("to_char(date_bin('15 minutes', %s, timestamp '2000-01-01'), 'YYYY-MM-DD HH24:MI')", local)
	case "hour":
		return fmt.Sprintf("to_char(date_trunc('hour', %s), 'YYYY-MM-DD HH24:00')", local)
	case "day":
		return fmt.Sprintf("to_char(date_trunc('day', %s), 'YYYY-MM-DD')", local)
	case "week":
		return fmt.Sprintf("to_char(date_trunc('week', %[1]s - %[2]s) + %[2]s, 'YYYY-MM-DD')", local, weekOff())
	case "month":
		return fmt.Sprintf("to_char(date_trunc('month', %s), 'YYYY-MM')", local)
	case "hour_of_day":
		return fmt.Sprintf("extract(hour FROM %s)::int::text", local)
	case "day_of_week":
		return fmt.Sprintf("extract(dow FROM %s)::int::text", local)
	}
	panic("not a time dimension: " + dim)
}

// bucketGrain picks the bucket size for interval sources: the finest grain any
// time or cyclic dimension needs. It returns "" when no bucketing is needed.
func bucketGrain(p *Plan) (string, func(time.Time) time.Time) {
	rank := map[string]int{"interval_15m": 0, "hour": 1, "hour_of_day": 1, "day": 2, "day_of_week": 2, "week": 3, "month": 4}
	best := 99
	for _, d := range p.Spec.Dimensions {
		if r, ok := rank[d]; ok && r < best {
			best = r
		}
	}
	switch best {
	case 0:
		return "15 minutes", func(t time.Time) time.Time {
			return time.Date(t.Year(), t.Month(), t.Day(), t.Hour(), t.Minute()/15*15, 0, 0, t.Location())
		}
	case 1:
		return "1 hour", func(t time.Time) time.Time {
			return time.Date(t.Year(), t.Month(), t.Day(), t.Hour(), 0, 0, 0, t.Location())
		}
	case 2:
		return "1 day", func(t time.Time) time.Time { return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, t.Location()) }
	case 3:
		return "7 days", func(t time.Time) time.Time {
			d := time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, t.Location())
			return d.AddDate(0, 0, -((int(d.Weekday()) - p.WeekStart + 7) % 7))
		}
	case 4:
		return "1 month", func(t time.Time) time.Time { return time.Date(t.Year(), t.Month(), 1, 0, 0, 0, 0, t.Location()) }
	}
	return "", nil
}

// orderBy returns the ORDER BY terms for the outer query.
func (c *Catalog) orderBy(p *Plan) []string {
	dimCol := func(d string) string {
		i := indexOf(p.Spec.Dimensions, d) + 1
		switch d {
		case "wait_band":
			return fmt.Sprintf("array_position(ARRAY['%s'], j.d_%d)", strings.Join(WaitBands, "','"), i)
		case "duration_band":
			return fmt.Sprintf("array_position(ARRAY['%s'], j.d_%d)", strings.Join(DurationBands, "','"), i)
		case "hour_of_day":
			return fmt.Sprintf("j.d_%d::int", i)
		case "day_of_week":
			return fmt.Sprintf("(j.d_%d::int - %d + 7) %% 7", i, p.WeekStart)
		}
		if c.Dimensions[d].Entity != "" {
			return fmt.Sprintf("d_%d_label", i)
		}
		return fmt.Sprintf("j.d_%d", i)
	}
	var out []string
	for _, s := range p.Spec.Sort {
		dir := "ASC"
		if s.Desc {
			dir = "DESC"
		}
		if contains(p.Spec.Metrics, s.Field) {
			out = append(out, fmt.Sprintf("j.m_%s %s NULLS LAST", s.Field, dir))
		} else {
			out = append(out, fmt.Sprintf("%s %s NULLS LAST", dimCol(s.Field), dir))
		}
	}
	if len(p.Spec.Sort) == 0 {
		// Time first; otherwise the first metric, largest first.
		for _, d := range p.Spec.Dimensions {
			if k := c.Dimensions[d].Kind; k == DimTime || k == DimCyclic {
				out = append(out, dimCol(d)+" ASC")
			}
		}
		if len(out) == 0 && len(p.Spec.Dimensions) > 0 {
			out = append(out, fmt.Sprintf("j.m_%s DESC NULLS LAST", p.Spec.Metrics[0]))
		}
	}
	// Ties broken by every dimension, for stable pages and tests.
	for _, d := range p.Spec.Dimensions {
		out = append(out, dimCol(d)+" ASC NULLS LAST")
	}
	return out
}

func coalesceCol(aliases []string, col string) string {
	if len(aliases) == 1 {
		return aliases[0] + "." + col
	}
	parts := make([]string, len(aliases))
	for i, a := range aliases {
		parts[i] = a + "." + col
	}
	return "coalesce(" + strings.Join(parts, ", ") + ")"
}

func indexOf(list []string, s string) int {
	for i, v := range list {
		if v == s {
			return i
		}
	}
	return -1
}
