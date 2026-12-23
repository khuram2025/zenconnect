// Package server is the dialer's REST API (ADR 0003 section 4, ADR 0012).
package server

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/auth"
	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
	"github.com/khuram2025/zenconnect/services/dialer/internal/compliance"
	"github.com/khuram2025/zenconnect/services/dialer/internal/phone"
	"github.com/khuram2025/zenconnect/services/dialer/internal/store"
)

// Engines gives access to tenants' campaign engines.
type Engines interface {
	Engine(ctx context.Context, tid string) (*campaign.Engine, error)
}

// queueRefresher is optionally implemented by Engines: fetch queue stats now.
type queueRefresher interface {
	RefreshQueues(ctx context.Context, tid string)
}

// Server serves the API.
type Server struct {
	Store    *store.Store
	Engines  Engines
	Verifier *auth.Verifier
	Log      *slog.Logger
	Ready    func(context.Context) error
	Now      func() time.Time
	// CRMEnabled says the CRM writer runs (P4-14); campaigns that save results warn when it does not.
	CRMEnabled bool
	// Scopes replaces Store in tests without a database (scope.go).
	Scopes scoper
}

func (s *Server) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC()
	}
	return time.Now().UTC()
}

type ctxKey struct{}

// Handler returns the HTTP handler.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })
	mux.HandleFunc("GET /readyz", s.readyz)

	const t = "/api/v1/tenants/{tenant_id}"
	read := roles("tenant_admin", "supervisor")
	admin := roles("tenant_admin")
	ops := roles("tenant_admin", "supervisor")
	agent := roles("tenant_admin", "supervisor", "agent")

	mux.HandleFunc("GET "+t+"/campaigns", s.authed(read, s.listCampaigns))
	mux.HandleFunc("POST "+t+"/campaigns", s.authed(admin, s.createCampaign))
	mux.HandleFunc("GET "+t+"/campaigns/{id}", s.authed(agent, s.getCampaign))
	mux.HandleFunc("PATCH "+t+"/campaigns/{id}", s.authed(admin, s.updateCampaign))
	mux.HandleFunc("DELETE "+t+"/campaigns/{id}", s.authed(admin, s.deleteCampaign))
	mux.HandleFunc("POST "+t+"/campaigns/{id}/start", s.authed(ops, s.statusAction(campaign.StatusRunning)))
	mux.HandleFunc("POST "+t+"/campaigns/{id}/pause", s.authed(ops, s.statusAction(campaign.StatusPaused)))
	mux.HandleFunc("POST "+t+"/campaigns/{id}/complete", s.authed(ops, s.statusAction(campaign.StatusCompleted)))
	mux.HandleFunc("POST "+t+"/campaigns/{id}/archive", s.authed(admin, s.statusAction(campaign.StatusArchived)))
	mux.HandleFunc("GET "+t+"/campaigns/{id}/stats", s.authed(read, s.campaignStats))
	mux.HandleFunc("GET "+t+"/campaigns/overview", s.authed(read, s.overview))
	mux.HandleFunc("GET "+t+"/campaigns/{id}/best_time", s.authed(read, s.bestTimeReport))
	mux.HandleFunc("GET "+t+"/campaigns/{id}/check", s.authed(read, s.checkNumber))

	mux.HandleFunc("GET "+t+"/campaigns/{id}/lists", s.authed(read, s.listLists))
	mux.HandleFunc("POST "+t+"/campaigns/{id}/lists", s.authed(admin, s.importList))
	mux.HandleFunc("GET "+t+"/campaigns/{id}/records", s.authed(read, s.listRecords))
	mux.HandleFunc("GET "+t+"/campaigns/{id}/records/{rid}", s.authed(read, s.getRecord))
	mux.HandleFunc("POST "+t+"/campaigns/{id}/records/{rid}/cancel", s.authed(admin, s.cancelRecord))
	mux.HandleFunc("GET "+t+"/campaigns/{id}/attempts", s.authed(read, s.listAttempts))
	mux.HandleFunc("POST "+t+"/campaigns/{id}/attempts/{aid}/disposition", s.authed(agent, s.dispose))

	mux.HandleFunc("GET "+t+"/campaigns/{id}/preview/{aid}", s.authed(agent, s.previewStatus))
	mux.HandleFunc("POST "+t+"/campaigns/{id}/preview/next", s.authed(agent, s.previewNext))
	mux.HandleFunc("POST "+t+"/campaigns/{id}/preview/{aid}/dial", s.authed(agent, s.previewDial))
	mux.HandleFunc("POST "+t+"/campaigns/{id}/preview/{aid}/skip", s.authed(agent, s.previewSkip))

	mux.HandleFunc("GET "+t+"/dnc", s.authed(read, s.listDNC))
	mux.HandleFunc("POST "+t+"/dnc", s.authed(agent, s.addDNC))
	mux.HandleFunc("GET "+t+"/dnc/check", s.authed(agent, s.checkDNC))
	mux.HandleFunc("POST "+t+"/dnc/count", s.authed(read, s.countDNC))
	mux.HandleFunc("DELETE "+t+"/dnc/{list}/{phone}", s.authed(admin, s.deleteDNC))

	mux.HandleFunc("GET "+t+"/packs", s.authed(read, s.listPacks))
	mux.HandleFunc("GET "+t+"/packs/{country}", s.authed(read, s.getPack))
	mux.HandleFunc("PUT "+t+"/packs/{country}", s.authed(admin, s.putPack))
	mux.HandleFunc("DELETE "+t+"/packs/{country}", s.authed(admin, s.deletePack))
	return mux
}

