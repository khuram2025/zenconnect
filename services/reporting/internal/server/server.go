// Package server is the reporting service's REST API (openapi.yaml).
//
// Every route is under /api/v1/tenants/{tenant_id}/reporting and needs a
// ZenConnect JWT with audience "reporting" for that tenant. Supervisors,
// tenant admins, platform admins and services may read reports; settings are
// for tenant admins. Errors are application/problem+json; invalid input gives
// 422 with an "errors" list of {field, message}.
package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/mail"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/khuram2025/zenconnect/services/reporting/internal/auth"
	"github.com/khuram2025/zenconnect/services/reporting/internal/export"
	"github.com/khuram2025/zenconnect/services/reporting/internal/ingest"
	"github.com/khuram2025/zenconnect/services/reporting/internal/nlq"
	"github.com/khuram2025/zenconnect/services/reporting/internal/report"
	"github.com/khuram2025/zenconnect/services/reporting/internal/schedule"
	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
)

// IngestStatus reports the event feeds (nil when NATS is not configured).
type IngestStatus interface {
	Status() []ingest.FeedStatus
}

// Server serves the API.
type Server struct {
	Store    *store.Store
	Engine   *report.Engine
	Runner   *schedule.Runner
	Asker    *nlq.Asker // nil: analytics disabled (AI_GATEWAY_URL not set)
	Ingest   IngestStatus
	Verifier *auth.Verifier
	Log      *slog.Logger
	Ready    func(context.Context) error
	Now      func() time.Time
}

type ctxKey struct{}

// MaxBody is the largest request body accepted.
const MaxBody = 256 << 10

// Handler returns the HTTP handler.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })
	mux.HandleFunc("GET /readyz", s.readyz)
	mux.HandleFunc("GET /api/v1/reporting/ingest", s.authed(false, platformOnly, s.ingestStatus))

	const t = "/api/v1/tenants/{tenant_id}/reporting"
	read, admin := roles("supervisor", "tenant_admin"), roles("tenant_admin")
	h := func(pattern string, allow access, fn http.HandlerFunc) {
		mux.HandleFunc(pattern, s.authed(true, allow, fn))
	}

	h("GET "+t+"/catalog", read, s.catalog)
	h("GET "+t+"/entities", read, s.entities)
	h("GET "+t+"/standard", read, s.listStandard)
	h("GET "+t+"/standard/{key}", read, s.runStandard)
	h("POST "+t+"/query", read, s.query)
	h("POST "+t+"/query/batch", read, s.queryBatch)

	h("GET "+t+"/saved", read, s.listSaved)
	h("POST "+t+"/saved", read, s.createSaved)
	h("GET "+t+"/saved/{id}", read, s.getSaved)
	h("PUT "+t+"/saved/{id}", read, s.updateSaved)
	h("DELETE "+t+"/saved/{id}", read, s.deleteSaved)
	h("GET "+t+"/saved/{id}/run", read, s.runSaved)

	h("GET "+t+"/dashboards", read, s.listDashboards)
	h("POST "+t+"/dashboards", read, s.createDashboard)
	h("GET "+t+"/dashboards/{key}", read, s.getDashboard)
	h("PUT "+t+"/dashboards/{id}", read, s.updateDashboard)
	h("DELETE "+t+"/dashboards/{id}", read, s.deleteDashboard)

	h("GET "+t+"/schedules", read, s.listSchedules)
	h("POST "+t+"/schedules", read, s.createSchedule)
	h("GET "+t+"/schedules/{id}", read, s.getSchedule)
	h("PUT "+t+"/schedules/{id}", read, s.updateSchedule)
	h("DELETE "+t+"/schedules/{id}", read, s.deleteSchedule)
	h("POST "+t+"/schedules/{id}/run", read, s.runScheduleNow)

	h("POST "+t+"/exports", read, s.createExport)
	h("GET "+t+"/runs", read, s.listRuns)
	h("GET "+t+"/runs/{id}", read, s.getRun)
	h("GET "+t+"/runs/{id}/download", read, s.downloadRun)

	h("POST "+t+"/analytics/ask", read, s.ask)
	h("GET "+t+"/analytics/questions", read, s.listQuestions)

	// Customer history (P1-02): agents see it while serving the customer.
	h("GET "+t+"/customers/{customer_id}/conversations", roles("agent", "supervisor", "tenant_admin"), s.customerConversations)

	// Intraday forecast (P1-05): the wallboard's grey bars.
	h("GET "+t+"/forecast/intraday", read, s.intradayForecast)
	// Workload per half hour and the agents it needs (ADR 0163): the shift plan's demand.
	h("GET "+t+"/forecast/workload", read, s.workloadForecast)

	h("GET "+t+"/settings", read, s.getSettings)
	h("PUT "+t+"/settings", admin, s.putSettings)
	return mux
}

// --- auth ------------------------------------------------------------------------------

type access func(c *auth.Claims) bool

// roles allows people with any of the roles, platform admins and services.
func roles(rs ...string) access {
	return func(c *auth.Claims) bool {
		if c.IsService() || c.HasRole("platform_admin") {
			return true
		}
		for _, r := range rs {
			if c.HasRole(r) {
				return true
			}
		}
		return false
	}
}

func platformOnly(c *auth.Claims) bool { return c.HasRole("platform_admin") || c.IsService() }

var uuidRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

func claimsFrom(ctx context.Context) *auth.Claims {
	c, _ := ctx.Value(ctxKey{}).(*auth.Claims)
	return c
}

func isAdmin(c *auth.Claims) bool { return c.HasRole("tenant_admin") || c.HasRole("platform_admin") }

