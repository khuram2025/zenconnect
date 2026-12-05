package server

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/auth"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/config"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/secrets"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/settings"
)

// speechServices may read decrypted speech keys (they call the speech
// providers themselves; see ADR 0016).
var speechServices = map[string]bool{"service:conv-intel": true, "service:voice-agent": true}

func (s *Server) settingsRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/ai/catalog", s.authed(s.catalog, accessAny))

	mux.HandleFunc("GET /api/v1/tenants/{tenant_id}/ai/settings", s.authed(s.withSettings(s.getTenantSettings), accessTenantAdmin))
	mux.HandleFunc("PUT /api/v1/tenants/{tenant_id}/ai/settings", s.authed(s.withSettings(s.putTenantSettings), accessTenantAdmin))
	mux.HandleFunc("GET /api/v1/tenants/{tenant_id}/ai/credentials", s.authed(s.withSettings(s.listCredentials), accessTenantAdmin))
	mux.HandleFunc("POST /api/v1/tenants/{tenant_id}/ai/credentials", s.authed(s.withSettings(s.createCredential), accessTenantAdmin))
	mux.HandleFunc("PATCH /api/v1/tenants/{tenant_id}/ai/credentials/{id}", s.authed(s.withSettings(s.updateCredential), accessTenantAdmin))
	mux.HandleFunc("DELETE /api/v1/tenants/{tenant_id}/ai/credentials/{id}", s.authed(s.withSettings(s.deleteCredential), accessTenantAdmin))
	mux.HandleFunc("POST /api/v1/tenants/{tenant_id}/ai/credentials/{id}/test", s.authed(s.withSettings(s.testCredential), accessTenantAdmin))
	mux.HandleFunc("GET /api/v1/tenants/{tenant_id}/ai/credentials/{id}/models", s.authed(s.withSettings(s.credentialModels), accessTenantAdmin))
	mux.HandleFunc("GET /api/v1/tenants/{tenant_id}/ai/speech/{task}", s.authed(s.withSettings(s.speech), accessSpeech))

	mux.HandleFunc("GET /api/v1/ai/platform/settings", s.authed(s.withSettings(s.getPlatformSettings), accessPlatformAdmin))
	mux.HandleFunc("PUT /api/v1/ai/platform/settings", s.authed(s.withSettings(s.putPlatformSettings), accessPlatformAdmin))
	mux.HandleFunc("GET /api/v1/ai/platform/credentials", s.authed(s.withSettings(s.listCredentials), accessPlatformAdmin))
	mux.HandleFunc("POST /api/v1/ai/platform/credentials", s.authed(s.withSettings(s.createCredential), accessPlatformAdmin))
	mux.HandleFunc("PATCH /api/v1/ai/platform/credentials/{id}", s.authed(s.withSettings(s.updateCredential), accessPlatformAdmin))
	mux.HandleFunc("DELETE /api/v1/ai/platform/credentials/{id}", s.authed(s.withSettings(s.deleteCredential), accessPlatformAdmin))
	mux.HandleFunc("POST /api/v1/ai/platform/credentials/{id}/test", s.authed(s.withSettings(s.testCredential), accessPlatformAdmin))
	mux.HandleFunc("GET /api/v1/ai/platform/credentials/{id}/models", s.authed(s.withSettings(s.credentialModels), accessPlatformAdmin))
}

// withSettings answers 503 when the gateway runs without a database.
func (s *Server) withSettings(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.Settings == nil {
			problem(w, 503, "settings_unavailable", "AI settings are not available",
				"This AI gateway runs without a database (DATABASE_URL), so keys and model choices come from its policy file only.", nil)
			return
		}
		h(w, r)
	}
}

func actorOf(c *auth.Claims) settings.Actor {
	return settings.Actor{ID: c.Subject, Platform: c.HasRole("platform_admin"), TenantAdmin: c.HasRole("tenant_admin")}
}

