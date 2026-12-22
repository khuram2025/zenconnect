// Package server is services/ops' HTTP API (openapi.yaml). The console reaches it through web-admin's
// proxy (/api/v1/svc/ops/...) with a token minted for the signed-in user (audience "ops").
//
// Company routes live under /api/v1/tenants/{tenant_id}/. The appliance-wide parts (service health,
// logs, support bundle, backups, licence, site alerts) are shown only to the site company's
// administrators on a one-company appliance, or to platform administrators.
package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/ops/internal/alerts"
	"github.com/khuram2025/zenconnect/services/ops/internal/auth"
	"github.com/khuram2025/zenconnect/services/ops/internal/bundle"
	"github.com/khuram2025/zenconnect/services/ops/internal/cfgsync"
	"github.com/khuram2025/zenconnect/services/ops/internal/history"
	"github.com/khuram2025/zenconnect/services/ops/internal/licence"
	"github.com/khuram2025/zenconnect/services/ops/internal/logs"
	"github.com/khuram2025/zenconnect/services/ops/internal/metrics"
	"github.com/khuram2025/zenconnect/services/ops/internal/probe"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
)

// Server holds the parts the API serves.
type Server struct {
	Verifier     *auth.Verifier
	DB           *store.DB
	Collector    *probe.Collector
	Engine       *alerts.Engine
	Alerts       *alerts.PGStore
	Logs         *logs.Store
	Licence      *licence.Manager
	Backups      *probe.BackupSource
	Config       *cfgsync.Service
	StatusPage   *history.Status
	Log          *slog.Logger
	Version      string
	Hostname     string
	Deployment   string // appliance (one company) or multi
	SiteCompany  string // OPS_SITE_COMPANY; "" = the oldest company
	MetricsToken string // optional bearer for /metrics
	OwnMetrics   []string
	Ready        func() bool
	LastCollect  func() time.Duration
}

var uuidRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

type ctxKey struct{}

func claims(r *http.Request) *auth.Claims {
	c, _ := r.Context().Value(ctxKey{}).(*auth.Claims)
	return c
}

func problem(w http.ResponseWriter, status int, code, title, detail string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"type": "about:blank", "status": status, "code": code, "title": title, "detail": detail})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *Server) internal(w http.ResponseWriter, r *http.Request, err error) {
	if s.Log != nil {
		s.Log.Error("request failed", "path", r.URL.Path, "err", err)
	}
	problem(w, 500, "internal", "Something went wrong", "Reference "+r.Header.Get("X-Correlation-Id"))
}

type access struct {
	roles []string // any of these
	site  bool     // appliance-wide data: site company admins or platform admins only
}

var (
	admins      = access{roles: []string{"tenant_admin", "platform_admin"}}
	supervisors = access{roles: []string{"tenant_admin", "supervisor", "platform_admin"}}
	anyone      = access{roles: []string{"tenant_admin", "supervisor", "agent", "developer", "quality", "integration_admin", "auditor", "platform_admin"}}
	// Auditors (migration 116) read the settings history and export; they never revert or import.
	readers    = access{roles: []string{"tenant_admin", "auditor", "platform_admin"}}
	siteAdmins = access{roles: []string{"tenant_admin", "platform_admin"}, site: true}
	siteView   = access{roles: []string{"tenant_admin", "supervisor", "platform_admin"}, site: true}
)

// siteCompany returns the company that owns the appliance.
func (s *Server) siteCompany(ctx context.Context) string {
	if s.SiteCompany != "" {
		return s.SiteCompany
	}
	cs, err := s.DB.Companies(ctx)
	if err != nil || len(cs) == 0 {
		return ""
	}
	return cs[0].ID
}

// seesSite reports whether the caller may see the appliance-wide parts.
func (s *Server) seesSite(r *http.Request, tid string) bool {
	c := claims(r)
	if c == nil {
		return false
	}
	if c.HasRole("platform_admin") {
		return true
	}
	return s.Deployment != "multi" && tid == s.siteCompany(r.Context())
}

func (s *Server) authed(a access, h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok || tok == "" {
			problem(w, 401, "unauthorized", "Missing bearer token", "")
			return
		}
		c, err := s.Verifier.Verify(r.Context(), tok)
		if err != nil {
			problem(w, 401, "unauthorized", "Invalid token", "")
			return
		}
		tid := r.PathValue("tenant_id")
		if !uuidRe.MatchString(tid) {
			problem(w, 404, "not_found", "Unknown company", "")
			return
		}
		if !c.HasRole("platform_admin") && c.TenantID != tid {
			problem(w, 403, "forbidden", "Token is not for this company", "")
			return
		}
		okRole := false
		for _, role := range a.roles {
			okRole = okRole || c.HasRole(role)
		}
		if !okRole {
			problem(w, 403, "forbidden", "You do not have access to this", "")
			return
		}
		r = r.WithContext(context.WithValue(r.Context(), ctxKey{}, c))
		if a.site && !s.seesSite(r, tid) {
			problem(w, 403, "forbidden", "Appliance-wide settings", "Only the appliance's own administrators can see this.")
			return
		}
		h(w, r)
	}
}

