// Package server is the recordings service's REST API (ADR 0003 section 4,
// ADR 0021).
package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/recordings/internal/auth"
	"github.com/khuram2025/zenconnect/services/recordings/internal/engine"
	"github.com/khuram2025/zenconnect/services/recordings/internal/policy"
	"github.com/khuram2025/zenconnect/services/recordings/internal/recfile"
	"github.com/khuram2025/zenconnect/services/recordings/internal/store"
)

// Server serves the API.
type Server struct {
	Store    *store.Store
	Engine   *engine.Engine
	Verifier *auth.Verifier
	Log      *slog.Logger
	Ready    func(context.Context) error
}

type ctxKey struct{}
type permissionKey struct{}
type scopeKey struct{}

// supScope is what a supervisor limited to their own queues may see (migration 115, ADR 0035 s15).
type supScope struct{ queues, exts []string }

// sees reports whether a recording is in the scope: through one of the queues, or with one of the extensions.
func (sc *supScope) sees(queue string, agent *string, exts []string) bool {
	if queue != "" && slices.Contains(sc.queues, queue) || agent != nil && slices.Contains(sc.exts, *agent) {
		return true
	}
	for _, e := range exts {
		if slices.Contains(sc.exts, e) {
			return true
		}
	}
	return false
}

func (sc *supScope) seesRecording(r store.Recording) bool {
	q := ""
	if r.QueueID != nil {
		q = *r.QueueID
	}
	return sc.sees(q, r.AgentExtension, r.Extensions)
}

// limitable: a supervisor (not an administrator) signed in as a person, who may be limited to their own queues.
func limitable(c *auth.Claims) bool {
	return !c.IsService() && c.HasRole("supervisor") && !c.HasRole("tenant_admin") && !c.HasRole("platform_admin") &&
		uuidRe.MatchString(strings.ToLower(c.Subject))
}

func scopeFrom(ctx context.Context) *supScope {
	sc, _ := ctx.Value(scopeKey{}).(*supScope)
	return sc
}

// Handler returns the HTTP handler.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })
	mux.HandleFunc("GET /readyz", s.readyz)
	mux.HandleFunc("GET /api/v1/recording-policy/default", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, 200, policy.Default()) })

	const t = "/api/v1/tenants/{tenant_id}"
	people := roles("agent", "supervisor", "tenant_admin")
	admin := roles("tenant_admin")
	// Quality reviewers (migration 116) list and play every recording and its history; they cannot pause or
	// resume a live recording, hold or delete.
	readers := roles("agent", "supervisor", "quality", "tenant_admin")
	review := roles("supervisor", "quality", "tenant_admin")

	mux.HandleFunc("GET "+t+"/recording-storage", s.authed(admin, func(w http.ResponseWriter, r *http.Request) {
		state, err := s.Engine.Storage(r.Context(), r.PathValue("tenant_id"))
		if err != nil {
			s.fail(w, engine.ErrCapacity)
			return
		}
		writeJSON(w, 200, state)
	}))
	mux.HandleFunc("GET "+t+"/recording-policy", s.authed(readers, s.getPolicy))
	mux.HandleFunc("PUT "+t+"/recording-policy", s.authed(admin, s.putPolicy))

	mux.HandleFunc("GET "+t+"/recordings", s.authed(readers, s.list))
	mux.HandleFunc("GET "+t+"/recordings/{id}", s.authed(readers, s.get))
	mux.HandleFunc("GET "+t+"/recordings/{id}/events", s.authed(review, s.events))
	mux.HandleFunc("POST "+t+"/recordings/{id}/verify", s.authed(review, s.verify))
	mux.HandleFunc("PUT "+t+"/recordings/{id}/legal-hold", s.authed(admin, s.setHold))
	mux.HandleFunc("DELETE "+t+"/recordings/{id}/legal-hold", s.authed(admin, s.clearHold))
	mux.HandleFunc("DELETE "+t+"/recordings/{id}", s.authed(admin, s.delete))

	mux.HandleFunc("GET "+t+"/recording-encryption", s.authed(admin, s.encryption))
	s.screenRoutes(mux, t)

	mux.HandleFunc("GET "+t+"/calls/{call_id}/recording", s.authed(people, s.callState))
	mux.HandleFunc("POST "+t+"/calls/{call_id}/recording", s.authed(people, s.callAction))
	return mux
}

