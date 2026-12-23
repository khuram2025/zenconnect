// Package server is the ACD's REST API (ADR 0003 section 4, ADR 0005 section 9).
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync/atomic"

	"github.com/khuram2025/zenconnect/services/acd/internal/auth"
	"github.com/khuram2025/zenconnect/services/acd/internal/engine"
	"github.com/khuram2025/zenconnect/services/acd/internal/store"
)

// Engines gives access to tenants' routing engines.
type Engines interface {
	Engine(ctx context.Context, tid string) (*engine.Engine, error)
	Reload(ctx context.Context, tid string) error
}

// Server serves the API.
type Server struct {
	Store    *store.Store
	Engines  Engines
	Verifier *auth.Verifier
	Log      *slog.Logger
	Ready    func(context.Context) error
	// Scope replaces Store.SupervisorScope in tests without a database.
	Scope func(ctx context.Context, tid, user string) (*store.Scope, error)

	requests atomic.Int64
}

type ctxKey struct{}

// Handler returns the HTTP handler.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })
	mux.HandleFunc("GET /readyz", s.readyz)

	const t = "/api/v1/tenants/{tenant_id}"
	read, write := roles("tenant_admin", "supervisor"), roles("tenant_admin")
	mux.HandleFunc("GET "+t+"/skills", s.authed(read, s.listSkills))
	mux.HandleFunc("POST "+t+"/skills", s.authed(write, s.createSkill))
	mux.HandleFunc("PATCH "+t+"/skills/{id}", s.authed(write, s.updateSkill))
	mux.HandleFunc("DELETE "+t+"/skills/{id}", s.authed(write, s.deleteSkill))

	mux.HandleFunc("GET "+t+"/queues", s.authed(read, s.listQueues))
	mux.HandleFunc("POST "+t+"/queues", s.authed(write, s.createQueue))
	mux.HandleFunc("GET "+t+"/queues/{id}", s.authed(read, s.getQueue))
	mux.HandleFunc("GET "+t+"/queues/{id}/predictive", s.authed(read, s.getPredictive))
	mux.HandleFunc("PATCH "+t+"/queues/{id}", s.authed(write, s.updateQueue))
	mux.HandleFunc("DELETE "+t+"/queues/{id}", s.authed(write, s.deleteQueue))

	mux.HandleFunc("GET "+t+"/agents", s.authed(read, s.listAgents))
	mux.HandleFunc("POST "+t+"/agents", s.authed(write, s.createAgent))
	mux.HandleFunc("GET "+t+"/agents/me", s.authed(roles("agent", "supervisor", "tenant_admin"), s.getMe))
	mux.HandleFunc("PUT "+t+"/agents/me/state", s.authed(roles("agent", "supervisor", "tenant_admin"), s.setMyState))
	mux.HandleFunc("GET "+t+"/agents/{id}", s.authed(read, s.getAgent))
	mux.HandleFunc("PATCH "+t+"/agents/{id}", s.authed(write, s.updateAgent))
	mux.HandleFunc("DELETE "+t+"/agents/{id}", s.authed(write, s.deleteAgent))
	mux.HandleFunc("PUT "+t+"/agents/{id}/state", s.authed(roles("agent", "supervisor", "tenant_admin"), s.setAgentState))

	mux.HandleFunc("GET "+t+"/wallboard", s.authed(read, s.wallboard))
	mux.HandleFunc("POST "+t+"/contacts", s.authed(serviceOnly, s.enqueue))
	mux.HandleFunc("POST "+t+"/contacts/{id}/end", s.authed(serviceOnly, s.endContact))
	return mux
}

// access decides whether verified claims may use an endpoint (tenant already checked).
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

func serviceOnly(c *auth.Claims) bool { return c.IsService() || c.HasRole("platform_admin") }

func claimsFrom(ctx context.Context) *auth.Claims {
	c, _ := ctx.Value(ctxKey{}).(*auth.Claims)
	return c
}