func actor(r *http.Request) string {
	if c := claims(r); c != nil && uuidRe.MatchString(c.Subject) {
		return c.Subject
	}
	return ""
}

// Routes returns the handler.
func (s *Server) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })
	mux.HandleFunc("GET /readyz", s.readyz)
	mux.HandleFunc("GET /metrics", s.metrics)
	// No sign-in: web-admin passes it on to anybody while an administrator has the page turned on.
	mux.HandleFunc("GET /public/status", s.publicStatus)

	t := "/api/v1/tenants/{tenant_id}/"
	mux.HandleFunc("GET "+t+"system/status", s.authed(supervisors, s.status))
	mux.HandleFunc("GET "+t+"system/metrics", s.authed(siteView, s.metricHistory))
	mux.HandleFunc("GET "+t+"system/status-page", s.authed(siteView, s.statusPageGet))
	mux.HandleFunc("PUT "+t+"system/status-page", s.authed(siteAdmins, s.statusPagePut))
	mux.HandleFunc("POST "+t+"system/status-page/notices", s.authed(siteAdmins, s.noticeSave))
	mux.HandleFunc("PUT "+t+"system/status-page/notices/{id}", s.authed(siteAdmins, s.noticeSave))
	mux.HandleFunc("DELETE "+t+"system/status-page/notices/{id}", s.authed(siteAdmins, s.noticeDelete))
	mux.HandleFunc("GET "+t+"system/alerts", s.authed(supervisors, s.alertList))
	mux.HandleFunc("POST "+t+"system/alerts/{id}/ack", s.authed(supervisors, s.alertAck))
	mux.HandleFunc("GET "+t+"system/alert-rules", s.authed(supervisors, s.alertRules))
	mux.HandleFunc("GET "+t+"system/channels", s.authed(admins, s.channelList))
	mux.HandleFunc("POST "+t+"system/channels", s.authed(admins, s.channelCreate))
	mux.HandleFunc("PATCH "+t+"system/channels/{id}", s.authed(admins, s.channelUpdate))
	mux.HandleFunc("DELETE "+t+"system/channels/{id}", s.authed(admins, s.channelDelete))
	mux.HandleFunc("GET "+t+"system/notifications", s.authed(admins, s.notificationList))
	mux.HandleFunc("GET "+t+"system/logs", s.authed(siteAdmins, s.logSearch))
	mux.HandleFunc("GET "+t+"system/support-bundle", s.authed(siteAdmins, s.supportBundle))
	mux.HandleFunc("GET "+t+"system/backups", s.authed(siteView, s.backups))
	mux.HandleFunc("GET "+t+"system/licence", s.authed(siteView, s.licenceGet))
	mux.HandleFunc("POST "+t+"system/licence", s.authed(siteAdmins, s.licenceInstall))
	mux.HandleFunc("DELETE "+t+"system/licence/{id}", s.authed(siteAdmins, s.licenceRemove))
	mux.HandleFunc("GET "+t+"system/licence/check", s.authed(anyone, s.licenceCheck))
	mux.HandleFunc("GET "+t+"config/tables", s.authed(readers, s.configTables))
	mux.HandleFunc("GET "+t+"config/changes", s.authed(readers, s.changeList))
	mux.HandleFunc("GET "+t+"config/changes/{id}", s.authed(readers, s.changeGet))
	mux.HandleFunc("POST "+t+"config/changes/{id}/revert", s.authed(admins, s.changeRevert))
	mux.HandleFunc("GET "+t+"config/export", s.authed(readers, s.configExport))
	mux.HandleFunc("POST "+t+"config/import", s.authed(admins, s.configImport))
	mux.HandleFunc("GET "+t+"config/imports", s.authed(readers, s.importList))
	return mux
}

func (s *Server) readyz(w http.ResponseWriter, r *http.Request) {
	db := s.DB != nil && s.DB.Ready(r.Context())
	checked := s.Ready == nil || s.Ready()
	st := map[string]any{"status": "ok", "db": db, "checked": checked}
	if !db || !checked {
		st["status"] = "degraded"
		writeJSON(w, 503, st)
		return
	}
	writeJSON(w, 200, st)
}

