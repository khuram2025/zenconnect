package server

import (
	"context"
	"net/http"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/config"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/features"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/settings"
)

// AI off switches (ADR 0024).
//
//	GET  /api/v1/tenants/{tid}/ai/features   any signed-in user or service of the company
//	PUT  /api/v1/tenants/{tid}/ai/features   company admins (and site admins): {"off": [ids]}
//	GET  /api/v1/ai/platform/features        site admins
//	PUT  /api/v1/ai/platform/features        site admins: {"off": [ids]}
func (s *Server) featureRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/tenants/{tenant_id}/ai/features", s.authed(s.getFeatures, accessAny))
	mux.HandleFunc("PUT /api/v1/tenants/{tenant_id}/ai/features", s.authed(s.putFeatures, accessTenantAdmin))
	mux.HandleFunc("GET /api/v1/ai/platform/features", s.authed(s.getPlatformFeatures, accessPlatformAdmin))
	mux.HandleFunc("PUT /api/v1/ai/platform/features", s.authed(s.putPlatformFeatures, accessPlatformAdmin))
}

// featureOff refuses the request when the feature it belongs to is off and
// reports whether it did. A switch that cannot be read (database down) counts
// as on: only the appliance switches apply then.
func (s *Server) featureOff(w http.ResponseWriter, r *http.Request, tid, route string, ext map[string]any) bool {
	if s.Features == nil {
		return false
	}
	sub := ""
	if c := claimsFrom(r.Context()); c != nil {
		sub = c.Subject
	}
	f := features.For(sub, route)
	by, err := s.Features.Check(r.Context(), tid, f)
	if err != nil {
		s.logger().Warn("AI switches unavailable, only the appliance switches apply", "tenant_id", tid, "err", err)
	}
	if by == "" {
		return false
	}
	if ext == nil {
		ext = map[string]any{}
	}
	ext["feature"], ext["off_by"] = f, by
	label := "AI"
	for _, x := range features.All {
		if x.ID == f {
			label = x.Label
		}
	}
	s.Events.Publish(r.Context(), tid, "feature.refused", correlationID(r), "feature/"+f, map[string]any{"feature": f, "off_by": by, "route": route, "caller": sub})
	problem(w, 503, "ai_feature_off", "This AI feature is turned off", label+" is turned off by the "+by+" admin.", ext)
	return true
}

func (s *Server) featuresBody(ctx context.Context, tid string, canEdit bool) map[string]any {
	sw := s.switches()
	st, err := sw.States(ctx, tid)
	body := map[string]any{"features": st, "can_edit": canEdit && s.Settings != nil, "appliance_off": nonNil(sw.Appliance)}
	if err != nil {
		body["switches_unavailable"] = true
	}
	// A company daily budget that has stopped the AI (P2-19) reads as every feature off "by budget"
	// until midnight UTC, so runtimes that ask first (the voice agent) send calls straight to people.
	if s.Meter != nil {
		if b := s.Meter.CompanyStopped(ctx, tid); b != nil {
			for i := range st {
				if st[i].Enabled {
					st[i].Enabled, st[i].OffBy = false, features.ByBudget
				}
			}
			body["budget_stopped"] = b
			body["resets_at"] = s.Meter.NextReset()
		}
	}
	return body
}

func nonNil(v []string) []string {
	if v == nil {
		return []string{}
	}
	return v
}

var noSwitches = &features.Switches{}

func (s *Server) switches() *features.Switches {
	if s.Features == nil {
		return noSwitches
	}
	return s.Features
}

func (s *Server) getFeatures(w http.ResponseWriter, r *http.Request) {
	c := claimsFrom(r.Context())
	canEdit := c != nil && !c.IsService() && (c.HasRole("tenant_admin") || c.HasRole("platform_admin"))
	writeJSON(w, 200, s.featuresBody(r.Context(), r.PathValue("tenant_id"), canEdit))
}

