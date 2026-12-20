// Package server is the integrations HTTP API (ADR 0003 REST style).
package server

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/auth"
	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/engine"
	"github.com/khuram2025/zenconnect/services/integrations/internal/events"
	"github.com/khuram2025/zenconnect/services/integrations/internal/grant"
	"github.com/khuram2025/zenconnect/services/integrations/internal/netguard"
	"github.com/khuram2025/zenconnect/services/integrations/internal/secrets"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
	"github.com/khuram2025/zenconnect/services/integrations/internal/webhooks"
)

const maxBody = 256 << 10

// Server holds the API's dependencies.
type Server struct {
	Store    store.Store
	Engine   *engine.Engine
	Verifier *auth.Verifier
	Log      *slog.Logger
	// Ready reports dependency health for /readyz (nil = always ready).
	Ready func(ctx context.Context) error
	// Grants checks AI gateway action grants (ADR 0023). Nil: write actions
	// are refused.
	Grants *grant.Verifier
	// RequireGrantForReads makes a grant compulsory for read actions too.
	RequireGrantForReads bool

	limitOnce sync.Once
	limits    *rateLimiter

	cbOnce sync.Once
	cbs    *breakerSet // custom-action circuit breakers (P3-14)

	// Egress builds the guarded clients of custom actions and webhooks (per-company allow-list, P3-10).
	Egress     *netguard.Egress
	allowMu    sync.Mutex
	allowCache map[string]allowCached

	// WriteQueueWindow is how long a queued write keeps trying (default 24h, P3-14).
	WriteQueueWindow time.Duration
	// Hooks fans events out to webhook subscriptions (P3-13); nil turns webhooks off.
	Hooks *webhooks.Dispatcher
}