func (s *Server) licenceFigures(ctx context.Context) (map[string]int, map[string]int) {
	if s.Licence == nil {
		return nil, nil
	}
	st, err := s.Licence.Status(ctx)
	if err != nil {
		return nil, nil
	}
	return st.Limits, st.Usage
}

func (s *Server) metricsText(ctx context.Context) []byte {
	var b bytes.Buffer
	x := metrics.Extra{OwnMetrics: s.OwnMetrics}
	if s.Engine != nil {
		x.Open = s.Engine.Open()
	}
	if s.Logs != nil {
		x.LogStats = s.Logs.Stats()
	}
	if s.LastCollect != nil {
		x.CollectTime = s.LastCollect()
	}
	x.LicenceLimits, x.LicenceUsage = s.licenceFigures(ctx)
	metrics.Write(&b, s.Collector.Last(), x)
	return b.Bytes()
}

func (s *Server) metrics(w http.ResponseWriter, r *http.Request) {
	if s.MetricsToken != "" {
		if tok, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer "); tok != s.MetricsToken {
			problem(w, 401, "unauthorized", "Metrics need the metrics token", "")
			return
		}
	}
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	_, _ = w.Write(s.metricsText(r.Context()))
}

// --- status ---

func (s *Server) status(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	snap := s.Collector.Last()
	if snap == nil {
		problem(w, 503, "starting", "Still checking", "The first check of the appliance has not finished yet. Try again in a few seconds.")
		return
	}
	site := s.seesSite(r, tid)
	out := map[string]any{"at": snap.At, "site": site, "hostname": s.Hostname, "version": s.Version}
	trunks := []probe.Trunk{}
	for _, x := range snap.Trunks {
		if x.TenantID == tid {
			trunks = append(trunks, x)
		}
	}
	queues := []probe.Queue{}
	for _, x := range snap.Queues {
		if x.TenantID == tid {
			queues = append(queues, x)
		}
	}
	sort.Slice(queues, func(i, j int) bool { return queues[i].Name < queues[j].Name })
	conns := []probe.Connector{}
	for _, x := range snap.Connectors {
		if x.TenantID == tid {
			conns = append(conns, x)
		}
	}
	ais := []probe.AIProvider{}
	for _, x := range snap.AIProviders {
		if x.TenantID == tid || (site && x.TenantID == "") {
			ais = append(ais, x)
		}
	}
	var audit *probe.AuditCheck
	for _, x := range snap.AuditChecks {
		if x.TenantID == tid {
			a := x
			audit = &a
		}
	}
	out["trunks"], out["queues"], out["connectors"], out["ai_providers"], out["audit_check"] = trunks, queues, conns, ais, audit
	open := []alerts.Alert{}
	if s.Engine != nil {
		for _, a := range s.Engine.Open() {
			if a.TenantID == tid || (site && a.TenantID == "") {
				open = append(open, a)
			}
		}
	}
	out["alerts_firing"] = open
	if site {
		out["services"] = snap.Services
		out["load"], out["standby"] = snap.Load, snap.Pair
		out["postgres"], out["nats"], out["disks"], out["certificates"] = snap.Postgres, snap.NATS, snap.Disks, snap.Certs
		out["backups"], out["licence"] = snap.Backups, snap.Licence
		out["collect_errors"] = snap.CollectErrors
		if s.Logs != nil {
			out["logs"] = s.Logs.Stats()
		}
	}
	writeJSON(w, 200, out)
}

// --- alerts ---

func (s *Server) scopeFor(r *http.Request, tid string) store.Scope {
	return store.Scope{Tenant: tid, Site: s.seesSite(r, tid)}
}

func (s *Server) alertList(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	before, _ := strconv.ParseInt(r.URL.Query().Get("before"), 10, 64)
	state := r.URL.Query().Get("state")
	if state != "" && state != "firing" && state != "resolved" {
		problem(w, 400, "bad_request", "state must be firing or resolved", "")
		return
	}
	items, err := s.Alerts.History(r.Context(), s.scopeFor(r, tid), state, limit, before)
	if err != nil {
		s.internal(w, r, err)
		return
	}
	if items == nil {
		items = []alerts.Alert{}
	}
	next := ""
	if len(items) == limit {
		next = strconv.FormatInt(items[len(items)-1].ID, 10)
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_before": next})
}

func (s *Server) alertAck(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		problem(w, 404, "not_found", "No such alert", "")
		return
	}
	now := time.Now().UTC()
	ok, err := s.Alerts.Acknowledge(r.Context(), s.scopeFor(r, tid), id, actor(r), now)
	if err != nil {
		s.internal(w, r, err)
		return
	}
	if !ok {
		problem(w, 409, "not_open", "Not acknowledged", "The alert is resolved, already acknowledged, or not yours to see.")
		return
	}
	s.Engine.Acknowledged(id, actor(r), now)
	writeJSON(w, 200, map[string]any{"id": id, "acked_at": now})
}

