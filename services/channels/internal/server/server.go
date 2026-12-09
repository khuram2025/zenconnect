// Package server is the channels HTTP API (ADR 0003 REST style, ADR 0009
// section 6): the agent and supervisor API that web-admin calls as a
// backend-for-frontend, the admin API for channel accounts, and the public
// entry points (web chat widget, WhatsApp webhook).
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/webchat"
	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/whatsapp"
	"github.com/khuram2025/zenconnect/services/channels/internal/auth"
	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

const maxBody = 1 << 20

// Checker tests an account's connection (WhatsApp token, IMAP login).
type Checker func(ctx context.Context, a model.Account, secrets map[string]string) error

// MediaFetcher downloads provider-hosted media (WhatsApp) on first view.
type MediaFetcher func(ctx context.Context, a model.Account, secrets map[string]string, ref string) ([]byte, string, error)

// Server holds the API's dependencies.
type Server struct {
	Svc      *core.Service
	Verifier *auth.Verifier
	Log      *slog.Logger
	Webchat  *webchat.Handler
	WhatsApp *whatsapp.Handler
	// Hooks are more provider webhooks ("POST /webhooks/telegram/{key}" -> handler), 029.
	Hooks    map[string]http.HandlerFunc
	Checkers map[string]Checker
	Media    MediaFetcher
	// PublicURL is how customers and Meta reach this service (for webhook and embed hints).
	PublicURL string
	Ready     func(ctx context.Context) error
}

// Handler returns the routes.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })
	mux.HandleFunc("GET /readyz", s.readyz)

	const t = "/api/v1/tenants/{tenant_id}"
	mux.HandleFunc("GET "+t+"/conversations", s.authed(s.listConversations, agents))
	mux.HandleFunc("POST "+t+"/conversations", s.authed(s.startConversation, agents))
	mux.HandleFunc("GET "+t+"/conversations/{id}", s.authed(s.getConversation, agents))
	mux.HandleFunc("GET "+t+"/conversations/{id}/messages", s.authed(s.listMessages, agents))
	mux.HandleFunc("POST "+t+"/conversations/{id}/messages", s.authed(s.postMessage, agents))
	mux.HandleFunc("GET "+t+"/conversations/{id}/attachments/{aid}", s.authed(s.getAttachment, agents))
	mux.HandleFunc("POST "+t+"/conversations/{id}/accept", s.authed(s.accept, agents))
	mux.HandleFunc("POST "+t+"/conversations/{id}/decline", s.authed(s.decline, agents))
	mux.HandleFunc("POST "+t+"/conversations/{id}/close", s.authed(s.closeConversation, agents))
	mux.HandleFunc("POST "+t+"/conversations/{id}/transfer", s.authed(s.transfer, agents))
	mux.HandleFunc("POST "+t+"/conversations/{id}/typing", s.authed(s.typing, agents))

	mux.HandleFunc("GET "+t+"/customers", s.authed(s.searchCustomers, agents))
	mux.HandleFunc("GET "+t+"/customers/{id}", s.authed(s.getCustomer, agents))
	mux.HandleFunc("PATCH "+t+"/customers/{id}", s.authed(s.patchCustomer, agents))
	mux.HandleFunc("POST "+t+"/customers/{id}/merge", s.authed(s.mergeCustomer, supervisors))
	mux.HandleFunc("GET "+t+"/customers/{id}/timeline", s.authed(s.timeline, agents))

	mux.HandleFunc("GET "+t+"/channel_accounts", s.authed(s.listAccounts, supervisors))
	mux.HandleFunc("POST "+t+"/channel_accounts", s.authed(s.createAccount, admins))
	mux.HandleFunc("GET "+t+"/channel_accounts/{id}", s.authed(s.getAccount, supervisors))
	mux.HandleFunc("PATCH "+t+"/channel_accounts/{id}", s.authed(s.patchAccount, admins))
	mux.HandleFunc("DELETE "+t+"/channel_accounts/{id}", s.authed(s.deleteAccount, admins))
	mux.HandleFunc("POST "+t+"/channel_accounts/{id}/check", s.authed(s.checkAccount, admins))

	// Chat links (053): branded hosted chat pages, private until published.
	mux.HandleFunc("GET "+t+"/chat_links", s.authed(s.listLinks, supervisors))
	mux.HandleFunc("POST "+t+"/chat_links", s.authed(s.createLink, admins))
	mux.HandleFunc("GET "+t+"/chat_links/{id}", s.authed(s.getLink, supervisors))
	mux.HandleFunc("PATCH "+t+"/chat_links/{id}", s.authed(s.patchLink, admins))
	mux.HandleFunc("DELETE "+t+"/chat_links/{id}", s.authed(s.deleteLink, admins))

	if s.Webchat != nil {
		s.Webchat.Register(mux)
	}
	if s.WhatsApp != nil {
		mux.HandleFunc("GET /webhooks/whatsapp/{key}", s.WhatsApp.Verify)
		mux.HandleFunc("POST /webhooks/whatsapp/{key}", s.WhatsApp.Receive)
	}
	for pattern, h := range s.Hooks {
		mux.HandleFunc(pattern, h)
	}
	return securityHeaders(mux)
}

