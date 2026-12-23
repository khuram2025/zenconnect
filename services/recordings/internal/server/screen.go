package server

import (
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/recordings/internal/engine"
	"github.com/khuram2025/zenconnect/services/recordings/internal/policy"
	"github.com/khuram2025/zenconnect/services/recordings/internal/store"
)

// Screen recording API (docs/adr/0169-screen-recording.md).
func (s *Server) screenRoutes(mux *http.ServeMux, t string) {
	people := roles("agent", "supervisor", "tenant_admin")
	review := roles("supervisor", "quality", "tenant_admin")
	readers := roles("agent", "supervisor", "quality", "tenant_admin")
	admin := roles("tenant_admin")

	mux.HandleFunc("GET "+t+"/screen-policy", s.authed(review, s.getScreenPolicy))
	mux.HandleFunc("PUT "+t+"/screen-policy", s.authed(admin, s.putScreenPolicy))
	mux.HandleFunc("GET "+t+"/screen-consents", s.authed(admin, s.screenConsents))
	mux.HandleFunc("GET "+t+"/screen-policy/me", s.authed(readers, s.screenMe))
	mux.HandleFunc("POST "+t+"/screen-policy/me", s.authed(readers, s.screenAnswer))

	mux.HandleFunc("GET "+t+"/screen-call", s.authed(people, s.screenCall))
	mux.HandleFunc("GET "+t+"/calls/{call_id}/screen", s.authed(people, s.screenState))
	mux.HandleFunc("POST "+t+"/calls/{call_id}/screen", s.authed(people, s.screenUpload))

	played := &recent{at: map[string]time.Time{}}
	mux.HandleFunc("GET "+t+"/screen-recordings/{call_id}", s.authed(readers, s.screenList))
	mux.HandleFunc("GET "+t+"/screen-recordings/{call_id}/parts/{id}", s.authed(readers, func(w http.ResponseWriter, r *http.Request) { s.screenPart(w, r, played) }))
	mux.HandleFunc("DELETE "+t+"/screen-recordings/{call_id}", s.authed(admin, s.screenDelete))
}

func (s *Server) encryption(w http.ResponseWriter, r *http.Request) {
	st, err := s.Engine.Encryption(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, st)
}

func (s *Server) screenReady() bool {
	return s.Engine.EncryptMode == engine.EncryptOn && s.Engine.Keys.Current() != "" && s.Engine.RecordingsDir != ""
}

func (s *Server) getScreenPolicy(w http.ResponseWriter, r *http.Request) {
	p, err := s.Store.ScreenPolicy(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	// available: screens are only stored encrypted, so recording needs RECORDING_ENCRYPTION=on.
	writeJSON(w, 200, map[string]any{"policy": p.Policy, "updated_at": p.UpdatedAt, "is_default": p.IsDefault,
		"available": s.screenReady(), "notice_hash": p.Policy.NoticeHash()})
}

func (s *Server) putScreenPolicy(w http.ResponseWriter, r *http.Request) {
	p := policy.DefaultScreen()
	if !decode(w, r, &p) {
		return
	}
	if err := p.Validate(); err != nil {
		problem(w, 422, "invalid", "Invalid screen recording policy", err.Error())
		return
	}
	if p.Mode != policy.ModeOff && !s.screenReady() {
		problem(w, 409, "encryption_off", "Turn on recording encryption first", "Screens can show customer data, so they are only stored encrypted. Set RECORDING_ENCRYPTION=on on the server.")
		return
	}
	if _, err := s.Store.PutScreenPolicy(r.Context(), r.PathValue("tenant_id"), p, claimsFrom(r.Context()).Subject); err != nil {
		s.fail(w, err)
		return
	}
	s.getScreenPolicy(w, r)
}

func (s *Server) screenConsents(w http.ResponseWriter, r *http.Request) {
	items, err := s.Store.Consents(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items})
}

// person is the signed-in person's id, "" for services and platform credentials: they have no screen here.
func person(r *http.Request) string {
	c := claimsFrom(r.Context())
	if c.IsService() || !uuidRe.MatchString(strings.ToLower(c.Subject)) {
		return ""
	}
	return strings.ToLower(c.Subject)
}

