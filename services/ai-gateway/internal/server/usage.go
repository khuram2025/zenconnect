package server

import (
	"encoding/csv"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/features"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/meter"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/settings"
)

// AI usage and daily budgets (build plan P2-19, ADR 0028, migration 095).
//
//	GET /api/v1/tenants/{tid}/ai/usage                      this month and today, with budgets (services, admins, supervisors)
//	GET /api/v1/tenants/{tid}/ai/usage/report               ?from=&to=&group=day|agent|feature|model|detail[&format=csv]
//	GET /api/v1/tenants/{tid}/ai/usage/conversations        ?prefix=<conversation id prefix>: in-memory, for test calls
//	GET /api/v1/tenants/{tid}/ai/budgets                    budgets with today's spend
//	PUT /api/v1/tenants/{tid}/ai/budgets                    company admins: {"budgets": [...]} replaces the list
func (s *Server) usageRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/tenants/{tenant_id}/ai/usage", s.authed(s.usage, accessUsage))
	mux.HandleFunc("GET /api/v1/tenants/{tenant_id}/ai/usage/report", s.authed(s.usageReport, accessUsage))
	mux.HandleFunc("GET /api/v1/tenants/{tenant_id}/ai/usage/conversations", s.authed(s.conversationUsage, accessUsage))
	mux.HandleFunc("GET /api/v1/tenants/{tenant_id}/ai/budgets", s.authed(s.getBudgets, accessUsage))
	mux.HandleFunc("PUT /api/v1/tenants/{tenant_id}/ai/budgets", s.authed(s.putBudgets, accessTenantAdmin))
}

var (
	agentIDRe  = regexp.MustCompile(`^[a-z][a-z0-9_-]{1,39}$`)
	featureRe  = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)
	usageRtRe  = regexp.MustCompile(`^[a-z][a-z0-9_.-]{0,63}$`)
	maxBudgets = 100
)

// usageAgent is the AI agent a turn is counted against ("" = none).
func usageAgent(id string) string {
	if agentIDRe.MatchString(id) {
		return id
	}
	return ""
}

// usageFeature is the ADR 0024 feature of a turn, "other" when it has none.
func usageFeature(subject, route string) string {
	if f := features.For(subject, route); f != "" {
		return f
	}
	return "other"
}

func usageRoute(route string) string {
	if usageRtRe.MatchString(route) {
		return route
	}
	return "other"
}

func (s *Server) usageStore() (settings.UsageStore, bool) {
	if s.Settings == nil || s.Settings.Store == nil {
		return settings.UsageStore{}, false
	}
	return settings.UsageStore{Store: s.Settings.Store}, true
}

func (s *Server) usage(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	tenant, _ := s.Cfg.Tenant(tid)
	snap := s.Meter.Snapshot(r.Context(), tid, tenant.Limits)
	writeJSON(w, 200, usageBody{Snapshot: snap, Budgets: s.Meter.Budgets(r.Context(), tid)})
}

// usageBody keeps the month's fields at the top level, as before P2-19, and adds today and the budgets.
type usageBody struct {
	meter.Snapshot
	Budgets []meter.BudgetState `json:"budgets"`
}

func (s *Server) getBudgets(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	_, durable := s.usageStore()
	c := claimsFrom(r.Context())
	canEdit := durable && c != nil && !c.IsService() && (c.HasRole("tenant_admin") || c.HasRole("platform_admin"))
	writeJSON(w, 200, map[string]any{
		"budgets": s.Meter.Budgets(r.Context(), tid), "can_edit": canEdit, "durable": durable,
		"resets_at": s.Meter.NextReset(), "features": features.All,
	})
}

type budgetIn struct {
	Scope    string  `json:"scope"`
	ScopeID  string  `json:"scope_id"`
	DailyUSD float64 `json:"daily_usd"`
	Action   string  `json:"action"`
	WarnPct  *int    `json:"warn_pct"`
	Note     string  `json:"note"`
}

func (s *Server) putBudgets(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	st, ok := s.usageStore()
	if !ok {
		problem(w, 503, "no_database", "Budgets cannot be saved", "The AI gateway runs without a database.", nil)
		return
	}
	var body struct {
		Budgets []budgetIn `json:"budgets"`
	}
	if err := decode(r, &body); err != nil || body.Budgets == nil {
		problem(w, 400, "invalid_body", "Invalid request body", `send {"budgets": [...]}`, nil)
		return
	}
	bs, errs := validBudgets(body.Budgets)
	if len(errs) > 0 {
		problem(w, 422, "invalid_budgets", "Check the budgets", errs[0]["message"], map[string]any{"errors": errs})
		return
	}
	if err := st.ReplaceBudgets(r.Context(), tid, bs, by(r)); err != nil {
		s.logger().Error("save AI budgets", "tenant_id", tid, "err", err)
		problem(w, 503, "save_failed", "Budgets not saved", "The database did not accept the change.", nil)
		return
	}
	s.Meter.ForgetBudgets(tid)
	s.Events.Publish(r.Context(), tid, "budgets.changed", correlationID(r), "tenant/"+tid, map[string]any{"budgets": bs, "by": claimsFrom(r.Context()).Subject})
	s.getBudgets(w, r)
}