func (s *Server) authed(tenant bool, allow access, h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok || tok == "" {
			problem(w, 401, "unauthenticated", "Bearer token required", "")
			return
		}
		c, err := s.Verifier.Verify(r.Context(), tok)
		if err != nil {
			problem(w, 401, "unauthenticated", "Invalid token", err.Error())
			return
		}
		if tenant {
			tid := r.PathValue("tenant_id")
			if !uuidRe.MatchString(tid) {
				problem(w, 404, "not_found", "Unknown tenant", "")
				return
			}
			if !strings.EqualFold(c.TenantID, tid) && !c.HasRole("platform_admin") {
				problem(w, 403, "forbidden", "Token is for another tenant", "")
				return
			}
		}
		if !allow(c) {
			problem(w, 403, "forbidden", "Your role cannot do this", "")
			return
		}
		if id := r.PathValue("id"); id != "" && !uuidRe.MatchString(id) {
			problem(w, 404, "not_found", "Not found", "")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, MaxBody)
		ctx := context.WithValue(r.Context(), ctxKey{}, c)
		if tenant && limitable(c) {
			ok, queues, exts, agents, err := s.Store.SupervisorScope(ctx, r.PathValue("tenant_id"), c.Subject)
			if err != nil {
				s.fail(w, r, err)
				return
			}
			if ok {
				ctx = report.WithScope(ctx, &semantic.Scope{Queues: queues, Extensions: exts, Agents: agents})
			}
		}
		h(w, r.WithContext(ctx))
	}
}

// limitable: a person who is a supervisor and not an administrator, whom the company may limit to their own
// queues (migration 115). Services and administrators always see the whole company.
func limitable(c *auth.Claims) bool {
	return c.HasRole("supervisor") && !c.HasRole("tenant_admin") && !c.HasRole("platform_admin") && uuidRe.MatchString(c.Subject)
}

// refuseScoped answers 403 for what cannot be limited to a supervisor's queues yet; true when it did.
func refuseScoped(w http.ResponseWriter, r *http.Request, what string) bool {
	if report.ScopeFrom(r.Context()) == nil {
		return false
	}
	problem(w, 403, "not_available", what+" is not available to supervisors limited to their own queues", "")
	return true
}

func (s *Server) readyz(w http.ResponseWriter, r *http.Request) {
	if s.Ready != nil {
		if err := s.Ready(r.Context()); err != nil {
			writeJSON(w, 503, map[string]string{"status": "unavailable", "detail": err.Error()})
			return
		}
	}
	writeJSON(w, 200, map[string]string{"status": "ok"})
}

func (s *Server) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// --- catalog ---------------------------------------------------------------------------

func (s *Server) catalog(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	st, err := s.Store.Settings(r.Context(), tid)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	c := semantic.Default
	metrics := make([]*semantic.Metric, 0, len(c.MetricOrder))
	for _, m := range c.MetricOrder {
		metrics = append(metrics, c.Metrics[m])
	}
	dims := make([]map[string]any, 0, len(c.DimOrder))
	for _, d := range c.DimOrder {
		dd := c.Dimensions[d]
		var sources []string
		for _, sn := range sortedKeys(c.Sources) {
			for _, sd := range c.SourceDims(sn) {
				if sd == d {
					sources = append(sources, sn)
				}
			}
		}
		dims = append(dims, map[string]any{"name": dd.Name, "label": dd.Label, "description": dd.Description, "kind": dd.Kind,
			"entity": dd.Entity, "values": dd.Values, "sources": sources, "filterable": dd.Kind == semantic.DimAttribute})
	}
	sources := []map[string]any{}
	for _, sn := range sortedKeys(c.Sources) {
		src := c.Sources[sn]
		sources = append(sources, map[string]any{"name": sn, "label": src.Label, "description": src.Description, "dimensions": c.SourceDims(sn)})
	}
	presets := make([]map[string]string, 0, len(semantic.PresetOrder))
	for _, p := range semantic.PresetOrder {
		presets = append(presets, map[string]string{"name": p, "label": semantic.Presets[p]})
	}
	writeJSON(w, 200, map[string]any{
		"sources": sources, "metrics": metrics, "dimensions": dims, "presets": presets,
		"time_grains": semantic.TimeGrains, "wait_bands": semantic.WaitBands,
		"limits": map[string]int{"max_metrics": semantic.MaxMetrics, "max_dimensions": semantic.MaxDimensions,
			"max_filters": semantic.MaxFilters, "max_limit": semantic.MaxLimit, "max_export_rows": semantic.MaxExportRows,
			"max_range_days": semantic.MaxRangeDays},
		"settings":           map[string]any{"time_zone": st.Zone, "week_start": st.WeekStart},
		"analytics_enabled":  s.Asker != nil,
		"schedule_periods":   schedule.SchedulePresets,
		"export_formats":     []string{"csv", "xlsx"},
		"list_report_fields": report.ListColumns,
	})
}

func sortedKeys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	for i := 1; i < len(out); i++ {
		for j := i; j > 0 && out[j] < out[j-1]; j-- {
			out[j], out[j-1] = out[j-1], out[j]
		}
	}
	return out
}

func (s *Server) entities(w http.ResponseWriter, r *http.Request) {
	q, a, err := s.Store.Entities(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if sc := report.ScopeFrom(r.Context()); sc != nil {
		q, a = keep(q, sc.Queues), keep(a, sc.Agents)
	}
	writeJSON(w, 200, map[string]any{"queues": nonNil(q), "agents": nonNil(a)})
}

// keep is the entities whose id is in ids.
func keep(es []store.Entity, ids []string) []store.Entity {
	in := map[string]bool{}
	for _, id := range ids {
		in[id] = true
	}
	out := []store.Entity{}
	for _, e := range es {
		if in[e.ID] {
			out = append(out, e)
		}
	}
	return out
}

func nonNil[T any](v []T) []T {
	if v == nil {
		return []T{}
	}
	return v
}

// --- standard reports and the builder ---------------------------------------------------

func (s *Server) listStandard(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, 200, map[string]any{"items": report.StandardReports})
}

// periodFrom reads preset/from/to.
func periodFrom(q map[string][]string) semantic.Period {
	get := func(k string) string {
		if v := q[k]; len(v) > 0 {
			return v[0]
		}
		return ""
	}
	return semantic.Period{Preset: get("preset"), From: get("from"), To: get("to")}
}

// filtersFrom reads filter.<dimension>=value (repeatable).
func filtersFrom(q map[string][]string) map[string][]string {
	var out map[string][]string
	for k, vs := range q {
		if d, ok := strings.CutPrefix(k, "filter."); ok && d != "" {
			if out == nil {
				out = map[string][]string{}
			}
			out[d] = append(out[d], vs...)
		}
	}
	return out
}

func intParam(w http.ResponseWriter, q map[string][]string, name string, def, lo, hi int) (int, bool) {
	v := q[name]
	if len(v) == 0 || v[0] == "" {
		return def, true
	}
	n, err := strconv.Atoi(v[0])
	if err != nil || n < lo || n > hi {
		invalid(w, name, fmt.Sprintf("a whole number from %d to %d", lo, hi))
		return 0, false
	}
	return n, true
}