func securityHeaders(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if !strings.HasPrefix(r.URL.Path, "/widget") {
			w.Header().Set("X-Frame-Options", "DENY")
		}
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

type access struct {
	roles    []string
	services bool
}

var (
	admins      = access{roles: []string{"tenant_admin"}}
	supervisors = access{roles: []string{"tenant_admin", "supervisor"}}
	agents      = access{roles: []string{"tenant_admin", "supervisor", "agent"}, services: true}
)

type ctxKey struct{}

func claimsOf(r *http.Request) *auth.Claims {
	c, _ := r.Context().Value(ctxKey{}).(*auth.Claims)
	return c
}

var uuidRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func (s *Server) authed(h http.HandlerFunc, a access) http.HandlerFunc {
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
		if !c.HasRole("platform_admin") && c.TenantID != tid {
			problem(w, 403, "forbidden", "Token is not for this tenant", "")
			return
		}
		if !permitted(c, a) {
			problem(w, 403, "forbidden", "Missing role", "")
			return
		}
		for _, k := range []string{"id", "aid"} {
			if v := r.PathValue(k); v != "" && !uuidRe.MatchString(v) {
				problem(w, 404, "not_found", "Not found", "")
				return
			}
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
		if c.HasRole(want) {
			return true
		}
	}
	return false
}

// actor maps the token to the core's actor: supervisors and services act on any conversation.
func actor(c *auth.Claims) core.Actor {
	sup := c.IsService() || c.HasRole("platform_admin") || c.HasRole("tenant_admin") || c.HasRole("supervisor")
	uid := c.Subject
	if c.IsService() || !uuidRe.MatchString(uid) {
		uid = ""
	}
	return core.Actor{UserID: uid, Supervisor: sup}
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

func (s *Server) fail(w http.ResponseWriter, r *http.Request, err error) {
	var fe *core.FieldError
	switch {
	case errors.As(err, &fe):
		problem(w, 422, "validation_failed", "Validation failed", fe.Error(), fieldErr{fe.Field, fe.Message})
	case errors.Is(err, store.ErrNotFound):
		problem(w, 404, "not_found", "Not found", "")
	case errors.Is(err, core.ErrForbidden):
		problem(w, 403, "forbidden", "This conversation is not yours", "")
	case errors.Is(err, core.ErrTemplateNeeded):
		problem(w, 409, "template_required", "The WhatsApp 24-hour window is closed", "Send an approved template message instead.")
	case errors.Is(err, core.ErrState):
		problem(w, 409, "invalid_state", "The conversation is not in a state that allows this", "")
	case errors.Is(err, store.ErrConflict):
		problem(w, 409, "conflict", "Conflict", "")
	default:
		s.Log.Error("request failed", "method", r.Method, "path", r.URL.Path, "err", err)
		problem(w, 500, "internal", "Internal error", "")
	}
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

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// ---- conversations ------------------------------------------------------------

var statuses = map[string]bool{model.StatusBot: true, model.StatusQueued: true, model.StatusOffered: true,
	model.StatusAssigned: true, model.StatusBacklog: true, model.StatusClosed: true}

func (s *Server) listConversations(w http.ResponseWriter, r *http.Request) {
	c := claimsOf(r)
	a := actor(c)
	q := r.URL.Query()
	limit, ok := limitParam(w, r)
	if !ok {
		return
	}
	f := store.ConversationFilter{Channel: q.Get("channel"), CustomerID: q.Get("customer_id"), QueueName: q.Get("queue_name"),
		Limit: limit, Cursor: q.Get("cursor")}
	if v := q.Get("status"); v != "" {
		for _, st := range strings.Split(v, ",") {
			if !statuses[st] {
				problem(w, 400, "invalid_parameter", "status must be a comma list of bot, queued, offered, assigned, backlog, closed", "")
				return
			}
			f.Status = append(f.Status, st)
		}
	}
	if f.Channel != "" && !model.ValidChannel(f.Channel) {
		problem(w, 400, "invalid_parameter", "channel must be chat, whatsapp, email, messenger, instagram, telegram or sms", "")
		return
	}
	if f.CustomerID != "" && !uuidRe.MatchString(f.CustomerID) {
		problem(w, 400, "invalid_parameter", "customer_id must be a UUID", "")
		return
	}
	switch at := q.Get("assigned_to"); {
	case at == "me":
		if a.UserID == "" {
			problem(w, 400, "invalid_parameter", "assigned_to=me needs a user token", "")
			return
		}
		f.UserID = a.UserID
	case at != "":
		if !uuidRe.MatchString(at) {
			problem(w, 400, "invalid_parameter", "assigned_to must be me or a user id", "")
			return
		}
		f.UserID = at
	}
	// Agents see their own conversations, and customers' history through customer_id.
	if !a.Supervisor && f.CustomerID == "" {
		f.UserID = a.UserID
	}
	var items []model.Conversation
	var next string
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		var err error
		items, next, err = tx.Conversations(r.Context(), f)
		if err != nil {
			return err
		}
		for i := range items {
			if items[i], err = s.Svc.ConversationView(r.Context(), tx, items[i]); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nullable(next)})
}

// canSee: supervisors see everything; agents see conversations assigned or offered to
// them and the history of customers they are serving.
func canSee(a core.Actor, c model.Conversation) bool {
	if a.Supervisor {
		return true
	}
	if a.UserID == "" {
		return false
	}
	_, candidate := c.CandidateFor(a.UserID)
	return c.UserID == a.UserID || c.OfferUserID == a.UserID || candidate
}

func (s *Server) loadVisible(r *http.Request, fn func(tx *store.Tx, c model.Conversation) error) error {
	a := actor(claimsOf(r))
	return s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		c, err := tx.Conversation(r.Context(), r.PathValue("id"))
		if err != nil {
			return err
		}
		if !canSee(a, c) && !servesCustomer(r.Context(), tx, a, c.CustomerID) {
			return store.ErrNotFound
		}
		return fn(tx, c)
	})
}

