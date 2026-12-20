// Package server is the gateway's HTTP API (ADR 0003 REST style).
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/auth"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/catalog"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/config"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/events"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/features"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/grant"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/guard"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/meter"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/permissions"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/policy"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/router"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/settings"
)

// Catalog is the provider and model catalog shown to admins.
func (s *Server) Catalog() *catalog.Catalog {
	if s.Settings != nil {
		return s.Settings.CatalogFor()
	}
	s.catOnce.Do(func() { s.cat = (&settings.Service{Catalog: catalog.MustLoad()}).CatalogFor() })
	return s.cat
}

const maxBody = 1 << 20

// Server wires config, router, meter, events and auth into HTTP handlers.
type Server struct {
	Cfg      *config.Loaded
	Router   *router.Router
	Meter    *meter.Meter
	Events   events.Publisher
	Verifier *auth.Verifier
	Log      *slog.Logger
	// Ready reports dependency health for /readyz (nil = always ready).
	Ready func() error
	// Settings holds admin-console keys and model choices (nil without a
	// database: the policy file alone decides routing).
	Settings *settings.Service
	// Grants signs action grants for allowed tool calls (ADR 0023; nil = no
	// grants, and integrations then refuses write actions).
	Grants *grant.Signer
	// Features holds the AI off switches (ADR 0024; nil = every feature on).
	Features *features.Switches
	// Permissions holds each company's AI action permissions (P3-03; nil =
	// the policy file alone decides).
	Permissions *permissions.Set

	catOnce sync.Once
	cat     *catalog.Catalog

	turns     atomic.Int64
	failovers atomic.Int64
	denials   atomic.Int64
}

// Handler returns the HTTP routes.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })
	mux.HandleFunc("GET /readyz", s.readyz)
	mux.HandleFunc("GET /metrics", s.metrics)
	mux.HandleFunc("GET /api/v1/ai/providers", s.authed(s.providers, accessPlatform))
	mux.HandleFunc("POST /api/v1/tenants/{tenant_id}/ai/chat", s.authed(s.chat, accessRuntime))
	mux.HandleFunc("POST /api/v1/tenants/{tenant_id}/ai/tool_authorizations", s.authed(s.authorizeTool, accessRuntime))
	mux.HandleFunc("POST /api/v1/tenants/{tenant_id}/ai/redactions", s.authed(s.redact, accessRuntime))
	s.featureRoutes(mux)
	s.usageRoutes(mux)
	s.permissionRoutes(mux)
	s.settingsRoutes(mux)
	return mux
}

type access int

const (
	accessPlatform      access = iota // platform admins and services
	accessRuntime                     // services, tenant_admin, developer
	accessUsage                       // services, tenant_admin, supervisor
	accessAny                         // any signed-in user or service
	accessTenantAdmin                 // tenant_admin, platform admins (no services)
	accessPlatformAdmin               // platform admins only
	accessSpeech                      // services only (further limited per handler)
)

type ctxKey struct{}

func claimsFrom(ctx context.Context) *auth.Claims {
	c, _ := ctx.Value(ctxKey{}).(*auth.Claims)
	return c
}

// authed checks the bearer token, the role and (for tenant paths) the tenant.
func (s *Server) authed(h http.HandlerFunc, need access) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok || tok == "" {
			problem(w, 401, "unauthenticated", "Missing bearer token", "", nil)
			return
		}
		c, err := s.Verifier.Verify(r.Context(), strings.TrimSpace(tok))
		if err != nil {
			problem(w, 401, "unauthenticated", "Invalid token", err.Error(), nil)
			return
		}
		allowed := c.HasRole("platform_admin") || c.IsService()
		switch need {
		case accessRuntime:
			allowed = allowed || c.HasRole("tenant_admin") || c.HasRole("developer")
		case accessUsage:
			allowed = allowed || c.HasRole("tenant_admin") || c.HasRole("supervisor")
		case accessAny:
			allowed = true
		case accessTenantAdmin:
			allowed = !c.IsService() && (c.HasRole("platform_admin") || c.HasRole("tenant_admin"))
		case accessPlatformAdmin:
			allowed = !c.IsService() && c.HasRole("platform_admin") && c.TenantID == ""
		case accessSpeech:
			allowed = c.IsService()
		}
		if !allowed {
			problem(w, 403, "forbidden", "Role not allowed", "", nil)
			return
		}
		if tid := r.PathValue("tenant_id"); tid != "" {
			if !config.IsUUID(tid) {
				problem(w, 400, "invalid_tenant", "Tenant id must be a UUID", "", nil)
				return
			}
			if c.TenantID != tid && !c.HasRole("platform_admin") {
				problem(w, 403, "forbidden", "Token is not valid for this tenant", "", nil)
				return
			}
			if _, ok := s.Cfg.Tenant(tid); !ok {
				problem(w, 404, "tenant_not_configured", "No AI policy for this tenant", "", nil)
				return
			}
		}
		h(w, r.WithContext(context.WithValue(r.Context(), ctxKey{}, c)))
	}
}