func format(w http.ResponseWriter, r *http.Request) (string, bool) {
	f := r.URL.Query().Get("format")
	if f == "" || f == "json" {
		return "json", true
	}
	if _, ok := export.Formats[f]; ok {
		return f, true
	}
	invalid(w, "format", "json, csv or xlsx")
	return "", false
}

func (s *Server) runStandard(w http.ResponseWriter, r *http.Request) {
	tid, c := r.PathValue("tenant_id"), claimsFrom(r.Context())
	std, ok := report.StandardByKey(r.PathValue("key"))
	if !ok {
		problem(w, 404, "not_found", "Unknown report", "")
		return
	}
	q := r.URL.Query()
	fmtName, ok := format(w, r)
	if !ok {
		return
	}
	per, tz, filters := periodFrom(q), q.Get("time_zone"), filtersFrom(q)
	if fmtName != "json" {
		s.sendFile(w, r, func() (*schedule.File, error) {
			return s.Runner.Build(r.Context(), tid, c.Subject, schedule.ReportRef{Standard: std.Key, Filters: filters, Grain: q.Get("grain")}, per, tz, fmtName)
		})
		return
	}
	if std.List {
		limit, ok := intParam(w, q, "limit", 100, 1, 1000)
		if !ok {
			return
		}
		lr, err := s.Engine.List(r.Context(), tid, report.ListRequest{Key: std.Key, Period: per, TimeZone: tz, Filters: filters,
			Limit: limit, Cursor: q.Get("cursor")})
		if err != nil {
			s.fail(w, r, err)
			return
		}
		writeJSON(w, 200, lr)
		return
	}
	limit, ok := intParam(w, q, "limit", 0, 1, semantic.MaxLimit)
	if !ok {
		return
	}
	spec, err := std.SpecFor(report.Params{Period: per, TimeZone: tz, Grain: q.Get("grain"), Compare: q.Get("compare"), Filters: filters, Limit: limit})
	if err != nil {
		invalid(w, "grain", err.Error())
		return
	}
	res, err := s.Engine.Run(r.Context(), tid, spec, report.RunOptions{})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"report": std, "result": res})
}

func readSpec(w http.ResponseWriter, r *http.Request) (semantic.Spec, bool) {
	b, err := io.ReadAll(r.Body)
	if err != nil {
		problem(w, 413, "too_large", "Request body too large", "")
		return semantic.Spec{}, false
	}
	spec, err := semantic.ParseSpec(b)
	if err != nil {
		writeValidation(w, err)
		return spec, false
	}
	return spec, true
}

// query runs a report builder spec (the body is the spec itself).
func (s *Server) query(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	fmtName, ok := format(w, r)
	if !ok {
		return
	}
	spec, ok := readSpec(w, r)
	if !ok {
		return
	}
	if fmtName == "json" {
		res, err := s.Engine.Run(r.Context(), tid, spec, report.RunOptions{})
		if err != nil {
			s.fail(w, r, err)
			return
		}
		writeJSON(w, 200, res)
		return
	}
	s.sendFile(w, r, func() (*schedule.File, error) {
		spec.Limit = 0
		res, err := s.Engine.Run(r.Context(), tid, spec, report.RunOptions{Export: true, Wait: time.Minute})
		if err != nil {
			return nil, err
		}
		return s.fileFromResult(r.Context(), "Report", res, fmtName)
	})
}

// MaxBatch is the most queries one batch may hold.
const MaxBatch = 24

// BatchParallel is how many of a batch's queries run at once.
const BatchParallel = 4

type batchItem struct {
	Key   string          `json:"key"`
	Query json.RawMessage `json:"query"`
}

type batchResult struct {
	Key    string           `json:"key"`
	Result *semantic.Result `json:"result,omitempty"`
	Error  *batchError      `json:"error,omitempty"`
}

type batchError struct {
	Status int                   `json:"status"`
	Detail string                `json:"detail"`
	Errors []semantic.FieldError `json:"errors,omitempty"`
}