// servesCustomer reports whether the agent has an open conversation with the customer
// (so the customer timeline can show older conversations).
func servesCustomer(ctx context.Context, tx *store.Tx, a core.Actor, customerID string) bool {
	if a.UserID == "" {
		return false
	}
	list, _, err := tx.Conversations(ctx, store.ConversationFilter{UserID: a.UserID, CustomerID: customerID,
		Status: []string{model.StatusOffered, model.StatusAssigned}, Limit: 1})
	return err == nil && len(list) > 0
}

func (s *Server) getConversation(w http.ResponseWriter, r *http.Request) {
	var out model.Conversation
	err := s.loadVisible(r, func(tx *store.Tx, c model.Conversation) error {
		var err error
		out, err = s.Svc.ConversationView(r.Context(), tx, c)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, out)
}

func (s *Server) listMessages(w http.ResponseWriter, r *http.Request) {
	limit, ok := limitParam(w, r)
	if !ok {
		return
	}
	var items []model.Message
	var next string
	err := s.loadVisible(r, func(tx *store.Tx, c model.Conversation) error {
		var err error
		items, next, err = tx.Messages(r.Context(), c.ID, r.URL.Query().Get("cursor"), limit)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nullable(next)})
}

func (s *Server) postMessage(w http.ResponseWriter, r *http.Request) {
	var req core.ReplyRequest
	if !decode(w, r, &req) {
		return
	}
	m, err := s.Svc.Reply(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), actor(claimsOf(r)), req)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 201, m)
}