type access func(c *auth.Claims) bool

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
		for _, k := range []string{"id", "rid", "aid"} {
			if v := r.PathValue(k); v != "" && !store.ValidUUID(v) {
				problem(w, 404, "not_found", "Not found", "")
				return
			}
		}
		sc, ok, err := s.scopeOf(r, c, tid)
		if err != nil {
			s.fail(w, err)
			return
		}
		if !ok {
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

// ---------------------------------------------------------------- helpers

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

type problemBody struct {
	Type   string                `json:"type"`
	Title  string                `json:"title"`
	Status int                   `json:"status"`
	Detail string                `json:"detail,omitempty"`
	Code   string                `json:"code"`
	Errors []campaign.FieldError `json:"errors,omitempty"`
	Extra  any                   `json:"decision,omitempty"`
}

func problem(w http.ResponseWriter, status int, code, title, detail string) {
	writeProblem(w, problemBody{Status: status, Code: code, Title: title, Detail: detail})
}

func writeProblem(w http.ResponseWriter, p problemBody) {
	p.Type = "https://zenconnect.dev/errors/" + p.Code
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(p.Status)
	_ = json.NewEncoder(w).Encode(p)
}

func (s *Server) fail(w http.ResponseWriter, err error) {
	var ve campaign.ValidationError
	var ce *campaign.ComplianceError
	switch {
	case errors.As(err, &ve):
		writeProblem(w, problemBody{Status: 422, Code: "invalid", Title: "Invalid input", Errors: ve})
	case errors.As(err, &ce):
		writeProblem(w, problemBody{Status: 422, Code: "compliance", Title: "Compliance rules refuse this call", Detail: ce.Decision.Reason, Extra: ce.Decision})
	case errors.Is(err, campaign.ErrNotFound):
		problem(w, 404, "not_found", "Not found", "")
	case errors.Is(err, campaign.ErrNoRecords):
		problem(w, 404, "no_records", "No record can be called now", "")
	case errors.Is(err, store.ErrConflict):
		problem(w, 409, "conflict", "Conflict", err.Error())
	case errors.Is(err, campaign.ErrNotRunning):
		problem(w, 409, "not_running", "Campaign is not running", "")
	case errors.Is(err, campaign.ErrWrongMode):
		problem(w, 409, "wrong_mode", "Not possible in this campaign's mode", "")
	case errors.Is(err, campaign.ErrAlreadyDialed):
		problem(w, 409, "already_done", "Already done", err.Error())
	case errors.Is(err, campaign.ErrLinesBusy):
		problem(w, 409, "lines_busy", "All lines for campaign calls are in use. Try again in a moment", "")
	case errors.Is(err, campaign.ErrNotYours):
		problem(w, 403, "forbidden", "This preview belongs to another agent", "")
	case errors.Is(err, campaign.ErrBadRequest):
		problem(w, 422, "invalid", "Invalid request", err.Error())
	default:
		s.Log.Error("request failed", "err", err)
		problem(w, 500, "internal", "Internal error", "")
	}
}

func decode(r *http.Request, v any) error {
	dec := json.NewDecoder(io.LimitReader(r.Body, 1<<20))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return fmt.Errorf("%w: body: %v", campaign.ErrBadRequest, err)
	}
	return nil
}

func limitParam(r *http.Request) int {
	n, err := strconv.Atoi(r.URL.Query().Get("limit"))
	if err != nil || n <= 0 {
		return 50
	}
	return min(n, 200)
}

func page[T any](w http.ResponseWriter, items []T, next string) {
	if items == nil {
		items = []T{}
	}
	var nc any
	if next != "" {
		nc = next
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nc})
}

func (s *Server) engine(r *http.Request) (*campaign.Engine, error) {
	return s.Engines.Engine(r.Context(), r.PathValue("tenant_id"))
}

// ---------------------------------------------------------------- campaigns

// campaignInput is what clients may set on a campaign.
type campaignInput struct {
	Name               *string                       `json:"name"`
	Description        *string                       `json:"description"`
	Mode               *string                       `json:"mode"`
	QueueID            *string                       `json:"queue_id"`
	QueueNumber        *string                       `json:"queue_number"`
	CallerIDNumber     *string                       `json:"caller_id_number"`
	CallerIDName       *string                       `json:"caller_id_name"`
	DefaultCountry     *string                       `json:"default_country"`
	Priority           *int                          `json:"priority"`
	RingTimeoutSeconds *int                          `json:"ring_timeout_seconds"`
	AbandonPrompt      *string                       `json:"abandon_prompt"`
	AMD                *campaign.AMD                 `json:"amd"`
	AIVoice            *bool                         `json:"ai_voice"`
	Pacing             *campaign.PacingSettings      `json:"pacing"`
	Restrictions       *compliance.Restrictions      `json:"restrictions"`
	MaxAttempts        *int                          `json:"max_attempts"`
	Retry              map[string]campaign.RetryRule `json:"retry"`
	Dispositions       []campaign.Disposition        `json:"dispositions"`
	DNCLists           []string                      `json:"dnc_lists"`
	PreviewSeconds     *int                          `json:"preview_seconds"`
	PreviewAutoDial    *bool                         `json:"preview_auto_dial"`
	AIAgentID          *string                       `json:"ai_agent_id"`
	AI                 *campaign.AISettings          `json:"ai"`
	BestTime           *campaign.BestTimeSettings    `json:"best_time"`
	ResultsToCRM       *bool                         `json:"results_to_crm"`
	StartAt            json.RawMessage               `json:"start_at"` // RFC 3339, or null to start at once
	Source             *string                       `json:"source"`
}

