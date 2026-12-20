package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/events"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
	"github.com/khuram2025/zenconnect/services/integrations/internal/webhooks"
)

// ---- outbound webhook subscriptions (build plan P3-13, migration 085) ---------------------------------

func (s *Server) hooksOn(w http.ResponseWriter) bool {
	if s.Hooks == nil {
		problem(w, 503, "webhooks_off", "Webhooks are not running on this appliance", "")
		return false
	}
	return true
}

func (s *Server) webhookEventTypes(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, 200, map[string]any{"items": webhooks.EventTypes, "next_cursor": nil})
}

func validWebhookURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != "" && u.User == nil && u.Fragment == "" &&
		len(raw) <= 1000 && !strings.ContainsAny(raw, " \r\n")
}

type webhookReq struct {
	Name    *string   `json:"name"`
	URL     *string   `json:"url"`
	Events  *[]string `json:"events"`
	Enabled *bool     `json:"enabled"`
}

func (req webhookReq) apply(sub *store.WebhookSub) []connector.FieldError {
	var fe []connector.FieldError
	if req.Name != nil {
		sub.Name = strings.TrimSpace(*req.Name)
	}
	if sub.Name == "" || len(sub.Name) > 80 {
		fe = append(fe, connector.FieldError{Field: "name", Message: "1-80 characters"})
	}
	if req.URL != nil {
		sub.URL = strings.TrimSpace(*req.URL)
	}
	if !validWebhookURL(sub.URL) {
		fe = append(fe, connector.FieldError{Field: "url", Message: "an http:// or https:// address without credentials"})
	}
	if req.Events != nil {
		sub.Events = slices.Compact(slices.Sorted(slices.Values(*req.Events)))
	}
	if len(sub.Events) == 0 || len(sub.Events) > 30 {
		fe = append(fe, connector.FieldError{Field: "events", Message: "choose at least one event"})
	}
	for _, e := range sub.Events {
		if !webhooks.Known(e) {
			fe = append(fe, connector.FieldError{Field: "events", Message: "unknown event " + e})
			break
		}
	}
	if req.Enabled != nil {
		sub.Enabled = *req.Enabled
	}
	return fe
}

func (s *Server) sealWebhookSecret(w http.ResponseWriter, sub *store.WebhookSub) (string, bool) {
	secret := webhooks.NewSecret()
	kid, ct, err := s.Engine.Secrets().Seal(sub.TenantID, "webhook/"+sub.ID, map[string]string{"secret": secret})
	if err != nil {
		problem(w, 503, "secrets_unavailable", "The signing secret cannot be stored: no encryption key is configured", "Set INTEGRATIONS_SECRET_KEYS")
		return "", false
	}
	sub.SecretKeyID, sub.SecretCipher, sub.SecretHint = kid, ct, webhooks.Hint(secret)
	return secret, true
}

func (s *Server) listWebhookSubs(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	subs, err := s.Store.ListWebhooks(r.Context(), tid)
	if err != nil {
		s.internal(w, r, err)
		return
	}
	stats, err := s.Store.WebhookStats(r.Context(), tid, time.Now().Add(-24*time.Hour))
	if err != nil {
		s.internal(w, r, err)
		return
	}
	items := make([]map[string]any, 0, len(subs))
	for _, sub := range subs {
		items = append(items, webhookJSON(sub, stats[sub.ID]))
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nil})
}

func webhookJSON(sub store.WebhookSub, st store.WebhookStats) map[string]any {
	return map[string]any{"id": sub.ID, "name": sub.Name, "url": sub.URL, "events": sub.Events, "enabled": sub.Enabled,
		"secret_hint": sub.SecretHint, "created_at": sub.CreatedAt, "updated_at": sub.UpdatedAt, "stats_24h": st}
}

