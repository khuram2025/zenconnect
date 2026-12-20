package server

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/permissions"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/policy"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/settings"
)

// Company AI action permissions (build plan P3-03, migration 075, ADR 0023 section 8).
//
//	GET /api/v1/tenants/{tid}/ai/permissions              company admins, supervisors, services
//	PUT /api/v1/tenants/{tid}/ai/permissions/{tool}       company admins: {"rules": [{actor, effect, max_amount, approver_roles, note}]}
//	GET /api/v1/tenants/{tid}/ai/permissions/report.csv   the permission set as a report
func (s *Server) permissionRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/tenants/{tenant_id}/ai/permissions", s.authed(s.getPermissions, accessUsage))
	mux.HandleFunc("PUT /api/v1/tenants/{tenant_id}/ai/permissions/{tool}", s.authed(s.putPermissions, accessTenantAdmin))
	mux.HandleFunc("GET /api/v1/tenants/{tenant_id}/ai/permissions/report.csv", s.authed(s.permissionReport, accessUsage))
}

// PermissionSource reads rows through the settings store (RLS-scoped transaction).
type PermissionSource struct{ Store *settings.Store }

func (p PermissionSource) Permissions(ctx context.Context, tid string) ([]permissions.Row, error) {
	var rows []permissions.Row
	err := p.Store.Tx(ctx, settings.Scope{TenantID: tid}, func(tx pgx.Tx) error {
		var err error
		rows, err = permissions.Load(ctx, tx)
		return err
	})
	return rows, err
}

// evaluate is the policy verdict with the company's permissions for the asking actor. When the company's
// permissions cannot be read (and none are cached) the call is denied: the company may have restricted it.
func (s *Server) evaluate(r *http.Request, tid string, engine *policy.Engine, tc ai.ToolCall, cc policy.CallContext, u policy.Usage) policy.Decision {
	if s.Permissions == nil {
		return engine.Evaluate(tc.Name, tc.ID, tc.Arguments, cc, u)
	}
	rows, err := s.Permissions.For(r.Context(), tid)
	if err != nil {
		s.logger().Warn("company AI permissions unavailable: denying", "tenant_id", tid, "tool", tc.Name, "err", err)
		return policy.Decision{Tool: tc.Name, CallID: tc.ID, Decision: policy.Deny, Required: policy.EffDeny,
			Reasons: []string{"company permissions could not be read"}}
	}
	sub, roles := "", []string(nil)
	if c := claimsFrom(r.Context()); c != nil {
		sub, roles = c.Subject, c.Roles
	}
	var extra []policy.Rule
	if cc.OnBehalfOf != nil && sub == "service:conv-intel" {
		extra, _, _ = permissions.OnBehalfRules(rows, tc.Name, cc.OnBehalfOf.Roles)
	} else {
		extra, _, _ = permissions.Rules(rows, tc.Name, permissions.Actors(sub, roles, cc.AgentID))
	}
	return engine.EvaluateWith(tc.Name, tc.ID, tc.Arguments, cc, u, extra)
}

func (s *Server) permissionsBody(r *http.Request, tid string) (map[string]any, error) {
	tenant, _ := s.Cfg.Tenant(tid)
	rows := []permissions.Row{}
	if s.Settings != nil && s.Settings.Store != nil {
		var err error
		if rows, err = (PermissionSource{Store: s.Settings.Store}).Permissions(r.Context(), tid); err != nil {
			return nil, err
		}
	}
	c := claimsFrom(r.Context())
	canEdit := c != nil && !c.IsService() && (c.HasRole("tenant_admin") || c.HasRole("platform_admin")) && s.Settings != nil && s.Settings.Store != nil
	actors := []map[string]string{}
	for _, a := range []string{"*", "ai_agent", "copilot", "chat_bot", "role:tenant_admin", "role:supervisor", "role:agent"} {
		actors = append(actors, map[string]string{"id": a, "label": permissions.Label(a)})
	}
	return map[string]any{"tools": tenant.Engine.Tools(), "items": rows, "actors": actors, "effects": permissions.Effects,
		"can_edit": canEdit, "applies_within_seconds": 60}, nil
}

func (s *Server) getPermissions(w http.ResponseWriter, r *http.Request) {
	body, err := s.permissionsBody(r, r.PathValue("tenant_id"))
	if err != nil {
		s.logger().Error("read AI permissions", "err", err)
		problem(w, 503, "unavailable", "Permissions could not be read", "", nil)
		return
	}
	writeJSON(w, 200, body)
}

type permissionsPut struct {
	Rules []permissions.Row `json:"rules"`
}