func validBudgets(in []budgetIn) ([]meter.Budget, []map[string]string) {
	var errs []map[string]string
	add := func(i int, field, msg string) {
		errs = append(errs, map[string]string{"field": fmt.Sprintf("budgets[%d].%s", i, field), "message": msg})
	}
	if len(in) > maxBudgets {
		return nil, []map[string]string{{"field": "budgets", "message": fmt.Sprintf("At most %d budgets", maxBudgets)}}
	}
	seen := map[string]bool{}
	out := make([]meter.Budget, 0, len(in))
	for i, b := range in {
		b.ScopeID = strings.TrimSpace(b.ScopeID)
		switch b.Scope {
		case "company":
			if b.ScopeID != "" {
				add(i, "scope_id", "A company budget has no id")
			}
		case "agent":
			if !agentIDRe.MatchString(b.ScopeID) {
				add(i, "scope_id", "Choose an AI agent")
			}
		case "feature":
			if b.ScopeID == "other" || (b.ScopeID != features.AllOff && features.Known(b.ScopeID)) {
				break
			}
			add(i, "scope_id", "Choose an AI feature")
		default:
			add(i, "scope", "scope is company, agent or feature")
		}
		if b.DailyUSD <= 0 || b.DailyUSD > 1_000_000 {
			add(i, "daily_usd", "A daily budget between $0.01 and $1,000,000")
		}
		if b.Action == "" {
			b.Action = "stop"
		}
		if b.Action != "stop" && b.Action != "warn" {
			add(i, "action", "action is stop or warn")
		}
		warn := 80
		if b.WarnPct != nil {
			warn = *b.WarnPct
		}
		if warn < 10 || warn > 99 {
			add(i, "warn_pct", "Warn at 10 to 99 percent")
		}
		if len([]rune(b.Note)) > 200 {
			add(i, "note", "At most 200 characters")
		}
		k := b.Scope + "/" + b.ScopeID
		if seen[k] {
			add(i, "scope_id", "Two budgets for the same thing")
		}
		seen[k] = true
		out = append(out, meter.Budget{Scope: b.Scope, ScopeID: b.ScopeID, DailyUSD: float64(int64(b.DailyUSD*100+0.5)) / 100,
			Action: b.Action, WarnPct: warn, Note: strings.TrimSpace(b.Note)})
	}
	return out, errs
}

func (s *Server) conversationUsage(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Query().Get("prefix")
	if len(p) < 6 || len(p) > 128 {
		problem(w, 400, "invalid_prefix", "Name a conversation id prefix", "prefix needs 6 to 128 characters", nil)
		return
	}
	writeJSON(w, 200, s.Meter.Conversations(r.PathValue("tenant_id"), p))
}

func (s *Server) usageReport(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	st, ok := s.usageStore()
	if !ok {
		problem(w, 503, "no_database", "Usage history needs the database", "The AI gateway runs without a database; only this month's totals since the last start are known.", nil)
		return
	}
	q := r.URL.Query()
	now := time.Now().UTC()
	from := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
	to := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	var err error
	if v := q.Get("from"); v != "" {
		if from, err = time.Parse("2006-01-02", v); err != nil {
			problem(w, 400, "invalid_from", "from is a date (YYYY-MM-DD)", v, nil)
			return
		}
	}
	if v := q.Get("to"); v != "" {
		if to, err = time.Parse("2006-01-02", v); err != nil {
			problem(w, 400, "invalid_to", "to is a date (YYYY-MM-DD)", v, nil)
			return
		}
	}
	if to.Before(from) || to.Sub(from) > 400*24*time.Hour {
		problem(w, 400, "invalid_range", "Choose up to 400 days", "", nil)
		return
	}
	group := q.Get("group")
	if group == "" {
		group = "day"
	}
	lines, err := st.UsageReport(r.Context(), tid, from, to, group)
	if err != nil {
		if errors.Is(err, settings.ErrUnknownGroup) {
			problem(w, 400, "invalid_group", "group is day, agent, feature, model or detail", group, nil)
			return
		}
		s.logger().Error("AI usage report", "tenant_id", tid, "err", err)
		problem(w, 503, "report_failed", "Usage could not be read", "", nil)
		return
	}
	if q.Get("format") == "csv" {
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="ai-usage-%s-%s-%s.csv"`, group, from.Format("20060102"), to.Format("20060102")))
		cw := csv.NewWriter(w)
		_ = cw.Write([]string{"day", "agent_id", "feature", "route", "provider", "model", "requests", "unpriced_requests", "input_tokens", "output_tokens", "cost_usd"})
		for _, l := range lines {
			agent := ""
			if l.Agent != nil {
				agent = *l.Agent
			}
			_ = cw.Write([]string{l.Day, agent, l.Feature, l.Route, l.Provider, l.Model, strconv.FormatInt(l.Requests, 10),
				strconv.FormatInt(l.Unpriced, 10), strconv.FormatInt(l.InputTokens, 10), strconv.FormatInt(l.OutputTokens, 10),
				strconv.FormatFloat(l.CostUSD, 'f', 6, 64)})
		}
		cw.Flush()
		return
	}
	var total settings.UsageLine
	for _, l := range lines {
		total.Requests += l.Requests
		total.Unpriced += l.Unpriced
		total.InputTokens += l.InputTokens
		total.OutputTokens += l.OutputTokens
		total.CostUSD += l.CostUSD
	}
	writeJSON(w, 200, map[string]any{"from": from.Format("2006-01-02"), "to": to.Format("2006-01-02"), "group": group, "items": lines, "total": total})
}