func (s *Server) alertRules(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, 200, map[string]any{"items": alerts.Catalogue(), "thresholds": alerts.DefaultThresholds()})
}

// --- channels ---

var chanKinds = map[string]bool{"email": true, "teams": true, "snmp": true, "syslog": true}
var emailRE = regexp.MustCompile(`^[^@\s]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$`)
var hostPortRE = regexp.MustCompile(`^[A-Za-z0-9.-]{1,200}(:[0-9]{1,5})?$`)
var sevs = map[string]bool{"info": true, "warning": true, "critical": true}

type chanIn struct {
	Kind        *string `json:"kind"`
	Name        *string `json:"name"`
	Target      *string `json:"target"`
	MinSeverity *string `json:"min_severity"`
	Enabled     *bool   `json:"enabled"`
}

type fieldErr struct {
	Field   string `json:"field"`
	Message string `json:"message"`
}

func invalid(w http.ResponseWriter, errs []fieldErr) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(422)
	_ = json.NewEncoder(w).Encode(map[string]any{"status": 422, "code": "validation", "title": "Check the highlighted fields", "errors": errs})
}

func checkTarget(kind, target string) string {
	switch kind {
	case "email":
		if !emailRE.MatchString(target) {
			return "Enter an e-mail address."
		}
	case "teams":
		if !strings.HasPrefix(target, "https://") || len(target) > 1000 {
			return "Paste the Teams workflow or incoming webhook address (https://...)."
		}
	case "snmp", "syslog":
		if !hostPortRE.MatchString(target) {
			return "Enter a host name or address, optionally with :port."
		}
	}
	return ""
}

func hint(kind, target string) string {
	if kind != "teams" {
		return target
	}
	host := strings.TrimPrefix(target, "https://")
	host, _, _ = strings.Cut(host, "/")
	return host + "/…"
}

// delivery says what happens to a kind of channel's messages: "sent", or "mocked" (written down only).
func delivery(kind string) string {
	if alerts.Sends(kind) {
		return "sent"
	}
	return "mocked"
}

func (s *Server) channelList(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	cs, err := alerts.Channels(r.Context(), s.DB, s.scopeFor(r, tid))
	if err != nil {
		s.internal(w, r, err)
		return
	}
	type item struct {
		alerts.Channel
		Delivery string `json:"delivery"`
	}
	items := make([]item, 0, len(cs))
	for _, c := range cs {
		if c.Kind == "teams" {
			c.Target = ""
		}
		items = append(items, item{c, delivery(c.Kind)})
	}
	writeJSON(w, 200, map[string]any{"items": items})
}

func readJSON(r *http.Request, v any, max int64) error {
	dec := json.NewDecoder(io.LimitReader(r.Body, max))
	dec.DisallowUnknownFields()
	return dec.Decode(v)
}

func (s *Server) channelCreate(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	var in chanIn
	if err := readJSON(r, &in, 16<<10); err != nil {
		problem(w, 400, "bad_request", "The request body is not valid", err.Error())
		return
	}
	var errs []fieldErr
	kind, name, target, minSev := deref(in.Kind), strings.TrimSpace(deref(in.Name)), strings.TrimSpace(deref(in.Target)), deref(in.MinSeverity)
	if minSev == "" {
		minSev = "warning"
	}
	if !chanKinds[kind] {
		errs = append(errs, fieldErr{"kind", "Choose e-mail, Teams, SNMP or syslog."})
	} else if m := checkTarget(kind, target); m != "" {
		errs = append(errs, fieldErr{"target", m})
	}
	if name == "" || len(name) > 80 {
		errs = append(errs, fieldErr{"name", "Give the channel a name (at most 80 characters)."})
	}
	if !sevs[minSev] {
		errs = append(errs, fieldErr{"min_severity", "Choose info, warning or critical."})
	}
	if len(errs) > 0 {
		invalid(w, errs)
		return
	}
	site := r.URL.Query().Get("scope") == "site"
	if site && !s.seesSite(r, tid) {
		problem(w, 403, "forbidden", "Appliance-wide settings", "Only the appliance's own administrators can add appliance channels.")
		return
	}
	enabled := in.Enabled == nil || *in.Enabled
	var id string
	sc := store.Scope{Tenant: tid, Actor: actor(r), Site: site}
	err := s.DB.Tx(r.Context(), sc, func(tx pgx.Tx) error {
		var tenant, plain, secret any = tid, target, nil
		if site {
			tenant = nil
		}
		if kind == "teams" {
			plain, secret = nil, target
		}
		var by any
		if a := actor(r); a != "" {
			by = a
		}
		return tx.QueryRow(r.Context(), `INSERT INTO ops_notify_channels (tenant_id, kind, name, target, secret_target, target_hint, min_severity, enabled, created_by)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id::text`, tenant, kind, name, plain, secret, hint(kind, target), minSev, enabled, by).Scan(&id)
	})
	if err != nil {
		s.internal(w, r, err)
		return
	}
	writeJSON(w, 201, map[string]any{"id": id, "kind": kind, "name": name, "target_hint": hint(kind, target), "min_severity": minSev, "enabled": enabled, "delivery": delivery(kind)})
}

