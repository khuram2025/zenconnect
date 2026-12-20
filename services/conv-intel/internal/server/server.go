// Package server is conv-intel's REST API (ADR 0003 section 4, ADR 0010).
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

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/actions"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/auth"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/engine"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/events"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/knowledge"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/media"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/qa"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// Server serves the API.
type Server struct {
	Store   *store.Store
	Engine  *engine.Engine
	Actions *actions.Client // copilot actions (P2-11); nil: not set up
	// ApprovalWait is how long an agent's copilot action waits for a supervisor (0: not routed, refused).
	ApprovalWait time.Duration
	Pub          events.Publisher
	Verifier     *auth.Verifier
	Media        *media.Handler
	STT          *media.STT
	Log          *slog.Logger
	Ready        func(context.Context) error
	// Knowledge base (ADR 0028): the indexer to wake after an upload, and what "add a web page" may reach.
	KB          *knowledge.Indexer
	FetchPolicy knowledge.FetchPolicy
}

type ctxKey struct{}

// Handler returns the HTTP handler.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })
	mux.HandleFunc("GET /readyz", s.readyz)
	if s.Media != nil {
		mux.Handle("GET /media/v1/streams", s.Media)
	}
	mux.HandleFunc("GET /api/v1/scorecards/template", func(w http.ResponseWriter, r *http.Request) {
		sc := qa.Default()
		if r.URL.Query().Get("applies_to") == "ai_agents" {
			sc = qa.DefaultAI()
		}
		_ = sc.Validate()
		writeJSON(w, 200, sc)
	})

	const t = "/api/v1/tenants/{tenant_id}"
	people := roles("agent", "supervisor", "quality", "tenant_admin")
	sup := roles("supervisor", "tenant_admin")
	// Quality reviewers (migration 116): reviews, scorecards, quality and insight reports; nothing live, no settings.
	qa := roles("quality", "supervisor", "tenant_admin")
	admin := roles("tenant_admin")
	feeders := roles("tenant_admin", "developer")

	mux.HandleFunc("GET "+t+"/speech/stt", s.authed(roles("tenant_admin", "developer"), s.stt))

	mux.HandleFunc("GET "+t+"/settings", s.authed(sup, s.getSettings))
	mux.HandleFunc("PUT "+t+"/settings", s.authed(admin, s.putSettings))

	mux.HandleFunc("GET "+t+"/conversations", s.authed(people, s.listConversations))
	mux.HandleFunc("POST "+t+"/conversations", s.authed(feeders, s.createConversation))
	mux.HandleFunc("GET "+t+"/conversations/{call_id}", s.authed(people, s.getConversation))
	mux.HandleFunc("GET "+t+"/conversations/{call_id}/transcript", s.authed(people, s.getTranscript))
	mux.HandleFunc("POST "+t+"/conversations/{call_id}/segments", s.authed(feeders, s.addSegment))
	mux.HandleFunc("POST "+t+"/conversations/{call_id}/end", s.authed(feeders, s.endConversation))
	mux.HandleFunc("PATCH "+t+"/conversations/{call_id}/summary", s.authed(people, s.patchSummary))
	mux.HandleFunc("GET "+t+"/conversations/{call_id}/wrap-up", s.authed(people, s.wrapUp))
	mux.HandleFunc("GET "+t+"/conversations/{call_id}/actions", s.authed(people, s.listActions))
	mux.HandleFunc("POST "+t+"/conversations/{call_id}/actions", s.authed(people, s.runAction))
	mux.HandleFunc("GET "+t+"/copilot/approvals", s.authed(sup, s.listApprovals))
	mux.HandleFunc("POST "+t+"/copilot/approvals/{id}/decision", s.authed(sup, s.decideApproval))
	mux.HandleFunc("POST "+t+"/conversations/{call_id}/suggestions/{id}/feedback", s.authed(people, s.feedback))
	mux.HandleFunc("POST "+t+"/conversations/{call_id}/suggestions/{id}/use", s.authed(people, s.useSuggestion))
	mux.HandleFunc("POST "+t+"/conversations/{call_id}/suggestions/{id}/rephrase", s.authed(people, s.rephrase))
	mux.HandleFunc("GET "+t+"/conversations/{call_id}/detected", s.authed(people, s.detected))
	mux.HandleFunc("POST "+t+"/conversations/{call_id}/evaluations", s.authed(qa, s.rescoreConversation))

	mux.HandleFunc("GET "+t+"/evaluations", s.authed(people, s.listEvaluations))
	mux.HandleFunc("GET "+t+"/evaluations/{id}", s.authed(people, s.getEvaluation))
	mux.HandleFunc("POST "+t+"/evaluations/{id}/reviews", s.authed(qa, s.humanAction("reviewed")))
	mux.HandleFunc("POST "+t+"/evaluations/{id}/disputes", s.authed(people, s.humanAction("disputed")))
	mux.HandleFunc("POST "+t+"/evaluations/{id}/resolutions", s.authed(qa, s.humanAction("resolved")))

	mux.HandleFunc("GET "+t+"/scorecards", s.authed(qa, s.listScorecards))
	mux.HandleFunc("POST "+t+"/scorecards", s.authed(qa, s.createScorecard))
	mux.HandleFunc("GET "+t+"/scorecards/{id}", s.authed(qa, s.getScorecard))
	mux.HandleFunc("PATCH "+t+"/scorecards/{id}", s.authed(qa, s.patchScorecard))
	mux.HandleFunc("GET "+t+"/scorecards/{id}/calibration", s.authed(qa, notLimited(s.calibration)))

	mux.HandleFunc("GET "+t+"/transcripts/search", s.authed(people, s.searchTranscripts))
	mux.HandleFunc("GET "+t+"/quality/agents", s.authed(people, s.agentScores))
	mux.HandleFunc("GET "+t+"/quality/coverage", s.authed(qa, notLimited(s.qualityCoverage)))
	mux.HandleFunc("GET "+t+"/quality/ai-agents", s.authed(qa, notLimited(s.aiAgentScores)))
	mux.HandleFunc("GET "+t+"/quality/agreement", s.authed(qa, notLimited(s.qualityAgreement)))
	mux.HandleFunc("GET "+t+"/insights/overview", s.authed(qa, notLimited(s.insightsOverview)))
	mux.HandleFunc("GET "+t+"/insights/topics", s.authed(qa, notLimited(s.topics)))
	mux.HandleFunc("GET "+t+"/insights/mood", s.authed(qa, notLimited(s.mood)))
	mux.HandleFunc("GET "+t+"/insights/topic-signals", s.authed(qa, notLimited(s.topicSignals)))
	mux.HandleFunc("GET "+t+"/insights/topics/{key}/conversations", s.authed(qa, notLimited(s.topicConversations)))
	mux.HandleFunc("GET "+t+"/insights/topics/{key}/audience", s.authed(qa, notLimited(s.topicAudience)))
	mux.HandleFunc("POST "+t+"/ask/why", s.authed(sup, notLimited(s.askWhy)))
	mux.HandleFunc("GET "+t+"/insights/managed-topics", s.authed(qa, notLimited(s.listManagedTopics)))
	mux.HandleFunc("PUT "+t+"/insights/managed-topics/{key}", s.authed(admin, s.putManagedTopic))
	mux.HandleFunc("DELETE "+t+"/insights/managed-topics/{key}", s.authed(admin, s.deleteManagedTopic))

	mux.HandleFunc("GET "+t+"/knowledge/articles", s.authed(people, s.listArticles))
	mux.HandleFunc("POST "+t+"/knowledge/articles", s.authed(admin, s.createArticle))
	mux.HandleFunc("GET "+t+"/knowledge/articles/{id}", s.authed(people, s.getArticle))
	mux.HandleFunc("PUT "+t+"/knowledge/articles/{id}", s.authed(admin, s.putArticle))
	mux.HandleFunc("DELETE "+t+"/knowledge/articles/{id}", s.authed(admin, s.deleteArticle))
	s.knowledgeRoutes(mux, t, people, sup, admin)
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
)