func (in campaignInput) apply(c *campaign.Campaign) error {
	set := func(dst *string, v *string) {
		if v != nil {
			*dst = *v
		}
	}
	set(&c.Name, in.Name)
	set(&c.Description, in.Description)
	set(&c.Mode, in.Mode)
	set(&c.QueueID, in.QueueID)
	set(&c.QueueNumber, in.QueueNumber)
	set(&c.CallerIDNumber, in.CallerIDNumber)
	set(&c.CallerIDName, in.CallerIDName)
	set(&c.DefaultCountry, in.DefaultCountry)
	set(&c.AbandonPrompt, in.AbandonPrompt)
	if in.Priority != nil {
		c.Priority = *in.Priority
	}
	if in.RingTimeoutSeconds != nil {
		c.RingTimeoutSeconds = *in.RingTimeoutSeconds
	}
	if in.AMD != nil {
		c.AMD = *in.AMD
	}
	if in.AIVoice != nil {
		c.AIVoice = *in.AIVoice
	}
	if in.Pacing != nil {
		c.Pacing = *in.Pacing
	}
	if in.Restrictions != nil {
		c.Restrictions = *in.Restrictions
	}
	if in.MaxAttempts != nil {
		c.MaxAttempts = *in.MaxAttempts
	}
	if in.Retry != nil {
		c.Retry = in.Retry
	}
	if in.Dispositions != nil {
		c.Dispositions = in.Dispositions
	}
	if in.DNCLists != nil {
		c.DNCLists = in.DNCLists
	}
	if in.PreviewSeconds != nil {
		c.PreviewSeconds = *in.PreviewSeconds
	}
	if in.PreviewAutoDial != nil {
		c.PreviewAutoDial = *in.PreviewAutoDial
	}
	set(&c.AIAgentID, in.AIAgentID)
	set(&c.Source, in.Source)
	if in.AI != nil {
		c.AI = *in.AI
	}
	if in.BestTime != nil {
		c.BestTime = *in.BestTime
	}
	if in.ResultsToCRM != nil {
		c.ResultsToCRM = *in.ResultsToCRM
	}
	if len(in.StartAt) > 0 {
		var t *time.Time
		if string(in.StartAt) != "null" {
			var v time.Time
			if json.Unmarshal(in.StartAt, &v) != nil || v.IsZero() {
				return campaign.ValidationError{{Field: "start_at", Message: "Use a date and time with a timezone, or null for immediate start"}}
			}
			v = v.UTC()
			t = &v
		}
		c.StartAt = t
	}
	return nil
}

func validateCampaign(c *campaign.Campaign) error {
	c.ApplyDefaults()
	err := c.Validate()
	var ve campaign.ValidationError
	errors.As(err, &ve)
	if c.QueueID != "" && !store.ValidUUID(c.QueueID) {
		ve = append(ve, campaign.FieldError{Field: "queue_id", Message: "UUID of an ACD queue"})
	}
	if _, ok := phone.ByISO(c.DefaultCountry); c.DefaultCountry != "" && !ok {
		ve = append(ve, campaign.FieldError{Field: "default_country", Message: "unsupported country"})
	}
	if len(ve) > 0 {
		return ve
	}
	return nil
}

func (s *Server) listCampaigns(w http.ResponseWriter, r *http.Request) {
	items, next, err := s.Store.ListCampaigns(r.Context(), r.PathValue("tenant_id"), scopeQueues(r.Context()), r.URL.Query().Get("status"), limitParam(r), r.URL.Query().Get("cursor"))
	if err != nil {
		s.fail(w, fmt.Errorf("%w: %v", campaign.ErrBadRequest, err))
		return
	}
	page(w, items, next)
}

func (s *Server) createCampaign(w http.ResponseWriter, r *http.Request) {
	var in campaignInput
	if err := decode(r, &in); err != nil {
		s.fail(w, err)
		return
	}
	c := &campaign.Campaign{}
	if err := in.apply(c); err != nil {
		s.fail(w, err)
		return
	}
	if err := validateCampaign(c); err != nil {
		s.fail(w, err)
		return
	}
	if err := s.Store.CreateCampaign(r.Context(), r.PathValue("tenant_id"), c); err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 201, c)
}

func (s *Server) getCampaign(w http.ResponseWriter, r *http.Request) {
	c, err := s.Store.GetCampaign(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, c)
}