// ChatRequest is the body of POST .../ai/chat.
type ChatRequest struct {
	ConversationID  string             `json:"conversation_id,omitempty"`
	Route           string             `json:"route,omitempty"`
	System          string             `json:"system,omitempty"`
	Messages        []ai.Message       `json:"messages"`
	Tools           []ai.Tool          `json:"tools,omitempty"`
	MaxOutputTokens int                `json:"max_output_tokens,omitempty"`
	Temperature     *float64           `json:"temperature,omitempty"`
	ResponseFormat  *ResponseFormat    `json:"response_format,omitempty"`
	Stream          bool               `json:"stream,omitempty"`
	Context         policy.CallContext `json:"context,omitempty"`
	// DenyTopics are topics that always go to a person for this conversation,
	// from the AI agent's definition (P2-05). The runtime sets them, never
	// the model. They add to the company's list and cannot remove from it.
	DenyTopics []string `json:"deny_topics,omitempty"`
	// TopicAction says what a blocked topic returns: "refuse" (default) is
	// the company's refusal message; "handover" is an empty answer, and the
	// runtime hands the caller to a person.
	TopicAction string `json:"topic_action,omitempty"`
}

const (
	maxRequestTopics = 50
	maxTopicLen      = 80
)

// ResponseFormat selects JSON mode with {"type": "json_object"}.
type ResponseFormat struct {
	Type string `json:"type"`
}

// ToolCallOut is a proposed tool call with the policy's verdict attached.
type ToolCallOut struct {
	ai.ToolCall
	Policy policy.Decision `json:"policy"`
}

// ChatResponse is the body returned by POST .../ai/chat.
type ChatResponse struct {
	ID             string            `json:"id"`
	ConversationID string            `json:"conversation_id,omitempty"`
	Route          string            `json:"route"`
	OutputText     string            `json:"output_text"`
	ToolCalls      []ToolCallOut     `json:"tool_calls"`
	StopReason     string            `json:"stop_reason"`
	Provider       string            `json:"provider,omitempty"`
	Model          string            `json:"model,omitempty"`
	Usage          ai.Usage          `json:"usage"`
	CostUSD        float64           `json:"cost_usd"`
	ProviderState  *ai.ProviderState `json:"provider_state,omitempty"`
	Attempts       []router.Attempt  `json:"attempts"`
	Guardrails     GuardrailReport   `json:"guardrails"`
}

// GuardrailReport says what the guardrails did on this turn.
type GuardrailReport struct {
	Redactions        map[string]int `json:"redactions,omitempty"`
	InjectionFindings int            `json:"injection_findings"`
	// InjectionKinds names what the findings looked like (ignore_instructions,
	// role_switch, system_prompt, ...), for the audit trail.
	InjectionKinds   []string `json:"injection_kinds,omitempty"`
	WithheldToolOuts int      `json:"withheld_tool_outputs"`
	TopicBlocked     string   `json:"topic_blocked,omitempty"`
	// TopicSource is "company" (the policy file) or "agent" (the request).
	TopicSource  string   `json:"topic_source,omitempty"`
	ToolsRemoved []string `json:"tools_removed,omitempty"`
}