func (s *Server) authed(allow access, h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok && r.Header.Get("Upgrade") != "" {
			// WebSocket clients that cannot set headers pass the token as a query parameter.
			tok, ok = r.URL.Query().Get("access_token"), true
		}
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
		if limitable(c) {
			// A supervisor may be limited to their own queues (migration 115): look it up once per request.
			limited, queues, exts, err := s.Store.SupervisorScope(ctx, tid, c.Subject)
			if err != nil {
				s.fail(w, err)
				return
			}
			if limited {
				ctx = context.WithValue(ctx, scopeKey{}, &supScope{queues: queues, exts: exts})
			}
		}
		h(w, r.WithContext(ctx))
	}
}

type scopeKey struct{}

// supScope is what a supervisor limited to their own queues sees: conversations through their queues or
// handled by their agents' extensions (and their own), the same rule as the wallboard and reports.
type supScope struct{ queues, exts []string }

// limitable reports whether the caller is a person who may be limited to their own queues: a supervisor
// who is not an administrator. Whether they are is the company's rule, read per request.
func limitable(c *auth.Claims) bool {
	return !c.IsService() && c.HasRole("supervisor") && !c.HasRole("tenant_admin") && !c.HasRole("platform_admin") &&
		uuidRe.MatchString(c.Subject)
}

func scopeFrom(ctx context.Context) *supScope {
	sc, _ := ctx.Value(scopeKey{}).(*supScope)
	return sc
}

// notLimited refuses company-wide figures (insights, calibration, coverage) to a supervisor limited to
// their own queues: they cannot be cut down to a queue yet, and showing company totals would leak.
func notLimited(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if scopeFrom(r.Context()) != nil {
			problem(w, 403, "forbidden", "Not available to supervisors limited to their own queues", "")
			return
		}
		h(w, r)
	}
}

// agentOnly reports whether the caller sees only their own conversations
// (an agent without a supervisor or admin role).
func agentOnly(c *auth.Claims) bool {
	return !c.IsService() && !c.HasRole("platform_admin") && !c.HasRole("tenant_admin") && !c.HasRole("supervisor") && !c.HasRole("quality")
}

// ownExtensions returns the caller's extensions when they are limited to
// their own conversations, or nil for unrestricted callers.
func (s *Server) ownExtensions(r *http.Request) ([]string, error) {
	c := claimsFrom(r.Context())
	if sc := scopeFrom(r.Context()); sc != nil {
		return append([]string{}, sc.exts...), nil
	}
	if !agentOnly(c) {
		return nil, nil
	}
	exts, err := s.Store.ExtensionsForUser(r.Context(), r.PathValue("tenant_id"), c.Subject)
	if exts == nil {
		exts = []string{}
	}
	return exts, err
}

// ownQueues returns the queues a limited supervisor also sees (beyond their agents' extensions), else nil.
func ownQueues(r *http.Request) []string {
	if sc := scopeFrom(r.Context()); sc != nil && len(sc.queues) > 0 {
		return sc.queues
	}
	return nil
}