func (s *Server) updateCampaign(w http.ResponseWriter, r *http.Request) {
	ctx, tid := r.Context(), r.PathValue("tenant_id")
	var in campaignInput
	if err := decode(r, &in); err != nil {
		s.fail(w, err)
		return
	}
	c, err := s.Store.GetCampaign(ctx, tid, r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	if c.Status == campaign.StatusRunning && ((in.Mode != nil && *in.Mode != c.Mode) || (in.QueueID != nil && *in.QueueID != c.QueueID)) {
		problem(w, 409, "running", "Pause the campaign to change its mode or queue", "")
		return
	}
	if err := in.apply(c); err != nil {
		s.fail(w, err)
		return
	}
	if err := validateCampaign(c); err != nil {
		s.fail(w, err)
		return
	}
	if err := s.Store.UpdateCampaign(ctx, tid, c); err != nil {
		s.fail(w, err)
		return
	}
	if c.Status == campaign.StatusRunning || c.Status == campaign.StatusPaused {
		if e, err := s.engine(r); err == nil {
			_ = e.Upsert(ctx, *c)
		}
	}
	writeJSON(w, 200, c)
}

func (s *Server) deleteCampaign(w http.ResponseWriter, r *http.Request) {
	if err := s.Store.DeleteCampaign(r.Context(), r.PathValue("tenant_id"), r.PathValue("id")); err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(204)
}

// Warning is a reason to look twice before starting a campaign.
type Warning struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// startChecks returns hard errors and warnings for starting c.
func (s *Server) startChecks(ctx context.Context, tid string, c *campaign.Campaign) ([]campaign.FieldError, []Warning, error) {
	pack, err := s.Store.PackFor(ctx, tid, c.DefaultCountry, c.DefaultCountry)
	if err != nil {
		return nil, nil, err
	}
	rules := compliance.Merge(pack, c.Restrictions)
	var errs []campaign.FieldError
	var warns []Warning
	if rules.CallerIDRequired && c.CallerIDNumber == "" {
		errs = append(errs, campaign.FieldError{Field: "caller_id_number", Message: "the country pack requires a caller id"})
	}
	if c.Mode != compliance.ModePreview && c.Mode != compliance.ModeAIAgent && rules.AbandonMessageRequired && c.AbandonPrompt == "" {
		errs = append(errs, campaign.FieldError{Field: "abandon_prompt", Message: "the country pack requires a message on abandoned calls"})
	}
	if (c.Mode == compliance.ModePredictive || c.Mode == compliance.ModePower) && !rules.PredictiveAllowed {
		errs = append(errs, campaign.FieldError{Field: "mode", Message: "the country pack does not allow predictive or power dialing"})
	}
	if rules.PackStatus != "reviewed" {
		warns = append(warns, Warning{"pack_not_reviewed", fmt.Sprintf("The %s pack (%s) is a draft that nobody has marked reviewed. Have its rules checked before calling real customers.", pack.Country, pack.Name)})
	}
	if rules.DNCRegistryRequired && len(c.DNCLists) == 0 {
		warns = append(warns, Warning{"no_registry_list", "The country pack says a national do-not-call registry must be checked, and this campaign checks only the internal list."})
	}
	if c.AMD.Enabled && c.Mode != compliance.ModePreview {
		warns = append(warns, Warning{"amd_unverified", "Answering-machine detection is not yet proven on real lines; expect many 'unknown' results."})
		if rules.AbandonClockStart != compliance.ClockGreetingEnd {
			warns = append(warns, Warning{"amd_eats_connect_time", fmt.Sprintf("The %s pack counts the %d s connect limit from the answer, and answering-machine detection takes about 1.5-2 s of it, so calls will often count as abandoned. Turn AMD off, or use a pack whose rules count from the end of the greeting.", pack.Country, rules.AbandonConnectSeconds)})
		}
	}
	if c.Mode == compliance.ModeAIAgent {
		if contains(rules.ConsentRequiredFor, compliance.ModeAIVoice) {
			warns = append(warns, Warning{"ai_consent_required", "The country pack needs recorded consent for AI calls: numbers without consent_ai_voice on the list are skipped."})
		}
		if c.QueueNumber == "" {
			warns = append(warns, Warning{"no_people_queue", "Callers the AI agent cannot take (switched off, down or full) go to the AI agent's own handover queue. Pick a queue to send them to a team of your choice."})
		}
	}
	if c.ResultsToCRM && !s.CRMEnabled {
		warns = append(warns, Warning{"crm_not_configured", "Results are to be saved to the CRM, but this dialer has no AI gateway or integrations address or signing key: results wait until it is configured."})
	}
	return errs, warns, nil
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func (s *Server) statusAction(target string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, tid, id := r.Context(), r.PathValue("tenant_id"), r.PathValue("id")
		var body struct {
			AcknowledgeWarnings bool `json:"acknowledge_warnings"`
		}
		if r.ContentLength > 0 {
			if err := decode(r, &body); err != nil {
				s.fail(w, err)
				return
			}
		}
		c, err := s.Store.GetCampaign(ctx, tid, id)
		if err != nil {
			s.fail(w, err)
			return
		}
		prev := c.Status
		allowed := map[string][]string{
			campaign.StatusRunning:   {campaign.StatusDraft, campaign.StatusPaused, campaign.StatusRunning},
			campaign.StatusPaused:    {campaign.StatusRunning, campaign.StatusPaused},
			campaign.StatusCompleted: {campaign.StatusRunning, campaign.StatusPaused, campaign.StatusCompleted, campaign.StatusDraft},
			campaign.StatusArchived:  {campaign.StatusCompleted, campaign.StatusDraft, campaign.StatusArchived},
		}[target]
		ok := false
		for _, a := range allowed {
			ok = ok || a == prev
		}
		if !ok {
			problem(w, 409, "bad_transition", "Cannot go from "+prev+" to "+target, "")
			return
		}
		var warns []Warning
		if target == campaign.StatusRunning {
			if err := validateCampaign(c); err != nil {
				s.fail(w, err)
				return
			}
			errs, ws, err := s.startChecks(ctx, tid, c)
			if err != nil {
				s.fail(w, err)
				return
			}
			if len(errs) > 0 {
				s.fail(w, campaign.ValidationError(errs))
				return
			}
			if prev != campaign.StatusRunning {
				counts, err := s.Store.RecordCounts(ctx, tid, id, s.now())
				if err != nil {
					s.fail(w, err)
					return
				}
				if counts["due"]+counts["scheduled"]+counts["dialing"] == 0 {
					problem(w, 409, "no_callable_records", "No pending contacts", "Add contacts before starting. Check rejected rows and do-not-call exclusions.")
					return
				}
			}
			warns = ws
			if len(warns) > 0 && !body.AcknowledgeWarnings && prev != campaign.StatusRunning {
				writeJSON(w, 409, map[string]any{"type": "https://zenconnect.dev/errors/warnings", "title": "Start needs acknowledge_warnings",
					"status": 409, "code": "warnings", "warnings": warns})
				return
			}
		}
		if prev != target {
			reason := ""
			if cl := claimsFrom(ctx); cl != nil {
				reason = "by " + cl.Subject
			}
			if err := s.Store.SetCampaignStatus(ctx, tid, id, target, reason); err != nil {
				s.fail(w, err)
				return
			}
			c.Status, c.StatusReason = target, reason
		}
		e, err := s.engine(r)
		if err != nil {
			s.fail(w, err)
			return
		}
		if target == campaign.StatusRunning {
			if _, err := s.Store.RequeueDialing(ctx, tid, id, s.now()); err != nil {
				s.fail(w, err)
				return
			}
		}
		if err := e.Upsert(ctx, *c); err != nil {
			s.fail(w, err)
			return
		}
		if qr, ok := s.Engines.(queueRefresher); ok && target == campaign.StatusRunning {
			go qr.RefreshQueues(context.WithoutCancel(ctx), tid)
		}
		if prev != target {
			by := ""
			if cl := claimsFrom(ctx); cl != nil {
				by = cl.Subject
			}
			e.Pub.Publish(tid, campaign.Event{Type: "dialer.campaign.state_changed", Subject: "campaign/" + id, Corr: id,
				Data: map[string]any{"campaign_id": id, "name": c.Name, "status": target, "previous_status": prev, "by": by}})
		}
		writeJSON(w, 200, map[string]any{"campaign": c, "warnings": orEmpty(warns)})
	}
}

func orEmpty[T any](s []T) []T {
	if s == nil {
		return []T{}
	}
	return s
}

func (s *Server) campaignStats(w http.ResponseWriter, r *http.Request) {
	ctx, tid, id := r.Context(), r.PathValue("tenant_id"), r.PathValue("id")
	c, err := s.Store.GetCampaign(ctx, tid, id)
	if err != nil {
		s.fail(w, err)
		return
	}
	counts, err := s.Store.RecordCounts(ctx, tid, id, s.now())
	if err != nil {
		s.fail(w, err)
		return
	}
	out := map[string]any{"campaign_id": id, "status": c.Status, "records": counts, "live": nil}
	if e, err := s.engine(r); err == nil {
		if st, ok := e.Stats(id); ok {
			out["live"] = st
		}
	}
	writeJSON(w, 200, out)
}

// checkNumber explains whether the campaign could call a number now.
func (s *Server) checkNumber(w http.ResponseWriter, r *http.Request) {
	ctx, tid := r.Context(), r.PathValue("tenant_id")
	c, err := s.Store.GetCampaign(ctx, tid, r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	q := r.URL.Query()
	num, err := phone.Normalize(q.Get("phone"), c.DefaultCountry)
	if err != nil {
		problem(w, 422, "invalid", "Invalid phone number", "")
		return
	}
	e, err := s.engine(r)
	if err != nil {
		s.fail(w, err)
		return
	}
	d, rules, err := e.Explain(ctx, *c, &campaign.Record{Phone: num, Timezone: q.Get("timezone")}, q.Get("mode"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"phone": num, "decision": d, "pack_id": rules.PackID, "pack_status": rules.PackStatus, "rules": rules.Pack})
}

// ---------------------------------------------------------------- lists and records

// RecordInput is one record in a JSON import.
type RecordInput struct {
	Phone       string          `json:"phone"`
	Timezone    string          `json:"timezone,omitempty"`
	Consent     map[string]bool `json:"consent,omitempty"`
	Fields      map[string]any  `json:"fields,omitempty"`
	ExternalRef string          `json:"external_ref,omitempty"`
	Priority    int             `json:"priority,omitempty"`
}

// Rejection is a row that was not imported.
type Rejection struct {
	Row    int    `json:"row"`
	Reason string `json:"reason"`
}

const maxImport = 50000

func (s *Server) importList(w http.ResponseWriter, r *http.Request) {
	ctx, tid, id := r.Context(), r.PathValue("tenant_id"), r.PathValue("id")
	c, err := s.Store.GetCampaign(ctx, tid, id)
	if err != nil {
		s.fail(w, err)
		return
	}
	if c.Status == campaign.StatusCompleted || c.Status == campaign.StatusArchived {
		problem(w, 409, "closed", "The campaign is closed", "")
		return
	}
	var name, source string
	var in []RecordInput
	var rejects []Rejection
	mt, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	switch mt {
	case "text/csv":
		name, source = r.URL.Query().Get("name"), "csv"
		in, rejects, err = parseCSV(io.LimitReader(r.Body, 64<<20))
		if err != nil {
			problem(w, 422, "invalid", "Invalid CSV", err.Error())
			return
		}
	default:
		var body struct {
			Name    string        `json:"name"`
			Source  string        `json:"source"`
			Records []RecordInput `json:"records"`
		}
		dec := json.NewDecoder(io.LimitReader(r.Body, 64<<20))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&body); err != nil {
			problem(w, 422, "invalid", "Invalid JSON", err.Error())
			return
		}
		name, source, in = body.Name, body.Source, body.Records
		if source == "" {
			source = "api"
		}
		if source != "api" && source != "integration" {
			problem(w, 422, "invalid", "source must be api or integration", "")
			return
		}
	}
	if strings.TrimSpace(name) == "" || len(name) > 120 {
		problem(w, 422, "invalid", "name is required (at most 120 characters)", "")
		return
	}
	if len(in) > maxImport {
		problem(w, 413, "too_large", fmt.Sprintf("At most %d records per import", maxImport), "")
		return
	}
	recs := make([]store.NewRecord, 0, len(in))
	for i, x := range in {
		row := i + 1
		num, err := phone.Normalize(x.Phone, c.DefaultCountry)
		if err != nil {
			rejects = append(rejects, Rejection{row, "invalid_phone"})
			continue
		}
		if strings.EqualFold(x.Timezone, "UTC") {
			x.Timezone = "Etc/UTC"
		}
		if x.Timezone != "" {
			if _, err := time.LoadLocation(x.Timezone); err != nil || !strings.Contains(x.Timezone, "/") {
				rejects = append(rejects, Rejection{row, "invalid_timezone"})
				continue
			}
		}
		if x.Priority < 0 || x.Priority > 9 {
			rejects = append(rejects, Rejection{row, "invalid_priority"})
			continue
		}
		if b, _ := json.Marshal(x.Fields); len(x.Fields) > 30 || len(b) > 8192 {
			rejects = append(rejects, Rejection{row, "fields_too_large"})
			continue
		}
		if len(x.ExternalRef) > 200 {
			rejects = append(rejects, Rejection{row, "external_ref_too_long"})
			continue
		}
		recs = append(recs, store.NewRecord{Phone: num, Timezone: x.Timezone, Consent: x.Consent, Fields: x.Fields,
			ExternalRef: x.ExternalRef, Priority: x.Priority})
	}
	// Do-not-call numbers never enter the list (P4-10); the dial-time check stays for numbers added later.
	recs, dnc, err := s.dropDNC(ctx, tid, c, recs)
	if err != nil {
		s.fail(w, err)
		return
	}
	l, dupes, err := s.Store.ImportRecords(ctx, tid, id, name, source, recs, len(rejects)+dnc, s.now())
	if err != nil {
		s.fail(w, err)
		return
	}
	if len(rejects) > 100 {
		rejects = rejects[:100]
	}
	writeJSON(w, 201, map[string]any{"list": l, "added": l.Added, "duplicates": dupes, "rejected_count": l.Rejected - dnc - dupes, "do_not_call": dnc, "rejected": orEmpty(rejects)})
}

// dropDNC removes numbers on the internal list or the campaign's own do-not-call lists and returns how many.
func (s *Server) dropDNC(ctx context.Context, tid string, c *campaign.Campaign, recs []store.NewRecord) ([]store.NewRecord, int, error) {
	phones := make([]string, len(recs))
	for i, r := range recs {
		phones[i] = r.Phone
	}
	hit, err := s.Store.DNCMatches(ctx, tid, phones, append([]string{campaign.InternalDNC}, c.DNCLists...), s.now())
	if err != nil || len(hit) == 0 {
		return recs, 0, err
	}
	kept := recs[:0]
	n := 0
	for _, r := range recs {
		if hit[r.Phone] {
			n++
			continue
		}
		kept = append(kept, r)
	}
	return kept, n, nil
}

const maxDNCCount = 50000

// countDNC answers how many of a set of numbers are on do-not-call lists, for the launch preview.
func (s *Server) countDNC(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Phones         []string `json:"phones"`
		Lists          []string `json:"lists"`
		DefaultCountry string   `json:"default_country"`
	}
	dec := json.NewDecoder(io.LimitReader(r.Body, 8<<20))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&body); err != nil {
		problem(w, 422, "invalid", "Invalid JSON", err.Error())
		return
	}
	if len(body.Phones) > maxDNCCount {
		problem(w, 413, "too_large", fmt.Sprintf("At most %d numbers", maxDNCCount), "")
		return
	}
	lists := []string{campaign.InternalDNC}
	for _, l := range body.Lists {
		if !validList(l) {
			problem(w, 422, "invalid", "Invalid list name", "")
			return
		}
		lists = append(lists, l)
	}
	seen := map[string]bool{}
	var nums []string
	invalid := 0
	for _, p := range body.Phones {
		num, err := phone.Normalize(p, body.DefaultCountry)
		if err != nil {
			invalid++
			continue
		}
		if !seen[num] {
			seen[num] = true
			nums = append(nums, num)
		}
	}
	hit, err := s.Store.DNCMatches(r.Context(), r.PathValue("tenant_id"), nums, lists, s.now())
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"checked": len(nums), "duplicates": len(body.Phones) - len(nums) - invalid, "invalid": invalid, "do_not_call": len(hit), "lists": lists})
}