func (s *Server) authed(allow access, h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		s.requests.Add(1)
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
		tid := r.PathValue("tenant_id")
		if !store.ValidUUID(tid) {
			problem(w, 404, "not_found", "Unknown tenant", "")
			return
		}
		if c.TenantID != tid && !c.HasRole("platform_admin") {
			problem(w, 403, "forbidden", "Token is for another tenant", "")
			return
		}
		if !allow(c) {
			problem(w, 403, "forbidden", "Your role cannot do this", "")
			return
		}
		if id := r.PathValue("id"); id != "" && id != "me" && !store.ValidUUID(id) {
			problem(w, 404, "not_found", "Not found", "")
			return
		}
		sc, err := s.scopeOf(r.Context(), c, tid)
		if err != nil {
			s.respond(w, 0, nil, err)
			return
		}
		if !pathInScope(sc, r) {
			problem(w, 404, "not_found", "Not found", "")
			return
		}
		ctx := context.WithValue(r.Context(), ctxKey{}, c)
		h(w, r.WithContext(context.WithValue(ctx, scopeKey{}, sc)))
	}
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

// ---------------------------------------------------------------------------
// Skills, queues, agents
// ---------------------------------------------------------------------------

func (s *Server) listSkills(w http.ResponseWriter, r *http.Request) {
	out, err := s.Store.ListSkills(r.Context(), r.PathValue("tenant_id"))
	s.list(w, r, out, err)
}

func (s *Server) createSkill(w http.ResponseWriter, r *http.Request) {
	var in store.SkillInput
	if !decode(w, r, &in) {
		return
	}
	out, err := s.Store.CreateSkill(r.Context(), r.PathValue("tenant_id"), in)
	s.changed(w, r, 201, out, err)
}

func (s *Server) updateSkill(w http.ResponseWriter, r *http.Request) {
	var in store.SkillInput
	if !decode(w, r, &in) {
		return
	}
	out, err := s.Store.UpdateSkill(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), in)
	s.changed(w, r, 200, out, err)
}