func (s *Server) chat(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	tenant, _ := s.Cfg.Tenant(tid)
	corr := correlationID(r)
	var req ChatRequest
	if err := decode(r, &req); err != nil {
		problem(w, 400, "invalid_body", "Invalid request body", err.Error(), nil)
		return
	}
	if len(req.Messages) == 0 {
		problem(w, 400, "invalid_body", "messages is required", "", nil)
		return
	}
	if req.TopicAction != "" && req.TopicAction != "refuse" && req.TopicAction != "handover" {
		problem(w, 400, "invalid_body", "topic_action must be refuse or handover", req.TopicAction, nil)
		return
	}
	if len(req.DenyTopics) > maxRequestTopics {
		problem(w, 400, "invalid_body", fmt.Sprintf("deny_topics takes at most %d topics", maxRequestTopics), "", nil)
		return
	}
	for _, t := range req.DenyTopics {
		if n := len([]rune(strings.TrimSpace(t))); n < 2 || n > maxTopicLen {
			problem(w, 400, "invalid_body", fmt.Sprintf("each deny_topics entry needs 2 to %d characters", maxTopicLen), t, nil)
			return
		}
	}
	// Merge system-role messages into the system prompt.
	system := []string{}
	if req.System != "" {
		system = append(system, req.System)
	}
	msgs := make([]ai.Message, 0, len(req.Messages))
	for _, m := range req.Messages {
		switch m.Role {
		case "system":
			system = append(system, m.Content)
		case ai.RoleUser, ai.RoleAssistant, ai.RoleTool:
			msgs = append(msgs, m)
		default:
			problem(w, 400, "invalid_body", "Unknown message role", m.Role, nil)
			return
		}
	}
	routeName := req.Route
	if routeName == "" {
		routeName = "default"
	}
	planning := routeName == "admin-assistant"
	if planning {
		c := claimsFrom(r.Context())
		if c == nil || !c.HasRole("tenant_admin") || c.TenantID != tid || req.Stream || len(req.Tools) != 0 {
			problem(w, 403, "admin_required", "Company administrator required", "", nil)
			return
		}
	}
	route, ok := tenant.Routes[routeName]
	if !ok {
		route = tenant.Routes["default"]
	}
	// Keys and models chosen in the admin console go first; the policy
	// file's chain follows unless the company chose its own keys only.
	if s.Settings != nil {
		dyn, withBuiltIn, err := s.Settings.Targets(r.Context(), tid, routeName)
		if err != nil {
			s.logger().Warn("AI settings unavailable, using the policy file", "tenant_id", tid, "err", err)
		}
		if len(dyn) > 0 {
			if withBuiltIn && !planning {
				dyn = append(dyn, route.Targets...)
			}
			route.Targets = dyn
			ok = true
		}
	}
	if planning && (!ok || len(route.Targets) != 1 || route.Targets[0].Model != "deepseek/deepseek-v4.1-flash-1214" || route.Targets[0].Instance == nil) {
		problem(w, 503, "admin_model_unavailable", "Assistant model unavailable", "", nil)
		return
	}
	if !ok {
		routeName = "default"
	}
	maxOut := req.MaxOutputTokens
	if l := tenant.Limits.MaxOutputTokens; l > 0 && (maxOut == 0 || maxOut > l) {
		maxOut = l
	}

	// 0. AI off switches (ADR 0024): a feature that is off never reaches a
	// model; the caller gets its usual fallback and hands the work to people.
	if s.featureOff(w, r, tid, req.Route, map[string]any{"fallback": route.Fallback}) {
		return
	}

	resp := ChatResponse{ID: events.UUIDv7(), ConversationID: req.ConversationID, Route: routeName, ToolCalls: []ToolCallOut{}}
	gr := &resp.Guardrails

	// 1. Hard limits and daily budgets (P2-19), before any model is called.
	agentID, featureID := usageAgent(req.Context.AgentID), usageFeature(callerOf(r), req.Route)
	if err := s.Meter.Check(r.Context(), tid, req.ConversationID, agentID, featureID, tenant.Limits); err != nil {
		var le *meter.LimitError
		errors.As(err, &le)
		data := map[string]any{"code": le.Code, "detail": le.Detail, "agent_id": agentID, "feature": featureID}
		ext := map[string]any{"fallback": route.Fallback}
		if le.Budget != nil {
			// A budget stop sends the work to people: the caller's handover queue, never a menu.
			data["budget"] = le.Budget
			ext["fallback"] = &config.Fallback{Action: "human_queue"}
			ext["budget"] = le.Budget
			ext["resets_at"] = s.Meter.NextReset()
		}
		s.Events.Publish(r.Context(), tid, "limit.reached", corr, "conversation/"+req.ConversationID, data)
		problem(w, 429, le.Code, "AI limit reached", le.Detail, ext)
		return
	}

	// 2. Topic limits on the caller's latest message: answer with the
	// tenant's refusal without calling a model.
	if last := lastUser(msgs); last != "" {
		t, src := guard.MatchTopic(last, tenant.DenyTopics), "company"
		if t == "" {
			t, src = guard.MatchTopic(last, req.DenyTopics), "agent"
		}
		if t != "" {
			gr.TopicBlocked, gr.TopicSource = t, src
			resp.OutputText, resp.StopReason = tenant.RefusalMessage, "blocked"
			if req.TopicAction == "handover" {
				resp.OutputText = ""
			}
			s.publishTurn(r.Context(), tid, corr, callerOf(r), tenant, &resp, msgs)
			s.respond(w, req.Stream, &resp)
			return
		}
		f := guard.ScanInjection(last)
		gr.InjectionFindings += len(f)
		gr.InjectionKinds = addKinds(gr.InjectionKinds, f)
	}

	// 3. Tool outputs are data: wrap them, and withhold ones that try to
	// instruct the model.
	for i := range msgs {
		if msgs[i].Role != ai.RoleTool {
			continue
		}
		if f := guard.ScanInjection(msgs[i].Content); len(f) > 0 {
			gr.InjectionFindings += len(f)
			gr.InjectionKinds = addKinds(gr.InjectionKinds, f)
			if tenant.Injection == "block" {
				msgs[i].Content = guard.WithheldNotice
				gr.WithheldToolOuts++
			}
		}
		msgs[i].Content = guard.WrapUntrusted(msgs[i].Name, msgs[i].Content)
	}

	// 4. Offer the model only tools the tenant's policy could ever allow.
	var tools []ai.Tool
	for _, t := range req.Tools {
		if tenant.Engine.Knows(t.Name) {
			tools = append(tools, t)
		} else {
			gr.ToolsRemoved = append(gr.ToolsRemoved, t.Name)
		}
	}

	// 5. Route with failover. Redaction depends on where the target runs.
	var redactions map[string]int
	prepare := func(t config.Target, loc ai.Locality) ai.Request {
		cats := tenant.RedactBeforeCloud
		if loc == ai.Local {
			cats = tenant.RedactBeforeLocal
		}
		out, counts := redactMessages(msgs, cats)
		// The runtime's system prompt can carry customer data (a CRM profile,
		// a handover brief), so it is redacted like the conversation.
		sys := guard.Redact(strings.Join(system, "\n\n"), cats)
		for k, v := range sys.Counts {
			if counts == nil {
				counts = map[string]int{}
			}
			counts[k] += v
		}
		redactions = counts
		return ai.Request{
			Model: t.Model, System: sys.Text, Messages: out, Tools: tools,
			MaxTokens: maxOut, Temperature: req.Temperature, Options: t.Options,
			JSONMode: req.ResponseFormat != nil && req.ResponseFormat.Type == "json_object",
		}
	}

	var sse *sseWriter
	var emit func(string) error
	if req.Stream {
		sse = newSSE(w)
		emit = func(d string) error { return sse.send("delta", map[string]string{"text": d}) }
	}
	out, attempts, err := s.Router.Run(r.Context(), route, tenant.OnPremOnly, prepare, emit)
	resp.Attempts = attempts
	gr.Redactions = redactions
	if len(attempts) > 1 {
		s.failovers.Add(1)
	}
	if err != nil {
		s.Events.Publish(r.Context(), tid, "turn.failed", corr, "conversation/"+req.ConversationID, map[string]any{
			"caller": callerOf(r), "conversation_id": req.ConversationID, "route": routeName, "attempts": attempts, "error": err.Error(), "fallback": route.Fallback,
		})
		status, code := 503, "providers_unavailable"
		if errors.Is(err, router.ErrStreamBroken) {
			code = "stream_interrupted"
		}
		if r.Context().Err() != nil {
			return // caller left
		}
		ext := map[string]any{"fallback": route.Fallback, "attempts": attempts}
		if sse != nil {
			sse.send("error", problemBody(status, code, "No AI provider could answer", err.Error(), ext))
			return
		}
		problem(w, status, code, "No AI provider could answer", err.Error(), ext)
		return
	}

	resp.OutputText, resp.StopReason = out.Text, out.StopReason
	resp.Provider, resp.Model, resp.Usage, resp.ProviderState = out.Provider, out.Model, out.Usage, out.ProviderState
	cost, priced := s.Meter.Cost(out.Provider, out.Model, out.Usage)
	resp.CostUSD = cost
	s.Meter.Record(r.Context(), meter.Turn{Tenant: tid, Conversation: req.ConversationID, Agent: agentID, Feature: featureID,
		Route: usageRoute(routeName), Provider: out.Provider, Model: out.Model, Cost: cost, Priced: priced, Usage: out.Usage})

	// 6. Policy verdict on every proposed tool call (advisory here; the
	// binding check is POST .../tool_authorizations right before execution).
	for _, tc := range out.ToolCalls {
		total, of := s.Meter.ToolUsage(tid, req.ConversationID, tc.Name)
		d := s.evaluate(r, tid, tenant.Engine, tc, req.Context, policy.Usage{TotalCalls: total, ToolCalls: of})
		if d.Decision == policy.Deny {
			s.denials.Add(1)
		}
		resp.ToolCalls = append(resp.ToolCalls, ToolCallOut{ToolCall: tc, Policy: d})
		s.publishDecision(r.Context(), tid, corr, req.ConversationID, "proposal", tc, d)
	}
	s.turns.Add(1)
	s.publishTurn(r.Context(), tid, corr, callerOf(r), tenant, &resp, msgs)
	if sse != nil {
		sse.send("completion", resp)
		return
	}
	writeJSON(w, 200, resp)
}

