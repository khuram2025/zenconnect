// Package api is collab's HTTP API (ADR 0015): presence, people and favourites,
// internal team chat, and the per-person live stream (server-sent events).
// Every route needs a web-admin token for a person of the tenant (ADR 0003 §5).
package api

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/khuram2025/zenconnect/services/collab/internal/auth"
	"github.com/khuram2025/zenconnect/services/collab/internal/events"
	"github.com/khuram2025/zenconnect/services/collab/internal/hub"
	"github.com/khuram2025/zenconnect/services/collab/internal/presence"
	"github.com/khuram2025/zenconnect/services/collab/internal/store"
)

// Server serves the API.
type Server struct {
	Store    *store.Store
	Verifier *auth.Verifier
	Presence *presence.Engine
	Hub      *hub.Hub
	Bus      events.Bus
	Log      *slog.Logger
	Ready    func(ctx context.Context) error
	// Ping is how often the stream sends a keep-alive comment (default 25 s).
	Ping time.Duration
	Now  func() time.Time
}

func (s *Server) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now().UTC()
}

const maxBody = 64 << 10

// Handler returns the routes.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })
	mux.HandleFunc("GET /readyz", s.readyz)

	const t = "/api/v1/tenants/{tenant_id}"
	h := func(pattern string, fn http.HandlerFunc) { mux.HandleFunc(pattern, s.authed(fn)) }

	h("GET "+t+"/stream", s.stream)
	h("GET "+t+"/me", s.getMe)
	h("PATCH "+t+"/me", s.patchMe)
	h("PUT "+t+"/me/status", s.putStatus)
	h("PUT "+t+"/me/status_message", s.putStatusMessage)
	h("DELETE "+t+"/me/status_message", s.deleteStatusMessage)
	h("POST "+t+"/me/activity", s.postActivity)
	h("GET "+t+"/presence", s.listPresence)
	h("GET "+t+"/people", s.listPeople)
	h("GET "+t+"/directory", s.listDirectory)
	h("GET "+t+"/people/{user_id}", s.getPerson)
	h("PUT "+t+"/favorites/{user_id}", s.putFavorite)
	h("DELETE "+t+"/favorites/{user_id}", s.deleteFavorite)

	h("GET "+t+"/conversations", s.listConversations)
	h("POST "+t+"/conversations", s.createConversation)
	h("GET "+t+"/conversations/{id}", s.getConversation)
	h("PATCH "+t+"/conversations/{id}", s.patchConversation)
	h("PATCH "+t+"/conversations/{id}/me", s.patchMyMembership)
	h("POST "+t+"/conversations/{id}/members", s.addMembers)
	h("PATCH "+t+"/conversations/{id}/members/{user_id}", s.patchMember)
	h("DELETE "+t+"/conversations/{id}/members/{user_id}", s.removeMember)
	h("POST "+t+"/conversations/{id}/read", s.markRead)
	h("POST "+t+"/conversations/{id}/typing", s.typing)
	h("GET "+t+"/conversations/{id}/messages", s.listMessages)
	h("POST "+t+"/conversations/{id}/messages", s.postMessage)
	h("GET "+t+"/conversations/{id}/messages/{mid}", s.getMessage)
	h("PATCH "+t+"/conversations/{id}/messages/{mid}", s.editMessage)
	h("DELETE "+t+"/conversations/{id}/messages/{mid}", s.deleteMessage)
	h("PUT "+t+"/conversations/{id}/messages/{mid}/reactions/{emoji}", s.putReaction)
	h("DELETE "+t+"/conversations/{id}/messages/{mid}/reactions/{emoji}", s.deleteReaction)
	h("POST "+t+"/conversations/{id}/files", s.uploadFile)
	h("GET "+t+"/conversations/{id}/files/{fid}", s.getFile)
	h("GET "+t+"/search", s.search)

	h("GET "+t+"/teams", s.listTeams)
	h("POST "+t+"/teams", s.createTeam)
	h("GET "+t+"/teams/{team_id}", s.getTeam)
	h("PATCH "+t+"/teams/{team_id}", s.patchTeam)
	h("DELETE "+t+"/teams/{team_id}", s.deleteTeam)
	h("POST "+t+"/teams/{team_id}/join", s.joinTeam)
	h("POST "+t+"/teams/{team_id}/members", s.addTeamMembers)
	h("PATCH "+t+"/teams/{team_id}/members/{user_id}", s.patchTeamMember)
	h("DELETE "+t+"/teams/{team_id}/members/{user_id}", s.removeTeamMember)
	h("POST "+t+"/teams/{team_id}/channels", s.createChannel)
	h("DELETE "+t+"/conversations/{id}", s.deleteConversation)
	h("GET "+t+"/conversations/{id}/files", s.listFiles)
	h("PUT "+t+"/conversations/{id}/messages/{mid}/saved", s.putSaved)
	h("DELETE "+t+"/conversations/{id}/messages/{mid}/saved", s.deleteSaved)
	h("GET "+t+"/saved", s.listSaved)
	h("GET "+t+"/activity", s.listActivity)
	h("POST "+t+"/activity/seen", s.seeActivity)
	return securityHeaders(mux)
}