func (s *Server) createWebhookSub(w http.ResponseWriter, r *http.Request) {
	if !s.hooksOn(w) {
		return
	}
	var req webhookReq
	if !decode(w, r, &req) {
		return
	}
	sub := store.WebhookSub{ID: newUUID(), TenantID: r.PathValue("tenant_id"), Enabled: true, CreatedBy: actorID(r)}
	if fe := req.apply(&sub); len(fe) > 0 {
		problem(w, 422, "validation_failed", "The webhook is not complete", "", fe...)
		return
	}
	secret, ok := s.sealWebhookSecret(w, &sub)
	if !ok {
		return
	}
	out, err := s.Store.CreateWebhook(r.Context(), sub)
	if errors.Is(err, store.ErrNotFound) {
		problem(w, 404, "not_found", "Unknown tenant", "")
		return
	}
	if err != nil {
		s.internal(w, r, err)
		return
	}
	s.Hooks.Forget(out.TenantID)
	s.auditConfig(r, out.TenantID, "integration.webhook.created", "webhook/"+out.ID, map[string]any{"name": out.Name, "events": out.Events})
	m := webhookJSON(out, store.WebhookStats{})
	m["secret"] = secret
	writeJSON(w, 201, m)
}

func (s *Server) loadWebhookSub(w http.ResponseWriter, r *http.Request) (store.WebhookSub, bool) {
	id := r.PathValue("webhook_id")
	if !uuidRe.MatchString(id) {
		problem(w, 404, "not_found", "No such webhook", "")
		return store.WebhookSub{}, false
	}
	sub, err := s.Store.GetWebhook(r.Context(), r.PathValue("tenant_id"), id)
	if errors.Is(err, store.ErrNotFound) {
		problem(w, 404, "not_found", "No such webhook", "")
		return sub, false
	}
	if err != nil {
		s.internal(w, r, err)
		return sub, false
	}
	return sub, true
}

func (s *Server) patchWebhookSub(w http.ResponseWriter, r *http.Request) {
	if !s.hooksOn(w) {
		return
	}
	sub, ok := s.loadWebhookSub(w, r)
	if !ok {
		return
	}
	var req webhookReq
	if !decode(w, r, &req) {
		return
	}
	if fe := req.apply(&sub); len(fe) > 0 {
		problem(w, 422, "validation_failed", "The webhook is not complete", "", fe...)
		return
	}
	out, err := s.Store.UpdateWebhook(r.Context(), sub)
	if err != nil {
		s.internal(w, r, err)
		return
	}
	s.Hooks.Forget(out.TenantID)
	s.auditConfig(r, out.TenantID, "integration.webhook.updated", "webhook/"+out.ID, map[string]any{"name": out.Name, "events": out.Events, "enabled": out.Enabled})
	writeJSON(w, 200, webhookJSON(out, store.WebhookStats{}))
}

func (s *Server) deleteWebhookSub(w http.ResponseWriter, r *http.Request) {
	sub, ok := s.loadWebhookSub(w, r)
	if !ok {
		return
	}
	if err := s.Store.DeleteWebhook(r.Context(), sub.TenantID, sub.ID); err != nil && !errors.Is(err, store.ErrNotFound) {
		s.internal(w, r, err)
		return
	}
	if s.Hooks != nil {
		s.Hooks.Forget(sub.TenantID)
	}
	s.auditConfig(r, sub.TenantID, "integration.webhook.deleted", "webhook/"+sub.ID, map[string]any{"name": sub.Name})
	w.WriteHeader(204)
}

func (s *Server) rotateWebhookSecret(w http.ResponseWriter, r *http.Request) {
	if !s.hooksOn(w) {
		return
	}
	sub, ok := s.loadWebhookSub(w, r)
	if !ok {
		return
	}
	secret, ok := s.sealWebhookSecret(w, &sub)
	if !ok {
		return
	}
	out, err := s.Store.UpdateWebhook(r.Context(), sub)
	if err != nil {
		s.internal(w, r, err)
		return
	}
	s.auditConfig(r, out.TenantID, "integration.webhook.secret_rotated", "webhook/"+out.ID, nil)
	m := webhookJSON(out, store.WebhookStats{})
	m["secret"] = secret
	writeJSON(w, 200, m)
}