func (s *Server) respond(w http.ResponseWriter, stream bool, resp *ChatResponse) {
	if stream {
		sse := newSSE(w)
		if resp.OutputText != "" {
			sse.send("delta", map[string]string{"text": resp.OutputText})
		}
		sse.send("completion", resp)
		return
	}
	writeJSON(w, 200, resp)
}

// AuthorizeRequest is the body of POST .../ai/tool_authorizations.
type AuthorizeRequest struct {
	ConversationID string             `json:"conversation_id"`
	ToolCall       ai.ToolCall        `json:"tool_call"`
	Context        policy.CallContext `json:"context"`
}

// authorizeTool is the binding check: the runtime calls it immediately
// before executing a tool and executes only on decision == "allow".
func (s *Server) authorizeTool(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	tenant, _ := s.Cfg.Tenant(tid)
	var req AuthorizeRequest
	if err := decode(r, &req); err != nil || req.ToolCall.Name == "" {
		detail := "tool_call.name is required"
		if err != nil {
			detail = err.Error()
		}
		problem(w, 400, "invalid_body", "Invalid request body", detail, nil)
		return
	}
	if s.featureOff(w, r, tid, "", nil) {
		return
	}
	total, of := s.Meter.ToolUsage(tid, req.ConversationID, req.ToolCall.Name)
	d := s.evaluate(r, tid, tenant.Engine, req.ToolCall, req.Context, policy.Usage{TotalCalls: total, ToolCalls: of})
	if d.Decision == policy.Allow {
		s.Meter.RecordToolCall(tid, req.ConversationID, req.ToolCall.Name)
	} else if d.Decision == policy.Deny {
		s.denials.Add(1)
	}
	s.publishDecision(r.Context(), tid, correlationID(r), req.ConversationID, "authorization", req.ToolCall, d)
	out := map[string]any{"id": events.UUIDv7(), "conversation_id": req.ConversationID, "policy": d}
	if d.Decision == policy.Allow && s.Grants != nil {
		// The action grant (ADR 0023): integrations runs a write action only
		// with this, for exactly these arguments, once, within a minute.
		args := []byte(d.Arguments)
		if len(args) == 0 {
			args = req.ToolCall.Arguments
		}
		gc := grant.Claims{TenantID: tid, ID: events.UUIDv7(), Tool: req.ToolCall.Name, ConversationID: req.ConversationID,
			ToolCallID: req.ToolCall.ID, Effect: d.Required, CallerConfirmed: req.Context.CallerConfirmed}
		for _, a := range req.Context.Approvals {
			gc.Approvals = append(gc.Approvals, grant.Approval{Role: a.Role, By: a.By})
		}
		if c := claimsFrom(r.Context()); c != nil {
			gc.Source = c.Subject
			if c.Subject == "service:conv-intel" && req.Context.OnBehalfOf != nil {
				gc.OnBehalfOf = req.Context.OnBehalfOf.UserID
			}
		}
		if tok, issued, err := s.Grants.Issue(gc, args); err != nil {
			s.Log.Warn("action grant not issued", "tool", req.ToolCall.Name, "err", err)
		} else {
			out["grant"], out["grant_id"], out["grant_expires_at"] = tok, issued.ID, time.Unix(issued.Expiry, 0).UTC()
		}
	}
	writeJSON(w, 200, out)
}