func (s *Server) deleteSkill(w http.ResponseWriter, r *http.Request) {
	err := s.Store.DeleteSkill(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"))
	s.changed(w, r, 204, nil, err)
}

func (s *Server) listQueues(w http.ResponseWriter, r *http.Request) {
	out, err := s.Store.ListQueues(r.Context(), r.PathValue("tenant_id"))
	s.list(w, r, scopedQueues(scopeFrom(r.Context()), out), err)
}

func (s *Server) getQueue(w http.ResponseWriter, r *http.Request) {
	out, err := s.Store.GetQueue(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"))
	s.respond(w, 200, out, err)
}

func (s *Server) getPredictive(w http.ResponseWriter, r *http.Request) {
	out, err := s.Store.Predictive(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"))
	s.respond(w, 200, out, err)
}

func (s *Server) createQueue(w http.ResponseWriter, r *http.Request) {
	var in store.QueueInput
	if !decode(w, r, &in) {
		return
	}
	out, err := s.Store.CreateQueue(r.Context(), r.PathValue("tenant_id"), in)
	s.changed(w, r, 201, out, err)
}

func (s *Server) updateQueue(w http.ResponseWriter, r *http.Request) {
	var in store.QueueInput
	if !decode(w, r, &in) {
		return
	}
	out, err := s.Store.UpdateQueue(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), in)
	s.changed(w, r, 200, out, err)
}

func (s *Server) deleteQueue(w http.ResponseWriter, r *http.Request) {
	tid, id := r.PathValue("tenant_id"), r.PathValue("id")
	e, err := s.Engines.Engine(r.Context(), tid)
	if err != nil {
		s.respond(w, 0, nil, err)
		return
	}
	if n := e.ActiveContacts(id); n > 0 {
		problem(w, 409, "queue_busy", "Queue has callers", fmt.Sprintf("%d contacts are in this queue; disable it and wait", n))
		return
	}
	s.changed(w, r, 204, nil, s.Store.DeleteQueue(r.Context(), tid, id))
}

// agentOut is an agent with its live state.
type agentOut struct {
	store.Agent
	Live *engine.AgentView `json:"live"`
}

func (s *Server) withLive(ctx context.Context, tid string, as ...store.Agent) []agentOut {
	e, _ := s.Engines.Engine(ctx, tid)
	out := make([]agentOut, 0, len(as))
	for _, a := range as {
		o := agentOut{Agent: a}
		if e != nil {
			if v, ok := e.Agent(a.ID); ok {
				v = scopedView(scopeFrom(ctx), v)
				o.Live = &v
			}
		}
		out = append(out, o)
	}
	return out
}

func (s *Server) listAgents(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	as, err := s.Store.ListAgents(r.Context(), tid)
	if err != nil {
		s.respond(w, 0, nil, err)
		return
	}
	s.list(w, r, s.withLive(r.Context(), tid, scopedAgents(scopeFrom(r.Context()), as)...), nil)
}

func (s *Server) getAgent(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	a, err := s.Store.GetAgent(r.Context(), tid, r.PathValue("id"))
	if err != nil {
		s.respond(w, 0, nil, err)
		return
	}
	writeJSON(w, 200, s.withLive(r.Context(), tid, a)[0])
}

func (s *Server) createAgent(w http.ResponseWriter, r *http.Request) {
	var in store.AgentInput
	if !decode(w, r, &in) {
		return
	}
	out, err := s.Store.CreateAgent(r.Context(), r.PathValue("tenant_id"), in)
	s.changed(w, r, 201, out, err)
}

func (s *Server) updateAgent(w http.ResponseWriter, r *http.Request) {
	var in store.AgentInput
	if !decode(w, r, &in) {
		return
	}
	out, err := s.Store.UpdateAgent(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), in)
	s.changed(w, r, 200, out, err)
}

func (s *Server) deleteAgent(w http.ResponseWriter, r *http.Request) {
	err := s.Store.DeleteAgent(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"))
	s.changed(w, r, 204, nil, err)
}

// ---------------------------------------------------------------------------
// Agent state, wallboard, contacts
// ---------------------------------------------------------------------------

type stateInput struct {
	State  string `json:"state"`
	Reason string `json:"reason"`
}

func (s *Server) me(w http.ResponseWriter, r *http.Request) (*engine.Engine, string, bool) {
	c := claimsFrom(r.Context())
	e, err := s.Engines.Engine(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.respond(w, 0, nil, err)
		return nil, "", false
	}
	id, ok := e.AgentIDForUser(c.Subject)
	if _, isAgentExt := e.AgentIDForExtension(c.Ext); !ok && c.Ext != "" && isAgentExt {
		// An agent's user comes from its extension when none is set, and the
		// extension may have been linked to this user after the ACD last read
		// its agents: read them again and look once more.
		if err := s.Engines.Reload(r.Context(), r.PathValue("tenant_id")); err != nil {
			s.Log.Error("reload tenant config", "tenant", r.PathValue("tenant_id"), "err", err)
		}
		id, ok = e.AgentIDForUser(c.Subject)
	}
	if !ok {
		problem(w, 404, "not_an_agent", "You are not set up as an agent", "Ask an admin to link your user to an extension in the ACD.")
		return nil, "", false
	}
	return e, id, true
}

func (s *Server) getMe(w http.ResponseWriter, r *http.Request) {
	e, id, ok := s.me(w, r)
	if !ok {
		return
	}
	v, _ := e.Agent(id)
	writeJSON(w, 200, v)
}

func (s *Server) setMyState(w http.ResponseWriter, r *http.Request) {
	e, id, ok := s.me(w, r)
	if !ok {
		return
	}
	s.applyState(w, r, e, id)
}

func (s *Server) setAgentState(w http.ResponseWriter, r *http.Request) {
	c := claimsFrom(r.Context())
	e, err := s.Engines.Engine(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.respond(w, 0, nil, err)
		return
	}
	id := r.PathValue("id")
	if !(c.IsService() || c.HasRole("platform_admin") || c.HasRole("tenant_admin") || c.HasRole("supervisor")) {
		if own, ok := e.AgentIDForUser(c.Subject); !ok || own != id {
			problem(w, 403, "forbidden", "Agents can change only their own state", "")
			return
		}
	}
	s.applyState(w, r, e, id)
}

func (s *Server) applyState(w http.ResponseWriter, r *http.Request, e *engine.Engine, id string) {
	var in stateInput
	if !decode(w, r, &in) {
		return
	}
	res := e.SetAgentState(id, engine.AgentState(in.State), in.Reason)
	switch res.Code {
	case "":
		v, _ := e.Agent(id)
		writeJSON(w, 200, map[string]any{"ok": true, "pending": res.Pending, "agent": scopedView(scopeFrom(r.Context()), v)})
	case "not_found":
		problem(w, 404, "not_found", "No such agent", "")
	case "agent_disabled":
		problem(w, 409, "agent_disabled", "Agent is disabled", "")
	default:
		problemExt(w, 422, "invalid_state", "Invalid state change", res.Message, map[string]any{
			"errors": []map[string]string{{"field": "state", "message": res.Message}}})
	}
}

func (s *Server) wallboard(w http.ResponseWriter, r *http.Request) {
	e, err := s.Engines.Engine(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.respond(w, 0, nil, err)
		return
	}
	writeJSON(w, 200, scopedSnapshot(scopeFrom(r.Context()), e.Snapshot()))
}

func (s *Server) enqueue(w http.ResponseWriter, r *http.Request) {
	var in engine.EnqueueRequest
	if !decode(w, r, &in) {
		return
	}
	e, err := s.Engines.Engine(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.respond(w, 0, nil, err)
		return
	}
	res := e.Enqueue(in)
	if !res.OK {
		status := map[string]int{"unknown_queue": 404, "invalid": 422}[res.Code]
		if status == 0 {
			status = 409
		}
		ext := map[string]any{}
		if res.Fallback != nil {
			ext["fallback"] = res.Fallback
		}
		problemExt(w, status, res.Code, "Not queued", res.Message, ext)
		return
	}
	writeJSON(w, 201, res)
}

func (s *Server) endContact(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Cause string `json:"cause"`
	}
	if r.ContentLength != 0 && !decode(w, r, &in) {
		return
	}
	e, err := s.Engines.Engine(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.respond(w, 0, nil, err)
		return
	}
	if !e.CallEnded("", r.PathValue("id"), in.Cause) && !e.ConversationEnded("", r.PathValue("id"), in.Cause) {
		problem(w, 404, "not_found", "No live contact with this id", "")
		return
	}
	w.WriteHeader(204)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// changed answers a mutation and reloads the tenant's engine on success.
func (s *Server) changed(w http.ResponseWriter, r *http.Request, status int, v any, err error) {
	if err == nil {
		if rerr := s.Engines.Reload(r.Context(), r.PathValue("tenant_id")); rerr != nil {
			s.Log.Error("reload tenant config", "tenant", r.PathValue("tenant_id"), "err", rerr)
		}
	}
	s.respond(w, status, v, err)
}

func (s *Server) list(w http.ResponseWriter, _ *http.Request, items any, err error) {
	if err != nil {
		s.respond(w, 0, nil, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nil})
}

func (s *Server) respond(w http.ResponseWriter, status int, v any, err error) {
	var fe *store.FieldError
	var ce *store.ConflictError
	switch {
	case err == nil && status == 204:
		w.WriteHeader(204)
	case err == nil:
		writeJSON(w, status, v)
	case errors.Is(err, store.ErrNotFound):
		problem(w, 404, "not_found", "Not found", "")
	case errors.As(err, &fe):
		problemExt(w, 422, "validation_failed", "Invalid input", fe.Error(), map[string]any{
			"errors": []map[string]string{{"field": fe.Field, "message": fe.Message}}})
	case errors.As(err, &ce):
		problem(w, 409, ce.Code, "Conflict", ce.Detail)
	default:
		s.Log.Error("request failed", "err", err)
		problem(w, 500, "internal", "Internal error", "")
	}
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	d := json.NewDecoder(io.LimitReader(r.Body, 1<<20))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		problem(w, 400, "invalid_body", "Invalid JSON body", err.Error())
		return false
	}
	return true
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