// ---------- auth ----------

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

func claimsFrom(ctx context.Context) *auth.Claims {
	c, _ := ctx.Value(ctxKey{}).(*auth.Claims)
	return c
}

var (
	uuidRe   = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	callIDRe = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,100}$`)
	extRe    = regexp.MustCompile(`^[0-9]{2,8}$`)
)

func (s *Server) authed(allow access, h http.HandlerFunc) http.HandlerFunc {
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
		tid := r.PathValue("tenant_id")
		if !uuidRe.MatchString(tid) {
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
		if id := r.PathValue("id"); id != "" && !uuidRe.MatchString(id) {
			problem(w, 404, "not_found", "Not found", "")
			return
		}
		if cid := r.PathValue("call_id"); cid != "" && !callIDRe.MatchString(cid) {
			problem(w, 404, "not_found", "Not found", "")
			return
		}
		ctx := context.WithValue(r.Context(), ctxKey{}, c)
		// The console issues UUID subjects. Keep service and platform credentials
		// separate from tenant accounts. Re-read user limits even for existing JWTs.
		if !c.IsService() && !c.HasRole("platform_admin") {
			if !uuidRe.MatchString(strings.ToLower(c.Subject)) {
				problem(w, 403, "forbidden", "A tenant user account is required", "")
				return
			}
			a, err := s.Store.RecordingAccess(ctx, tid, c.Subject)
			if err != nil {
				s.fail(w, err)
				return
			}
			if strings.Contains(r.Pattern, "/recordings") || strings.Contains(r.Pattern, "/screen-recordings/") {
				deleting := r.Method == http.MethodDelete && !strings.HasSuffix(r.Pattern, "/legal-hold")
				if (deleting && !a.Delete) || (!deleting && !a.Playback) {
					problem(w, 403, "forbidden", "Recording access is disabled for this user", "")
					return
				}
			}
			ctx = context.WithValue(ctx, permissionKey{}, a)
			if limitable(c) {
				limited, qs, es, err := s.Store.SupervisorScope(ctx, tid, c.Subject)
				if err != nil {
					s.fail(w, err)
					return
				}
				if limited {
					ctx = context.WithValue(ctx, scopeKey{}, &supScope{queues: qs, exts: es})
				}
			}
		}
		h(w, r.WithContext(ctx))
	}
}

// agentOnly reports whether the caller is limited to their own calls (an
// agent without a supervisor or admin role).
func agentOnly(c *auth.Claims) bool {
	return !c.IsService() && !c.HasRole("platform_admin") && !c.HasRole("tenant_admin") && !c.HasRole("supervisor") && !c.HasRole("quality")
}

// ownExt is the agent's own extension ("" when they have none).
func ownExt(c *auth.Claims) string {
	if extRe.MatchString(c.Ext) {
		return c.Ext
	}
	return ""
}

func involves(r store.Recording, ext string) bool {
	return ext != "" && ((r.AgentExtension != nil && *r.AgentExtension == ext) || slices.Contains(r.Extensions, ext))
}

func (s *Server) readyz(w http.ResponseWriter, r *http.Request) {
	if s.Ready != nil {
		if err := s.Ready(r.Context()); err != nil {
			writeJSON(w, 503, map[string]string{"status": "unavailable", "detail": err.Error()})
			return
		}
	}
	writeJSON(w, 200, map[string]string{"status": "ready"})
}

// ---------- policy ----------

func (s *Server) getPolicy(w http.ResponseWriter, r *http.Request) {
	p, err := s.Store.Policy(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	if agentOnly(claimsFrom(r.Context())) {
		// Agents only need to know which buttons they get.
		writeJSON(w, 200, map[string]any{"mode": p.Policy.Mode, "agent_controls": p.Policy.AgentControls})
		return
	}
	writeJSON(w, 200, p)
}

func (s *Server) putPolicy(w http.ResponseWriter, r *http.Request) {
	var p policy.Policy
	if !decode(w, r, &p) {
		return
	}
	if err := p.Validate(); err != nil {
		problem(w, 422, "invalid", "Invalid recording policy", err.Error())
		return
	}
	out, err := s.Store.PutPolicy(r.Context(), r.PathValue("tenant_id"), p, claimsFrom(r.Context()).Subject)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, out)
}

// ---------- recordings ----------

type cursor struct {
	T  time.Time `json:"t"`
	ID string    `json:"id"`
}

func (s *Server) list(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	f := store.Filter{Direction: q.Get("direction"), Extension: q.Get("extension"), QueueID: q.Get("queue_id"),
		Status: q.Get("status"), CallID: q.Get("call_id")}
	if f.Direction != "" && !slices.Contains([]string{"inbound", "outbound", "internal"}, f.Direction) {
		problem(w, 400, "invalid", "direction must be inbound, outbound or internal", "")
		return
	}
	if f.Status != "" && !slices.Contains([]string{"recording", "paused", "ready", "missing", "deleted"}, f.Status) {
		problem(w, 400, "invalid", "Unknown status", "")
		return
	}
	if f.Extension != "" && !extRe.MatchString(f.Extension) || f.CallID != "" && !callIDRe.MatchString(f.CallID) {
		problem(w, 400, "invalid", "Invalid filter", "")
		return
	}
	for name, dst := range map[string]**time.Time{"from": &f.From, "to": &f.To} {
		if v := q.Get(name); v != "" {
			t, err := time.Parse(time.RFC3339, v)
			if err != nil {
				problem(w, 400, "invalid", name+" must be an RFC 3339 time", "")
				return
			}
			*dst = &t
		}
	}
	if v := q.Get("legal_hold"); v != "" {
		b := v == "true"
		f.LegalHold = &b
	}
	f.Limit, _ = strconv.Atoi(q.Get("limit"))
	if v := q.Get("cursor"); v != "" {
		raw, err := base64.RawURLEncoding.DecodeString(v)
		var c cursor
		if err != nil || json.Unmarshal(raw, &c) != nil || !uuidRe.MatchString(c.ID) {
			problem(w, 400, "invalid", "Bad cursor", "")
			return
		}
		f.CursorTime, f.CursorID = &c.T, c.ID
	}
	c := claimsFrom(r.Context())
	if agentOnly(c) {
		f.OnlyExt = ownExt(c)
		if f.OnlyExt == "" {
			writeJSON(w, 200, map[string]any{"items": []any{}, "next_cursor": nil})
			return
		}
	}
	if sc := scopeFrom(r.Context()); sc != nil {
		f.Scoped, f.ScopeQueues, f.ScopeExts = true, sc.queues, sc.exts
	}
	tid := r.PathValue("tenant_id")
	items, err := s.Store.List(r.Context(), tid, f)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.decorate(r.Context(), tid, items)
	limit := f.Limit
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var next *string
	if len(items) == limit {
		last := items[len(items)-1]
		raw, _ := json.Marshal(cursor{T: last.StartedAt, ID: last.ID})
		v := base64.RawURLEncoding.EncodeToString(raw)
		next = &v
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": next})
}

// decorate fills DeleteAfter from the tenant's retention.
func (s *Server) decorate(ctx context.Context, tid string, items []store.Recording) {
	p, err := s.Store.Policy(ctx, tid)
	if err != nil || p.Policy.RetentionDays <= 0 {
		return
	}
	for i := range items {
		it := &items[i]
		if it.LegalHold || it.Status == "deleted" {
			continue
		}
		base := it.StartedAt
		if it.ReadyAt != nil {
			base = *it.ReadyAt
		}
		d := base.Add(time.Duration(p.Policy.RetentionDays) * 24 * time.Hour)
		it.DeleteAfter = &d
	}
}

func (s *Server) loadVisible(w http.ResponseWriter, r *http.Request) (store.Recording, bool) {
	tid := r.PathValue("tenant_id")
	rec, err := s.Store.Get(r.Context(), tid, r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return rec, false
	}
	if c := claimsFrom(r.Context()); agentOnly(c) && !involves(rec, ownExt(c)) {
		problem(w, 404, "not_found", "Recording not found", "")
		return rec, false
	}
	if sc := scopeFrom(r.Context()); sc != nil && !sc.seesRecording(rec) {
		problem(w, 404, "not_found", "Recording not found", "")
		return rec, false
	}
	return rec, true
}

func (s *Server) get(w http.ResponseWriter, r *http.Request) {
	rec, ok := s.loadVisible(w, r)
	if !ok {
		return
	}
	items := []store.Recording{rec}
	s.decorate(r.Context(), r.PathValue("tenant_id"), items)
	writeJSON(w, 200, items[0])
}

func (s *Server) events(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.loadVisible(w, r); !ok {
		return
	}
	ev, err := s.Store.Events(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": ev})
}

func (s *Server) verify(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.loadVisible(w, r); !ok {
		return
	}
	out, err := s.Engine.Verify(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, out)
}

func (s *Server) setHold(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Reason string `json:"reason"`
	}
	if !decode(w, r, &body) {
		return
	}
	body.Reason = strings.TrimSpace(body.Reason)
	if body.Reason == "" || len(body.Reason) > 500 {
		problem(w, 422, "invalid", "A reason (1-500 characters) is required for a legal hold", "")
		return
	}
	rec, err := s.Store.SetHold(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), true, body.Reason, claimsFrom(r.Context()).Subject)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.Engine.Publish(r.PathValue("tenant_id"), "hold_set", rec, claimsFrom(r.Context()).Subject)
	writeJSON(w, 200, rec)
}

func (s *Server) clearHold(w http.ResponseWriter, r *http.Request) {
	rec, err := s.Store.SetHold(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), false, "", claimsFrom(r.Context()).Subject)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.Engine.Publish(r.PathValue("tenant_id"), "hold_cleared", rec, claimsFrom(r.Context()).Subject)
	writeJSON(w, 200, rec)
}

func (s *Server) delete(w http.ResponseWriter, r *http.Request) {
	rec, err := s.Engine.Delete(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), "manual", claimsFrom(r.Context()).Subject)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, rec)
}

// ---------- live calls ----------

type controls struct {
	Start  bool `json:"start"`
	Pause  bool `json:"pause"`
	Resume bool `json:"resume"`
	Stop   bool `json:"stop"`
}

// allowed returns what the caller may do on this call (ignoring its state).
func (s *Server) allowed(ctx context.Context, c *auth.Claims, tid, callID string) (controls, bool, error) {
	pr, err := s.Store.Policy(ctx, tid)
	if err != nil {
		return controls{}, false, err
	}
	p := pr.Policy
	if p.Mode == policy.ModeOff {
		return controls{}, true, nil
	}
	a, restricted := ctx.Value(permissionKey{}).(store.UserAccess)
	if sc := scopeFrom(ctx); sc != nil {
		// A limited supervisor controls only live calls of their queues and agents.
		call, live := s.Engine.LiveCall(tid, callID)
		if !live || !sc.sees(call.QueueID, &call.Agent, call.Extensions) {
			return controls{}, false, nil
		}
	}
	if !agentOnly(c) {
		if restricted && !a.Controls {
			return controls{}, true, nil
		}
		return controls{true, true, true, true}, true, nil
	}
	call, live := s.Engine.LiveCall(tid, callID)
	if ext := ownExt(c); !live || ext == "" || (call.Agent != ext && !slices.Contains(call.Extensions, ext)) {
		return controls{}, false, nil
	}
	if restricted && !a.Controls {
		return controls{}, true, nil
	}
	return controls{p.AgentMay(policy.Start), p.AgentMay(policy.Pause), p.AgentMay(policy.Resume), p.AgentMay(policy.Stop)}, true, nil
}

func (s *Server) callState(w http.ResponseWriter, r *http.Request) {
	tid, callID := r.PathValue("tenant_id"), r.PathValue("call_id")
	c := claimsFrom(r.Context())
	ctl, mine, err := s.allowed(r.Context(), c, tid, callID)
	if err != nil {
		s.fail(w, err)
		return
	}
	st, err := s.Engine.State(r.Context(), tid, callID)
	if err != nil {
		s.fail(w, err)
		return
	}
	if !mine {
		if st.Recording == nil || !involves(*st.Recording, ownExt(c)) {
			problem(w, 404, "not_found", "Call not found", "")
			return
		}
		ctl = controls{}
	}
	if a, ok := r.Context().Value(permissionKey{}).(store.UserAccess); ok && !a.Playback {
		st.Recording = nil
	}
	writeJSON(w, 200, map[string]any{"live": st.Live, "state": st.State, "payment": st.Payment, "recording": st.Recording, "controls": ctl})
}

func (s *Server) callAction(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Action policy.Action `json:"action"`
	}
	if !decode(w, r, &body) {
		return
	}
	if !body.Action.Valid() {
		problem(w, 422, "invalid", "action must be start, pause, resume or stop", "")
		return
	}
	tid, callID := r.PathValue("tenant_id"), r.PathValue("call_id")
	c := claimsFrom(r.Context())
	ctl, mine, err := s.allowed(r.Context(), c, tid, callID)
	if err != nil {
		s.fail(w, err)
		return
	}
	if !mine {
		problem(w, 404, "not_found", "Not a live call of yours", "")
		return
	}
	may := map[policy.Action]bool{policy.Start: ctl.Start, policy.Pause: ctl.Pause, policy.Resume: ctl.Resume, policy.Stop: ctl.Stop}[body.Action]
	if !may {
		problem(w, 403, "forbidden", "The recording policy does not let you "+string(body.Action)+" recordings", "")
		return
	}
	rec, err := s.Engine.Act(r.Context(), tid, callID, body.Action, c.Subject)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, rec)
}

// ---------- helpers ----------

func (s *Server) fail(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		problem(w, 404, "not_found", "Not found", "")
	case errors.Is(err, store.ErrHeld):
		problem(w, 409, "legal_hold", "Recording is on legal hold", "Lift the legal hold before deleting it.")
	case errors.Is(err, engine.ErrNotLive):
		problem(w, 404, "not_live", "Not a live call", "The call has ended or this service has not seen it.")
	case errors.Is(err, engine.ErrNotRecording):
		problem(w, 409, "not_recording", "The call is not being recorded", "")
	case errors.Is(err, engine.ErrState):
		problem(w, 409, "wrong_state", "The recording is not in a state for this", "")
	case errors.Is(err, engine.ErrPCIPaused):
		problem(w, 409, "payment_pause", "Recording is held by a payment pause", "It resumes by itself when the payment step ends.")
	case errors.Is(err, engine.ErrNoPhoneSystem):
		problem(w, 503, "phone_system_unavailable", "Phone system not connected", "")
	case errors.Is(err, engine.ErrCapacity):
		problem(w, 507, "recording_capacity", "Recording storage unavailable", "Check recording storage in the admin console.")
	case errors.Is(err, store.ErrPaused):
		problem(w, 409, "recording_paused", "The recording was paused at that time", "This part of the screen was not stored.")
	case errors.Is(err, engine.ErrPart):
		problem(w, 422, "part_refused", "This part of the screen recording was not stored", err.Error())
	case errors.Is(err, recfile.ErrNoKey):
		problem(w, 503, "recording_locked", "The recording is encrypted", "This server does not have the key it was encrypted with. Restore RECORDING_KEYS from the backup.")
	case errors.Is(err, recfile.ErrDamaged):
		problem(w, 422, "recording_damaged", "The recording is damaged", "The stored file was changed or cut short.")
	case errors.Is(err, engine.ErrCommand):
		problem(w, 502, "phone_system_refused", "The phone system did not carry this out", err.Error())
	default:
		s.Log.Error("request failed", "err", err)
		problem(w, 500, "internal", "Internal error", "")
	}
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	body, err := io.ReadAll(io.LimitReader(r.Body, 256<<10))
	if err != nil {
		problem(w, 400, "invalid", "Unreadable body", "")
		return false
	}
	dec := json.NewDecoder(strings.NewReader(string(body)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		problem(w, 400, "invalid", "Invalid JSON", fmt.Sprint(err))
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
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"type": "https://zenconnect.dev/errors/" + code, "title": title, "status": status, "detail": detail, "code": code,
	})
}