// screenMe tells a person whether their screen may be recorded and what they answered.
func (s *Server) screenMe(w http.ResponseWriter, r *http.Request) {
	tid, user, ext := r.PathValue("tenant_id"), person(r), ownExt(claimsFrom(r.Context()))
	p, err := s.Store.ScreenPolicy(r.Context(), tid)
	if err != nil {
		s.fail(w, err)
		return
	}
	if user == "" || ext == "" || !p.Policy.MayCover(ext) || !s.screenReady() {
		writeJSON(w, 200, map[string]any{"covered": false})
		return
	}
	c, answered, err := s.Store.Consent(r.Context(), tid, user)
	if err != nil {
		s.fail(w, err)
		return
	}
	answer := "none"
	if answered && c.NoticeHash == p.Policy.NoticeHash() {
		answer = c.Decision
	}
	writeJSON(w, 200, map[string]any{"covered": true, "answer": answer, "notice": p.Policy.Notice, "notice_hash": p.Policy.NoticeHash(),
		"max_height": p.Policy.MaxHeight, "fps": p.Policy.FPS})
}

func (s *Server) screenAnswer(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Decision   string `json:"decision"`
		NoticeHash string `json:"notice_hash"`
	}
	if !decode(w, r, &body) {
		return
	}
	tid, user := r.PathValue("tenant_id"), person(r)
	if user == "" {
		problem(w, 403, "forbidden", "Only a person can answer", "")
		return
	}
	if body.Decision != "accepted" && body.Decision != "declined" && body.Decision != "withdrawn" {
		problem(w, 422, "invalid", "decision must be accepted, declined or withdrawn", "")
		return
	}
	p, err := s.Store.ScreenPolicy(r.Context(), tid)
	if err != nil {
		s.fail(w, err)
		return
	}
	if body.NoticeHash != p.Policy.NoticeHash() {
		problem(w, 409, "notice_changed", "The notice has changed", "Read the new notice and answer again.")
		return
	}
	if err := s.Store.AddConsent(r.Context(), tid, user, body.Decision, p.Policy.Notice, p.Policy.NoticeHash()); err != nil {
		s.fail(w, err)
		return
	}
	s.screenMe(w, r)
}

// ---------- while a call runs ----------