var batchKeyRe = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,64}$`)

// queryBatch runs several report specs in one request, for analytics screens that show many
// charts for the same period. A query without a period takes the batch's period; the batch's
// time zone applies to every query. One query failing does not fail the others.
func (s *Server) queryBatch(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	var in struct {
		Period   *semantic.Period `json:"period"`
		TimeZone string           `json:"time_zone"`
		Queries  []batchItem      `json:"queries"`
	}
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil {
		invalid(w, "body", "expected {\"period\", \"time_zone\", \"queries\": [{\"key\", \"query\"}]}: "+err.Error())
		return
	}
	if len(in.Queries) == 0 || len(in.Queries) > MaxBatch {
		invalid(w, "queries", fmt.Sprintf("between 1 and %d queries", MaxBatch))
		return
	}
	if in.TimeZone != "" {
		if _, err := time.LoadLocation(in.TimeZone); err != nil || in.TimeZone == "Local" {
			invalid(w, "time_zone", "unknown time zone")
			return
		}
	}
	seen := map[string]bool{}
	specs := make([]semantic.Spec, len(in.Queries))
	for i, q := range in.Queries {
		field := fmt.Sprintf("queries[%d]", i)
		if !batchKeyRe.MatchString(q.Key) || seen[q.Key] {
			invalid(w, field+".key", "a unique key of letters, digits, _ . : or -")
			return
		}
		seen[q.Key] = true
		spec, err := semantic.ParseSpec(q.Query)
		if err != nil {
			writeValidation(w, &semantic.ValidationError{Problems: []semantic.FieldError{{Field: field + ".query", Message: err.Error()}}})
			return
		}
		if in.Period != nil && spec.Period.Preset == "" && spec.Period.From == "" && spec.Period.To == "" {
			spec.Period = *in.Period
		}
		if in.TimeZone != "" {
			spec.TimeZone = in.TimeZone
		}
		specs[i] = spec
	}
	out := make([]batchResult, len(specs))
	// A screen's queries run side by side (the engine's query slots still cap the database load).
	var wg sync.WaitGroup
	next := make(chan int)
	for range min(BatchParallel, len(specs)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range next {
				s.runBatchQuery(r.Context(), tid, specs[i], in.Queries[i].Key, &out[i])
			}
		}()
	}
	for i := range specs {
		next <- i
	}
	close(next)
	wg.Wait()
	if r.Context().Err() != nil {
		return // the client went away
	}
	writeJSON(w, 200, map[string]any{"results": out})
}

func (s *Server) runBatchQuery(ctx context.Context, tid string, spec semantic.Spec, key string, out *batchResult) {
	out.Key = key
	res, err := s.Engine.Run(ctx, tid, spec, report.RunOptions{Wait: 30 * time.Second})
	if err == nil {
		out.Result = res
		return
	}
	var ve *semantic.ValidationError
	switch {
	case errors.As(err, &ve):
		out.Error = &batchError{Status: 422, Detail: ve.Error(), Errors: ve.Problems}
	case errors.Is(err, report.ErrBusy):
		out.Error = &batchError{Status: 429, Detail: err.Error()}
	case errors.Is(err, report.ErrTimeout):
		out.Error = &batchError{Status: 504, Detail: err.Error()}
	case errors.Is(err, context.Canceled):
	default:
		s.Log.Error("batch query failed", "key", key, "err", err)
		out.Error = &batchError{Status: 500, Detail: "internal error"}
	}
}

func (s *Server) fileFromResult(_ context.Context, title string, res *semantic.Result, fmtName string) (*schedule.File, error) {
	var buf bytes.Buffer
	t := schedule.TableFromResult(title, res)
	if err := export.Write(&buf, fmtName, t); err != nil {
		return nil, err
	}
	return &schedule.File{Title: title, Filename: export.Filename(title, fmtName, s.now()), ContentType: export.Formats[fmtName],
		Content: buf.Bytes(), Rows: len(t.Rows), From: &res.Period.From, To: &res.Period.To}, nil
}

func (s *Server) sendFile(w http.ResponseWriter, r *http.Request, build func() (*schedule.File, error)) {
	f, err := build()
	if err != nil {
		s.fail(w, r, err)
		return
	}
	w.Header().Set("Content-Type", f.ContentType)
	w.Header().Set("Content-Disposition", `attachment; filename="`+f.Filename+`"`)
	w.Header().Set("Content-Length", strconv.Itoa(len(f.Content)))
	w.Header().Set("X-Row-Count", strconv.Itoa(f.Rows))
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(200)
	_, _ = w.Write(f.Content)
}

// --- saved reports ------------------------------------------------------------------------

type savedInput struct {
	Name        string          `json:"name"`
	Description *string         `json:"description"`
	Spec        json.RawMessage `json:"query"`
	Chart       json.RawMessage `json:"chart"`
	Visibility  string          `json:"visibility"`
}

func (s *Server) savedFromInput(w http.ResponseWriter, r *http.Request) (store.SavedReport, bool) {
	var in savedInput
	if !decode(w, r, &in) {
		return store.SavedReport{}, false
	}
	ve := &semantic.ValidationError{}
	in.Name = strings.TrimSpace(in.Name)
	if l := len([]rune(in.Name)); l < 1 || l > 120 {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "name", Message: "1-120 characters"})
	}
	if in.Description != nil && len([]rune(*in.Description)) > 1000 {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "description", Message: "at most 1000 characters"})
	}
	if in.Visibility == "" {
		in.Visibility = "private"
	}
	if in.Visibility != "private" && in.Visibility != "tenant" {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "visibility", Message: "private or tenant"})
	}
	if len(in.Chart) > 4096 {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "chart", Message: "at most 4 KB"})
	}
	spec, err := semantic.ParseSpec(in.Spec)
	if err == nil {
		_, err = s.Engine.Plan(r.Context(), r.PathValue("tenant_id"), spec, false)
	}
	if err != nil {
		var v *semantic.ValidationError
		if !errors.As(err, &v) {
			s.fail(w, r, err)
			return store.SavedReport{}, false
		}
		for _, p := range v.Problems {
			ve.Problems = append(ve.Problems, semantic.FieldError{Field: "query." + p.Field, Message: p.Message})
		}
	}
	if len(ve.Problems) > 0 {
		writeValidation(w, ve)
		return store.SavedReport{}, false
	}
	canon, _ := json.Marshal(spec)
	return store.SavedReport{Name: in.Name, Description: in.Description, Spec: canon, Chart: in.Chart, Visibility: in.Visibility}, true
}

func (s *Server) listSaved(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit, ok := intParam(w, q, "limit", 100, 1, 500)
	if !ok {
		return
	}
	items, err := s.Store.ListSaved(r.Context(), r.PathValue("tenant_id"), claimsFrom(r.Context()).Subject, limit+1, q.Get("after"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var next *string
	if len(items) > limit {
		items = items[:limit]
		n := items[limit-1].Name
		next = &n
	}
	writeJSON(w, 200, map[string]any{"items": nonNil(items), "next_after": next})
}

func (s *Server) createSaved(w http.ResponseWriter, r *http.Request) {
	sr, ok := s.savedFromInput(w, r)
	if !ok {
		return
	}
	sr.OwnerID = claimsFrom(r.Context()).Subject
	out, err := s.Store.CreateSaved(r.Context(), r.PathValue("tenant_id"), sr)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 201, out)
}

func (s *Server) getSaved(w http.ResponseWriter, r *http.Request) {
	out, err := s.Store.GetSaved(r.Context(), r.PathValue("tenant_id"), claimsFrom(r.Context()).Subject, r.PathValue("id"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, out)
}

func (s *Server) updateSaved(w http.ResponseWriter, r *http.Request) {
	c := claimsFrom(r.Context())
	sr, ok := s.savedFromInput(w, r)
	if !ok {
		return
	}
	sr.ID = r.PathValue("id")
	out, err := s.Store.UpdateSaved(r.Context(), r.PathValue("tenant_id"), sr, c.Subject, isAdmin(c))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, out)
}

func (s *Server) deleteSaved(w http.ResponseWriter, r *http.Request) {
	c := claimsFrom(r.Context())
	if err := s.Store.DeleteSaved(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), c.Subject, isAdmin(c)); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(204)
}

func (s *Server) runSaved(w http.ResponseWriter, r *http.Request) {
	tid, c, q := r.PathValue("tenant_id"), claimsFrom(r.Context()), r.URL.Query()
	fmtName, ok := format(w, r)
	if !ok {
		return
	}
	per, tz := periodFrom(q), q.Get("time_zone")
	if fmtName != "json" {
		s.sendFile(w, r, func() (*schedule.File, error) {
			return s.Runner.Build(r.Context(), tid, c.Subject, schedule.ReportRef{SavedID: r.PathValue("id")}, per, tz, fmtName)
		})
		return
	}
	sr, err := s.Store.GetSaved(r.Context(), tid, c.Subject, r.PathValue("id"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	spec, err := semantic.ParseSpec(sr.Spec)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if per.Preset != "" || per.From != "" || per.To != "" {
		spec.Period = per
	}
	if tz != "" {
		spec.TimeZone = tz
	}
	if cmp := q.Get("compare"); cmp != "" {
		spec.Compare = cmp
	}
	res, err := s.Engine.Run(r.Context(), tid, spec, report.RunOptions{})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"saved": sr, "result": res})
}

// --- dashboards -----------------------------------------------------------------------------

type dashInput struct {
	Name        string          `json:"name"`
	Description *string         `json:"description"`
	Widgets     []report.Widget `json:"widgets"`
	Visibility  string          `json:"visibility"`
}

func (s *Server) dashFromInput(w http.ResponseWriter, r *http.Request) (store.CustomDashboard, bool) {
	var in dashInput
	if !decode(w, r, &in) {
		return store.CustomDashboard{}, false
	}
	ve := &semantic.ValidationError{}
	in.Name = strings.TrimSpace(in.Name)
	if l := len([]rune(in.Name)); l < 1 || l > 120 {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "name", Message: "1-120 characters"})
	}
	if in.Description != nil && len([]rune(*in.Description)) > 1000 {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "description", Message: "at most 1000 characters"})
	}
	if in.Visibility == "" {
		in.Visibility = "private"
	}
	if in.Visibility != "private" && in.Visibility != "tenant" {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "visibility", Message: "private or tenant"})
	}
	if err := report.ValidateWidgets(in.Widgets); err != nil {
		var v *semantic.ValidationError
		if errors.As(err, &v) {
			ve.Problems = append(ve.Problems, v.Problems...)
		}
	}
	if len(ve.Problems) > 0 {
		writeValidation(w, ve)
		return store.CustomDashboard{}, false
	}
	b, _ := json.Marshal(in.Widgets)
	return store.CustomDashboard{Name: in.Name, Description: in.Description, Widgets: b, Visibility: in.Visibility}, true
}

func (s *Server) listDashboards(w http.ResponseWriter, r *http.Request) {
	custom, err := s.Store.ListDashboards(r.Context(), r.PathValue("tenant_id"), claimsFrom(r.Context()).Subject)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"builtin": report.Dashboards, "custom": nonNil(custom)})
}

// getDashboard returns a dashboard with every widget's data. key is a
// prebuilt dashboard key or a custom dashboard id.
func (s *Server) getDashboard(w http.ResponseWriter, r *http.Request) {
	tid, c, q := r.PathValue("tenant_id"), claimsFrom(r.Context()), r.URL.Query()
	key := r.PathValue("key")
	var d report.Dashboard
	if uuidRe.MatchString(key) {
		cd, err := s.Store.GetDashboard(r.Context(), tid, c.Subject, key)
		if err != nil {
			s.fail(w, r, err)
			return
		}
		d = report.Dashboard{Key: cd.ID, ID: cd.ID, Title: cd.Name, Widgets: []report.Widget{}}
		if cd.Description != nil {
			d.Description = *cd.Description
		}
		if err := json.Unmarshal(cd.Widgets, &d.Widgets); err != nil {
			s.fail(w, r, err)
			return
		}
	} else {
		var ok bool
		if d, ok = report.DashboardByKey(key); !ok {
			problem(w, 404, "not_found", "Unknown dashboard", "")
			return
		}
	}
	per := periodFrom(q)
	if per.Preset == "" && per.From == "" && per.To == "" {
		per.Preset = "today"
	}
	tz := q.Get("time_zone")
	if tz != "" {
		if _, err := time.LoadLocation(tz); err != nil || tz == "Local" {
			invalid(w, "time_zone", "unknown time zone")
			return
		}
	}
	writeJSON(w, 200, map[string]any{"dashboard": d, "period": per, "widgets": s.Engine.RunDashboard(r.Context(), tid, d, per, tz)})
}

func (s *Server) createDashboard(w http.ResponseWriter, r *http.Request) {
	d, ok := s.dashFromInput(w, r)
	if !ok {
		return
	}
	c := claimsFrom(r.Context())
	out, err := s.Store.SaveDashboard(r.Context(), r.PathValue("tenant_id"), d, c.Subject, isAdmin(c))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 201, out)
}

func (s *Server) updateDashboard(w http.ResponseWriter, r *http.Request) {
	d, ok := s.dashFromInput(w, r)
	if !ok {
		return
	}
	d.ID = r.PathValue("id")
	c := claimsFrom(r.Context())
	out, err := s.Store.SaveDashboard(r.Context(), r.PathValue("tenant_id"), d, c.Subject, isAdmin(c))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, out)
}

func (s *Server) deleteDashboard(w http.ResponseWriter, r *http.Request) {
	c := claimsFrom(r.Context())
	if err := s.Store.DeleteDashboard(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), c.Subject, isAdmin(c)); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(204)
}

// --- schedules, exports and runs ------------------------------------------------------------

// MaxRecipients per schedule or export.
const MaxRecipients = 20

type scheduleInput struct {
	Name       string             `json:"name"`
	Report     schedule.ReportRef `json:"report"`
	Period     string             `json:"period"`
	Format     string             `json:"format"`
	Frequency  string             `json:"frequency"`
	AtTime     string             `json:"at_time"`
	Weekday    *int               `json:"weekday"`
	MonthDay   *int               `json:"month_day"`
	TimeZone   string             `json:"time_zone"`
	Recipients []string           `json:"recipients"`
	Enabled    *bool              `json:"enabled"`
}

// checkRef validates a report reference (and that a saved report is visible to user).
func (s *Server) checkRef(ctx context.Context, tid, user string, ref schedule.ReportRef, ve *semantic.ValidationError) error {
	if err := ref.Validate(); err != nil {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "report", Message: err.Error()})
		return nil
	}
	if ref.SavedID != "" {
		if !uuidRe.MatchString(ref.SavedID) {
			ve.Problems = append(ve.Problems, semantic.FieldError{Field: "report.saved_id", Message: "unknown saved report"})
			return nil
		}
		if _, err := s.Store.GetSaved(ctx, tid, user, ref.SavedID); errors.Is(err, store.ErrNotFound) {
			ve.Problems = append(ve.Problems, semantic.FieldError{Field: "report.saved_id", Message: "unknown saved report"})
		} else if err != nil {
			return err
		}
	}
	if ref.Standard != "" && ref.Grain != "" {
		std, _ := report.StandardByKey(ref.Standard)
		ok := false
		for _, g := range std.Grains {
			ok = ok || g == ref.Grain
		}
		if !ok {
			ve.Problems = append(ve.Problems, semantic.FieldError{Field: "report.grain", Message: fmt.Sprintf("one of %v", std.Grains)})
		}
	}
	if len(ref.Filters) > semantic.MaxFilters {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "report.filters", Message: fmt.Sprintf("at most %d filters", semantic.MaxFilters)})
	}
	return nil
}

// checkRecipients normalises addresses and refuses ones that are not tenant
// users or in the tenant's allowed domains.
func (s *Server) checkRecipients(ctx context.Context, tid string, in []string, ve *semantic.ValidationError) ([]string, error) {
	out := make([]string, 0, len(in))
	seen := map[string]bool{}
	for i, a := range in {
		a = strings.ToLower(strings.TrimSpace(a))
		addr, err := mail.ParseAddress(a)
		if err != nil || addr.Address != a || addr.Name != "" || len(a) > 254 {
			ve.Problems = append(ve.Problems, semantic.FieldError{Field: fmt.Sprintf("recipients[%d]", i), Message: "an e-mail address"})
			continue
		}
		if !seen[a] {
			seen[a] = true
			out = append(out, a)
		}
	}
	if len(out) > MaxRecipients {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "recipients", Message: fmt.Sprintf("at most %d", MaxRecipients)})
	}
	if len(out) == 0 {
		return out, nil
	}
	st, err := s.Store.Settings(ctx, tid)
	if err != nil {
		return nil, err
	}
	bad, err := s.Store.UnknownRecipients(ctx, tid, out, st.AllowedRecipientDomains)
	if err != nil {
		return nil, err
	}
	for _, b := range bad {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "recipients",
			Message: b + " is not a user of this tenant and not in an allowed recipient domain (settings)"})
	}
	return out, nil
}

func (s *Server) scheduleFromInput(w http.ResponseWriter, r *http.Request, user string) (store.Schedule, bool) {
	var in scheduleInput
	if !decode(w, r, &in) {
		return store.Schedule{}, false
	}
	ctx, tid := r.Context(), r.PathValue("tenant_id")
	ve := &semantic.ValidationError{}
	in.Name = strings.TrimSpace(in.Name)
	if l := len([]rune(in.Name)); l < 1 || l > 120 {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "name", Message: "1-120 characters"})
	}
	if err := s.checkRef(ctx, tid, user, in.Report, ve); err != nil {
		s.fail(w, r, err)
		return store.Schedule{}, false
	}
	okPeriod := false
	for _, p := range schedule.SchedulePresets {
		okPeriod = okPeriod || p == in.Period
	}
	if !okPeriod {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "period", Message: "one of " + strings.Join(schedule.SchedulePresets, ", ")})
	}
	if in.Format == "" {
		in.Format = "xlsx"
	}
	if _, ok := export.Formats[in.Format]; !ok {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "format", Message: "csv or xlsx"})
	}
	if in.TimeZone == "" {
		st, err := s.Store.Settings(ctx, tid)
		if err != nil {
			s.fail(w, r, err)
			return store.Schedule{}, false
		}
		in.TimeZone = st.Zone
	}
	if in.Frequency != "weekly" {
		in.Weekday = nil
	}
	if in.Frequency != "monthly" {
		in.MonthDay = nil
	}
	tt := schedule.Timetable{Frequency: in.Frequency, AtTime: in.AtTime, Weekday: in.Weekday, MonthDay: in.MonthDay, TimeZone: in.TimeZone}
	if err := tt.Validate(); err != nil {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "timetable", Message: err.Error()})
	}
	recips, err := s.checkRecipients(ctx, tid, in.Recipients, ve)
	if err != nil {
		s.fail(w, r, err)
		return store.Schedule{}, false
	}
	if len(ve.Problems) > 0 {
		writeValidation(w, ve)
		return store.Schedule{}, false
	}
	enabled := in.Enabled == nil || *in.Enabled
	sc := store.Schedule{Name: in.Name, Period: in.Period, Format: in.Format, Frequency: in.Frequency, AtTime: in.AtTime,
		Weekday: in.Weekday, MonthDay: in.MonthDay, TimeZone: in.TimeZone, Recipients: recips, Enabled: enabled, OwnerID: user}
	sc.Report, _ = json.Marshal(in.Report)
	if enabled {
		next, err := tt.Next(s.now())
		if err != nil {
			invalid(w, "timetable", err.Error())
			return store.Schedule{}, false
		}
		sc.NextRunAt = &next
	}
	return sc, true
}

func (s *Server) listSchedules(w http.ResponseWriter, r *http.Request) {
	items, err := s.Store.ListSchedules(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": nonNil(items)})
}

func (s *Server) createSchedule(w http.ResponseWriter, r *http.Request) {
	if refuseScoped(w, r, "Scheduled reports") { // they run later for everyone they are sent to
		return
	}
	sc, ok := s.scheduleFromInput(w, r, claimsFrom(r.Context()).Subject)
	if !ok {
		return
	}
	out, err := s.Store.SaveSchedule(r.Context(), r.PathValue("tenant_id"), sc)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 201, out)
}

func (s *Server) getSchedule(w http.ResponseWriter, r *http.Request) {
	out, err := s.Store.GetSchedule(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, out)
}

// ownSchedule loads a schedule the caller may change (its owner or an admin).
func (s *Server) ownSchedule(w http.ResponseWriter, r *http.Request) (store.Schedule, bool) {
	c := claimsFrom(r.Context())
	sc, err := s.Store.GetSchedule(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"))
	if err != nil {
		s.fail(w, r, err)
		return sc, false
	}
	if sc.OwnerID != c.Subject && !isAdmin(c) && !c.IsService() {
		problem(w, 403, "forbidden", "Only the schedule's owner or a tenant admin can change it", "")
		return sc, false
	}
	return sc, true
}

func (s *Server) updateSchedule(w http.ResponseWriter, r *http.Request) {
	if refuseScoped(w, r, "Scheduled reports") { // they run later for everyone they are sent to
		return
	}
	old, ok := s.ownSchedule(w, r)
	if !ok {
		return
	}
	sc, ok := s.scheduleFromInput(w, r, old.OwnerID)
	if !ok {
		return
	}
	sc.ID = old.ID
	out, err := s.Store.SaveSchedule(r.Context(), r.PathValue("tenant_id"), sc)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, out)
}

func (s *Server) deleteSchedule(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.ownSchedule(w, r); !ok {
		return
	}
	if err := s.Store.DeleteSchedule(r.Context(), r.PathValue("tenant_id"), r.PathValue("id")); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(204)
}

func (s *Server) runScheduleNow(w http.ResponseWriter, r *http.Request) {
	if refuseScoped(w, r, "Scheduled reports") { // they run later for everyone they are sent to
		return
	}
	if _, ok := s.ownSchedule(w, r); !ok {
		return
	}
	tid := r.PathValue("tenant_id")
	runID, err := s.Runner.RunNow(r.Context(), tid, r.PathValue("id"), claimsFrom(r.Context()).Subject)
	if runID == "" {
		s.fail(w, r, err)
		return
	}
	if err != nil {
		s.Log.Warn("run now failed", "tenant", tid, "schedule", r.PathValue("id"), "err", err)
	}
	s.writeRun(w, r, tid, runID, 201)
}

type exportInput struct {
	Report     schedule.ReportRef `json:"report"`
	Period     semantic.Period    `json:"period"`
	TimeZone   string             `json:"time_zone"`
	Format     string             `json:"format"`
	Recipients []string           `json:"recipients"`
}

// createExport builds a file and keeps it as a run (and e-mails it when
// recipients are given). Large exports should use this instead of ?format=.
func (s *Server) createExport(w http.ResponseWriter, r *http.Request) {
	var in exportInput
	if !decode(w, r, &in) {
		return
	}
	ctx, tid, c := r.Context(), r.PathValue("tenant_id"), claimsFrom(r.Context())
	ve := &semantic.ValidationError{}
	if err := s.checkRef(ctx, tid, c.Subject, in.Report, ve); err != nil {
		s.fail(w, r, err)
		return
	}
	if in.Format == "" {
		in.Format = "xlsx"
	}
	if _, ok := export.Formats[in.Format]; !ok {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "format", Message: "csv or xlsx"})
	}
	recips, err := s.checkRecipients(ctx, tid, in.Recipients, ve)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if len(ve.Problems) > 0 {
		writeValidation(w, ve)
		return
	}
	runID, err := s.Runner.Export(ctx, tid, c.Subject, in.Report, in.Period, in.TimeZone, in.Format, recips)
	if runID == "" {
		s.fail(w, r, err)
		return
	}
	if err != nil {
		var v *semantic.ValidationError
		if errors.As(err, &v) {
			writeValidation(w, v)
			return
		}
		s.Log.Warn("export failed", "tenant", tid, "err", err)
	}
	s.writeRun(w, r, tid, runID, 201)
}

func (s *Server) writeRun(w http.ResponseWriter, r *http.Request, tid, id string, status int) {
	run, err := s.Store.GetRun(r.Context(), tid, id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if !s.ownRun(r, run) {
		problem(w, 404, "not_found", "Not found", "")
		return
	}
	writeJSON(w, status, run)
}

// ownRun: everyone sees every run, except a limited supervisor, who sees only their own.
func (s *Server) ownRun(r *http.Request, run store.Run) bool {
	return report.ScopeFrom(r.Context()) == nil || run.RequestedBy == claimsFrom(r.Context()).Subject
}

func (s *Server) listRuns(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit, ok := intParam(w, q, "limit", 50, 1, 200)
	if !ok {
		return
	}
	sid := q.Get("schedule_id")
	if sid != "" && !uuidRe.MatchString(sid) {
		invalid(w, "schedule_id", "a schedule id")
		return
	}
	var before *time.Time
	if b := q.Get("before"); b != "" {
		t, err := time.Parse(time.RFC3339Nano, b)
		if err != nil {
			invalid(w, "before", "an RFC 3339 time (the next_before of the previous page)")
			return
		}
		before = &t
	}
	mine := ""
	if report.ScopeFrom(r.Context()) != nil { // a limited supervisor sees only their own exports
		mine = claimsFrom(r.Context()).Subject
	}
	items, err := s.Store.ListRuns(r.Context(), r.PathValue("tenant_id"), sid, limit+1, before, mine)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var next *string
	if len(items) > limit {
		items = items[:limit]
		n := items[limit-1].StartedAt.UTC().Format(time.RFC3339Nano)
		next = &n
	}
	writeJSON(w, 200, map[string]any{"items": nonNil(items), "next_before": next})
}

func (s *Server) getRun(w http.ResponseWriter, r *http.Request) {
	s.writeRun(w, r, r.PathValue("tenant_id"), r.PathValue("id"), 200)
}

func (s *Server) downloadRun(w http.ResponseWriter, r *http.Request) {
	run, content, err := s.Store.RunContent(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if !s.ownRun(r, run) {
		problem(w, 404, "not_found", "Not found", "")
		return
	}
	if run.Status != "succeeded" || run.Filename == nil || run.ContentType == nil {
		problem(w, 409, "not_ready", "This run has no file", "status "+run.Status)
		return
	}
	w.Header().Set("Content-Type", *run.ContentType)
	w.Header().Set("Content-Disposition", `attachment; filename="`+*run.Filename+`"`)
	w.Header().Set("Content-Length", strconv.Itoa(len(content)))
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(200)
	_, _ = w.Write(content)
}

// --- analytics ---------------------------------------------------------------------------------

type askInput struct {
	Question string `json:"question"`
	TimeZone string `json:"time_zone"`
}

func (s *Server) ask(w http.ResponseWriter, r *http.Request) {
	if s.Asker == nil {
		problem(w, 503, "analytics_unavailable", "Plain-language analytics is not configured", "Set AI_GATEWAY_URL on the reporting service.")
		return
	}
	var in askInput
	if !decode(w, r, &in) {
		return
	}
	tid, c := r.PathValue("tenant_id"), claimsFrom(r.Context())
	ans, err := s.Asker.Ask(r.Context(), tid, c.Subject, r.Header.Get("X-AI-Gateway-Token"), in.Question, in.TimeZone)
	if ans == nil {
		s.fail(w, r, err)
		return
	}
	if err != nil {
		s.Log.Warn("analytics question failed", "tenant", tid, "status", ans.Status, "err", err)
	}
	writeJSON(w, 200, ans)
}

func (s *Server) listQuestions(w http.ResponseWriter, r *http.Request) {
	q, c := r.URL.Query(), claimsFrom(r.Context())
	limit, ok := intParam(w, q, "limit", 50, 1, 200)
	if !ok {
		return
	}
	all := q.Get("all") == "true" && isAdmin(c)
	items, err := s.Store.ListQuestions(r.Context(), r.PathValue("tenant_id"), c.Subject, all, limit)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": nonNil(items)})
}

// --- settings and status -------------------------------------------------------------------------

func (s *Server) getSettings(w http.ResponseWriter, r *http.Request) {
	st, err := s.Store.Settings(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, st)
}

var domainRe = regexp.MustCompile(`^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)