// parseCSV reads a header row: phone (required), timezone, priority,
// external_ref, consent_<mode> (true/false); other columns become fields.
func parseCSV(rd io.Reader) ([]RecordInput, []Rejection, error) {
	cr := csv.NewReader(rd)
	cr.FieldsPerRecord = -1
	head, err := cr.Read()
	if err != nil {
		return nil, nil, err
	}
	idx := map[string]int{}
	for i, h := range head {
		idx[strings.ToLower(strings.TrimSpace(strings.TrimPrefix(h, "\ufeff")))] = i
	}
	if _, ok := idx["phone"]; !ok {
		return nil, nil, errors.New("a 'phone' column is required")
	}
	var out []RecordInput
	var rej []Rejection
	row := 0
	for {
		rec, err := cr.Read()
		if err == io.EOF {
			break
		}
		row++
		if err != nil {
			rej = append(rej, Rejection{row, "unreadable_row"})
			continue
		}
		x := RecordInput{Fields: map[string]any{}}
		for h, i := range idx {
			if i >= len(rec) {
				continue
			}
			v := strings.TrimSpace(rec[i])
			switch {
			case h == "phone":
				x.Phone = v
			case h == "timezone":
				x.Timezone = v
			case h == "external_ref":
				x.ExternalRef = v
			case h == "priority":
				if v != "" {
					p, err := strconv.Atoi(v)
					if err != nil {
						p = -1
					}
					x.Priority = p
				}
			case strings.HasPrefix(h, "consent_"):
				if x.Consent == nil {
					x.Consent = map[string]bool{}
				}
				x.Consent[strings.TrimPrefix(h, "consent_")] = v == "true" || v == "yes" || v == "1"
			case v != "":
				x.Fields[h] = v
			}
		}
		out = append(out, x)
	}
	return out, rej, nil
}