func securityHeaders(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		h.ServeHTTP(w, r)
	})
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

// ---- auth -------------------------------------------------------------------

type caller struct {
	TenantID string
	UserID   string
	Claims   *auth.Claims
}

// Supervisor reports whether the caller leads a team (announcements, moderation).
func (c caller) Supervisor() bool {
	return c.Claims.HasRole("supervisor") || c.Claims.HasRole("tenant_admin")
}

type ctxKey struct{}

func who(r *http.Request) caller {
	c, _ := r.Context().Value(ctxKey{}).(caller)
	return c
}

var uuidRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

var peopleRoles = []string{"tenant_admin", "supervisor", "agent", "developer"}

func (s *Server) authed(h http.HandlerFunc) http.HandlerFunc {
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
			problem(w, 404, "not_found", "Unknown tenant", "")
			return
		}
		// Team chat and presence are for the tenant's own people: services and
		// platform admins (who are not people of a tenant) are refused.
		if c.IsService() || !uuidRe.MatchString(c.Subject) {
			problem(w, 403, "forbidden", "Presence and team chat are for people of this tenant", "")
			return
		}
		if c.TenantID != tid {
			problem(w, 403, "forbidden", "Token is not for this tenant", "")
			return
		}
		okRole := false
		for _, want := range peopleRoles {
			if c.HasRole(want) {
				okRole = true
			}
		}
		if !okRole {
			problem(w, 403, "forbidden", "Missing role", "")
			return
		}
		for _, k := range []string{"id", "mid", "fid", "user_id", "team_id"} {
			if v := r.PathValue(k); v != "" && !uuidRe.MatchString(v) {
				problem(w, 404, "not_found", "Not found", "")
				return
			}
		}
		h(w, r.WithContext(context.WithValue(r.Context(), ctxKey{}, caller{TenantID: tid, UserID: c.Subject, Claims: c})))
	}
}

// ---- helpers ------------------------------------------------------------------

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

type fieldErr struct {
	Field   string `json:"field"`
	Message string `json:"message"`
}

func problem(w http.ResponseWriter, status int, code, title, detail string, fe ...fieldErr) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	body := map[string]any{"type": "https://zenconnect.dev/errors/" + code, "title": title, "status": status, "code": code}
	if detail != "" {
		body["detail"] = detail
	}
	if len(fe) > 0 {
		body["errors"] = fe
	}
	_ = json.NewEncoder(w).Encode(body)
}

func invalid(w http.ResponseWriter, field, msg string) {
	problem(w, 422, "validation_failed", "Validation failed", msg, fieldErr{field, msg})
}