func (s *Server) putPermissions(w http.ResponseWriter, r *http.Request) {
	tid, tool := r.PathValue("tenant_id"), r.PathValue("tool")
	if s.Settings == nil || s.Settings.Store == nil {
		problem(w, 503, "no_database", "Permissions cannot be saved", "The AI gateway runs without a database.", nil)
		return
	}
	tenant, _ := s.Cfg.Tenant(tid)
	known := false
	for _, t := range tenant.Engine.Tools() {
		known = known || t.Name == tool
	}
	if !known {
		problem(w, 404, "unknown_tool", "No such AI action", "The action is not in this company's policy.", nil)
		return
	}
	var body permissionsPut
	if err := decode(r, &body); err != nil || body.Rules == nil {
		problem(w, 400, "invalid_body", "Invalid request body", `send {"rules": [...]}`, nil)
		return
	}
	var errs []map[string]string
	seen := map[string]bool{}
	for i := range body.Rules {
		body.Rules[i].Tool = tool
		for f, m := range permissions.Validate(body.Rules[i]) {
			errs = append(errs, map[string]string{"field": "rules[" + strconv.Itoa(i) + "]." + f, "message": m})
		}
		if seen[body.Rules[i].Actor] {
			errs = append(errs, map[string]string{"field": "rules[" + strconv.Itoa(i) + "].actor", "message": "listed twice"})
		}
		seen[body.Rules[i].Actor] = true
	}
	if len(body.Rules) > 50 {
		errs = append(errs, map[string]string{"field": "rules", "message": "at most 50"})
	}
	if len(errs) > 0 {
		problem(w, 422, "validation_failed", "Some rules need attention", "", map[string]any{"errors": errs})
		return
	}
	var before []permissions.Row
	err := s.Settings.Store.Tx(r.Context(), settings.Scope{TenantID: tid}, func(tx pgx.Tx) error {
		all, err := permissions.Load(r.Context(), tx)
		if err != nil {
			return err
		}
		for _, x := range all {
			if x.Tool == tool {
				before = append(before, x)
			}
		}
		if err := permissions.Replace(r.Context(), tx, tid, tool, body.Rules, by(r)); err != nil {
			return err
		}
		detail, _ := json.Marshal(map[string]any{"tool": tool, "before": brief(before), "after": brief(body.Rules)})
		_, err = tx.Exec(r.Context(), `INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail) VALUES ($1, $2, 'ai.permissions.changed', $3, $4)`,
			tid, by(r), "ai_tool/"+tool, detail)
		return err
	})
	if err != nil {
		s.logger().Error("save AI permissions", "tenant_id", tid, "err", err)
		problem(w, 503, "save_failed", "Permissions not saved", "The database did not accept the change.", nil)
		return
	}
	s.Permissions.Forget(tid)
	s.Events.Publish(r.Context(), tid, "permissions.changed", correlationID(r), "ai_tool/"+tool,
		map[string]any{"tool": tool, "rules": brief(body.Rules), "by": claimsFrom(r.Context()).Subject})
	s.getPermissions(w, r)
}

func brief(rows []permissions.Row) []map[string]any {
	out := []map[string]any{}
	for _, x := range rows {
		m := map[string]any{"actor": x.Actor, "effect": x.Effect}
		if x.MaxAmount != nil {
			m["max_amount"] = *x.MaxAmount
		}
		if len(x.ApproverRoles) > 0 {
			m["approver_roles"] = x.ApproverRoles
		}
		out = append(out, m)
	}
	return out
}

// permissionReport: one line per company rule, and one per action the policy file alone decides.
func (s *Server) permissionReport(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	body, err := s.permissionsBody(r, tid)
	if err != nil {
		problem(w, 503, "unavailable", "Permissions could not be read", "", nil)
		return
	}
	tools := body["tools"].([]policy.ToolSummary)
	rows := body["items"].([]permissions.Row)
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="ai-permissions-`+time.Now().UTC().Format("2006-01-02")+`.csv"`)
	w.Header().Set("Cache-Control", "no-store")
	cw := csv.NewWriter(w)
	_ = cw.Write([]string{"action", "who", "who_id", "effect", "max_amount", "approver_roles", "source", "note", "updated_by", "updated_at"})
	managed := map[string]bool{}
	for _, x := range rows {
		managed[x.Tool] = true
		amt := ""
		if x.MaxAmount != nil {
			amt = strconv.FormatFloat(*x.MaxAmount, 'f', -1, 64)
		}
		upBy := ""
		if x.UpdatedBy != nil {
			upBy = *x.UpdatedBy
		}
		_ = cw.Write(safe([]string{x.Tool, permissions.Label(x.Actor), x.Actor, x.Effect, amt, strings.Join(x.ApproverRoles, " "), "company", x.Note, upBy, x.UpdatedAt.UTC().Format(time.RFC3339)}))
	}
	for _, t := range tools {
		if managed[t.Name] {
			_ = cw.Write(safe([]string{t.Name, "everyone else", "", policy.EffDeny, "", "", "company default (deny)", "", "", ""}))
			continue
		}
		_ = cw.Write(safe([]string{t.Name, "everyone", "*", t.Effect, "", "", "policy file", ruleText(t.Rules), "", ""}))
	}
	cw.Flush()
}

func ruleText(rs []policy.RuleSummary) string {
	var parts []string
	for _, r := range rs {
		if r.Reason != "" {
			parts = append(parts, r.Name+": "+r.Reason)
		}
	}
	return strings.Join(parts, "; ")
}

// safe stops spreadsheet formulas in exported cells.
func safe(rec []string) []string {
	for i, v := range rec {
		if v != "" && strings.ContainsAny(v[:1], "=+-@\t\r") {
			if _, err := strconv.ParseFloat(v, 64); err != nil {
				rec[i] = "'" + v
			}
		}
	}
	return rec
}