func (s *Server) listLists(w http.ResponseWriter, r *http.Request) {
	ls, err := s.Store.ListLists(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	page(w, ls, "")
}

func (s *Server) listRecords(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	num := ""
	if p := q.Get("phone"); p != "" {
		var err error
		if num, err = phone.Normalize(p, "US"); err != nil {
			problem(w, 422, "invalid", "phone must be E.164", "")
			return
		}
	}
	items, next, err := s.Store.ListRecords(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), q.Get("status"), num, limitParam(r), q.Get("cursor"))
	if err != nil {
		s.fail(w, fmt.Errorf("%w: %v", campaign.ErrBadRequest, err))
		return
	}
	page(w, items, next)
}

func (s *Server) getRecord(w http.ResponseWriter, r *http.Request) {
	rec, err := s.Store.GetRecord(r.Context(), r.PathValue("tenant_id"), r.PathValue("rid"))
	if err == nil && rec.CampaignID != r.PathValue("id") {
		err = campaign.ErrNotFound
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, rec)
}

func (s *Server) cancelRecord(w http.ResponseWriter, r *http.Request) {
	if err := s.Store.CancelRecord(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), r.PathValue("rid")); err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(204)
}

func (s *Server) listAttempts(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if rid := q.Get("record_id"); rid != "" && !store.ValidUUID(rid) {
		problem(w, 422, "invalid", "record_id must be a UUID", "")
		return
	}
	items, next, err := s.Store.ListAttempts(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), q.Get("record_id"), limitParam(r), q.Get("cursor"))
	if err != nil {
		s.fail(w, fmt.Errorf("%w: %v", campaign.ErrBadRequest, err))
		return
	}
	page(w, items, next)
}

// ---------------------------------------------------------------- agents

// extension returns the agent's extension: the token's ext claim when
// present (and then the body must match it), else the body's.
func extension(c *auth.Claims, given string) (string, error) {
	if c.Ext != "" {
		if given != "" && given != c.Ext {
			return "", campaign.ErrNotYours
		}
		return c.Ext, nil
	}
	if !extRe(given) {
		return "", fmt.Errorf("%w: extension (3-6 digits) is required", campaign.ErrBadRequest)
	}
	return given, nil
}