func deref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func (s *Server) channelUpdate(w http.ResponseWriter, r *http.Request) {
	tid, id := r.PathValue("tenant_id"), r.PathValue("id")
	if !uuidRe.MatchString(id) {
		problem(w, 404, "not_found", "No such channel", "")
		return
	}
	var in chanIn
	if err := readJSON(r, &in, 16<<10); err != nil || in.Kind != nil {
		problem(w, 400, "bad_request", "The request body is not valid", "kind cannot be changed; delete the channel and add a new one")
		return
	}
	var errs []fieldErr
	if in.Name != nil && (strings.TrimSpace(*in.Name) == "" || len(*in.Name) > 80) {
		errs = append(errs, fieldErr{"name", "Give the channel a name (at most 80 characters)."})
	}
	if in.MinSeverity != nil && !sevs[*in.MinSeverity] {
		errs = append(errs, fieldErr{"min_severity", "Choose info, warning or critical."})
	}
	if len(errs) > 0 {
		invalid(w, errs)
		return
	}
	found := false
	err := s.DB.Tx(r.Context(), store.Scope{Tenant: tid, Actor: actor(r), Site: s.seesSite(r, tid)}, func(tx pgx.Tx) error {
		var kind string
		if err := tx.QueryRow(r.Context(), "SELECT kind FROM ops_notify_channels WHERE id = $1 FOR UPDATE", id).Scan(&kind); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil
			}
			return err
		}
		found = true
		if in.Target != nil {
			t := strings.TrimSpace(*in.Target)
			if m := checkTarget(kind, t); m != "" {
				return &valErr{[]fieldErr{{"target", m}}}
			}
			var plain, secret any = t, nil
			if kind == "teams" {
				plain, secret = nil, t
			}
			if _, err := tx.Exec(r.Context(), "UPDATE ops_notify_channels SET target = $2, secret_target = $3, target_hint = $4, updated_at = now() WHERE id = $1", id, plain, secret, hint(kind, t)); err != nil {
				return err
			}
		}
		_, err := tx.Exec(r.Context(), `UPDATE ops_notify_channels SET name = coalesce($2, name), min_severity = coalesce($3, min_severity),
			enabled = coalesce($4, enabled), updated_at = now() WHERE id = $1`, id, trimPtr(in.Name), in.MinSeverity, in.Enabled)
		return err
	})
	var ve *valErr
	if errors.As(err, &ve) {
		invalid(w, ve.errs)
		return
	}
	if err != nil {
		s.internal(w, r, err)
		return
	}
	if !found {
		problem(w, 404, "not_found", "No such channel", "")
		return
	}
	w.WriteHeader(204)
}

type valErr struct{ errs []fieldErr }

func (v *valErr) Error() string { return "validation" }

func trimPtr(p *string) any {
	if p == nil {
		return nil
	}
	return strings.TrimSpace(*p)
}

func (s *Server) channelDelete(w http.ResponseWriter, r *http.Request) {
	tid, id := r.PathValue("tenant_id"), r.PathValue("id")
	if !uuidRe.MatchString(id) {
		problem(w, 404, "not_found", "No such channel", "")
		return
	}
	var n int64
	err := s.DB.Tx(r.Context(), store.Scope{Tenant: tid, Actor: actor(r), Site: s.seesSite(r, tid)}, func(tx pgx.Tx) error {
		ct, err := tx.Exec(r.Context(), "DELETE FROM ops_notify_channels WHERE id = $1", id)
		n = ct.RowsAffected()
		return err
	})
	if err != nil {
		s.internal(w, r, err)
		return
	}
	if n == 0 {
		problem(w, 404, "not_found", "No such channel", "")
		return
	}
	w.WriteHeader(204)
}