func (s *Server) fail(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		problem(w, 404, "not_found", "Not found", "")
	case errors.Is(err, store.ErrBadReply):
		invalid(w, "reply_to", "The message you are replying to is not in this conversation.")
	case errors.Is(err, store.ErrBadThread):
		invalid(w, "thread_root", "You can reply only to a post in this channel.")
	case errors.Is(err, store.ErrLastOwner):
		problem(w, 409, "last_owner", "The team needs an owner", "Make someone else an owner first.")
	case errors.Is(err, store.ErrBadFiles):
		invalid(w, "file_ids", "A file is unknown, already sent, or was not uploaded by you to this conversation.")
	case errors.Is(err, store.ErrTooMany):
		problem(w, 429, "limit_reached", "Limit reached", "")
	case errors.Is(err, store.ErrConflict):
		problem(w, 409, "conflict", "Conflict", "")
	case errors.Is(err, errForbidden):
		problem(w, 403, "forbidden", "Not allowed", err.Error())
	default:
		s.Log.Error("request failed", "method", r.Method, "path", r.URL.Path, "err", err)
		problem(w, 500, "internal", "Internal error", "")
	}
}

type forbiddenErr struct{ msg string }

func (e forbiddenErr) Error() string        { return e.msg }
func (e forbiddenErr) Is(target error) bool { return target == errForbidden }

var errForbidden = errors.New("forbidden")

func forbid(msg string) error { return forbiddenErr{msg} }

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

func intParam(w http.ResponseWriter, r *http.Request, name string, def, min, max int64) (int64, bool) {
	v := r.URL.Query().Get(name)
	if v == "" {
		return def, true
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n < min || n > max {
		problem(w, 400, "invalid_parameter", name+" must be a number from "+strconv.FormatInt(min, 10)+" to "+strconv.FormatInt(max, 10), "")
		return 0, false
	}
	return n, true
}

func cleanText(s string) string {
	return strings.TrimSpace(strings.ToValidUTF8(s, ""))
}

func runes(s string) int { return utf8.RuneCountInString(s) }

func newID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// ---- live stream --------------------------------------------------------------

func (s *Server) stream(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	fl, ok := w.(http.Flusher)
	if !ok {
		problem(w, 500, "internal", "Streaming unsupported", "")
		return
	}
	connID := newID()
	client := presence.NormalizeClient(r.URL.Query().Get("client"))
	sub := s.Hub.Subscribe(c.TenantID, c.UserID, connID)
	defer s.Hub.Unsubscribe(sub)
	known, err := s.Presence.Connect(r.Context(), c.TenantID, c.UserID, connID, client)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if !known {
		problem(w, 403, "forbidden", "Your account is not an active person of this tenant", "")
		return
	}
	defer s.Presence.Disconnect(c.TenantID, c.UserID, connID)
	_ = http.NewResponseController(w).SetWriteDeadline(time.Time{})

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(200)
	_, _ = w.Write([]byte("retry: 3000\n\n"))
	_, _ = w.Write(hub.Frame("hello", map[string]any{"connection_id": connID, "user_id": c.UserID, "client": client, "server_time": s.now()}))
	fl.Flush()

	ping := s.Ping
	if ping == 0 {
		ping = 25 * time.Second
	}
	tk := time.NewTicker(ping)
	defer tk.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-sub.Done():
			return
		case f := <-sub.C:
			if _, err := w.Write(f); err != nil {
				return
			}
			// Drain what is already queued before flushing.
			for n := len(sub.C); n > 0; n-- {
				if _, err := w.Write(<-sub.C); err != nil {
					return
				}
			}
			fl.Flush()
		case <-tk.C:
			if _, err := w.Write([]byte(": ping\n\n")); err != nil {
				return
			}
			fl.Flush()
		}
	}
}