func extRe(s string) bool {
	if len(s) < 3 || len(s) > 6 {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

type extBody struct {
	Extension string `json:"extension"`
}

func (s *Server) previewNext(w http.ResponseWriter, r *http.Request) {
	var b extBody
	if err := decode(r, &b); err != nil {
		s.fail(w, err)
		return
	}
	ext, err := extension(claimsFrom(r.Context()), b.Extension)
	if err != nil {
		s.fail(w, err)
		return
	}
	e, err := s.engine(r)
	if err != nil {
		s.fail(w, err)
		return
	}
	a, rec, err := e.PreviewNext(r.Context(), r.PathValue("id"), ext)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"attempt": a, "record": rec})
}

func (s *Server) previewDial(w http.ResponseWriter, r *http.Request) {
	s.previewAct(w, r, func(e *campaign.Engine, id, ext string) error { return e.PreviewDial(r.Context(), id, ext) })
}

func (s *Server) previewSkip(w http.ResponseWriter, r *http.Request) {
	s.previewAct(w, r, func(e *campaign.Engine, id, ext string) error { return e.PreviewSkip(r.Context(), id, ext) })
}

// An agent can check whether an automatic preview dial actually ran, including
// when the campaign has since been paused. Do not return customer fields here.
func (s *Server) ownedPreview(r *http.Request, ext string) (*campaign.Attempt, error) {
	a, err := s.Store.GetAttempt(r.Context(), r.PathValue("tenant_id"), r.PathValue("aid"))
	if err != nil {
		return nil, err
	}
	if a.CampaignID != r.PathValue("id") || a.Mode != compliance.ModePreview {
		return nil, campaign.ErrNotFound
	}
	if a.PreviewAgent != ext {
		return nil, campaign.ErrNotYours
	}
	return a, nil
}

func (s *Server) previewStatus(w http.ResponseWriter, r *http.Request) {
	ext, err := extension(claimsFrom(r.Context()), r.URL.Query().Get("extension"))
	if err != nil {
		s.fail(w, err)
		return
	}
	a, err := s.ownedPreview(r, ext)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"dialed_at": a.DialedAt, "outcome": a.Outcome, "ended_at": a.EndedAt})
}

func (s *Server) previewAct(w http.ResponseWriter, r *http.Request, f func(*campaign.Engine, string, string) error) {
	var b extBody
	if err := decode(r, &b); err != nil {
		s.fail(w, err)
		return
	}
	ext, err := extension(claimsFrom(r.Context()), b.Extension)
	if err != nil {
		s.fail(w, err)
		return
	}
	e, err := s.engine(r)
	if err != nil {
		s.fail(w, err)
		return
	}
	if _, err := s.ownedPreview(r, ext); err != nil {
		s.fail(w, err)
		return
	}
	if err := f(e, r.PathValue("aid"), ext); err != nil {
		s.fail(w, err)
		return
	}
	a, err := s.Store.GetAttempt(r.Context(), r.PathValue("tenant_id"), r.PathValue("aid"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, a)
}

func (s *Server) dispose(w http.ResponseWriter, r *http.Request) {
	ctx, tid := r.Context(), r.PathValue("tenant_id")
	var b struct {
		Code       string     `json:"code"`
		Note       string     `json:"note"`
		CallbackAt *time.Time `json:"callback_at"`
		Personal   bool       `json:"personal"`
	}
	if err := decode(r, &b); err != nil {
		s.fail(w, err)
		return
	}
	c, err := s.Store.GetCampaign(ctx, tid, r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	cl := claimsFrom(ctx)
	sc := scopeFrom(ctx)
	if (cl.Ext != "" && !cl.HasRole("supervisor") && !cl.HasRole("tenant_admin")) || (sc != nil && sc.ownWork) {
		a, err := s.Store.GetAttempt(ctx, tid, r.PathValue("aid"))
		if err != nil {
			s.fail(w, err)
			return
		}
		if cl.Ext == "" || (a.AgentExtension != cl.Ext && a.PreviewAgent != cl.Ext) {
			s.fail(w, campaign.ErrNotYours)
			return
		}
	}
	e, err := s.engine(r)
	if err != nil {
		s.fail(w, err)
		return
	}
	a, err := e.Dispose(ctx, *c, r.PathValue("aid"), campaign.DispositionInput{Code: b.Code, Note: b.Note, CallbackAt: b.CallbackAt, Personal: b.Personal, By: cl.Subject})
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, a)
}

// ---------------------------------------------------------------- DNC

func (s *Server) listDNC(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	num := ""
	if p := q.Get("phone"); p != "" {
		var err error
		if num, err = phone.Normalize(p, "US"); err != nil {
			problem(w, 422, "invalid", "phone must be E.164", "")
			return
		}
	}
	items, next, err := s.Store.ListDNC(r.Context(), r.PathValue("tenant_id"), q.Get("list"), num, limitParam(r), q.Get("cursor"))
	if err != nil {
		s.fail(w, fmt.Errorf("%w: %v", campaign.ErrBadRequest, err))
		return
	}
	page(w, items, next)
}

type dncInput struct {
	List      string     `json:"list"`
	Phone     string     `json:"phone"`
	Source    string     `json:"source"`
	Reason    string     `json:"reason"`
	ExpiresAt *time.Time `json:"expires_at"`
}

func (s *Server) addDNC(w http.ResponseWriter, r *http.Request) {
	var b struct {
		DefaultCountry string     `json:"default_country"`
		Entries        []dncInput `json:"entries"`
	}
	if err := decode(r, &b); err != nil {
		s.fail(w, err)
		return
	}
	if len(b.Entries) == 0 || len(b.Entries) > maxImport {
		problem(w, 422, "invalid", fmt.Sprintf("entries: 1-%d", maxImport), "")
		return
	}
	cl := claimsFrom(r.Context())
	onlyAgent := !cl.IsService() && !cl.HasRole("platform_admin") && !cl.HasRole("tenant_admin") && !cl.HasRole("supervisor")
	var es []campaign.DNCEntry
	var rejects []Rejection
	for i, x := range b.Entries {
		if x.List == "" {
			x.List = campaign.InternalDNC
		}
		if x.Source == "" {
			x.Source = "api"
			if onlyAgent {
				x.Source = "customer_request"
			}
		}
		num, err := phone.Normalize(x.Phone, b.DefaultCountry)
		switch {
		case err != nil:
			rejects = append(rejects, Rejection{i + 1, "invalid_phone"})
			continue
		case onlyAgent && (x.List != campaign.InternalDNC || x.ExpiresAt != nil):
			s.fail(w, fmt.Errorf("%w: agents may only add numbers to the internal list, without expiry", campaign.ErrNotYours))
			return
		case !validList(x.List) || (x.Source != "agent" && x.Source != "customer_request" && x.Source != "import" && x.Source != "api") || len(x.Reason) > 200:
			rejects = append(rejects, Rejection{i + 1, "invalid_entry"})
			continue
		}
		es = append(es, campaign.DNCEntry{List: x.List, Phone: num, Source: x.Source, Reason: x.Reason, ExpiresAt: x.ExpiresAt, AddedBy: cl.Subject})
	}
	added := 0
	if len(es) > 0 {
		var err error
		if added, err = s.Store.AddDNCBatch(r.Context(), r.PathValue("tenant_id"), es); err != nil {
			s.fail(w, err)
			return
		}
	}
	if len(rejects) > 100 {
		rejects = rejects[:100]
	}
	writeJSON(w, 201, map[string]any{"added": added, "updated": len(es) - added, "rejected": orEmpty(rejects)})
}

func validList(l string) bool {
	if l == "" || len(l) > 40 || l[0] < 'a' || l[0] > 'z' {
		return false
	}
	for _, r := range l {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_') {
			return false
		}
	}
	return true
}