func (s *Server) redact(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Text       string   `json:"text"`
		Categories []string `json:"categories"`
	}
	if err := decode(r, &req); err != nil {
		problem(w, 400, "invalid_body", "Invalid request body", err.Error(), nil)
		return
	}
	if req.Categories == nil {
		req.Categories = guard.AllCategories
	}
	writeJSON(w, 200, guard.Redact(req.Text, req.Categories))
}

func (s *Server) providers(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, 200, map[string]any{"items": s.Router.Statuses(), "next_cursor": nil})
}

func (s *Server) readyz(w http.ResponseWriter, _ *http.Request) {
	if s.Ready != nil {
		if err := s.Ready(); err != nil {
			writeJSON(w, 503, map[string]string{"status": "unavailable", "detail": err.Error()})
			return
		}
	}
	writeJSON(w, 200, map[string]string{"status": "ok"})
}

func (s *Server) metrics(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; version=0.0.4")
	fmt.Fprintf(w, "# TYPE zc_ai_turns_total counter\nzc_ai_turns_total %d\n", s.turns.Load())
	fmt.Fprintf(w, "# TYPE zc_ai_failovers_total counter\nzc_ai_failovers_total %d\n", s.failovers.Load())
	fmt.Fprintf(w, "# TYPE zc_ai_tool_denials_total counter\nzc_ai_tool_denials_total %d\n", s.denials.Load())
	fmt.Fprintf(w, "# TYPE zc_ai_provider_circuit_open gauge\n")
	for _, st := range s.Router.Statuses() {
		open := 0
		if st.Circuit == "open" {
			open = 1
		}
		fmt.Fprintf(w, "zc_ai_provider_circuit_open{provider=%q} %d\n", st.Name, open)
	}
}