// PresenceChanged is wired to presence.Engine.OnChange.
func (s *Server) PresenceChanged(tid string, v presence.View) {
	s.Hub.ToTenant(tid, "presence.changed", v)
	if s.Bus != nil {
		// Status messages are the person's own words: NATS gets the state only.
		pub := v
		pub.Message, pub.MessageEmoji = nil, nil
		s.Bus.Publish(tid, "collab.presence.changed", "user/"+v.UserID, pub)
	}
}

// ExtensionChanged is wired to presence.Engine.OnExtension.
func (s *Server) ExtensionChanged(tid string, v presence.ExtensionView) {
	s.Hub.ToTenant(tid, "extension.changed", v)
}

// ---- me, presence and people ----------------------------------------------------

type meView struct {
	User     store.Person   `json:"user"`
	Profile  store.Profile  `json:"profile"`
	Presence *presence.View `json:"presence"`
}

func (s *Server) loadMe(ctx context.Context, c caller) (meView, error) {
	var out meView
	err := s.Store.InTenant(ctx, c.TenantID, func(tx *store.Tx) error {
		var err error
		if out.User, err = tx.PersonByID(ctx, c.UserID, c.UserID); err != nil {
			return err
		}
		out.Profile, err = tx.Profile(ctx, c.UserID)
		return err
	})
	if err != nil {
		return out, err
	}
	if v, ok, err := s.Presence.Get(ctx, c.TenantID, c.UserID); err == nil && ok {
		out.Presence = &v
	}
	return out, nil
}

func (s *Server) getMe(w http.ResponseWriter, r *http.Request) {
	me, err := s.loadMe(r.Context(), who(r))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, me)
}

func (s *Server) patchMe(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	var b struct {
		Title      *string        `json:"title"`
		Department *string        `json:"department"`
		Prefs      map[string]any `json:"prefs"`
	}
	if !decode(w, r, &b) {
		return
	}
	for name, v := range map[string]*string{"title": b.Title, "department": b.Department} {
		if v != nil {
			*v = cleanText(*v)
			if runes(*v) > 80 {
				invalid(w, name, "Use 80 characters or fewer.")
				return
			}
		}
	}
	for k, v := range b.Prefs {
		if _, ok := v.(bool); !ok || len(k) > 40 {
			invalid(w, "prefs", "Preferences are on/off switches.")
			return
		}
	}
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		p, err := tx.Profile(r.Context(), c.UserID)
		if err != nil {
			return err
		}
		if b.Title != nil {
			p.Title = nilIfEmpty(*b.Title)
		}
		if b.Department != nil {
			p.Department = nilIfEmpty(*b.Department)
		}
		for k, v := range b.Prefs {
			p.Prefs[k] = v
		}
		if len(p.Prefs) > 30 {
			return store.ErrTooMany
		}
		return tx.SaveProfile(r.Context(), c.UserID, p)
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.afterProfileChange(w, r, c)
}

func nilIfEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func (s *Server) afterProfileChange(w http.ResponseWriter, r *http.Request, c caller) {
	me, err := s.loadMe(r.Context(), c)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.Hub.ToUsers(c.TenantID, []string{c.UserID}, "me.updated", me)
	s.Hub.ToTenant(c.TenantID, "person.updated", map[string]any{"user_id": c.UserID})
	writeJSON(w, 200, me)
}

// untilFrom reads an expiry: an absolute time, or minutes from now. Both nil = no expiry.
func (s *Server) untilFrom(until *time.Time, minutes *int) (*time.Time, string) {
	if until != nil && minutes != nil {
		return nil, "Give either an end time or a number of minutes, not both."
	}
	if minutes != nil {
		if *minutes < 1 || *minutes > 60*24*31 {
			return nil, "Minutes must be between 1 and 44640 (31 days)."
		}
		t := s.now().Add(time.Duration(*minutes) * time.Minute)
		return &t, ""
	}
	if until != nil {
		if !until.After(s.now()) || until.After(s.now().Add(31*24*time.Hour)) {
			return nil, "The end time must be in the next 31 days."
		}
		t := until.UTC()
		return &t, ""
	}
	return nil, ""
}