func (s *Server) checkDNC(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	num, err := phone.Normalize(q.Get("phone"), q.Get("default_country"))
	if err != nil {
		problem(w, 422, "invalid", "Invalid phone number", "")
		return
	}
	lists := []string{campaign.InternalDNC}
	if l := q.Get("lists"); l != "" {
		lists = append(lists, strings.Split(l, ",")...)
	}
	hit, err := s.Store.IsDNC(r.Context(), r.PathValue("tenant_id"), num, lists, s.now())
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"phone": num, "lists": lists, "dnc": hit})
}

func (s *Server) deleteDNC(w http.ResponseWriter, r *http.Request) {
	num, err := phone.Normalize(r.PathValue("phone"), "US")
	if err != nil || !validList(r.PathValue("list")) {
		problem(w, 404, "not_found", "Not found", "")
		return
	}
	if err := s.Store.DeleteDNC(r.Context(), r.PathValue("tenant_id"), r.PathValue("list"), num); err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(204)
}

// ---------------------------------------------------------------- packs

func (s *Server) listPacks(w http.ResponseWriter, r *http.Request) {
	own, err := s.Store.ListPacks(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"tenant": orEmpty(own), "builtin": compliance.Builtins()})
}

func packCountry(r *http.Request) (string, bool) {
	c := strings.ToUpper(r.PathValue("country"))
	if c == "DEFAULT" || c == "*" {
		return "*", true
	}
	_, ok := phone.ByISO(c)
	return c, ok
}

func (s *Server) getPack(w http.ResponseWriter, r *http.Request) {
	c, ok := packCountry(r)
	if !ok {
		problem(w, 404, "not_found", "Unsupported country", "")
		return
	}
	p, err := s.Store.PackFor(r.Context(), r.PathValue("tenant_id"), c, c)
	if err != nil {
		s.fail(w, err)
		return
	}
	src := "tenant"
	if strings.HasPrefix(p.ID, "builtin:") {
		src = "builtin"
	}
	writeJSON(w, 200, map[string]any{"source": src, "pack": p})
}

func (s *Server) putPack(w http.ResponseWriter, r *http.Request) {
	c, ok := packCountry(r)
	if !ok {
		problem(w, 404, "not_found", "Unsupported country", "")
		return
	}
	var p compliance.Pack
	if err := decode(r, &p); err != nil {
		s.fail(w, err)
		return
	}
	p.Country, p.ID = c, ""
	if p.Status == "reviewed" {
		if strings.TrimSpace(p.ReviewedBy) == "" {
			problem(w, 422, "invalid", "reviewed_by is required to mark a pack reviewed", "")
			return
		}
		if p.ReviewedAt == nil {
			now := s.now()
			p.ReviewedAt = &now
		}
	} else {
		p.ReviewedBy, p.ReviewedAt = "", nil
	}
	if p.Sources == nil {
		p.Sources = []string{}
	}
	if p.Holidays == nil {
		p.Holidays = []string{}
	}
	if err := p.Validate(); err != nil {
		writeProblem(w, problemBody{Status: 422, Code: "invalid", Title: "Invalid pack", Detail: err.Error()})
		return
	}
	basedOn := ""
	if _, ok := compliance.Builtin(c); ok {
		basedOn = "builtin:" + c
	}
	tp, err := s.Store.PutPack(r.Context(), r.PathValue("tenant_id"), &p, basedOn)
	if err != nil {
		s.fail(w, err)
		return
	}
	if e, err := s.engine(r); err == nil {
		_ = e.Reload(r.Context())
	}
	writeJSON(w, 200, tp)
}

func (s *Server) deletePack(w http.ResponseWriter, r *http.Request) {
	c, ok := packCountry(r)
	if !ok {
		problem(w, 404, "not_found", "Unsupported country", "")
		return
	}
	if err := s.Store.DeletePack(r.Context(), r.PathValue("tenant_id"), c); err != nil {
		s.fail(w, err)
		return
	}
	if e, err := s.engine(r); err == nil {
		_ = e.Reload(r.Context())
	}
	w.WriteHeader(204)
}