func (s *Server) canSee(r *http.Request, agentExt, queueID *string) (bool, error) {
	exts, err := s.ownExtensions(r)
	if err != nil || exts == nil {
		return err == nil, err
	}
	if queueID != nil && slices.Contains(ownQueues(r), *queueID) {
		return true, nil
	}
	return agentExt != nil && slices.Contains(exts, *agentExt), nil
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

func (s *Server) stt(w http.ResponseWriter, r *http.Request) {
	if s.STT == nil {
		problem(w, 503, "unavailable", "Speech is not configured", "")
		return
	}
	s.STT.ServeTenant(w, r, r.PathValue("tenant_id"))
}

// ---------- settings ----------

func (s *Server) getSettings(w http.ResponseWriter, r *http.Request) {
	st, err := s.Store.Settings(r.Context(), r.PathValue("tenant_id"))
	s.respond(w, 200, st, err)
}

func (s *Server) putSettings(w http.ResponseWriter, r *http.Request) {
	var st store.Settings
	if !decode(w, r, &st) {
		return
	}
	st.Fill()
	if err := st.Validate(); err != nil {
		problem(w, 422, "invalid", "Invalid settings", err.Error())
		return
	}
	err := s.Store.PutSettings(r.Context(), r.PathValue("tenant_id"), st)
	s.respond(w, 200, st, err)
}

// ---------- conversations ----------

type conversationView struct {
	Conversation store.Conversation  `json:"conversation"`
	Segments     []store.Segment     `json:"segments"`
	Suggestions  []store.Suggestion  `json:"suggestions"`
	Alerts       []store.Alert       `json:"alerts"`
	Sentiment    *sentimentView      `json:"sentiment"`
	Summary      *store.Summary      `json:"summary"`
	Insights     *store.Insights     `json:"insights"`
	Evaluations  []evaluationSummary `json:"evaluations"`
}

type sentimentView struct {
	Speaker string  `json:"speaker"`
	Score   float64 `json:"score"`
	Label   string  `json:"label"`
}

type evaluationSummary struct {
	ID            string  `json:"id"`
	ScorecardName string  `json:"scorecard_name"`
	ScorePct      float64 `json:"score_pct"`
	Passed        bool    `json:"passed"`
	Status        string  `json:"status"`
	NeedsReview   bool    `json:"needs_review"`
}

func (s *Server) conversation(w http.ResponseWriter, r *http.Request) (store.Conversation, bool) {
	conv, err := s.Store.ConversationByCall(r.Context(), r.PathValue("tenant_id"), r.PathValue("call_id"))
	if err != nil {
		s.fail(w, err)
		return conv, false
	}
	ok, err := s.canSee(r, conv.AgentExtension, conv.QueueID)
	if err != nil {
		s.fail(w, err)
		return conv, false
	}
	if !ok {
		problem(w, 404, "not_found", "Not found", "")
		return conv, false
	}
	return conv, true
}

func (s *Server) getConversation(w http.ResponseWriter, r *http.Request) {
	conv, ok := s.conversation(w, r)
	if !ok {
		return
	}
	ctx, tid := r.Context(), r.PathValue("tenant_id")
	v := conversationView{Conversation: conv}
	var err error
	if v.Segments, err = s.Store.Segments(ctx, tid, conv.ID); err != nil {
		s.fail(w, err)
		return
	}
	if v.Suggestions, err = s.Store.Suggestions(ctx, tid, conv.ID); err != nil {
		s.fail(w, err)
		return
	}
	if v.Alerts, err = s.Store.Alerts(ctx, tid, conv.ID); err != nil {
		s.fail(w, err)
		return
	}
	if conv.CustomerSentiment != nil {
		v.Sentiment = &sentimentView{Speaker: "customer", Score: *conv.CustomerSentiment, Label: label(*conv.CustomerSentiment)}
	}
	if sm, err := s.Store.Summary(ctx, tid, conv.ID); err == nil {
		v.Summary = &sm
	} else if !errors.Is(err, store.ErrNotFound) {
		s.fail(w, err)
		return
	}
	if in, err := s.Store.CallInsights(ctx, tid, conv.ID); err == nil {
		v.Insights = &in
	} else if !errors.Is(err, store.ErrNotFound) {
		s.fail(w, err)
		return
	}
	evs, err := s.Store.ListEvaluations(ctx, tid, store.EvaluationFilter{CallID: conv.CallID, Limit: 20})
	if err != nil {
		s.fail(w, err)
		return
	}
	v.Evaluations = []evaluationSummary{}
	for _, e := range evs {
		v.Evaluations = append(v.Evaluations, evaluationSummary{e.ID, e.ScorecardName, e.ScorePct, e.Passed, e.Status, e.NeedsReview})
	}
	nonNil(&v.Segments, &v.Suggestions, &v.Alerts)
	writeJSON(w, 200, v)
}

func label(v float64) string {
	switch {
	case v <= -0.25:
		return "negative"
	case v >= 0.25:
		return "positive"
	}
	return "neutral"
}

func nonNil(seg *[]store.Segment, sug *[]store.Suggestion, al *[]store.Alert) {
	if *seg == nil {
		*seg = []store.Segment{}
	}
	if *sug == nil {
		*sug = []store.Suggestion{}
	}
	if *al == nil {
		*al = []store.Alert{}
	}
}

func (s *Server) getTranscript(w http.ResponseWriter, r *http.Request) {
	conv, ok := s.conversation(w, r)
	if !ok {
		return
	}
	segs, err := s.Store.Segments(r.Context(), r.PathValue("tenant_id"), conv.ID)
	if segs == nil {
		segs = []store.Segment{}
	}
	s.respond(w, 200, map[string]any{"call_id": conv.CallID, "items": segs}, err)
}

func (s *Server) listConversations(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	f := store.ConversationFilter{QueueID: q.Get("queue_id"), Status: q.Get("status"), Limit: limit(r)}
	if f.Status != "" && f.Status != "live" && f.Status != "ended" {
		problem(w, 400, "invalid", "status must be live or ended", "")
		return
	}
	own, err := s.ownExtensions(r)
	if err != nil {
		s.fail(w, err)
		return
	}
	f.OrQueues = ownQueues(r)
	if ext := q.Get("agent_extension"); ext != "" {
		if own != nil && !slices.Contains(own, ext) {
			own = []string{}
		} else {
			own = []string{ext}
		}
		f.OrQueues = nil
	}
	f.AgentExtensions = own
	if c := q.Get("cursor"); c != "" {
		b, err := base64.RawURLEncoding.DecodeString(c)
		ts, id, ok := strings.Cut(string(b), "|")
		t, terr := time.Parse(time.RFC3339Nano, ts)
		if err != nil || !ok || terr != nil {
			problem(w, 400, "invalid", "Bad cursor", "")
			return
		}
		f.Before, f.BeforeID = &t, id
	}
	items, err := s.Store.ListConversations(r.Context(), r.PathValue("tenant_id"), f)
	if err != nil {
		s.fail(w, err)
		return
	}
	var next *string
	if len(items) == f.Limit {
		last := items[len(items)-1]
		c := base64.RawURLEncoding.EncodeToString([]byte(last.StartedAt.Format(time.RFC3339Nano) + "|" + last.ID))
		next = &c
	}
	if items == nil {
		items = []store.Conversation{}
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": next})
}

type createConvIn struct {
	CallID         string `json:"call_id"`
	Channel        string `json:"channel"`
	AgentExtension string `json:"agent_extension"`
	QueueID        string `json:"queue_id"`
	ContactID      string `json:"contact_id"`
	Direction      string `json:"direction"`
}

var extRe = regexp.MustCompile(`^[0-9]{2,8}$`)

func (in *createConvIn) validate() string {
	switch {
	case !callIDRe.MatchString(in.CallID):
		return "call_id: 1-100 letters, digits, . _ : -"
	case in.Channel != "" && in.Channel != "voice" && in.Channel != "chat" && in.Channel != "email":
		return "channel: voice, chat or email"
	case in.AgentExtension != "" && !extRe.MatchString(in.AgentExtension):
		return "agent_extension: 2-8 digits"
	case len(in.QueueID) > 100 || len(in.ContactID) > 100:
		return "queue_id and contact_id: at most 100 characters"
	case in.Direction != "" && in.Direction != "inbound" && in.Direction != "outbound" && in.Direction != "internal":
		return "direction: inbound, outbound or internal"
	}
	return ""
}

func (in createConvIn) toNew() store.NewConversation {
	return store.NewConversation{CallID: in.CallID, Channel: in.Channel, Source: "api", AgentExtension: in.AgentExtension,
		QueueID: in.QueueID, ContactID: in.ContactID, Direction: in.Direction}
}

func (s *Server) createConversation(w http.ResponseWriter, r *http.Request) {
	var in createConvIn
	if !decode(w, r, &in) {
		return
	}
	if msg := in.validate(); msg != "" {
		problem(w, 422, "invalid", "Invalid conversation", msg)
		return
	}
	tid := r.PathValue("tenant_id")
	if _, err := s.Store.ConversationByCall(r.Context(), tid, in.CallID); err == nil {
		problem(w, 409, "conversation_exists", "A conversation with this call_id exists", "")
		return
	}
	conv, err := s.Store.UpsertConversation(r.Context(), tid, in.toNew())
	s.respond(w, 201, conv, err)
}

type segmentIn struct {
	Speaker    string        `json:"speaker"`
	Text       string        `json:"text"`
	Lang       string        `json:"lang"`
	StartMS    int64         `json:"start_ms"`
	EndMS      int64         `json:"end_ms"`
	Confidence float64       `json:"confidence"`
	Create     *createConvIn `json:"conversation,omitempty"`
}

func (s *Server) addSegment(w http.ResponseWriter, r *http.Request) {
	var in segmentIn
	if !decode(w, r, &in) {
		return
	}
	switch {
	case in.Speaker != "customer" && in.Speaker != "agent" && in.Speaker != "system":
		problem(w, 422, "invalid", "speaker: customer, agent or system", "")
		return
	case strings.TrimSpace(in.Text) == "" || len(in.Text) > 8000:
		problem(w, 422, "invalid", "text: 1-8000 characters", "")
		return
	case in.StartMS < 0 || (in.EndMS != 0 && in.EndMS < in.StartMS):
		problem(w, 422, "invalid", "start_ms and end_ms: 0 <= start_ms <= end_ms", "")
		return
	case in.Lang != "" && len(in.Lang) > 20:
		problem(w, 422, "invalid", "lang: BCP-47", "")
		return
	}
	var create *store.NewConversation
	if in.Create != nil {
		in.Create.CallID = r.PathValue("call_id")
		if msg := in.Create.validate(); msg != "" {
			problem(w, 422, "invalid", "Invalid conversation", msg)
			return
		}
		n := in.Create.toNew()
		create = &n
	}
	seg, err := s.Engine.AddSegment(r.Context(), r.PathValue("tenant_id"), r.PathValue("call_id"), engine.SegmentIn{
		Speaker: in.Speaker, Text: in.Text, Lang: in.Lang, StartMS: in.StartMS, EndMS: in.EndMS, Confidence: in.Confidence}, create)
	if errors.Is(err, engine.ErrEnded) {
		problem(w, 409, "conversation_ended", "The conversation has ended", "")
		return
	}
	s.respond(w, 201, seg, err)
}

func (s *Server) endConversation(w http.ResponseWriter, r *http.Request) {
	err := s.Engine.EndAPIConversation(r.Context(), r.PathValue("tenant_id"), r.PathValue("call_id"))
	if errors.Is(err, engine.ErrEnded) {
		problem(w, 409, "conversation_ended", "The conversation has already ended", "")
		return
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(204)
}

type summaryIn struct {
	Summary     *string           `json:"summary"`
	Disposition *string           `json:"disposition"`
	Reason      *string           `json:"reason"`
	Fields      map[string]string `json:"fields"`
	Status      string            `json:"status"`
}

func (s *Server) patchSummary(w http.ResponseWriter, r *http.Request) {
	conv, ok := s.conversation(w, r)
	if !ok {
		return
	}
	var in summaryIn
	if !decode(w, r, &in) {
		return
	}
	tid := r.PathValue("tenant_id")
	if in.Status != "" && in.Status != "draft" && in.Status != "confirmed" {
		problem(w, 422, "invalid", "status: draft or confirmed", "")
		return
	}
	cur, err := s.Store.Summary(r.Context(), tid, conv.ID)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		s.fail(w, err)
		return
	}
	if in.Summary != nil {
		cur.Summary = strings.TrimSpace(*in.Summary)
	}
	if in.Disposition != nil {
		cur.Disposition = in.Disposition
	}
	if in.Reason != nil {
		cur.Reason = in.Reason
		if *in.Reason == "" {
			cur.Reason = nil
		}
	}
	if in.Fields != nil {
		cur.Fields = in.Fields
	}
	if cur.Summary == "" || len(cur.Summary) > 4000 {
		problem(w, 422, "invalid", "summary: 1-4000 characters", "")
		return
	}
	if len(cur.Fields) > 30 {
		problem(w, 422, "invalid", "fields: at most 30", "")
		return
	}
	for k, v := range cur.Fields {
		if len(k) > 60 || len(v) > 2000 {
			problem(w, 422, "invalid", "fields: keys up to 60 and values up to 2000 characters", "")
			return
		}
	}
	if cur.Disposition != nil || cur.Reason != nil {
		st, err := s.Store.Settings(r.Context(), tid)
		if err != nil {
			s.fail(w, err)
			return
		}
		if cur.Disposition != nil && !hasCode(st.Dispositions, *cur.Disposition) {
			problem(w, 422, "invalid", "disposition: not one of the tenant's codes", "")
			return
		}
		if cur.Reason != nil && !hasCode(st.Reasons, *cur.Reason) {
			problem(w, 422, "invalid", "reason: not one of the tenant's reason codes", "")
			return
		}
	}
	confirm := in.Status == "confirmed"
	out, err := s.Store.ConfirmSummary(r.Context(), tid, conv.ID, cur, claimsFrom(r.Context()).Subject, confirm)
	if err == nil && confirm {
		data := map[string]any{"call_id": conv.CallID, "summary": out.Summary, "disposition": out.Disposition, "reason": out.Reason,
			"edited": out.Edited, "fields": out.Fields,
			"status": out.Status, "method": out.Method, "confirmed_by": out.ConfirmedBy, "agent_extension": conv.AgentExtension,
			"queue_id": conv.QueueID, "contact_id": conv.ContactID}
		s.Pub.Publish(tid, events.Event{Name: "summary_confirmed", CallID: conv.CallID, Data: data})
	}
	s.respond(w, 200, out, err)
}

func hasCode(list []store.Disposition, c string) bool {
	for _, d := range list {
		if d.Code == c {
			return true
		}
	}
	return false
}

type wrapOption struct {
	Code  string `json:"code"`
	Label string `json:"label"`
}

// wrapUp is what the agent desktop shows when a call ends (P2-12): the draft (null until conv-intel has written
// it) and the company's outcome and reason lists, which agents may not read from the settings.
func (s *Server) wrapUp(w http.ResponseWriter, r *http.Request) {
	conv, ok := s.conversation(w, r)
	if !ok {
		return
	}
	ctx, tid := r.Context(), r.PathValue("tenant_id")
	st, err := s.Store.Settings(ctx, tid)
	if err != nil {
		s.fail(w, err)
		return
	}
	opts := func(list []store.Disposition) []wrapOption {
		out := make([]wrapOption, 0, len(list))
		for _, d := range list {
			out = append(out, wrapOption{Code: d.Code, Label: d.Label})
		}
		return out
	}
	v := struct {
		CallID       string         `json:"call_id"`
		Status       string         `json:"status"`
		EndedAt      *time.Time     `json:"ended_at"`
		PostCall     string         `json:"post_call_status"`
		Summary      *store.Summary `json:"summary"`
		Dispositions []wrapOption   `json:"dispositions"`
		Reasons      []wrapOption   `json:"reasons"`
	}{CallID: conv.CallID, Status: conv.Status, EndedAt: conv.EndedAt, PostCall: conv.PostCallStatus,
		Dispositions: opts(st.Dispositions), Reasons: opts(st.Reasons)}
	if sm, err := s.Store.Summary(ctx, tid, conv.ID); err == nil {
		v.Summary = &sm
	} else if !errors.Is(err, store.ErrNotFound) {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, v)
}

func (s *Server) feedback(w http.ResponseWriter, r *http.Request) {
	conv, ok := s.conversation(w, r)
	if !ok {
		return
	}
	var in struct {
		Useful *bool `json:"useful"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Useful == nil {
		problem(w, 422, "invalid", "useful: true or false", "")
		return
	}
	err := s.Store.SuggestionFeedback(r.Context(), r.PathValue("tenant_id"), conv.ID, r.PathValue("id"), *in.Useful, claimsFrom(r.Context()).Subject)
	if err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(204)
}

// useSuggestion: the agent pressed Use reply (P2-09).
func (s *Server) useSuggestion(w http.ResponseWriter, r *http.Request) {
	conv, ok := s.conversation(w, r)
	if !ok {
		return
	}
	g, err := s.Engine.UseReply(r.Context(), r.PathValue("tenant_id"), conv, r.PathValue("id"), claimsFrom(r.Context()).Subject)
	s.respond(w, 200, g, err)
}

// rephrase: another wording of a suggested reply on a live call (P2-09).
func (s *Server) rephrase(w http.ResponseWriter, r *http.Request) {
	conv, ok := s.conversation(w, r)
	if !ok {
		return
	}
	g, err := s.Engine.Rephrase(r.Context(), r.PathValue("tenant_id"), conv.CallID, r.PathValue("id"))
	switch {
	case errors.Is(err, engine.ErrNotLive):
		problem(w, 409, "conversation_ended", "The call has ended", "")
	case errors.Is(err, engine.ErrNotReply):
		problem(w, 422, "not_a_reply", "Only a suggested reply can be rephrased", "")
	case errors.Is(err, engine.ErrNoOtherWording):
		problem(w, 404, "no_other_wording", "No other wording was found", "Without a model, rephrasing uses the next passage of the knowledge base.")
	default:
		s.respond(w, 201, g, err)
	}
}

// detected: what the copilot has detected so far on a live call (P2-09).
func (s *Server) detected(w http.ResponseWriter, r *http.Request) {
	conv, ok := s.conversation(w, r)
	if !ok {
		return
	}
	chips := s.Engine.Detected(r.PathValue("tenant_id"), conv.CallID)
	if chips == nil {
		chips = []engine.Chip{}
	}
	writeJSON(w, 200, map[string]any{"live": conv.Status != "ended", "chips": chips,
		"translation": s.Engine.Translation(r.PathValue("tenant_id"), conv.CallID)})
}

func (s *Server) rescoreConversation(w http.ResponseWriter, r *http.Request) {
	conv, ok := s.conversation(w, r)
	if !ok {
		return
	}
	if conv.Status != "ended" {
		problem(w, 409, "conversation_live", "The conversation is still live", "")
		return
	}
	tid := r.PathValue("tenant_id")
	if err := s.Engine.PostCall(r.Context(), tid, conv.ID); err != nil {
		s.fail(w, err)
		return
	}
	evs, err := s.Store.ListEvaluations(r.Context(), tid, store.EvaluationFilter{CallID: conv.CallID, Limit: 20})
	if evs == nil {
		evs = []store.Evaluation{}
	}
	s.respond(w, 200, map[string]any{"items": evs, "next_cursor": nil}, err)
}

// ---------- evaluations ----------

func (s *Server) listEvaluations(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	f := store.EvaluationFilter{CallID: q.Get("call_id"), Status: q.Get("status"), ScorecardID: q.Get("scorecard_id"), Limit: limit(r)}
	if f.Status != "" && !slices.Contains([]string{"auto", "reviewed", "disputed", "resolved"}, f.Status) {
		problem(w, 400, "invalid", "status: auto, reviewed, disputed or resolved", "")
		return
	}
	if v := q.Get("needs_review"); v != "" {
		b := v == "true"
		f.NeedsReview = &b
	}
	f.AIAgentID, f.HandledBy = q.Get("ai_agent_id"), q.Get("handled_by")
	if f.HandledBy != "" && f.HandledBy != "ai" && f.HandledBy != "people" {
		problem(w, 400, "invalid", "handled_by: ai or people", "")
		return
	}
	if len(f.AIAgentID) > 100 {
		problem(w, 400, "invalid", "ai_agent_id: at most 100 characters", "")
		return
	}
	own, err := s.ownExtensions(r)
	if err != nil {
		s.fail(w, err)
		return
	}
	f.OrQueues = ownQueues(r)
	if ext := q.Get("agent_extension"); ext != "" {
		if own != nil && !slices.Contains(own, ext) {
			own = []string{}
		} else {
			own = []string{ext}
		}
		f.OrQueues = nil
	}
	f.AgentExtensions = own
	if c := q.Get("cursor"); c != "" {
		n, err := strconv.Atoi(c)
		if err != nil || n < 0 {
			problem(w, 400, "invalid", "Bad cursor", "")
			return
		}
		f.Offset = n
	}
	items, err := s.Store.ListEvaluations(r.Context(), r.PathValue("tenant_id"), f)
	if err != nil {
		s.fail(w, err)
		return
	}
	var next *string
	if len(items) == f.Limit {
		c := strconv.Itoa(f.Offset + f.Limit)
		next = &c
	}
	if items == nil {
		items = []store.Evaluation{}
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": next})
}

func (s *Server) evaluation(w http.ResponseWriter, r *http.Request) (store.Evaluation, bool) {
	ev, err := s.Store.Evaluation(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return ev, false
	}
	ok, err := s.canSee(r, ev.AgentExtension, ev.QueueID)
	if err != nil {
		s.fail(w, err)
		return ev, false
	}
	if !ok {
		problem(w, 404, "not_found", "Not found", "")
		return ev, false
	}
	return ev, true
}

func (s *Server) getEvaluation(w http.ResponseWriter, r *http.Request) {
	if ev, ok := s.evaluation(w, r); ok {
		writeJSON(w, 200, ev)
	}
}

type overrideIn struct {
	CriterionID string `json:"criterion_id"`
	Value       string `json:"value"`
	Reason      string `json:"reason"`
}

func (s *Server) humanAction(kind string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ev, ok := s.evaluation(w, r)
		if !ok {
			return
		}
		c := claimsFrom(r.Context())
		if kind == "disputed" && !agentOnly(c) && !c.HasRole("supervisor") && !c.HasRole("tenant_admin") {
			problem(w, 403, "forbidden", "Your role cannot do this", "")
			return
		}
		var in struct {
			Comment   string       `json:"comment"`
			Overrides []overrideIn `json:"overrides"`
		}
		if !decode(w, r, &in) {
			return
		}
		if len(in.Comment) > 4000 {
			problem(w, 422, "invalid", "comment: at most 4000 characters", "")
			return
		}
		if kind == "disputed" && strings.TrimSpace(in.Comment) == "" {
			problem(w, 422, "invalid", "comment: say what you dispute", "")
			return
		}
		if kind == "disputed" && len(in.Overrides) > 0 {
			problem(w, 422, "invalid", "overrides: a dispute cannot change answers; a reviewer resolves it", "")
			return
		}
		tid := r.PathValue("tenant_id")
		def, err := s.Store.ScorecardVersion(r.Context(), tid, ev.ScorecardID, ev.ScorecardVersion)
		if err != nil {
			s.fail(w, err)
			return
		}
		overrides, msg := toOverrides(&def, in.Overrides)
		if msg != "" {
			problem(w, 422, "invalid", "Invalid overrides", msg)
			return
		}
		role := "agent"
		for _, r := range []string{"tenant_admin", "supervisor", "quality", "platform_admin"} {
			if c.HasRole(r) {
				role = r
				break
			}
		}
		if c.IsService() {
			role = "service"
		}
		if err := s.Store.HumanAction(r.Context(), tid, ev.ID, kind, c.Subject, role, in.Comment, overrides); err != nil {
			if errors.Is(err, store.ErrState) {
				problem(w, 409, "invalid_state", "Not allowed in this state", err.Error())
				return
			}
			s.fail(w, err)
			return
		}
		out, err := s.Store.Evaluation(r.Context(), tid, ev.ID)
		if err == nil {
			s.Engine.PublishEvaluation(tid, out)
		}
		s.respond(w, 200, out, err)
	}
}

func toOverrides(def *qa.Scorecard, in []overrideIn) ([]qa.Answer, string) {
	if len(in) > 100 {
		return nil, "at most 100 overrides"
	}
	crit := map[string]qa.Criterion{}
	for _, sec := range def.Sections {
		for _, c := range sec.Criteria {
			crit[c.ID] = c
		}
	}
	var out []qa.Answer
	for i, o := range in {
		c, ok := crit[o.CriterionID]
		if !ok {
			return nil, fmt.Sprintf("overrides[%d].criterion_id: not on this scorecard", i)
		}
		a := qa.Answer{CriterionID: c.ID, Source: "human", Reason: o.Reason}
		v := strings.ToLower(strings.TrimSpace(o.Value))
		switch {
		case v == "na":
			a.Value = "na"
		case c.Type == "yes_no" && (v == "yes" || v == "no"):
			a.Value = v
			score := 0.0
			if v == "yes" {
				score = 1
			}
			a.Score = &score
		case c.Type == "scale":
			n, err := strconv.Atoi(v)
			if err != nil || n < 0 || n > c.ScaleMax {
				return nil, fmt.Sprintf("overrides[%d].value: 0-%d or na", i, c.ScaleMax)
			}
			score := float64(n) / float64(c.ScaleMax)
			a.Value, a.Score = strconv.Itoa(n), &score
		default:
			return nil, fmt.Sprintf("overrides[%d].value: yes, no or na", i)
		}
		if len(a.Reason) > 500 {
			return nil, fmt.Sprintf("overrides[%d].reason: at most 500 characters", i)
		}
		out = append(out, a)
	}
	return out, ""
}

// ---------- scorecards ----------

type scorecardIn struct {
	Definition *qa.Scorecard `json:"definition"`
	Active     *bool         `json:"active"`
	IsDefault  *bool         `json:"is_default"`
	QueueIDs   []string      `json:"queue_ids"`
	AppliesTo  *string       `json:"applies_to"`   // agents (default) or ai_agents; fixed at creation
	AIAgentIDs []string      `json:"ai_agent_ids"` // ai_agents scorecards only
}

func checkAIAgentIDs(ids []string) string {
	if len(ids) > 100 {
		return "ai_agent_ids: at most 100"
	}
	for _, id := range ids {
		if id == "" || len(id) > 100 {
			return "ai_agent_ids: 1-100 characters each"
		}
	}
	return ""
}

func (s *Server) listScorecards(w http.ResponseWriter, r *http.Request) {
	out, err := s.Store.ListScorecards(r.Context(), r.PathValue("tenant_id"))
	if out == nil {
		out = []store.ScorecardRow{}
	}
	s.respond(w, 200, map[string]any{"items": out, "next_cursor": nil}, err)
}

func (s *Server) createScorecard(w http.ResponseWriter, r *http.Request) {
	var in scorecardIn
	if !decode(w, r, &in) {
		return
	}
	if in.Definition == nil {
		problem(w, 422, "invalid", "definition is required (GET /api/v1/scorecards/template for a starting point)", "")
		return
	}
	if err := in.Definition.Validate(); err != nil {
		problem(w, 422, "invalid", "Invalid scorecard", err.Error())
		return
	}
	if len(in.QueueIDs) > 100 {
		problem(w, 422, "invalid", "queue_ids: at most 100", "")
		return
	}
	scope := store.Scope{AppliesTo: store.ForAgents, AIAgentIDs: in.AIAgentIDs}
	if in.AppliesTo != nil {
		scope.AppliesTo = *in.AppliesTo
	}
	switch {
	case scope.AppliesTo != store.ForAgents && scope.AppliesTo != store.ForAIAgents:
		problem(w, 422, "invalid", "applies_to: agents or ai_agents", "")
		return
	case scope.AppliesTo == store.ForAgents && len(in.AIAgentIDs) > 0:
		problem(w, 422, "invalid", "ai_agent_ids: only for applies_to ai_agents", "")
		return
	case scope.AppliesTo == store.ForAIAgents && len(in.QueueIDs) > 0:
		problem(w, 422, "invalid", "queue_ids: only for applies_to agents (AI agent scorecards use ai_agent_ids)", "")
		return
	}
	if msg := checkAIAgentIDs(in.AIAgentIDs); msg != "" {
		problem(w, 422, "invalid", msg, "")
		return
	}
	active := in.Active == nil || *in.Active
	isDefault := in.IsDefault != nil && *in.IsDefault
	out, err := s.Store.CreateScorecard(r.Context(), r.PathValue("tenant_id"), *in.Definition, active, isDefault, in.QueueIDs, scope, claimsFrom(r.Context()).Subject)
	if errors.Is(err, store.ErrConflict) {
		problem(w, 409, "scorecard_exists", "A scorecard with this name exists", "")
		return
	}
	s.respond(w, 201, out, err)
}

func (s *Server) getScorecard(w http.ResponseWriter, r *http.Request) {
	out, err := s.Store.Scorecard(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"))
	s.respond(w, 200, out, err)
}

func (s *Server) patchScorecard(w http.ResponseWriter, r *http.Request) {
	var in scorecardIn
	if !decode(w, r, &in) {
		return
	}
	if in.Definition != nil {
		if err := in.Definition.Validate(); err != nil {
			problem(w, 422, "invalid", "Invalid scorecard", err.Error())
			return
		}
	}
	tid, id := r.PathValue("tenant_id"), r.PathValue("id")
	if in.AppliesTo != nil || in.AIAgentIDs != nil || in.QueueIDs != nil {
		cur, err := s.Store.Scorecard(r.Context(), tid, id)
		if err != nil {
			s.fail(w, err)
			return
		}
		switch {
		case in.AppliesTo != nil && *in.AppliesTo != cur.AppliesTo:
			problem(w, 422, "invalid", "applies_to cannot change: create a new scorecard", "")
			return
		case cur.AppliesTo == store.ForAgents && len(in.AIAgentIDs) > 0:
			problem(w, 422, "invalid", "ai_agent_ids: only for applies_to ai_agents", "")
			return
		case cur.AppliesTo == store.ForAIAgents && len(in.QueueIDs) > 0:
			problem(w, 422, "invalid", "queue_ids: only for applies_to agents", "")
			return
		}
		if msg := checkAIAgentIDs(in.AIAgentIDs); msg != "" {
			problem(w, 422, "invalid", msg, "")
			return
		}
	}
	out, err := s.Store.UpdateScorecard(r.Context(), tid, id, in.Definition, in.Active, in.IsDefault, in.QueueIDs, in.AIAgentIDs, claimsFrom(r.Context()).Subject)
	if errors.Is(err, store.ErrConflict) {
		problem(w, 409, "scorecard_exists", "A scorecard with this name exists", "")
		return
	}
	s.respond(w, 200, out, err)
}

func (s *Server) calibration(w http.ResponseWriter, r *http.Request) {
	tid, id := r.PathValue("tenant_id"), r.PathValue("id")
	if _, err := s.Store.Scorecard(r.Context(), tid, id); err != nil {
		s.fail(w, err)
		return
	}
	items, n, err := s.Store.CalibrationFor(r.Context(), tid, id)
	if items == nil {
		items = []store.Calibration{}
	}
	s.respond(w, 200, map[string]any{"scorecard_id": id, "reviewed_evaluations": n, "criteria": items}, err)
}

// ---------- knowledge ----------

type articleIn struct {
	Title     string   `json:"title"`
	Body      string   `json:"body"`
	Lang      string   `json:"lang"`
	Tags      []string `json:"tags"`
	SourceURL *string  `json:"source_url"`
	Enabled   *bool    `json:"enabled"`
}

func (in *articleIn) toArticle() (store.Article, string) {
	a := store.Article{Title: strings.TrimSpace(in.Title), Body: strings.TrimSpace(in.Body), Lang: in.Lang, Tags: in.Tags,
		SourceURL: in.SourceURL, Enabled: in.Enabled == nil || *in.Enabled}
	if a.Lang == "" {
		a.Lang = "en"
	}
	switch {
	case a.Title == "" || len(a.Title) > 200:
		return a, "title: 1-200 characters"
	case a.Body == "" || len(a.Body) > 20000:
		return a, "body: 1-20000 characters"
	case len(a.Lang) > 20:
		return a, "lang: BCP-47"
	case len(a.Tags) > 30:
		return a, "tags: at most 30"
	case a.SourceURL != nil && (len(*a.SourceURL) > 2000 || !(strings.HasPrefix(*a.SourceURL, "https://") || strings.HasPrefix(*a.SourceURL, "http://"))):
		return a, "source_url: an http(s) URL"
	}
	return a, ""
}

func (s *Server) listArticles(w http.ResponseWriter, r *http.Request) {
	off := 0
	if c := r.URL.Query().Get("cursor"); c != "" {
		n, err := strconv.Atoi(c)
		if err != nil || n < 0 {
			problem(w, 400, "invalid", "Bad cursor", "")
			return
		}
		off = n
	}
	lim := limit(r)
	items, err := s.Store.ListArticles(r.Context(), r.PathValue("tenant_id"), r.URL.Query().Get("q"), lim, off)
	if err != nil {
		s.fail(w, err)
		return
	}
	var next *string
	if len(items) == lim {
		c := strconv.Itoa(off + lim)
		next = &c
	}
	if items == nil {
		items = []store.Article{}
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": next})
}

func (s *Server) createArticle(w http.ResponseWriter, r *http.Request) {
	var in articleIn
	if !decode(w, r, &in) {
		return
	}
	a, msg := in.toArticle()
	if msg != "" {
		problem(w, 422, "invalid", "Invalid article", msg)
		return
	}
	out, err := s.Store.SaveArticle(r.Context(), r.PathValue("tenant_id"), a)
	if err == nil {
		s.indexArticle(r, r.PathValue("tenant_id"), out.ID)
	}
	s.respond(w, 201, out, err)
}

func (s *Server) getArticle(w http.ResponseWriter, r *http.Request) {
	out, err := s.Store.Article(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"))
	s.respond(w, 200, out, err)
}

func (s *Server) putArticle(w http.ResponseWriter, r *http.Request) {
	var in articleIn
	if !decode(w, r, &in) {
		return
	}
	a, msg := in.toArticle()
	if msg != "" {
		problem(w, 422, "invalid", "Invalid article", msg)
		return
	}
	a.ID = r.PathValue("id")
	out, err := s.Store.SaveArticle(r.Context(), r.PathValue("tenant_id"), a)
	if err == nil {
		s.indexArticle(r, r.PathValue("tenant_id"), out.ID)
	}
	s.respond(w, 200, out, err)
}

func (s *Server) deleteArticle(w http.ResponseWriter, r *http.Request) {
	if err := s.Store.DeleteArticle(r.Context(), r.PathValue("tenant_id"), r.PathValue("id")); err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(204)
}

// ---------- helpers ----------

func limit(r *http.Request) int {
	n, err := strconv.Atoi(r.URL.Query().Get("limit"))
	if err != nil || n <= 0 {
		return 50
	}
	return min(n, 200)
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	dec := json.NewDecoder(io.LimitReader(r.Body, 1<<20))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		problem(w, 400, "invalid_json", "Invalid JSON body", err.Error())
		return false
	}
	if dec.More() {
		problem(w, 400, "invalid_json", "Trailing data after JSON body", "")
		return false
	}
	return true
}

func (s *Server) respond(w http.ResponseWriter, status int, v any, err error) {
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, status, v)
}

func (s *Server) fail(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		problem(w, 404, "not_found", "Not found", "")
	case errors.Is(err, store.ErrConflict):
		problem(w, 409, "conflict", "Conflict", "")
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, context.Canceled):
		problem(w, 503, "timeout", "Timed out", "")
	default:
		s.Log.Error("request failed", "err", err)
		problem(w, 500, "internal", "Internal error", "")
	}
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
