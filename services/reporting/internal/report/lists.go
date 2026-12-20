package report

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
)

// List reports return records (with caller numbers) instead of aggregates.
// They run as zen_app in a READ ONLY transaction, because supervisors may see
// caller numbers here; the report role used for aggregates and AI questions
// cannot read them.

var listFilters = map[string][]string{
	"call_detail":    {"direction", "extension", "number", "hangup_cause", "answered", "min_duration"},
	"contact_detail": {"queue", "agent", "outcome", "channel", "language", "intent", "wait_band", "within_sla", "call_id"},
}

// ListColumns describe each list report's columns.
var ListColumns = map[string][]semantic.Column{
	"call_detail": {
		{Key: "started_at", Label: "Started", Kind: "dimension"},
		{Key: "direction", Label: "Direction", Kind: "dimension"},
		{Key: "caller_id_number", Label: "Caller", Kind: "dimension"},
		{Key: "caller_id_name", Label: "Caller name", Kind: "dimension"},
		{Key: "destination_number", Label: "Destination", Kind: "dimension"},
		{Key: "answered_by_extension", Label: "Answered by", Kind: "dimension"},
		{Key: "queue", Label: "Queue", Kind: "dimension", Entity: "queue"},
		{Key: "duration_seconds", Label: "Duration", Kind: "metric", Unit: semantic.UnitSeconds},
		{Key: "talk_seconds", Label: "Talk", Kind: "metric", Unit: semantic.UnitSeconds},
		{Key: "hangup_cause", Label: "Hangup cause", Kind: "dimension"},
		{Key: "recorded", Label: "Recorded", Kind: "dimension"},
		{Key: "call_id", Label: "Call id", Kind: "dimension"},
	},
	"contact_detail": {
		{Key: "entered_at", Label: "Entered queue", Kind: "dimension"},
		{Key: "queue", Label: "Queue", Kind: "dimension", Entity: "queue"},
		{Key: "caller_id_number", Label: "Caller", Kind: "dimension"},
		{Key: "caller_id_name", Label: "Caller name", Kind: "dimension"},
		{Key: "channel", Label: "Channel", Kind: "dimension"},
		{Key: "language", Label: "Language", Kind: "dimension"},
		{Key: "intent", Label: "Intent", Kind: "dimension"},
		{Key: "outcome", Label: "Outcome", Kind: "dimension"},
		{Key: "agent", Label: "Agent", Kind: "dimension", Entity: "agent"},
		{Key: "wait_seconds", Label: "Wait", Kind: "metric", Unit: semantic.UnitSeconds},
		{Key: "talk_seconds", Label: "Talk", Kind: "metric", Unit: semantic.UnitSeconds},
		{Key: "within_sla", Label: "Within SLA", Kind: "dimension"},
		{Key: "short_abandon", Label: "Short abandon", Kind: "dimension"},
		{Key: "contact_id", Label: "Contact id", Kind: "dimension"},
		{Key: "call_id", Label: "Call id", Kind: "dimension"},
	},
}

// ListRequest asks for one page of a list report.
type ListRequest struct {
	Key      string
	Period   semantic.Period
	TimeZone string
	Filters  map[string][]string
	Limit    int
	Cursor   string
	Export   bool
}

// ListResult is one page.
type ListResult struct {
	Report     string              `json:"report"`
	Period     semantic.Range      `json:"period"`
	Columns    []semantic.Column   `json:"columns"`
	Items      []map[string]any    `json:"items"`
	NextCursor *string             `json:"next_cursor"`
	Filters    map[string][]string `json:"filters,omitempty"`
}

type cursor struct {
	T  time.Time `json:"t"`
	ID int64     `json:"id"`
}

func encodeCursor(c cursor) string {
	b, _ := json.Marshal(c)
	return base64.RawURLEncoding.EncodeToString(b)
}

func decodeCursor(s string) (*cursor, error) {
	if s == "" {
		return nil, nil
	}
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return nil, err
	}
	var c cursor
	if err := json.Unmarshal(b, &c); err != nil || c.T.IsZero() {
		return nil, fmt.Errorf("bad cursor")
	}
	return &c, nil
}