func (s *Server) settingsError(w http.ResponseWriter, err error) {
	var fe *settings.ErrForbidden
	var ve *settings.ValidationError
	var iu *settings.InUseError
	switch {
	case errors.As(err, &fe):
		problem(w, 403, "forbidden", "Not allowed", fe.Reason, nil)
	case errors.As(err, &ve):
		problem(w, 400, "validation_failed", "Some fields need attention", ve.Error(), map[string]any{"errors": ve.Errors})
	case errors.As(err, &iu):
		problem(w, 409, "credential_in_use", "This key is still in use", "Pick another key for these tasks first: "+strings.Join(iu.Uses, ", ")+".", map[string]any{"uses": iu.Uses})
	case errors.Is(err, settings.ErrNotFound):
		problem(w, 404, "not_found", "Not found", "", nil)
	case errors.Is(err, settings.ErrConflict):
		problem(w, 409, "name_taken", "Name already used", "Another key already has this name.", map[string]any{"errors": []settings.FieldError{{Field: "name", Message: "Another key already has this name."}}})
	case errors.Is(err, settings.ErrSecretsUnavailable):
		problem(w, 503, "secrets_key_missing", "Keys cannot be stored yet", err.Error(), nil)
	case errors.Is(err, secrets.ErrDecrypt):
		problem(w, 500, "key_unreadable", "Stored key could not be read", "The stored key was encrypted with a master key this gateway does not have. Paste the key again.", nil)
	case errors.Is(err, context.Canceled):
	default:
		s.logger().Error("ai settings", "err", err)
		problem(w, 500, "internal", "Something went wrong", "", nil)
	}
}

func (s *Server) logger() *slog.Logger {
	if s.Log != nil {
		return s.Log
	}
	return slog.Default()
}

func tenantOf(r *http.Request) string { return r.PathValue("tenant_id") }

// builtIn describes the policy file's chain for a task (the last resort).
func (s *Server) builtIn(tid string) func(task string) []settings.EffectiveTarget {
	tenant, _ := s.Cfg.Tenant(tid)
	return func(task string) []settings.EffectiveTarget {
		if tenant == nil {
			return nil
		}
		route, ok := tenant.Routes[task]
		if !ok {
			route = tenant.Routes["default"]
		}
		var out []settings.EffectiveTarget
		for _, t := range route.Targets {
			if !s.Router.Available(t.Provider) {
				continue
			}
			out = append(out, settings.EffectiveTarget{Provider: t.Provider, Model: t.Model, Source: "built-in"})
		}
		return out
	}
}

func (s *Server) catalog(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, 200, s.Catalog())
}

func (s *Server) getTenantSettings(w http.ResponseWriter, r *http.Request) {
	tid := tenantOf(r)
	v, err := s.Settings.GetTenant(r.Context(), tid, actorOf(claimsFrom(r.Context())), s.builtIn(tid))
	if err != nil {
		s.settingsError(w, err)
		return
	}
	writeJSON(w, 200, v)
}

func (s *Server) putTenantSettings(w http.ResponseWriter, r *http.Request) {
	tid := tenantOf(r)
	var in settings.TenantInput
	if err := decode(r, &in); err != nil {
		problem(w, 400, "invalid_body", "Invalid request body", err.Error(), nil)
		return
	}
	v, err := s.Settings.PutTenant(r.Context(), tid, actorOf(claimsFrom(r.Context())), in, s.builtIn(tid), correlationID(r))
	if err != nil {
		s.settingsError(w, err)
		return
	}
	writeJSON(w, 200, v)
}

func (s *Server) listCredentials(w http.ResponseWriter, r *http.Request) {
	items, err := s.Settings.ListCredentials(r.Context(), tenantOf(r), actorOf(claimsFrom(r.Context())))
	if err != nil {
		s.settingsError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nil})
}