func (s *Server) putStatus(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	var b struct {
		Status  string     `json:"status"`
		Until   *time.Time `json:"until"`
		Minutes *int       `json:"minutes"`
	}
	if !decode(w, r, &b) {
		return
	}
	if !presence.ValidStatus(b.Status) {
		invalid(w, "status", "Pick auto, available, busy, dnd, away or offline.")
		return
	}
	until, msg := s.untilFrom(b.Until, b.Minutes)
	if msg != "" {
		invalid(w, "until", msg)
		return
	}
	if b.Status == "auto" {
		until = nil
	}
	s.saveManual(w, r, c, func(p *store.Profile) {
		p.Status, p.StatusUntil = b.Status, until
	})
}

func (s *Server) putStatusMessage(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	var b struct {
		Message string     `json:"message"`
		Emoji   string     `json:"emoji"`
		Until   *time.Time `json:"until"`
		Minutes *int       `json:"minutes"`
	}
	if !decode(w, r, &b) {
		return
	}
	b.Message, b.Emoji = cleanText(b.Message), cleanText(b.Emoji)
	if b.Message == "" && b.Emoji == "" {
		invalid(w, "message", "Write a status message, or clear it instead.")
		return
	}
	if runes(b.Message) > 140 {
		invalid(w, "message", "Use 140 characters or fewer.")
		return
	}
	if runes(b.Emoji) > 8 || strings.ContainsAny(b.Emoji, "<>&\"'") {
		invalid(w, "emoji", "Pick one emoji.")
		return
	}
	until, msg := s.untilFrom(b.Until, b.Minutes)
	if msg != "" {
		invalid(w, "until", msg)
		return
	}
	s.saveManual(w, r, c, func(p *store.Profile) {
		p.Message, p.MessageEmoji, p.MessageUntil = b.Message, b.Emoji, until
	})
}

func (s *Server) deleteStatusMessage(w http.ResponseWriter, r *http.Request) {
	s.saveManual(w, r, who(r), func(p *store.Profile) {
		p.Message, p.MessageEmoji, p.MessageUntil = "", "", nil
	})
}

func (s *Server) saveManual(w http.ResponseWriter, r *http.Request, c caller, change func(*store.Profile)) {
	var m presence.Manual
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		p, err := tx.Profile(r.Context(), c.UserID)
		if err != nil {
			return err
		}
		change(&p)
		m = p.Manual
		return tx.SaveProfile(r.Context(), c.UserID, p)
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if err := s.Presence.SetManual(r.Context(), c.TenantID, c.UserID, m); err != nil {
		s.fail(w, r, err)
		return
	}
	s.afterProfileChange(w, r, c)
}

func (s *Server) postActivity(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	var b struct {
		ConnectionID string `json:"connection_id"`
		Idle         bool   `json:"idle"`
	}
	if !decode(w, r, &b) {
		return
	}
	if len(b.ConnectionID) > 64 {
		invalid(w, "connection_id", "Unknown connection.")
		return
	}
	if err := s.Presence.SetIdle(r.Context(), c.TenantID, c.UserID, b.ConnectionID, b.Idle); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(204)
}