func (s *Server) getAttachment(w http.ResponseWriter, r *http.Request) {
	var att model.Attachment
	var acct model.Account
	err := s.loadVisible(r, func(tx *store.Tx, c model.Conversation) error {
		var err error
		if att, err = tx.Attachment(r.Context(), c.ID, r.PathValue("aid")); err != nil {
			return err
		}
		acct, err = tx.Account(r.Context(), c.AccountID)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if att.Content == nil && strings.HasPrefix(att.ExternalRef, "wa-media:") && s.Media != nil {
		sec, err := s.Svc.AccountSecrets(acct)
		if err == nil {
			att.Content, _, err = s.Media(r.Context(), acct, sec, strings.TrimPrefix(att.ExternalRef, "wa-media:"))
		}
		if err != nil {
			problem(w, 502, "media_unavailable", "The file could not be fetched from WhatsApp", err.Error())
			return
		}
	}
	if att.Content == nil {
		problem(w, 404, "not_stored", "This file was not stored (too large)", "")
		return
	}
	ct := att.ContentType
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", strings.ReplaceAll(att.Filename, `"`, "")))
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("Cache-Control", "private, no-store")
	_, _ = w.Write(att.Content)
}

type attemptBody struct {
	Attempt int `json:"attempt"`
}

func (s *Server) accept(w http.ResponseWriter, r *http.Request) {
	var b attemptBody
	if r.ContentLength != 0 && !decode(w, r, &b) {
		return
	}
	c, err := s.Svc.Accept(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), b.Attempt, actor(claimsOf(r)))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, c)
}

func (s *Server) decline(w http.ResponseWriter, r *http.Request) {
	var b attemptBody
	if r.ContentLength != 0 && !decode(w, r, &b) {
		return
	}
	if err := s.Svc.Decline(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), b.Attempt, actor(claimsOf(r))); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(204)
}

func (s *Server) closeConversation(w http.ResponseWriter, r *http.Request) {
	var b core.CloseRequest
	if r.ContentLength != 0 && !decode(w, r, &b) {
		return
	}
	c, err := s.Svc.Close(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), actor(claimsOf(r)), b)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, c)
}

func (s *Server) transfer(w http.ResponseWriter, r *http.Request) {
	var b core.TransferRequest
	if !decode(w, r, &b) {
		return
	}
	if b.AgentID != "" && !uuidRe.MatchString(b.AgentID) {
		problem(w, 422, "validation_failed", "Validation failed", "", fieldErr{"agent_id", "ACD agent id (UUID)"})
		return
	}
	c, err := s.Svc.Transfer(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), actor(claimsOf(r)), b)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, c)
}

func (s *Server) typing(w http.ResponseWriter, r *http.Request) {
	var ch string
	err := s.loadVisible(r, func(_ *store.Tx, c model.Conversation) error {
		ch = c.Channel
		return nil
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	id := r.PathValue("id")
	s.Svc.Bus.Publish(r.Context(), r.PathValue("tenant_id"), "conversation.typing", id, "conversation/"+id,
		map[string]any{"conversation_id": id, "author": "agent", "channel": ch})
	w.WriteHeader(204)
}

// startConversation sends the first message of a new outbound email or WhatsApp template.
func (s *Server) startConversation(w http.ResponseWriter, r *http.Request) {
	var b core.StartRequest
	if !decode(w, r, &b) {
		return
	}
	a := actor(claimsOf(r))
	c, m, err := s.Svc.Start(r.Context(), r.PathValue("tenant_id"), a, b)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 201, map[string]any{"conversation": c, "message": m})
}

// ---- customers ------------------------------------------------------------------

func (s *Server) searchCustomers(w http.ResponseWriter, r *http.Request) {
	limit, ok := limitParam(w, r)
	if !ok {
		return
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if len(q) > 200 {
		problem(w, 400, "invalid_parameter", "q is at most 200 characters", "")
		return
	}
	var items []model.Customer
	var next string
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		var err error
		items, next, err = tx.SearchCustomers(r.Context(), q, limit, r.URL.Query().Get("cursor"))
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nullable(next)})
}

func (s *Server) getCustomer(w http.ResponseWriter, r *http.Request) {
	var c model.Customer
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		var err error
		c, err = tx.Customer(r.Context(), r.PathValue("id"))
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, c)
}

func (s *Server) patchCustomer(w http.ResponseWriter, r *http.Request) {
	var b struct {
		DisplayName *string          `json:"display_name"`
		Language    *string          `json:"language"`
		AddIdentity *model.Identity  `json:"add_identity"`
		Identities  []model.Identity `json:"-"`
	}
	if !decode(w, r, &b) {
		return
	}
	var c model.Customer
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		var err error
		if c, err = tx.Customer(r.Context(), r.PathValue("id")); err != nil {
			return err
		}
		if b.DisplayName != nil {
			if len(*b.DisplayName) > 200 {
				return &core.FieldError{Field: "display_name", Message: "at most 200 characters"}
			}
			c.DisplayName = strings.TrimSpace(*b.DisplayName)
		}
		if b.Language != nil {
			if *b.Language != "" && !regexp.MustCompile(`^[a-z]{2,3}$`).MatchString(*b.Language) {
				return &core.FieldError{Field: "language", Message: "ISO 639 code like ar or en"}
			}
			c.Language = *b.Language
		}
		if err := tx.UpdateCustomer(r.Context(), c); err != nil {
			return err
		}
		if b.AddIdentity != nil {
			id, err := core.NormalizeIdentity(*b.AddIdentity)
			if err != nil {
				return err
			}
			if err := tx.AddIdentity(r.Context(), c.ID, id); err != nil {
				if errors.Is(err, store.ErrConflict) {
					return &core.FieldError{Field: "add_identity", Message: "another customer has this identity; merge the customers instead"}
				}
				return err
			}
		}
		c, err = tx.Customer(r.Context(), c.ID)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, c)
}

func (s *Server) mergeCustomer(w http.ResponseWriter, r *http.Request) {
	var b struct {
		CustomerID string `json:"customer_id"`
	}
	if !decode(w, r, &b) {
		return
	}
	if !uuidRe.MatchString(b.CustomerID) {
		problem(w, 422, "validation_failed", "Validation failed", "", fieldErr{"customer_id", "customer to merge into this one"})
		return
	}
	var c model.Customer
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		if err := tx.MergeCustomers(r.Context(), r.PathValue("id"), b.CustomerID); err != nil {
			return err
		}
		var err error
		c, err = tx.Customer(r.Context(), r.PathValue("id"))
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, c)
}

func (s *Server) timeline(w http.ResponseWriter, r *http.Request) {
	limit, ok := limitParam(w, r)
	if !ok {
		return
	}
	before := time.Now().Add(time.Minute)
	if v := r.URL.Query().Get("before"); v != "" {
		t, err := time.Parse(time.RFC3339, v)
		if err != nil {
			problem(w, 400, "invalid_parameter", "before must be an RFC 3339 time", "")
			return
		}
		before = t
	}
	var items []store.TimelineItem
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		if _, err := tx.Customer(r.Context(), r.PathValue("id")); err != nil {
			return err
		}
		var err error
		items, err = tx.Timeline(r.Context(), r.PathValue("id"), before, limit)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	next := ""
	if len(items) == limit {
		next = items[len(items)-1].At.UTC().Format(time.RFC3339Nano)
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_before": nullable(next)})
}

// ---- channel accounts -------------------------------------------------------------

type accountView struct {
	model.Account
	WebhookURL string `json:"webhook_url,omitempty"`
	EmbedCode  string `json:"embed_code,omitempty"`
}

func (s *Server) view(a model.Account) accountView {
	v := accountView{Account: a}
	base := strings.TrimRight(s.PublicURL, "/")
	switch a.Kind {
	case model.ChannelWhatsApp, model.ChannelMessenger, model.ChannelInstagram, model.ChannelTelegram, model.ChannelSMS:
		v.WebhookURL = base + "/webhooks/" + a.Kind + "/" + a.PublicKey
	case model.ChannelChat:
		v.EmbedCode = fmt.Sprintf(`<script src="%s/widget.js" data-key="%s" async></script>`, base, a.PublicKey)
	}
	return v
}

func (s *Server) listAccounts(w http.ResponseWriter, r *http.Request) {
	kind := r.URL.Query().Get("kind")
	if kind != "" && !model.ValidChannel(kind) {
		problem(w, 400, "invalid_parameter", "kind must be chat, whatsapp, email, messenger, instagram, telegram or sms", "")
		return
	}
	var list []model.Account
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		var err error
		list, err = tx.Accounts(r.Context(), kind)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out := make([]accountView, 0, len(list))
	for _, a := range list {
		out = append(out, s.view(a))
	}
	writeJSON(w, 200, map[string]any{"items": out, "next_cursor": nil})
}

func (s *Server) createAccount(w http.ResponseWriter, r *http.Request) {
	var in core.AccountInput
	if !decode(w, r, &in) {
		return
	}
	a, err := s.Svc.CreateAccount(r.Context(), r.PathValue("tenant_id"), in)
	if errors.Is(err, store.ErrConflict) {
		problem(w, 409, "account_exists", "An account with this name exists", "")
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 201, s.view(a))
}

func (s *Server) getAccount(w http.ResponseWriter, r *http.Request) {
	var a model.Account
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		var err error
		a, err = tx.Account(r.Context(), r.PathValue("id"))
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, s.view(a))
}

func (s *Server) patchAccount(w http.ResponseWriter, r *http.Request) {
	var in core.AccountInput
	if !decode(w, r, &in) {
		return
	}
	a, err := s.Svc.UpdateAccount(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), in)
	if errors.Is(err, store.ErrConflict) {
		problem(w, 409, "account_exists", "An account with this name exists", "")
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, s.view(a))
}

func (s *Server) deleteAccount(w http.ResponseWriter, r *http.Request) {
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		return tx.DeleteAccount(r.Context(), r.PathValue("id"))
	})
	if errors.Is(err, store.ErrConflict) {
		problem(w, 409, "account_in_use", "This account has conversations", "Disable it instead, so its history is kept.")
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(204)
}

func (s *Server) checkAccount(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	var a model.Account
	err := s.Svc.Store.InTenant(r.Context(), tid, func(tx *store.Tx) error {
		var err error
		a, err = tx.Account(r.Context(), r.PathValue("id"))
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	status, detail := "ok", ""
	if chk := s.Checkers[a.Kind]; chk != nil {
		sec, err := s.Svc.AccountSecrets(a)
		if err == nil {
			ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
			err = chk(ctx, a, sec)
			cancel()
		}
		if err != nil {
			status, detail = "down", err.Error()
		}
	}
	s.Svc.SetHealth(r.Context(), tid, a.ID, a.Kind, status, detail)
	writeJSON(w, 200, map[string]any{"status": status, "detail": nullable(detail)})
}

// ---- chat links (053) -----------------------------------------------------------

type linkView struct {
	model.ChatLink
	URL string `json:"url"`
	// Live: published, not expired (the page answers 404 otherwise; the account must be enabled too).
	Live bool `json:"live"`
}

func (s *Server) linkView(l model.ChatLink) linkView {
	live := l.Published && (l.ExpiresAt == nil || l.ExpiresAt.After(time.Now()))
	return linkView{ChatLink: l, URL: strings.TrimRight(s.PublicURL, "/") + "/l/" + l.Alias, Live: live}
}

func (s *Server) listLinks(w http.ResponseWriter, r *http.Request) {
	var list []model.ChatLink
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		var err error
		list, err = tx.ChatLinks(r.Context())
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out := make([]linkView, 0, len(list))
	for _, l := range list {
		out = append(out, s.linkView(l))
	}
	writeJSON(w, 200, map[string]any{"items": out, "next_cursor": nil})
}

func (s *Server) linkResult(w http.ResponseWriter, r *http.Request, l model.ChatLink, err error, status int) {
	if errors.Is(err, store.ErrConflict) {
		problem(w, 409, "alias_taken", "This alias is already used", "Aliases are unique on the whole appliance.")
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, status, s.linkView(l))
}

func (s *Server) createLink(w http.ResponseWriter, r *http.Request) {
	var in core.LinkInput
	if !decode(w, r, &in) {
		return
	}
	l, err := s.Svc.CreateLink(r.Context(), r.PathValue("tenant_id"), actor(claimsOf(r)).UserID, in)
	s.linkResult(w, r, l, err, 201)
}

func (s *Server) getLink(w http.ResponseWriter, r *http.Request) {
	var l model.ChatLink
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		var err error
		l, err = tx.ChatLink(r.Context(), r.PathValue("id"))
		return err
	})
	s.linkResult(w, r, l, err, 200)
}

func (s *Server) patchLink(w http.ResponseWriter, r *http.Request) {
	var in core.LinkInput
	if !decode(w, r, &in) {
		return
	}
	l, err := s.Svc.UpdateLink(r.Context(), r.PathValue("tenant_id"), r.PathValue("id"), in)
	s.linkResult(w, r, l, err, 200)
}

func (s *Server) deleteLink(w http.ResponseWriter, r *http.Request) {
	err := s.Svc.Store.InTenant(r.Context(), r.PathValue("tenant_id"), func(tx *store.Tx) error {
		return tx.DeleteChatLink(r.Context(), r.PathValue("id"))
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(204)
}