func (s *Server) createCredential(w http.ResponseWriter, r *http.Request) {
	var in settings.CredentialInput
	if err := decode(r, &in); err != nil {
		problem(w, 400, "invalid_body", "Invalid request body", err.Error(), nil)
		return
	}
	v, err := s.Settings.CreateCredential(r.Context(), tenantOf(r), actorOf(claimsFrom(r.Context())), in, correlationID(r))
	if err != nil {
		s.settingsError(w, err)
		return
	}
	writeJSON(w, 201, v)
}

func credID(w http.ResponseWriter, r *http.Request) (string, bool) {
	id := r.PathValue("id")
	if !config.IsUUID(id) {
		problem(w, 404, "not_found", "Not found", "", nil)
		return "", false
	}
	return id, true
}

func (s *Server) updateCredential(w http.ResponseWriter, r *http.Request) {
	id, ok := credID(w, r)
	if !ok {
		return
	}
	var in settings.CredentialInput
	if err := decode(r, &in); err != nil {
		problem(w, 400, "invalid_body", "Invalid request body", err.Error(), nil)
		return
	}
	v, err := s.Settings.UpdateCredential(r.Context(), tenantOf(r), id, actorOf(claimsFrom(r.Context())), in, correlationID(r))
	if err != nil {
		s.settingsError(w, err)
		return
	}
	writeJSON(w, 200, v)
}

func (s *Server) deleteCredential(w http.ResponseWriter, r *http.Request) {
	id, ok := credID(w, r)
	if !ok {
		return
	}
	if err := s.Settings.DeleteCredential(r.Context(), tenantOf(r), id, actorOf(claimsFrom(r.Context())), correlationID(r)); err != nil {
		s.settingsError(w, err)
		return
	}
	w.WriteHeader(204)
}

func (s *Server) testCredential(w http.ResponseWriter, r *http.Request) {
	id, ok := credID(w, r)
	if !ok {
		return
	}
	res, err := s.Settings.TestCredential(r.Context(), tenantOf(r), id, actorOf(claimsFrom(r.Context())), correlationID(r))
	if err != nil {
		s.settingsError(w, err)
		return
	}
	writeJSON(w, 200, res)
}

func (s *Server) credentialModels(w http.ResponseWriter, r *http.Request) {
	id, ok := credID(w, r)
	if !ok {
		return
	}
	models, err := s.Settings.Models(r.Context(), tenantOf(r), id)
	if err != nil {
		s.settingsError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": models, "next_cursor": nil})
}

func (s *Server) speech(w http.ResponseWriter, r *http.Request) {
	c := claimsFrom(r.Context())
	if !speechServices[c.Subject] {
		problem(w, 403, "forbidden", "Only the transcription and voice services may read speech keys", "", nil)
		return
	}
	task := r.PathValue("task")
	targets, err := s.Settings.Speech(r.Context(), tenantOf(r), task)
	if err != nil {
		s.settingsError(w, err)
		return
	}
	if len(targets) == 0 {
		problem(w, 404, "no_speech_settings", "No speech provider chosen", "Neither this company nor the site picked a provider for "+task+"; use the service's own configuration.", nil)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, map[string]any{"task": task, "targets": targets})
}

func (s *Server) getPlatformSettings(w http.ResponseWriter, r *http.Request) {
	v, err := s.Settings.GetPlatform(r.Context())
	if err != nil {
		s.settingsError(w, err)
		return
	}
	writeJSON(w, 200, v)
}

func (s *Server) putPlatformSettings(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Tasks settings.Tasks `json:"tasks"`
	}
	if err := decode(r, &in); err != nil {
		problem(w, 400, "invalid_body", "Invalid request body", err.Error(), nil)
		return
	}
	v, err := s.Settings.PutPlatform(r.Context(), actorOf(claimsFrom(r.Context())), in.Tasks, correlationID(r))
	if err != nil {
		s.settingsError(w, err)
		return
	}
	writeJSON(w, 200, v)
}