func (s *Server) listPresence(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	items, exts, err := s.Presence.List(r.Context(), c.TenantID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if exts == nil {
		exts = []presence.ExtensionView{}
	}
	writeJSON(w, 200, map[string]any{"items": items, "extensions": exts, "registrations_known": s.Presence.RegistrationsKnown(c.TenantID)})
}

type personView struct {
	store.Person
	Presence *presence.View `json:"presence"`
}

func (s *Server) withPresence(ctx context.Context, tid string, people []store.Person) []personView {
	all, _, _ := s.Presence.List(ctx, tid)
	by := make(map[string]presence.View, len(all))
	for _, v := range all {
		by[v.UserID] = v
	}
	out := make([]personView, len(people))
	for i, p := range people {
		out[i] = personView{Person: p}
		if v, ok := by[p.UserID]; ok {
			out[i].Presence = &v
		}
	}
	return out
}

func (s *Server) listPeople(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	limit, ok := intParam(w, r, "limit", 200, 1, 500)
	if !ok {
		return
	}
	q := cleanText(r.URL.Query().Get("q"))
	if runes(q) > 80 {
		invalid(w, "q", "Search with 80 characters or fewer.")
		return
	}
	var people []store.Person
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		var err error
		people, err = tx.People(r.Context(), c.UserID, q, int(limit))
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": s.withPresence(r.Context(), c.TenantID, people), "next_cursor": nil})
}

type entryView struct {
	store.Entry
	IsMe     bool                    `json:"is_me"`
	Presence *presence.View          `json:"presence"`
	Line     *presence.ExtensionView `json:"line"`
}

// listDirectory is the Team directory: every extension of the tenant (with the person who has it, or
// on its own, like a desk phone in reception) and every person without an extension, each with
// presence (people) and line state (extensions). Only entries with a user_id can be chatted with.
func (s *Server) listDirectory(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	limit, ok := intParam(w, r, "limit", 500, 1, 1000)
	if !ok {
		return
	}
	q := cleanText(r.URL.Query().Get("q"))
	if runes(q) > 80 {
		invalid(w, "q", "Search with 80 characters or fewer.")
		return
	}
	var list []store.Entry
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		var err error
		list, err = tx.Directory(r.Context(), c.UserID, q, int(limit))
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	truncated := len(list) > int(limit)
	if truncated {
		list = list[:limit]
	}
	all, _, err := s.Presence.List(r.Context(), c.TenantID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	by := make(map[string]presence.View, len(all))
	for _, v := range all {
		by[v.UserID] = v
	}
	out := make([]entryView, len(list))
	for i, e := range list {
		out[i] = entryView{Entry: e}
		if e.UserID != nil {
			out[i].IsMe = *e.UserID == c.UserID
			if v, ok := by[*e.UserID]; ok {
				out[i].Presence = &v
			}
		}
		if e.Extension != nil {
			if l, err := s.Presence.Line(r.Context(), c.TenantID, *e.Extension); err == nil {
				out[i].Line = &l
			}
		}
	}
	writeJSON(w, 200, map[string]any{"items": out, "truncated": truncated, "registrations_known": s.Presence.RegistrationsKnown(c.TenantID)})
}

func (s *Server) getPerson(w http.ResponseWriter, r *http.Request) {
	c := who(r)
	var p store.Person
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		var err error
		p, err = tx.PersonByID(r.Context(), c.UserID, r.PathValue("user_id"))
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, s.withPresence(r.Context(), c.TenantID, []store.Person{p})[0])
}

func (s *Server) setFavorite(w http.ResponseWriter, r *http.Request, on bool) {
	c := who(r)
	target := r.PathValue("user_id")
	if target == c.UserID {
		invalid(w, "user_id", "You can't add yourself to favourites.")
		return
	}
	err := s.Store.InTenant(r.Context(), c.TenantID, func(tx *store.Tx) error {
		if on {
			if _, err := tx.PersonByID(r.Context(), c.UserID, target); err != nil {
				return err
			}
		}
		return tx.SetFavorite(r.Context(), c.UserID, target, on)
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.Hub.ToUsers(c.TenantID, []string{c.UserID}, "favorite.changed", map[string]any{"user_id": target, "favorite": on})
	w.WriteHeader(204)
}

func (s *Server) putFavorite(w http.ResponseWriter, r *http.Request)    { s.setFavorite(w, r, true) }
func (s *Server) deleteFavorite(w http.ResponseWriter, r *http.Request) { s.setFavorite(w, r, false) }