// screenCall tells a person's browser which recorded call they are on, whatever phone they use.
func (s *Server) screenCall(w http.ResponseWriter, r *http.Request) {
	id, err := s.Engine.CurrentCall(r.Context(), r.PathValue("tenant_id"), ownExt(claimsFrom(r.Context())))
	if err != nil {
		s.fail(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if id == "" {
		writeJSON(w, 200, map[string]any{"call_id": nil})
		return
	}
	writeJSON(w, 200, map[string]any{"call_id": id})
}

func (s *Server) screenState(w http.ResponseWriter, r *http.Request) {
	st, err := s.Engine.ScreenState(r.Context(), r.PathValue("tenant_id"), r.PathValue("call_id"), person(r), ownExt(claimsFrom(r.Context())))
	if err != nil {
		s.fail(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, st)
}

func (s *Server) screenUpload(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	from, e1 := time.Parse(time.RFC3339, q.Get("from"))
	to, e2 := time.Parse(time.RFC3339, q.Get("to"))
	id, user := q.Get("id"), person(r)
	if e1 != nil || e2 != nil || !uuidRe.MatchString(id) || user == "" {
		problem(w, 400, "invalid", "id, from and to are required", "")
		return
	}
	mime, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
	if r.ContentLength > engine.MaxScreenPart {
		problem(w, 413, "too_large", "This part is too large", "")
		return
	}
	err := s.Engine.SaveScreenPart(r.Context(), r.PathValue("tenant_id"), r.PathValue("call_id"), user, ownExt(claimsFrom(r.Context())),
		engine.PartUpload{ID: id, Mime: strings.TrimSpace(mime), Start: from.UTC(), End: to.UTC(), Size: r.ContentLength, Body: r.Body})
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 201, map[string]any{"id": id})
}

// ---------- playback ----------

// screenVisible loads the parts of a call the caller may watch: reviewers all of them, agents their own.
func (s *Server) screenVisible(w http.ResponseWriter, r *http.Request) (*store.Recording, []store.ScreenPart, bool) {
	tid, callID, c := r.PathValue("tenant_id"), r.PathValue("call_id"), claimsFrom(r.Context())
	recs, err := s.Store.ByCall(r.Context(), tid, callID)
	if err != nil {
		s.fail(w, err)
		return nil, nil, false
	}
	var rec *store.Recording
	for i := range recs {
		if recs[i].Status != "deleted" {
			rec = &recs[i]
		}
	}
	sc := scopeFrom(r.Context())
	if rec == nil || agentOnly(c) && !involves(*rec, ownExt(c)) || sc != nil && !sc.seesRecording(*rec) {
		problem(w, 404, "not_found", "No screen recording", "")
		return nil, nil, false
	}
	parts, err := s.Store.ScreenPartsOfCall(r.Context(), tid, callID)
	if err != nil {
		s.fail(w, err)
		return nil, nil, false
	}
	if agentOnly(c) {
		mine := parts[:0]
		for _, p := range parts {
			if p.UserID == person(r) {
				mine = append(mine, p)
			}
		}
		parts = mine
	}
	return rec, parts, true
}

func (s *Server) screenList(w http.ResponseWriter, r *http.Request) {
	rec, parts, ok := s.screenVisible(w, r)
	if !ok {
		return
	}
	tid := r.PathValue("tenant_id")
	held, err := s.Store.Pauses(r.Context(), tid, r.PathValue("call_id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	if held == nil {
		held = []store.Pause{}
	}
	if parts == nil {
		parts = []store.ScreenPart{}
	}
	start := rec.StartedAt
	if rec.AudioStart != nil {
		start = *rec.AudioStart
	}
	out := map[string]any{"audio_started_at": start, "parts": parts, "pauses": held, "legal_hold": rec.LegalHold, "delete_after": nil}
	if p, err := s.Store.ScreenPolicy(r.Context(), tid); err == nil && p.Policy.RetentionDays > 0 && !rec.LegalHold && len(parts) > 0 {
		out["delete_after"] = parts[0].StartedAt.Add(time.Duration(p.Policy.RetentionDays) * 24 * time.Hour)
	}
	writeJSON(w, 200, out)
}

func (s *Server) screenPart(w http.ResponseWriter, r *http.Request, played *recent) {
	_, parts, ok := s.screenVisible(w, r)
	if !ok {
		return
	}
	for _, p := range parts {
		if p.ID != r.PathValue("id") {
			continue
		}
		f, err := s.Engine.OpenScreenPart(p)
		if err != nil {
			s.fail(w, err)
			return
		}
		defer f.Close()
		tid, sub := r.PathValue("tenant_id"), claimsFrom(r.Context()).Subject
		if person(r) != "" && played.first(tid+"/"+p.CallID+"/"+sub) {
			// No line in the history, no picture: whoever watches can be found later.
			if err := s.Store.ScreenPlayed(r.Context(), tid, p.RecordingID, p.CallID, person(r)); err != nil {
				played.forget(tid + "/" + p.CallID + "/" + sub)
				s.fail(w, err)
				return
			}
		}
		w.Header().Set("Content-Type", p.Mime)
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		http.ServeContent(w, r, "", time.Time{}, f)
		return
	}
	problem(w, 404, "not_found", "No screen recording", "")
}

func (s *Server) screenDelete(w http.ResponseWriter, r *http.Request) {
	n, err := s.Engine.DeleteScreen(r.Context(), r.PathValue("tenant_id"), r.PathValue("call_id"), claimsFrom(r.Context()).Subject)
	if errors.Is(err, store.ErrHeld) {
		problem(w, 409, "legal_hold", "The call is on legal hold", "Lift the legal hold before deleting its screen recording.")
		return
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"deleted": n})
}

// recent remembers who watched what in the last ten minutes, so one viewing is one line in the history.
type recent struct {
	mu sync.Mutex
	at map[string]time.Time
}

func (c *recent) first(k string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	for x, t := range c.at {
		if now.Sub(t) > 10*time.Minute {
			delete(c.at, x)
		}
	}
	if _, ok := c.at[k]; ok {
		return false
	}
	c.at[k] = now
	return true
}

func (c *recent) forget(k string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.at, k)
}