// Handler returns the routes.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })
	mux.HandleFunc("GET /readyz", s.readyz)

	const t = "/api/v1/tenants/{tenant_id}/integrations"
	mux.HandleFunc("GET /api/v1/integrations/connectors", s.authed(s.listConnectors, anyone))
	mux.HandleFunc("GET /api/v1/integrations/connectors/{connector}", s.authed(s.getConnector, anyone))

	mux.HandleFunc("GET "+t+"/connections", s.authed(s.listConnections, admins))
	mux.HandleFunc("POST "+t+"/connections", s.authed(s.createConnection, admins))
	mux.HandleFunc("GET "+t+"/connections/{connection_id}", s.authed(s.getConnection, admins))
	mux.HandleFunc("PATCH "+t+"/connections/{connection_id}", s.authed(s.patchConnection, admins))
	mux.HandleFunc("DELETE "+t+"/connections/{connection_id}", s.authed(s.deleteConnection, admins))
	mux.HandleFunc("POST "+t+"/connections/{connection_id}/test", s.authed(s.testConnection, admins))
	mux.HandleFunc("GET "+t+"/connections/{connection_id}/user_links", s.authed(s.getUserLinks, admins))
	mux.HandleFunc("PUT "+t+"/connections/{connection_id}/user_links", s.authed(s.putUserLinks, admins))

	mux.HandleFunc("GET "+t+"/lookup", s.authed(s.lookup, agents))
	mux.HandleFunc("GET "+t+"/calls/{call_id}/screen_pop", s.authed(s.screenPop, agents))
	mux.HandleFunc("POST "+t+"/click_to_dial", s.authed(s.clickToDial, agents))
	mux.HandleFunc("GET "+t+"/presence", s.authed(s.presence, agents))
	mux.HandleFunc("GET "+t+"/audiences", s.authed(s.listAudiences, supervisors))
	mux.HandleFunc("GET "+t+"/audiences/{connection_id}/{audience_id}/members", s.authed(s.audienceMembers, supervisors))

	mux.HandleFunc("GET "+t+"/call_logs", s.authed(s.listCallLogs, supervisors))
	mux.HandleFunc("GET "+t+"/overview", s.authed(s.overview, supervisors))
	mux.HandleFunc("POST "+t+"/call_logs/{call_log_id}/retry", s.authed(s.retryCallLog, admins))

	mux.HandleFunc("GET "+t+"/tools", s.authed(s.listTools, agents))
	mux.HandleFunc("POST "+t+"/tools/{tool}/invoke", s.authed(s.invokeTool, services))
	mux.HandleFunc("GET "+t+"/tools/runs", s.authed(s.listActionRuns, supervisors))
	mux.HandleFunc("GET "+t+"/tools/runs/{run_id}", s.authed(s.getActionRun, supervisors))
	mux.HandleFunc("POST "+t+"/tools/runs/{run_id}/undo", s.authed(s.undoByPerson, supervisors))

	// No-code REST actions and the outbound address allow-list (P3-10).
	mux.HandleFunc("GET "+t+"/custom_actions", s.authed(s.listCustomActions, admins))
	mux.HandleFunc("POST "+t+"/custom_actions", s.authed(s.createCustomAction, admins))
	mux.HandleFunc("GET "+t+"/custom_actions/templates", s.authed(s.customTemplates, admins))
	mux.HandleFunc("GET "+t+"/custom_actions/{action_id}", s.authed(s.getCustomAction, admins))
	mux.HandleFunc("PATCH "+t+"/custom_actions/{action_id}", s.authed(s.updateCustomAction, admins))
	mux.HandleFunc("DELETE "+t+"/custom_actions/{action_id}", s.authed(s.deleteCustomAction, admins))
	mux.HandleFunc("POST "+t+"/custom_actions/{action_id}/test", s.authed(s.testCustomAction, admins))
	mux.HandleFunc("GET "+t+"/egress_allow", s.authed(s.listEgressAllow, admins))
	mux.HandleFunc("POST "+t+"/egress_allow", s.authed(s.addEgressAllow, admins))
	mux.HandleFunc("DELETE "+t+"/egress_allow/{entry_id}", s.authed(s.deleteEgressAllow, admins))

	// Write queue (P3-14).
	mux.HandleFunc("GET "+t+"/write_queue", s.authed(s.listWrites, supervisors))
	mux.HandleFunc("POST "+t+"/write_queue/{write_id}/retry", s.authed(s.retryWrite, admins))
	mux.HandleFunc("POST "+t+"/write_queue/{write_id}/discard", s.authed(s.discardWrite, admins))

	// Outbound webhooks (P3-13).
	mux.HandleFunc("GET /api/v1/integrations/webhook_event_types", s.authed(s.webhookEventTypes, anyone))
	mux.HandleFunc("GET "+t+"/webhooks", s.authed(s.listWebhookSubs, admins))
	mux.HandleFunc("POST "+t+"/webhooks", s.authed(s.createWebhookSub, admins))
	mux.HandleFunc("PATCH "+t+"/webhooks/{webhook_id}", s.authed(s.patchWebhookSub, admins))
	mux.HandleFunc("DELETE "+t+"/webhooks/{webhook_id}", s.authed(s.deleteWebhookSub, admins))
	mux.HandleFunc("POST "+t+"/webhooks/{webhook_id}/rotate_secret", s.authed(s.rotateWebhookSecret, admins))
	mux.HandleFunc("POST "+t+"/webhooks/{webhook_id}/test", s.authed(s.testWebhookSub, admins))
	mux.HandleFunc("GET "+t+"/webhooks/{webhook_id}/deliveries", s.authed(s.listWebhookDeliveries, admins))
	mux.HandleFunc("POST "+t+"/webhook_deliveries/{delivery_id}/redeliver", s.authed(s.redeliverWebhook, admins))
	return mux
}

// ---- auth -----------------------------------------------------------------

type access struct {
	roles    []string
	services bool // service tokens (sub service:*) of the tenant are allowed
}

var (
	anyone = access{roles: []string{"*"}, services: true}
	// Integration administrators (migration 116) run everything here: connections, custom actions, the
	// outbound allow list, the write queue and webhooks; nothing else in the company.
	admins      = access{roles: []string{"tenant_admin", "integration_admin"}}
	supervisors = access{roles: []string{"tenant_admin", "supervisor", "integration_admin"}}
	agents      = access{roles: []string{"tenant_admin", "supervisor", "agent"}, services: true}
	services    = access{services: true}
)

type ctxKey struct{}

func claimsOf(r *http.Request) *auth.Claims {
	c, _ := r.Context().Value(ctxKey{}).(*auth.Claims)
	return c
}

var uuidRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func (s *Server) authed(h http.HandlerFunc, a access) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		hdr := r.Header.Get("Authorization")
		tok, ok := strings.CutPrefix(hdr, "Bearer ")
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
		if tid != "" {
			if !uuidRe.MatchString(tid) {
				problem(w, 404, "not_found", "Unknown tenant", "")
				return
			}
			// Platform admins act on any tenant; everyone else on their own.
			if !c.HasRole("platform_admin") && c.TenantID != tid {
				problem(w, 403, "forbidden", "Token is not for this tenant", "")
				return
			}
		}
		if !permitted(c, a) {
			problem(w, 403, "forbidden", "Missing role", "")
			return
		}
		h(w, r.WithContext(context.WithValue(r.Context(), ctxKey{}, c)))
	}
}

func permitted(c *auth.Claims, a access) bool {
	if c.HasRole("platform_admin") {
		return true
	}
	if c.IsService() {
		return a.services
	}
	for _, want := range a.roles {
		if want == "*" || c.HasRole(want) {
			return true
		}
	}
	return false
}

// ---- helpers ----------------------------------------------------------------

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

type problemBody struct {
	Type   string                 `json:"type"`
	Title  string                 `json:"title"`
	Status int                    `json:"status"`
	Detail string                 `json:"detail,omitempty"`
	Code   string                 `json:"code"`
	Errors []connector.FieldError `json:"errors,omitempty"`
}

func problem(w http.ResponseWriter, status int, code, title, detail string, fe ...connector.FieldError) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(problemBody{Type: "https://zenconnect.dev/errors/" + code, Title: title,
		Status: status, Detail: detail, Code: code, Errors: fe})
}