func (s *Server) notificationList(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	type item struct {
		ID         int64     `json:"id"`
		AlertID    int64     `json:"alert_id"`
		Kind       string    `json:"kind"`
		Transition string    `json:"transition"`
		Status     string    `json:"status"` // queued (with the mail service), sent, failed, mocked
		Error      string    `json:"error,omitempty"`
		Rendered   string    `json:"rendered"`
		CreatedAt  time.Time `json:"created_at"`
		Channel    string    `json:"channel"`
	}
	items := []item{}
	err := s.DB.Tx(r.Context(), s.scopeFor(r, tid), func(tx pgx.Tx) error {
		// An e-mail's state is the mail queue's (kept 30 days there).
		rows, err := tx.Query(r.Context(), `SELECT n.id, n.alert_id, n.kind, n.transition,
				CASE m.status WHEN 'accepted' THEN 'sent' WHEN 'failed' THEN 'failed' WHEN 'cancelled' THEN 'failed' ELSE n.status END,
				coalesce(n.error, m.reason, ''), n.rendered, n.created_at, coalesce(c.name, '')
			FROM ops_notifications n LEFT JOIN ops_notify_channels c ON c.id = n.channel_id
			LEFT JOIN zc_mail_outbox m ON m.tenant_id = n.mail_tenant AND m.id = n.mail_id ORDER BY n.id DESC LIMIT 100`)
		if err != nil {
			return err
		}
		items, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (item, error) {
			var x item
			err := r.Scan(&x.ID, &x.AlertID, &x.Kind, &x.Transition, &x.Status, &x.Error, &x.Rendered, &x.CreatedAt, &x.Channel)
			return x, err
		})
		return err
	})
	if err != nil {
		s.internal(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items})
}

// --- logs and support bundle ---

func (s *Server) logSearch(w http.ResponseWriter, r *http.Request) {
	qv := r.URL.Query()
	q := logs.Query{Service: qv.Get("service"), Level: qv.Get("level"), Text: qv.Get("q")}
	if q.Level != "" && q.Level != "error" && q.Level != "warn" && q.Level != "info" && q.Level != "debug" {
		problem(w, 400, "bad_request", "level must be error, warn, info or debug", "")
		return
	}
	if len(q.Text) > 200 {
		problem(w, 400, "bad_request", "The search text is too long", "")
		return
	}
	if v := qv.Get("since"); v != "" {
		t, err := time.Parse(time.RFC3339, v)
		if err != nil {
			problem(w, 400, "bad_request", "since must be an RFC 3339 time", "")
			return
		}
		q.Since = t
	}
	q.Limit, _ = strconv.Atoi(qv.Get("limit"))
	items := s.Logs.Search(q)
	if items == nil {
		items = []logs.Entry{}
	}
	writeJSON(w, 200, map[string]any{"items": items, "services": s.Logs.Services(), "stats": s.Logs.Stats()})
}