func (s *Server) putSettings(w http.ResponseWriter, r *http.Request) {
	var in store.Settings
	if !decode(w, r, &in) {
		return
	}
	ve := &semantic.ValidationError{}
	if _, err := time.LoadLocation(in.TimeZone); err != nil || in.TimeZone == "" || in.TimeZone == "Local" {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "time_zone", Message: "an IANA time zone such as Asia/Dubai"})
	}
	if in.WeekStart < 0 || in.WeekStart > 6 {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "week_start", Message: "0-6 (0 = Sunday, 1 = Monday)"})
	}
	if in.RetentionDays < 30 || in.RetentionDays > 3660 {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "retention_days", Message: "30-3660"})
	}
	if len(in.AllowedRecipientDomains) > 20 {
		ve.Problems = append(ve.Problems, semantic.FieldError{Field: "allowed_recipient_domains", Message: "at most 20"})
	}
	for i, d := range in.AllowedRecipientDomains {
		in.AllowedRecipientDomains[i] = strings.ToLower(strings.TrimSpace(d))
		if !domainRe.MatchString(in.AllowedRecipientDomains[i]) {
			ve.Problems = append(ve.Problems, semantic.FieldError{Field: fmt.Sprintf("allowed_recipient_domains[%d]", i), Message: "a domain name such as example.com"})
		}
	}
	if in.AllowedRecipientDomains == nil {
		in.AllowedRecipientDomains = []string{}
	}
	if id := in.OfficeHoursScheduleID; id != nil && *id != "" {
		ok := uuidRe.MatchString(*id)
		if ok {
			var err error
			if ok, err = s.Store.ScheduleExists(r.Context(), r.PathValue("tenant_id"), *id); err != nil {
				s.fail(w, r, err)
				return
			}
		}
		if !ok {
			ve.Problems = append(ve.Problems, semantic.FieldError{Field: "office_hours_schedule_id",
				Message: "the id of one of the company's business-hours schedules, or \"\" for automatic"})
		}
	}
	if len(ve.Problems) > 0 {
		writeValidation(w, ve)
		return
	}
	out, err := s.Store.PutSettings(r.Context(), r.PathValue("tenant_id"), in)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, out)
}