// List runs a list report.
func (e *Engine) List(ctx context.Context, tenantID string, r ListRequest) (*ListResult, error) {
	ve := &semantic.ValidationError{}
	allowed := listFilters[r.Key]
	if allowed == nil {
		return nil, fmt.Errorf("unknown list report %q", r.Key)
	}
	for k, vs := range r.Filters {
		if !contains(allowed, k) {
			ve.Problems = append(ve.Problems, semantic.FieldError{Field: k, Message: "not a filter of this report"})
		}
		if len(vs) == 0 || len(vs) > semantic.MaxValues {
			ve.Problems = append(ve.Problems, semantic.FieldError{Field: k, Message: "give between 1 and 100 values"})
		}
	}
	st, err := e.Store.Settings(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	tz := r.TimeZone
	if tz == "" {
		tz = st.TimeZone
	}
	loc, lerr := time.LoadLocation(tz)
	if lerr != nil || tz == "Local" {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "time_zone", Message: "unknown time zone"})
		loc = time.UTC
	}
	per := r.Period
	if per.Preset == "" && per.From == "" && per.To == "" {
		per.Preset = "today"
	}
	rng, perr := semantic.ResolvePeriod(per, e.Now(), loc, st.WeekStart)
	if perr != nil {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "period", Message: perr.Error()})
	} else if rng.Days() > semantic.MaxRangeDays {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "period", Message: "at most 400 days"})
	}
	rng.TimeZone = tz
	cur, cerr := decodeCursor(r.Cursor)
	if cerr != nil {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "cursor", Message: "invalid cursor"})
	}
	limit := r.Limit
	max := 200
	if r.Export {
		max = semantic.MaxExportRows
	}
	if limit <= 0 {
		limit = 50
		if r.Export {
			limit = max
		}
	}
	if limit > max {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "limit", Message: fmt.Sprintf("at most %d", max)})
	}
	var sql string
	var args []any
	if len(ve.Problems) == 0 {
		switch r.Key {
		case "call_detail":
			sql, args, err = callDetailSQL(rng, r.Filters, cur, limit, ve)
		case "contact_detail":
			sql, args, err = contactDetailSQL(rng, r.Filters, cur, limit, ve)
		}
		if err != nil {
			return nil, err
		}
	}
	if len(ve.Problems) > 0 {
		return nil, ve
	}

	release, err := e.acquire(ctx, 0)
	if err != nil {
		return nil, err
	}
	defer release()
	timeout := e.Timeout
	if r.Export {
		timeout *= 4
	}
	var raw []semantic.RawRow
	err = e.Store.InTenantReadOnly(ctx, tenantID, timeout, func(tx pgx.Tx) error {
		var err error
		raw, err = store.Rows(ctx, tx, sql, args...)
		return err
	})
	if store.IsTimeout(err) {
		return nil, ErrTimeout
	}
	if err != nil {
		return nil, err
	}
	out := &ListResult{Report: r.Key, Period: rng, Columns: ListColumns[r.Key], Items: []map[string]any{}, Filters: r.Filters}
	for i, row := range raw {
		if i == limit {
			last := raw[limit-1]
			c := encodeCursor(cursor{T: last["_t"].(time.Time), ID: last["_id"].(int64)})
			out.NextCursor = &c
			break
		}
		item := map[string]any{}
		for k, v := range row {
			if strings.HasPrefix(k, "_") {
				continue
			}
			if t, ok := v.(time.Time); ok {
				v = t.In(loc).Format(time.RFC3339)
			}
			item[k] = v
		}
		out.Items = append(out.Items, item)
	}
	return out, nil
}

type sqlb struct{ args []any }

func (b *sqlb) p(v any) string {
	b.args = append(b.args, v)
	return "$" + strconv.Itoa(len(b.args))
}

func boolFilter(ve *semantic.ValidationError, field string, vs []string) (bool, bool) {
	if len(vs) != 1 || (vs[0] != "true" && vs[0] != "false") {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: field, Message: "true or false"})
		return false, false
	}
	return vs[0] == "true", true
}