// callerOf is the verified token subject (service:<name> or the user), for the audit trail.
func callerOf(r *http.Request) string {
	if c := claimsFrom(r.Context()); c != nil {
		return c.Subject
	}
	return ""
}

// publishTurn emits zc.<tid>.ai.turn.completed. Content is fully redacted
// (every category) or left out, per the tenant's audit_content setting.
func (s *Server) publishTurn(ctx context.Context, tid, corr, caller string, t *config.Tenant, resp *ChatResponse, msgs []ai.Message) {
	data := map[string]any{
		"caller":  caller,
		"turn_id": resp.ID, "conversation_id": resp.ConversationID, "route": resp.Route,
		"provider": resp.Provider, "model": resp.Model, "stop_reason": resp.StopReason,
		"usage": resp.Usage, "cost_usd": resp.CostUSD, "attempts": resp.Attempts, "guardrails": resp.Guardrails,
	}
	calls := []map[string]any{}
	for _, tc := range resp.ToolCalls {
		calls = append(calls, map[string]any{"call_id": tc.ID, "tool": tc.Name, "decision": tc.Policy.Decision})
	}
	data["tool_calls"] = calls
	if t.AuditContent == "redacted" && resp.Route != "admin-assistant" {
		data["prompt"] = guard.Redact(lastUser(msgs), guard.AllCategories).Text
		data["output_text"] = guard.Redact(resp.OutputText, guard.AllCategories).Text
	}
	s.Events.Publish(ctx, tid, "turn.completed", corr, "conversation/"+resp.ConversationID, data)
}