// testWebhookSub sends a signed webhook.test event now and reports what the receiver answered. It is
// recorded as a delivery, so it shows in the statistics.
func (s *Server) testWebhookSub(w http.ResponseWriter, r *http.Request) {
	if !s.hooksOn(w) {
		return
	}
	sub, ok := s.loadWebhookSub(w, r)
	if !ok {
		return
	}
	env, _ := events.New(sub.TenantID, "webhook.test", correlationID(r), "webhook/"+sub.ID, map[string]any{
		"webhook_id": sub.ID, "message": "Test event from ZenConnect. Check the signature, then answer 2xx.",
	})
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	sec, err := s.Engine.Secrets().Open(sub.TenantID, "webhook/"+sub.ID, sub.SecretKeyID, sub.SecretCipher)
	if err != nil {
		problem(w, 409, "secret_unreadable", "The signing secret cannot be read; rotate it", "")
		return
	}
	body, _ := jsonMarshal(env)
	status, lat, err := s.Hooks.Send(ctx, sub.TenantID, sub.URL, sec["secret"], env.ID, body)
	ds := store.DeliveryDelivered
	msg := ""
	if err != nil {
		ds, msg = store.DeliveryFailed, err.Error()
	}
	if n, qerr := s.Store.EnqueueDeliveries(ctx, sub.TenantID, []store.Delivery{{SubscriptionID: sub.ID, EventID: env.ID, EventType: "webhook.test", Payload: body}}); qerr == nil && n == 1 {
		if list, lerr := s.Store.ListDeliveries(ctx, sub.TenantID, sub.ID, 5); lerr == nil {
			for _, d := range list {
				if d.EventID == env.ID {
					var rs *int
					if status > 0 {
						rs = &status
					}
					_, _, _ = s.Store.ClaimDelivery(ctx, sub.TenantID, d.ID, time.Minute)
					_ = s.Store.FinishDelivery(ctx, sub.TenantID, d.ID, ds, rs, &lat, msg, time.Now())
				}
			}
		}
	}
	out := map[string]any{"ok": err == nil, "status": status, "latency_ms": lat, "event_id": env.ID}
	if err != nil {
		out["error"] = err.Error()
	}
	writeJSON(w, 200, out)
}

func (s *Server) listWebhookDeliveries(w http.ResponseWriter, r *http.Request) {
	sub, ok := s.loadWebhookSub(w, r)
	if !ok {
		return
	}
	limit := 50
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 200 {
			problem(w, 400, "bad_request", "limit must be 1-200", "")
			return
		}
		limit = n
	}
	items, err := s.Store.ListDeliveries(r.Context(), sub.TenantID, sub.ID, limit)
	if err != nil {
		s.internal(w, r, err)
		return
	}
	if items == nil {
		items = []store.Delivery{}
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nil})
}

func (s *Server) redeliverWebhook(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("delivery_id"), 10, 64)
	if err != nil || id < 1 {
		problem(w, 404, "not_found", "No such delivery", "")
		return
	}
	d, err := s.Store.RedeliverDelivery(r.Context(), r.PathValue("tenant_id"), id)
	switch {
	case errors.Is(err, store.ErrNotFound):
		problem(w, 404, "not_found", "No such delivery", "")
		return
	case errors.Is(err, store.ErrState):
		problem(w, 409, "not_redeliverable", "Only a delivered or failed delivery that still has its payload can be sent again", "")
		return
	case err != nil:
		s.internal(w, r, err)
		return
	}
	s.auditConfig(r, d.TenantID, "integration.webhook.redelivered", "webhook/"+d.SubscriptionID, map[string]any{"delivery_id": d.ID, "event_type": d.EventType})
	writeJSON(w, 200, d)
}

func jsonMarshal(v any) ([]byte, error) { return json.Marshal(v) }