func (s *Server) ingestStatus(w http.ResponseWriter, _ *http.Request) {
	if s.Ingest == nil {
		writeJSON(w, 200, map[string]any{"enabled": false, "feeds": []any{}})
		return
	}
	writeJSON(w, 200, map[string]any{"enabled": true, "feeds": s.Ingest.Status()})
}

// --- helpers ---------------------------------------------------------------------------------------

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			problem(w, 413, "too_large", "Request body too large", "")
			return false
		}
		writeValidation(w, &semantic.ValidationError{Problems: []semantic.FieldError{{Field: "body", Message: err.Error()}}})
		return false
	}
	return true
}

// fail maps an error to a problem response.
func (s *Server) fail(w http.ResponseWriter, r *http.Request, err error) {
	var ve *semantic.ValidationError
	var pe *pgconn.PgError
	switch {
	case err == nil:
		problem(w, 500, "internal", "Internal error", "")
	case errors.As(err, &ve):
		writeValidation(w, ve)
	case errors.Is(err, store.ErrNotFound):
		problem(w, 404, "not_found", "Not found", "")
	case errors.Is(err, store.ErrConflict):
		problem(w, 409, "conflict", "A report or dashboard with this name already exists", "")
	case errors.Is(err, report.ErrBusy):
		w.Header().Set("Retry-After", "2")
		problem(w, 429, "busy", "Too many reports are running", err.Error())
	case errors.Is(err, report.ErrTimeout):
		problem(w, 504, "report_timeout", "The report took too long", err.Error())
	case errors.As(err, &pe) && pe.Code == "23514":
		problem(w, 422, "invalid", "A value is out of range", pe.ConstraintName)
	case errors.Is(err, context.Canceled):
		problem(w, 499, "canceled", "Request canceled", "")
	default:
		s.Log.Error("request failed", "method", r.Method, "path", r.URL.Path, "err", err)
		problem(w, 500, "internal", "Internal error", "")
	}
}

func invalid(w http.ResponseWriter, field, msg string) {
	writeValidation(w, &semantic.ValidationError{Problems: []semantic.FieldError{{Field: field, Message: msg}}})
}

func writeValidation(w http.ResponseWriter, err error) {
	var ve *semantic.ValidationError
	if !errors.As(err, &ve) {
		ve = &semantic.ValidationError{Problems: []semantic.FieldError{{Field: "query", Message: err.Error()}}}
	}
	problemExt(w, 422, "invalid", "Invalid request", ve.Error(), map[string]any{"errors": ve.Problems})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func problem(w http.ResponseWriter, status int, code, title, detail string) {
	problemExt(w, status, code, title, detail, nil)
}

func problemExt(w http.ResponseWriter, status int, code, title, detail string, ext map[string]any) {
	b := map[string]any{"type": "https://zenconnect.dev/errors/" + code, "title": title, "status": status, "code": code}
	if detail != "" {
		b["detail"] = detail
	}
	for k, v := range ext {
		b[k] = v
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(b)
}