func (s *Server) publishDecision(ctx context.Context, tid, corr, conv, source string, tc ai.ToolCall, d policy.Decision) {
	args := guard.Redact(string(tc.Arguments), guard.AllCategories).Text
	s.Events.Publish(ctx, tid, "tool_call.decided", corr, "conversation/"+conv, map[string]any{
		"conversation_id": conv, "source": source, "call_id": tc.ID, "tool": tc.Name,
		"arguments_redacted": args, "decision": d,
	})
}

func addKinds(have []string, f []guard.Finding) []string {
	for _, k := range guard.Kinds(f) {
		dup := false
		for _, h := range have {
			dup = dup || h == k
		}
		if !dup {
			have = append(have, k)
		}
	}
	return have
}

func lastUser(msgs []ai.Message) string {
	for i := len(msgs) - 1; i >= 0; i-- {
		if msgs[i].Role == ai.RoleUser {
			return msgs[i].Content
		}
	}
	return ""
}

// redactMessages returns a redacted copy of msgs (content and tool-call
// arguments) and the per-category counts.
func redactMessages(msgs []ai.Message, cats []string) ([]ai.Message, map[string]int) {
	counts := map[string]int{}
	out := make([]ai.Message, len(msgs))
	for i, m := range msgs {
		res := guard.Redact(m.Content, cats)
		m.Content = res.Text
		for k, v := range res.Counts {
			counts[k] += v
		}
		if len(m.ToolCalls) > 0 {
			calls := make([]ai.ToolCall, len(m.ToolCalls))
			for j, tc := range m.ToolCalls {
				r := guard.Redact(string(tc.Arguments), cats)
				if r.Text != string(tc.Arguments) && json.Valid([]byte(r.Text)) {
					tc.Arguments = json.RawMessage(r.Text)
					for k, v := range r.Counts {
						counts[k] += v
					}
				}
				calls[j] = tc
			}
			m.ToolCalls = calls
		}
		out[i] = m
	}
	if len(counts) == 0 {
		counts = nil
	}
	return out, counts
}

func correlationID(r *http.Request) string {
	if c := r.Header.Get("X-Correlation-Id"); c != "" && len(c) <= 128 {
		return c
	}
	return events.UUIDv7()
}

func decode(r *http.Request, v any) error {
	dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, maxBody))
	dec.DisallowUnknownFields()
	return dec.Decode(v)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func problemBody(status int, code, title, detail string, ext map[string]any) map[string]any {
	b := map[string]any{"type": "https://zenconnect.dev/errors/" + code, "title": title, "status": status, "code": code}
	if detail != "" {
		b["detail"] = detail
	}
	for k, v := range ext {
		b[k] = v
	}
	return b
}

func problem(w http.ResponseWriter, status int, code, title, detail string, ext map[string]any) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(problemBody(status, code, title, detail, ext))
}

type sseWriter struct {
	w       http.ResponseWriter
	f       http.Flusher
	started bool
}

func newSSE(w http.ResponseWriter) *sseWriter {
	f, _ := w.(http.Flusher)
	return &sseWriter{w: w, f: f}
}

func (s *sseWriter) send(event string, v any) error {
	if !s.started {
		s.w.Header().Set("Content-Type", "text/event-stream")
		s.w.Header().Set("Cache-Control", "no-cache")
		s.w.Header().Set("X-Accel-Buffering", "no")
		s.w.WriteHeader(200)
		s.started = true
	}
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(s.w, "event: %s\ndata: %s\n\n", event, b); err != nil {
		return err
	}
	if s.f != nil {
		s.f.Flush()
	}
	return nil
}