// problemExt is problem with extension members (RFC 9457 section 3.2).
func problemExt(w http.ResponseWriter, status int, code, title, detail string, ext map[string]any) {
	body := map[string]any{"type": "https://zenconnect.dev/errors/" + code, "title": title, "status": status, "code": code}
	if detail != "" {
		body["detail"] = detail
	}
	for k, v := range ext {
		body[k] = v
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func (s *Server) internal(w http.ResponseWriter, r *http.Request, err error) {
	s.Log.Error("request failed", "method", r.Method, "path", r.URL.Path, "err", err)
	problem(w, 500, "internal", "Internal error", "")
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	dec := json.NewDecoder(io.LimitReader(r.Body, maxBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		problem(w, 400, "invalid_json", "Request body is not valid JSON for this operation", err.Error())
		return false
	}
	if dec.More() {
		problem(w, 400, "invalid_json", "Request body has trailing data", "")
		return false
	}
	return true
}

func limitParam(w http.ResponseWriter, r *http.Request) (int, bool) {
	v := r.URL.Query().Get("limit")
	if v == "" {
		return 50, true
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 1 || n > 200 {
		problem(w, 400, "invalid_parameter", "limit must be 1 to 200", "")
		return 0, false
	}
	return n, true
}

func correlationID(r *http.Request) string {
	if c := r.Header.Get("X-Correlation-Id"); c != "" && len(c) <= 100 {
		return c
	}
	return events.UUIDv7()
}

func (s *Server) readyz(w http.ResponseWriter, r *http.Request) {
	if s.Ready != nil {
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if err := s.Ready(ctx); err != nil {
			writeJSON(w, 503, map[string]string{"status": "unavailable", "detail": err.Error()})
			return
		}
	}
	writeJSON(w, 200, map[string]string{"status": "ok"})
}

// ---- catalogue -----------------------------------------------------------------

func (s *Server) listConnectors(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, 200, map[string]any{"items": s.Engine.Registry().Manifests(), "next_cursor": nil})
}

func (s *Server) getConnector(w http.ResponseWriter, r *http.Request) {
	m, _, ok := s.Engine.Registry().Get(r.PathValue("connector"))
	if !ok {
		problem(w, 404, "not_found", "Unknown connector", "")
		return
	}
	writeJSON(w, 200, m)
}

// ---- connections -----------------------------------------------------------------

type connectionJSON struct {
	ID            string         `json:"id"`
	TenantID      string         `json:"tenant_id"`
	Connector     string         `json:"connector"`
	Name          string         `json:"name"`
	Enabled       bool           `json:"enabled"`
	Config        map[string]any `json:"config"`
	SecretsSet    []string       `json:"secrets_set"`
	Status        string         `json:"status"`
	StatusDetail  string         `json:"status_detail,omitempty"`
	LastCheckedAt *time.Time     `json:"last_checked_at"`
	CreatedAt     time.Time      `json:"created_at"`
	UpdatedAt     time.Time      `json:"updated_at"`
}

func toJSON(c store.Connection) connectionJSON {
	sf := append([]string{}, c.SecretFields...)
	sort.Strings(sf)
	cfg := c.Config
	if cfg == nil {
		cfg = map[string]any{}
	}
	return connectionJSON{ID: c.ID, TenantID: c.TenantID, Connector: c.Connector, Name: c.Name, Enabled: c.Enabled,
		Config: cfg, SecretsSet: sf, Status: c.Status, StatusDetail: c.StatusDetail, LastCheckedAt: c.LastCheckedAt,
		CreatedAt: c.CreatedAt.UTC(), UpdatedAt: c.UpdatedAt.UTC()}
}

func (s *Server) listConnections(w http.ResponseWriter, r *http.Request) {
	limit, ok := limitParam(w, r)
	if !ok {
		return
	}
	items, next, err := s.Store.ListConnections(r.Context(), r.PathValue("tenant_id"), r.URL.Query().Get("cursor"), limit)
	var bc store.ErrBadCursor
	if errors.As(err, &bc) {
		problem(w, 400, "invalid_parameter", "Bad cursor", "")
		return
	}
	if err != nil {
		s.internal(w, r, err)
		return
	}
	out := make([]connectionJSON, 0, len(items))
	for _, c := range items {
		out = append(out, toJSON(c))
	}
	var nc any
	if next != "" {
		nc = next
	}
	writeJSON(w, 200, map[string]any{"items": out, "next_cursor": nc})
}

func (s *Server) loadConnection(w http.ResponseWriter, r *http.Request) (store.Connection, bool) {
	id := r.PathValue("connection_id")
	if !uuidRe.MatchString(id) {
		problem(w, 404, "not_found", "Connection not found", "")
		return store.Connection{}, false
	}
	c, err := s.Store.GetConnection(r.Context(), r.PathValue("tenant_id"), id)
	if errors.Is(err, store.ErrNotFound) {
		problem(w, 404, "not_found", "Connection not found", "")
		return c, false
	}
	if err != nil {
		s.internal(w, r, err)
		return c, false
	}
	return c, true
}

func (s *Server) getConnection(w http.ResponseWriter, r *http.Request) {
	if c, ok := s.loadConnection(w, r); ok {
		writeJSON(w, 200, toJSON(c))
	}
}

type createReq struct {
	Connector string             `json:"connector"`
	Name      string             `json:"name"`
	Enabled   *bool              `json:"enabled"`
	Config    map[string]any     `json:"config"`
	Secrets   map[string]*string `json:"secrets"`
}

var nameOK = regexp.MustCompile(`^[^\x00-\x1f]{1,100}$`)

func (s *Server) createConnection(w http.ResponseWriter, r *http.Request) {
	var req createReq
	if !decode(w, r, &req) {
		return
	}
	man, _, ok := s.Engine.Registry().Get(req.Connector)
	if !ok {
		problem(w, 422, "validation_failed", "Unknown connector", "", connector.FieldError{Field: "connector", Message: "unknown connector"})
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if !nameOK.MatchString(req.Name) {
		problem(w, 422, "validation_failed", "Invalid name", "", connector.FieldError{Field: "name", Message: "1 to 100 printable characters"})
		return
	}
	sec := map[string]string{}
	for k, v := range req.Secrets {
		if v != nil && *v != "" {
			sec[k] = *v
		}
	}
	cfg, err := connector.ValidateConfig(man, nonNil(req.Config), sec)
	if s.validationFailed(w, err) {
		return
	}
	c := store.Connection{ID: newUUID(), TenantID: r.PathValue("tenant_id"), Connector: req.Connector, Name: req.Name,
		Enabled: req.Enabled == nil || *req.Enabled, Config: cfg}
	if !s.seal(w, &c, sec) {
		return
	}
	created, err := s.Store.CreateConnection(r.Context(), c)
	if errors.Is(err, store.ErrConflict) {
		problem(w, 409, "connection_exists", "A connection with this name already exists", "")
		return
	}
	if errors.Is(err, store.ErrNotFound) { // tenant row missing (platform admin on an unknown tenant)
		problem(w, 404, "not_found", "Unknown tenant", "")
		return
	}
	if err != nil {
		s.internal(w, r, err)
		return
	}
	s.Engine.ForgetLookups(created.TenantID)
	s.audit(r, "integration.connection.created", created)
	writeJSON(w, 201, toJSON(created))
}

func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func nonNil(m map[string]any) map[string]any {
	if m == nil {
		return map[string]any{}
	}
	return m
}

func (s *Server) validationFailed(w http.ResponseWriter, err error) bool {
	if err == nil {
		return false
	}
	var ve *connector.ValidationError
	if errors.As(err, &ve) {
		problem(w, 422, "validation_failed", "Invalid connection settings", "", ve.Errors...)
		return true
	}
	problem(w, 422, "validation_failed", "Invalid connection settings", err.Error())
	return true
}

// seal encrypts secrets into c.
func (s *Server) seal(w http.ResponseWriter, c *store.Connection, sec map[string]string) bool {
	c.SecretFields = []string{}
	c.SecretKeyID, c.SecretCipher = "", nil
	if len(sec) == 0 {
		return true
	}
	kid, ct, err := s.Engine.Secrets().Seal(c.TenantID, c.ID, sec)
	if errors.Is(err, secrets.ErrNoKey) {
		problem(w, 503, "secrets_unavailable", "This server has no encryption key for connection secrets",
			"Set INTEGRATIONS_SECRET_KEYS in the service's .env")
		return false
	}
	if err != nil {
		problem(w, 500, "internal", "Could not encrypt secrets", "")
		return false
	}
	for k := range sec {
		c.SecretFields = append(c.SecretFields, k)
	}
	sort.Strings(c.SecretFields)
	c.SecretKeyID, c.SecretCipher = kid, ct
	return true
}

type patchReq struct {
	Name    *string            `json:"name"`
	Enabled *bool              `json:"enabled"`
	Config  map[string]any     `json:"config"`
	Secrets map[string]*string `json:"secrets"`
}

// patchConnection applies JSON merge semantics: config keys set to null are
// cleared; secrets set to null are removed, omitted secrets are kept.
func (s *Server) patchConnection(w http.ResponseWriter, r *http.Request) {
	c, ok := s.loadConnection(w, r)
	if !ok {
		return
	}
	var req patchReq
	if !decode(w, r, &req) {
		return
	}
	man, _, ok := s.Engine.Registry().Get(c.Connector)
	if !ok {
		problem(w, 409, "connector_unavailable", "This connection's connector is not available in this version", "")
		return
	}
	if req.Name != nil {
		n := strings.TrimSpace(*req.Name)
		if !nameOK.MatchString(n) {
			problem(w, 422, "validation_failed", "Invalid name", "", connector.FieldError{Field: "name", Message: "1 to 100 printable characters"})
			return
		}
		c.Name = n
	}
	if req.Enabled != nil {
		c.Enabled = *req.Enabled
	}
	cfg := map[string]any{}
	for k, v := range c.Config {
		cfg[k] = v
	}
	for k, v := range req.Config {
		if v == nil {
			delete(cfg, k)
		} else {
			cfg[k] = v
		}
	}
	sec := map[string]string{}
	if len(c.SecretCipher) > 0 {
		old, err := s.Engine.Secrets().Open(c.TenantID, c.ID, c.SecretKeyID, c.SecretCipher)
		if err != nil {
			// The key changed: keep going only if every secret is being resent.
			s.Log.Warn("cannot decrypt stored secrets", "connection", c.ID, "err", err)
		} else {
			sec = old
		}
	}
	for k, v := range req.Secrets {
		if v == nil || *v == "" {
			delete(sec, k)
		} else {
			sec[k] = *v
		}
	}
	norm, err := connector.ValidateConfig(man, cfg, sec)
	if s.validationFailed(w, err) {
		return
	}
	c.Config = norm
	if !s.seal(w, &c, sec) {
		return
	}
	updated, err := s.Store.UpdateConnection(r.Context(), c)
	switch {
	case errors.Is(err, store.ErrConflict):
		problem(w, 409, "connection_exists", "A connection with this name already exists", "")
		return
	case errors.Is(err, store.ErrNotFound):
		problem(w, 404, "not_found", "Connection not found", "")
		return
	case err != nil:
		s.internal(w, r, err)
		return
	}
	s.Engine.ForgetLookups(updated.TenantID)
	s.audit(r, "integration.connection.updated", updated)
	writeJSON(w, 200, toJSON(updated))
}

func (s *Server) deleteConnection(w http.ResponseWriter, r *http.Request) {
	c, ok := s.loadConnection(w, r)
	if !ok {
		return
	}
	if err := s.Store.DeleteConnection(r.Context(), c.TenantID, c.ID); err != nil && !errors.Is(err, store.ErrNotFound) {
		s.internal(w, r, err)
		return
	}
	s.Engine.Forget(c.ID)
	s.Engine.ForgetLookups(c.TenantID)
	s.audit(r, "integration.connection.deleted", c)
	w.WriteHeader(204)
}

func (s *Server) testConnection(w http.ResponseWriter, r *http.Request) {
	c, ok := s.loadConnection(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	status, detail, lat := s.Engine.Check(ctx, c)
	writeJSON(w, 200, map[string]any{"status": status, "detail": detail, "latency_ms": lat.Milliseconds()})
}

// audit publishes an admin event (no secrets: config only names, not values).
func (s *Server) audit(r *http.Request, typ string, c store.Connection) {
	actor := ""
	if cl := claimsOf(r); cl != nil {
		actor = cl.Subject
	}
	s.Engine.Bus().Publish(r.Context(), c.TenantID, typ, correlationID(r), "connection/"+c.ID, map[string]any{
		"connection_id": c.ID, "connector": c.Connector, "name": c.Name, "enabled": c.Enabled, "actor": actor,
	})
}

// ---- user links ------------------------------------------------------------------

var extRe = regexp.MustCompile(`^[0-9]{2,8}$`)

func (s *Server) getUserLinks(w http.ResponseWriter, r *http.Request) {
	c, ok := s.loadConnection(w, r)
	if !ok {
		return
	}
	links, err := s.Store.ListUserLinks(r.Context(), c.TenantID, c.ID)
	if err != nil {
		s.internal(w, r, err)
		return
	}
	if links == nil {
		links = []store.UserLink{}
	}
	writeJSON(w, 200, map[string]any{"items": links, "next_cursor": nil})
}

func (s *Server) putUserLinks(w http.ResponseWriter, r *http.Request) {
	c, ok := s.loadConnection(w, r)
	if !ok {
		return
	}
	var req struct {
		Items []store.UserLink `json:"items"`
	}
	if !decode(w, r, &req) {
		return
	}
	if len(req.Items) > 5000 {
		problem(w, 422, "validation_failed", "Too many links (max 5000)", "")
		return
	}
	var fe []connector.FieldError
	seen := map[string]bool{}
	for i := range req.Items {
		l := &req.Items[i]
		at := fmt.Sprintf("items[%d]", i)
		l.ExternalUserID = strings.TrimSpace(l.ExternalUserID)
		if l.Extension == "" && l.WebUserID != "" {
			if !uuidRe.MatchString(l.WebUserID) {
				fe = append(fe, connector.FieldError{Field: at + ".web_user_id", Message: "must be a UUID"})
				continue
			}
			ext, err := s.Store.ExtensionOfWebUser(r.Context(), c.TenantID, l.WebUserID)
			if err != nil {
				s.internal(w, r, err)
				return
			}
			if ext == "" {
				fe = append(fe, connector.FieldError{Field: at + ".web_user_id", Message: "user has no extension"})
				continue
			}
			l.Extension = ext
		}
		switch {
		case !extRe.MatchString(l.Extension):
			fe = append(fe, connector.FieldError{Field: at + ".extension", Message: "2 to 8 digits"})
		case seen[l.Extension]:
			fe = append(fe, connector.FieldError{Field: at + ".extension", Message: "listed twice"})
		case l.ExternalUserID == "" || len(l.ExternalUserID) > 255 || strings.ContainsAny(l.ExternalUserID, "\r\n/?#"):
			fe = append(fe, connector.FieldError{Field: at + ".external_user_id", Message: "1 to 255 characters, no / ? #"})
		case len(l.DisplayName) > 200:
			fe = append(fe, connector.FieldError{Field: at + ".display_name", Message: "at most 200 characters"})
		case l.WebUserID != "" && !uuidRe.MatchString(l.WebUserID):
			fe = append(fe, connector.FieldError{Field: at + ".web_user_id", Message: "must be a UUID"})
		}
		seen[l.Extension] = true
	}
	if len(fe) > 0 {
		problem(w, 422, "validation_failed", "Invalid user links", "", fe...)
		return
	}
	links, err := s.Store.ReplaceUserLinks(r.Context(), c.TenantID, c.ID, req.Items)
	if errors.Is(err, store.ErrNotFound) {
		problem(w, 404, "not_found", "Connection not found", "")
		return
	}
	if err != nil {
		s.internal(w, r, err)
		return
	}
	if links == nil {
		links = []store.UserLink{}
	}
	writeJSON(w, 200, map[string]any{"items": links, "next_cursor": nil})
}

// ---- screen-pop, lookup, presence --------------------------------------------------

func (s *Server) lookup(w http.ResponseWriter, r *http.Request) {
	phone := r.URL.Query().Get("phone")
	if phone == "" {
		problem(w, 400, "invalid_parameter", "phone is required", "")
		return
	}
	res, err := s.Engine.Lookup(r.Context(), r.PathValue("tenant_id"), phone)
	if errors.Is(err, engine.ErrBadPhone) {
		problem(w, 400, "invalid_phone", "phone is not a phone number", "")
		return
	}
	if err != nil {
		s.internal(w, r, err)
		return
	}
	writeJSON(w, 200, res)
}

func (s *Server) screenPop(w http.ResponseWriter, r *http.Request) {
	sp, ok := s.Engine.CallMatches(r.PathValue("tenant_id"), r.PathValue("call_id"))
	if !ok {
		problem(w, 404, "not_found", "No screen-pop for this call (unknown, internal, or older than 4 hours)", "")
		return
	}
	writeJSON(w, 200, sp)
}

func (s *Server) presence(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{"items": s.Engine.Presence(r.PathValue("tenant_id")), "next_cursor": nil})
}

// ---- click-to-dial ----------------------------------------------------------------

func (s *Server) clickToDial(w http.ResponseWriter, r *http.Request) {
	var req engine.DialRequest
	if !decode(w, r, &req) {
		return
	}
	tid := r.PathValue("tenant_id")
	if !extRe.MatchString(req.FromExtension) {
		problem(w, 422, "validation_failed", "Invalid from_extension", "", connector.FieldError{Field: "from_extension", Message: "2 to 8 digits"})
		return
	}
	if len(req.RecordID) > 255 {
		problem(w, 422, "validation_failed", "record_id is too long", "")
		return
	}
	c := claimsOf(r)
	// People may dial only from their own extension (web_users ->
	// sip_subscribers link); trusted services may dial for anyone.
	if !c.IsService() {
		if !uuidRe.MatchString(c.Subject) {
			problem(w, 403, "forbidden", "Only signed-in users with an extension can dial", "")
			return
		}
		own, err := s.Store.ExtensionOfWebUser(r.Context(), tid, c.Subject)
		if err != nil {
			s.internal(w, r, err)
			return
		}
		if own != req.FromExtension {
			problem(w, 403, "not_your_extension", "from_extension is not linked to the signed-in user", "")
			return
		}
	}
	connectorID := ""
	if req.ConnectionID != "" {
		var conn store.Connection
		var err error
		if uuidRe.MatchString(req.ConnectionID) {
			conn, err = s.Store.GetConnection(r.Context(), tid, req.ConnectionID)
		} else {
			err = store.ErrNotFound
		}
		if errors.Is(err, store.ErrNotFound) {
			problem(w, 422, "validation_failed", "Unknown connection_id", "", connector.FieldError{Field: "connection_id", Message: "unknown connection"})
			return
		}
		if err != nil {
			s.internal(w, r, err)
			return
		}
		connectorID = conn.Connector
	}
	res, err := s.Engine.ClickToDial(r.Context(), tid, req, connectorID, correlationID(r))
	var de *engine.DialError
	switch {
	case errors.Is(err, connector.ErrBadPhone):
		problem(w, 422, "validation_failed", "Invalid to_number", "", connector.FieldError{Field: "to_number", Message: "not a phone number or extension"})
	case errors.Is(err, engine.ErrTelephonyUnavailable):
		problem(w, 503, "telephony_unavailable", "The phone system is not taking click-to-dial requests", "")
	case errors.As(err, &de):
		problem(w, 409, de.Code, "The phone system refused the call", de.Message)
	case err != nil:
		s.internal(w, r, err)
	default:
		writeJSON(w, 201, res)
	}
}

// ---- call logs ---------------------------------------------------------------------

type callLogJSON struct {
	ID            string          `json:"id"`
	ConnectionID  string          `json:"connection_id"`
	CallID        string          `json:"call_id"`
	Status        string          `json:"status"`
	Attempts      int             `json:"attempts"`
	NextAttemptAt *time.Time      `json:"next_attempt_at"`
	LastError     string          `json:"last_error,omitempty"`
	ExternalID    string          `json:"external_id,omitempty"`
	Record        json.RawMessage `json:"record"`
	CreatedAt     time.Time       `json:"created_at"`
	UpdatedAt     time.Time       `json:"updated_at"`
}

func logJSON(l store.CallLog) callLogJSON {
	out := callLogJSON{ID: strconv.FormatInt(l.ID, 10), ConnectionID: l.ConnectionID, CallID: l.CallID, Status: l.Status,
		Attempts: l.Attempts, LastError: l.LastError, ExternalID: l.ExternalID, Record: l.Record,
		CreatedAt: l.CreatedAt.UTC(), UpdatedAt: l.UpdatedAt.UTC()}
	if l.Status == store.LogPending || l.Status == store.LogInFlight {
		t := l.NextAttemptAt.UTC()
		out.NextAttemptAt = &t
	}
	return out
}

var logStatuses = map[string]bool{"": true, store.LogPending: true, store.LogInFlight: true, store.LogDone: true,
	store.LogFailed: true, store.LogSkipped: true}

func (s *Server) listCallLogs(w http.ResponseWriter, r *http.Request) {
	limit, ok := limitParam(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	f := store.LogFilter{ConnectionID: q.Get("connection_id"), Status: q.Get("status"), CallID: q.Get("call_id")}
	if !logStatuses[f.Status] || (f.ConnectionID != "" && !uuidRe.MatchString(f.ConnectionID)) || len(f.CallID) > 100 {
		problem(w, 400, "invalid_parameter", "Bad filter", "status is one of pending, in_flight, done, failed, skipped")
		return
	}
	items, next, err := s.Store.ListCallLogs(r.Context(), r.PathValue("tenant_id"), f, q.Get("cursor"), limit)
	var bc store.ErrBadCursor
	if errors.As(err, &bc) {
		problem(w, 400, "invalid_parameter", "Bad cursor", "")
		return
	}
	if err != nil {
		s.internal(w, r, err)
		return
	}
	out := make([]callLogJSON, 0, len(items))
	for _, l := range items {
		out = append(out, logJSON(l))
	}
	var nc any
	if next != "" {
		nc = next
	}
	writeJSON(w, 200, map[string]any{"items": out, "next_cursor": nc})
}

func (s *Server) retryCallLog(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("call_log_id"), 10, 64)
	if err != nil || id <= 0 {
		problem(w, 404, "not_found", "Call log not found", "")
		return
	}
	l, err := s.Store.RetryCallLog(r.Context(), r.PathValue("tenant_id"), id)
	switch {
	case errors.Is(err, store.ErrNotFound):
		problem(w, 404, "not_found", "Call log not found", "")
	case errors.Is(err, store.ErrConflict):
		problem(w, 409, "not_retryable", "Only failed or skipped call logs can be retried", "")
	case err != nil:
		s.internal(w, r, err)
	default:
		s.Engine.Kick()
		writeJSON(w, 200, logJSON(l))
	}
}