func (s *Server) supportBundle(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	in := bundle.Input{GeneratedAt: time.Now().UTC(), Version: s.Version, Snapshot: s.Collector.Last(), Metrics: s.metricsText(ctx)}
	if s.Licence != nil {
		in.ApplianceID = s.Licence.ApplianceID
		if st, err := s.Licence.Status(ctx); err == nil {
			in.LicenceState, in.LicenceDays = st.State, st.DaysLeft
		}
	}
	if s.Alerts != nil {
		in.Alerts, _ = s.Alerts.History(ctx, store.Scope{Site: true, Tenant: r.PathValue("tenant_id")}, "", 200, 0)
	}
	in.Logs = s.Logs.Search(logs.Query{Level: "warn", Limit: 1000})
	if s.Backups != nil {
		in.BackupRuns, _ = s.Backups.Runs(ctx, 30)
	}
	in.ConfigCounts = map[string]int{}
	_ = s.DB.Tx(ctx, store.Scope{Tenant: r.PathValue("tenant_id")}, func(tx pgx.Tx) error {
		cat, err := cfgsync.Catalog(ctx, tx)
		if err != nil {
			in.Notes = append(in.Notes, "settings counts unavailable")
			return nil
		}
		for _, t := range cat {
			var n int
			if tx.QueryRow(ctx, "SELECT count(*) FROM "+pgx.Identifier{t.Name}.Sanitize()).Scan(&n) == nil {
				in.ConfigCounts[t.Name] = n
			}
		}
		if rows, err := tx.Query(ctx, "SELECT v FROM ops_schema_versions() v"); err == nil {
			in.Migrations, _ = pgx.CollectRows(rows, pgx.RowTo[string])
		} else {
			in.Notes = append(in.Notes, "migration list unavailable")
		}
		return nil
	})
	var b bytes.Buffer
	if err := bundle.Write(&b, in); err != nil {
		s.internal(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Disposition", `attachment; filename="zenconnect-support-`+in.GeneratedAt.Format("20060102-150405")+`.tar.gz"`)
	_, _ = w.Write(b.Bytes())
}

// --- backups ---

func (s *Server) backups(w http.ResponseWriter, r *http.Request) {
	if s.Backups == nil {
		writeJSON(w, 200, map[string]any{"configured": false, "runs": []any{}})
		return
	}
	sum, err := s.Backups.Summary(r.Context())
	if err != nil && s.Log != nil {
		s.Log.Warn("backup status", "err", err)
	}
	runs, err := s.Backups.Runs(r.Context(), 60)
	if err != nil {
		s.internal(w, r, err)
		return
	}
	if runs == nil {
		runs = []probe.BackupRun{}
	}
	out := map[string]any{"summary": sum, "runs": runs, "status_dir_mounted": s.Backups.Dir != "",
		"policy": map[string]any{"backup": "daily (zenconnect-backup.timer)", "restore_test": "monthly (zenconnect-restore-test.timer)", "target": "local or mounted customer storage", "encryption": "age (scrypt passphrase), required"}}
	if err != nil {
		out["error"] = err.Error()
	}
	writeJSON(w, 200, out)
}

// --- licence ---

func (s *Server) licenceGet(w http.ResponseWriter, r *http.Request) {
	st, err := s.Licence.Status(r.Context())
	if err != nil {
		s.internal(w, r, err)
		return
	}
	hist, err := s.Licence.History(r.Context())
	if err != nil {
		s.internal(w, r, err)
		return
	}
	if hist == nil {
		hist = []licence.Installed{}
	}
	writeJSON(w, 200, map[string]any{"status": st, "history": hist, "appliance_id": s.Licence.ApplianceID, "trusted_keys": keyIDs(s.Licence.Keys)})
}

func keyIDs(k licence.Keyring) []string {
	out := []string{}
	for id := range k {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

func (s *Server) licenceInstall(w http.ResponseWriter, r *http.Request) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, 65<<10))
	if err != nil {
		problem(w, 400, "bad_request", "Could not read the licence file", "")
		return
	}
	in, err := s.Licence.Install(r.Context(), raw, actor(r))
	if err != nil {
		if errors.Is(err, licence.ErrFormat) || errors.Is(err, licence.ErrSignature) || errors.Is(err, licence.ErrUnknown) || strings.Contains(err.Error(), "another appliance") {
			invalid(w, []fieldErr{{"file", err.Error()}})
			return
		}
		s.internal(w, r, err)
		return
	}
	st, _ := s.Licence.Status(r.Context())
	writeJSON(w, 201, map[string]any{"installed": in, "status": st})
}

func (s *Server) licenceRemove(w http.ResponseWriter, r *http.Request) {
	ok, err := s.Licence.Remove(r.Context(), r.PathValue("id"), actor(r))
	if err != nil {
		s.internal(w, r, err)
		return
	}
	if !ok {
		problem(w, 404, "not_found", "No such licence", "")
		return
	}
	w.WriteHeader(204)
}

// licenceCheck answers other services before they ADD something (an agent, an AI agent, a channel).
// Calls, chats and AI sessions are never checked against the licence.
func (s *Server) licenceCheck(w http.ResponseWriter, r *http.Request) {
	res := r.URL.Query().Get("resource")
	st, err := s.Licence.Status(r.Context())
	if err != nil {
		// Fail open: a licence problem must never stop the contact center.
		writeJSON(w, 200, map[string]any{"resource": res, "allowed": true, "state": "unknown", "calls_affected": false})
		return
	}
	allowed := true
	switch res {
	case "agents", "ai_agents", "channels":
		allowed = st.CanAdd[res]
	case "calls", "chats", "ai_sessions":
		allowed = true
	default:
		problem(w, 400, "bad_request", "resource must be agents, ai_agents, channels, calls, chats or ai_sessions", "")
		return
	}
	var msgs []string
	for _, wn := range st.Warnings {
		if wn.Resource == "" || wn.Resource == res || wn.Resource == "expiry" || wn.Resource == "appliance" {
			msgs = append(msgs, wn.Message)
		}
	}
	writeJSON(w, 200, map[string]any{"resource": res, "allowed": allowed, "state": st.State, "warnings": msgs,
		"used": st.Usage[res], "limit": st.Limits[res], "calls_affected": false})
}

// --- configuration ---

func (s *Server) configTables(w http.ResponseWriter, r *http.Request) {
	ts, err := s.Config.Tables(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.internal(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": ts})
}

func (s *Server) changeList(w http.ResponseWriter, r *http.Request) {
	qv := r.URL.Query()
	f := cfgsync.Filter{Table: qv.Get("table"), Area: qv.Get("area"), Actor: qv.Get("actor"), Text: qv.Get("q")}
	if f.Actor != "" && !uuidRe.MatchString(f.Actor) {
		problem(w, 400, "bad_request", "actor must be a user id", "")
		return
	}
	if len(f.Text) > 100 {
		problem(w, 400, "bad_request", "The search text is too long", "")
		return
	}
	f.Before, _ = strconv.ParseInt(qv.Get("before"), 10, 64)
	f.Limit, _ = strconv.Atoi(qv.Get("limit"))
	if v := qv.Get("since"); v != "" {
		t, err := time.Parse(time.RFC3339, v)
		if err != nil {
			problem(w, 400, "bad_request", "since must be an RFC 3339 time", "")
			return
		}
		f.Since = t
	}
	items, err := s.Config.List(r.Context(), r.PathValue("tenant_id"), f)
	if err != nil {
		s.internal(w, r, err)
		return
	}
	if items == nil {
		items = []cfgsync.Change{}
	}
	limit := f.Limit
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	next := ""
	if len(items) == limit {
		next = strconv.FormatInt(items[len(items)-1].ID, 10)
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_before": next})
}

func (s *Server) changeGet(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		problem(w, 404, "not_found", "No such change", "")
		return
	}
	c, err := s.Config.Get(r.Context(), r.PathValue("tenant_id"), id)
	if err != nil {
		s.internal(w, r, err)
		return
	}
	if c == nil {
		problem(w, 404, "not_found", "No such change", "")
		return
	}
	writeJSON(w, 200, c)
}

func (s *Server) changeRevert(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		problem(w, 404, "not_found", "No such change", "")
		return
	}
	nid, err := s.Config.Revert(r.Context(), r.PathValue("tenant_id"), actor(r), id)
	var c *cfgsync.Conflict
	if errors.As(err, &c) {
		problem(w, 409, "cannot_revert", "This change cannot be reverted", c.Msg)
		return
	}
	if err != nil {
		s.internal(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"reverted": id, "change_id": nid})
}

func (s *Server) configExport(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	src := map[string]any{"appliance": s.Hostname, "version": s.Version}
	if cs, err := s.DB.Companies(r.Context()); err == nil {
		for _, c := range cs {
			if c.ID == tid {
				src["company"] = c.Slug
			}
		}
	}
	ex, err := s.Config.Export(r.Context(), tid, src)
	if err != nil {
		s.internal(w, r, err)
		return
	}
	w.Header().Set("Content-Disposition", `attachment; filename="zenconnect-config-`+ex.ExportedAt.Format("20060102-150405")+`.json"`)
	writeJSON(w, 200, ex)
}

func (s *Server) configImport(w http.ResponseWriter, r *http.Request) {
	var ex cfgsync.Export
	dec := json.NewDecoder(io.LimitReader(r.Body, 20<<20))
	dec.UseNumber()
	if err := dec.Decode(&ex); err != nil {
		invalid(w, []fieldErr{{"file", "This is not a ZenConnect configuration export (JSON)."}})
		return
	}
	dry := r.URL.Query().Get("dry_run") != "0"
	strict := r.URL.Query().Get("strict") == "1"
	res, err := s.Config.Import(r.Context(), r.PathValue("tenant_id"), actor(r), &ex, dry, strict)
	if errors.Is(err, cfgsync.ErrBadExport) {
		invalid(w, []fieldErr{{"file", err.Error()}})
		return
	}
	if err != nil {
		s.internal(w, r, err)
		return
	}
	writeJSON(w, 200, res)
}

func (s *Server) importList(w http.ResponseWriter, r *http.Request) {
	type item struct {
		ID      string          `json:"id"`
		At      time.Time       `json:"at"`
		Actor   string          `json:"actor_id,omitempty"`
		DryRun  bool            `json:"dry_run"`
		Source  json.RawMessage `json:"source"`
		Summary json.RawMessage `json:"summary"`
	}
	items := []item{}
	err := s.DB.Tx(r.Context(), store.Scope{Tenant: r.PathValue("tenant_id")}, func(tx pgx.Tx) error {
		rows, err := tx.Query(r.Context(), "SELECT id::text, at, coalesce(actor::text, ''), dry_run, source, summary FROM cfg_imports ORDER BY at DESC LIMIT 50")
		if err != nil {
			return err
		}
		items, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (item, error) {
			var x item
			err := r.Scan(&x.ID, &x.At, &x.Actor, &x.DryRun, &x.Source, &x.Summary)
			return x, err
		})
		return err
	})
	if err != nil {
		s.internal(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items})
}