func callDetailSQL(rng semantic.Range, f map[string][]string, cur *cursor, limit int, ve *semantic.ValidationError) (string, []any, error) {
	b := &sqlb{}
	where := []string{"c.start_stamp >= " + b.p(rng.From), "c.start_stamp < " + b.p(rng.To)}
	if vs, ok := f["direction"]; ok {
		where = append(where, "coalesce(r.direction, 'unknown') = ANY("+b.p(vs)+"::text[])")
	}
	if vs, ok := f["extension"]; ok {
		p := b.p(vs)
		where = append(where, "(r.extensions && "+p+"::text[] OR r.answered_by_extension = ANY("+p+"::text[]) OR o.destination = ANY("+p+"::text[]) OR o.extension = ANY("+p+"::text[]) OR c.destination_number = ANY("+p+"::text[]) OR c.caller_id_number = ANY("+p+"::text[]))")
	}
	if vs, ok := f["number"]; ok {
		var ors []string
		for _, v := range vs {
			pat := "%" + strings.NewReplacer(`\`, `\\`, "%", `\%`, "_", `\_`).Replace(v) + "%"
			p := b.p(pat)
			ors = append(ors, "c.caller_id_number LIKE "+p+" OR o.destination LIKE "+p+" OR c.destination_number LIKE "+p)
		}
		where = append(where, "("+strings.Join(ors, " OR ")+")")
	}
	if vs, ok := f["hangup_cause"]; ok {
		where = append(where, "c.hangup_cause = ANY("+b.p(vs)+"::text[])")
	}
	if vs, ok := f["answered"]; ok {
		if v, ok := boolFilter(ve, "answered", vs); ok {
			if v {
				where = append(where, "o.answered")
			} else {
				where = append(where, "NOT o.answered")
			}
		}
	}
	if vs, ok := f["min_duration"]; ok {
		n, err := strconv.Atoi(vs[0])
		if err != nil || n < 0 || len(vs) != 1 {
			ve.Problems = append(ve.Problems, semantic.FieldError{Field: "min_duration", Message: "seconds as a whole number"})
		} else {
			where = append(where, "c.duration >= "+b.p(n))
		}
	}
	if cur != nil {
		where = append(where, "(c.start_stamp, c.id) < ("+b.p(cur.T)+"::timestamptz, "+b.p(cur.ID)+"::bigint)")
	}
	sql := `SELECT c.start_stamp AS started_at, coalesce(r.direction, 'unknown') AS direction, c.caller_id_number,
	    r.caller_id_name, o.destination AS destination_number, o.extension AS answered_by_extension, coalesce(q.display_name, o.queue_id::text) AS queue,
	    o.queue_id::text AS queue_id, c.duration::float8 AS duration_seconds, o.talk_seconds::float8 AS talk_seconds, c.hangup_cause,
	    c.has_recording AS recorded, c.call_uuid::text AS call_id,
	    r.contact_id::text AS contact_id, c.start_stamp AS _t, c.id AS _id
	  FROM ` + semantic.DetailCalls + `
	  LEFT JOIN rpt_calls r ON r.tenant_id = c.tenant_id AND r.call_id = c.call_uuid::text
	  LEFT JOIN LATERAL rpt_call_outcome(c.tenant_id, c.call_uuid::text, c.destination_number,
	    coalesce(c.caller_extension, c.caller_id_number), c.answer_stamp, c.end_stamp, c.billsec) o ON true
	  LEFT JOIN acd_queues q ON q.id = o.queue_id
	  WHERE ` + strings.Join(where, " AND ") + `
	  ORDER BY c.start_stamp DESC, c.id DESC LIMIT ` + strconv.Itoa(limit+1)
	return sql, b.args, nil
}

func contactDetailSQL(rng semantic.Range, f map[string][]string, cur *cursor, limit int, ve *semantic.ValidationError) (string, []any, error) {
	b := &sqlb{}
	where := []string{"l.leg_started_at >= " + b.p(rng.From), "l.leg_started_at < " + b.p(rng.To)}
	src := semantic.Default.Sources["queue"]
	for _, d := range []string{"queue", "agent", "outcome", "channel", "language", "intent", "wait_band"} {
		vs, ok := f[d]
		if !ok {
			continue
		}
		sd := src.Dims[d]
		vals := b.p(vs)
		if sd.Filter != "" {
			lower := make([]string, len(vs))
			for i, v := range vs {
				lower[i] = strings.ToLower(v)
			}
			where = append(where, "("+fmt.Sprintf(sd.Filter, "l", vals+"::text[]", b.p(lower)+"::text[]")+")")
		} else {
			where = append(where, sd.Expr+"::text = ANY("+vals+"::text[])")
		}
	}
	if vs, ok := f["within_sla"]; ok {
		if v, ok := boolFilter(ve, "within_sla", vs); ok {
			where = append(where, "l.within_sla IS NOT DISTINCT FROM "+b.p(v)+"::boolean")
		}
	}
	if vs, ok := f["call_id"]; ok {
		where = append(where, "l.call_id = ANY("+b.p(vs)+"::text[])")
	}
	if cur != nil {
		where = append(where, "(l.leg_started_at, l.id) < ("+b.p(cur.T)+"::timestamptz, "+b.p(cur.ID)+"::bigint)")
	}
	outcome := src.Dims["outcome"].Expr
	sql := `SELECT l.leg_started_at AS entered_at, coalesce(q.display_name, l.queue_id::text) AS queue, l.queue_id::text AS queue_id,
	    r.caller_id_number, r.caller_id_name, l.channel, l.language, l.intent, ` + outcome + ` AS outcome,
	    coalesce(a.display_name, l.extension) AS agent, l.agent_id::text AS agent_id, l.wait_seconds, l.talk_seconds,
	    l.within_sla, l.short_abandon, l.contact_id::text AS contact_id, l.call_id, l.leg_started_at AS _t, l.id AS _id
	  FROM rpt_queue_legs l
	  LEFT JOIN rpt_calls r ON r.tenant_id = l.tenant_id AND r.call_id = l.call_id
	  LEFT JOIN acd_queues q ON q.id = l.queue_id
	  LEFT JOIN acd_agents a ON a.id = l.agent_id
	  WHERE ` + strings.Join(where, " AND ") + `
	  ORDER BY l.leg_started_at DESC, l.id DESC LIMIT ` + strconv.Itoa(limit+1)
	return sql, b.args, nil
}