type featuresPut struct {
	Off []string `json:"off"`
}

func (s *Server) readFeaturesPut(w http.ResponseWriter, r *http.Request) ([]string, bool) {
	if s.Settings == nil || s.Settings.Store == nil {
		problem(w, 503, "no_database", "Switches cannot be saved", "The AI gateway runs without a database; use AI_GATEWAY_FEATURES_OFF.", nil)
		return nil, false
	}
	var body featuresPut
	if err := decode(r, &body); err != nil || body.Off == nil {
		problem(w, 400, "invalid_body", "Invalid request body", `send {"off": [feature ids]}`, nil)
		return nil, false
	}
	for _, id := range body.Off {
		if !features.Known(id) {
			problem(w, 422, "unknown_feature", "Unknown AI feature", id, map[string]any{"errors": []map[string]string{{"field": "off", "message": "unknown feature " + id}}})
			return nil, false
		}
	}
	return features.Clean(body.Off), true
}

func by(r *http.Request) *string {
	if c := claimsFrom(r.Context()); c != nil && config.IsUUID(c.Subject) {
		v := c.Subject
		return &v
	}
	return nil
}

func (s *Server) putFeatures(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	off, ok := s.readFeaturesPut(w, r)
	if !ok {
		return
	}
	err := s.Settings.Store.Tx(r.Context(), settings.Scope{TenantID: tid}, func(tx pgx.Tx) error {
		return settings.SetTenantFeaturesOff(r.Context(), tx, tid, off, by(r))
	})
	if err != nil {
		s.logger().Error("save AI switches", "tenant_id", tid, "err", err)
		problem(w, 503, "save_failed", "Switches not saved", "The database did not accept the change.", nil)
		return
	}
	s.switches().Forget(tid)
	s.Events.Publish(r.Context(), tid, "features.changed", correlationID(r), "tenant/"+tid, map[string]any{"scope": "company", "features_off": off, "by": claimsFrom(r.Context()).Subject})
	writeJSON(w, 200, s.featuresBody(r.Context(), tid, true))
}

func (s *Server) platformFeaturesOff(ctx context.Context) ([]string, error) {
	var site []string
	err := s.Settings.Store.Tx(ctx, settings.Scope{Platform: true}, func(tx pgx.Tx) error {
		var err error
		site, _, err = settings.FeaturesOff(ctx, tx, "")
		return err
	})
	return site, err
}

func (s *Server) getPlatformFeatures(w http.ResponseWriter, r *http.Request) {
	sw := s.switches()
	var site []string
	unavailable := false
	if s.Settings != nil && s.Settings.Store != nil {
		var err error
		if site, err = s.platformFeaturesOff(r.Context()); err != nil {
			unavailable = true
		}
	}
	body := map[string]any{"features": sw.SiteStates(site), "can_edit": s.Settings != nil && s.Settings.Store != nil, "appliance_off": nonNil(sw.Appliance)}
	if unavailable {
		body["switches_unavailable"] = true
	}
	writeJSON(w, 200, body)
}

func (s *Server) putPlatformFeatures(w http.ResponseWriter, r *http.Request) {
	off, ok := s.readFeaturesPut(w, r)
	if !ok {
		return
	}
	err := s.Settings.Store.Tx(r.Context(), settings.Scope{Platform: true}, func(tx pgx.Tx) error {
		return settings.SetPlatformFeaturesOff(r.Context(), tx, off, by(r))
	})
	if err != nil {
		s.logger().Error("save site AI switches", "err", err)
		problem(w, 503, "save_failed", "Switches not saved", "The database did not accept the change.", nil)
		return
	}
	s.switches().Forget("")
	s.Events.Publish(r.Context(), "platform", "features.changed", correlationID(r), "platform", map[string]any{"scope": "site", "features_off": off, "by": claimsFrom(r.Context()).Subject})
	s.getPlatformFeatures(w, r)
}
