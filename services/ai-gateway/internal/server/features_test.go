package server

import (
	"context"
	"testing"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/features"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/settings"
)

type fixedSource struct{ site, company []string }

func (f fixedSource) FeaturesOff(context.Context, string) ([]string, []string, error) {
	return f.site, f.company, nil
}

func TestFeatureSwitchesRefuseBeforeAnyModel(t *testing.T) {
	h := newHarness(t)
	h.s.Features = &features.Switches{Appliance: []string{"qa_score"}, Source: fixedSource{company: []string{"voice_agent"}}}
	voice := h.token(map[string]any{"sub": "service:voice-agent"})
	conv := h.token(map[string]any{"sub": "service:conv-intel"})

	// The voice agent's every route belongs to voice_agent, which the company turned off.
	resp, body := h.do("POST", chatPath(tenantA), voice, userMsg("hello"))
	if resp.StatusCode != 503 || body["code"] != "ai_feature_off" || body["feature"] != "voice_agent" || body["off_by"] != "company" {
		t.Fatalf("voice agent chat: %d %v", resp.StatusCode, body)
	}
	if fb, _ := body["fallback"].(map[string]any); fb["action"] != "human_queue" || fb["target"] != "support" {
		t.Fatalf("fallback %v", body["fallback"])
	}
	resp, body = h.do("POST", "/api/v1/tenants/"+tenantA+"/ai/tool_authorizations", voice,
		map[string]any{"conversation_id": "c1", "tool_call": map[string]any{"id": "t1", "name": "lookup_order", "arguments": map[string]any{}}})
	if resp.StatusCode != 503 || body["code"] != "ai_feature_off" {
		t.Fatalf("tool authorization: %d %v", resp.StatusCode, body)
	}
	// qa_score is off for the whole appliance; copilot is on.
	in := userMsg("score this")
	in["route"] = "qa-score"
	if resp, body := h.do("POST", chatPath(tenantA), conv, in); resp.StatusCode != 503 || body["off_by"] != "appliance" {
		t.Fatalf("qa-score: %d %v", resp.StatusCode, body)
	}
	in["route"] = "copilot"
	if resp, body := h.do("POST", chatPath(tenantA), conv, in); resp.StatusCode != 200 {
		t.Fatalf("copilot: %d %v", resp.StatusCode, body)
	}
	h.mu.Lock()
	n := len(h.seen["cloud"]) + len(h.seen["local"])
	h.mu.Unlock()
	if n != 1 {
		t.Fatalf("models called %d times, want 1 (copilot only)", n)
	}
}

func TestFeatureStatesAndSaveWithoutDatabase(t *testing.T) {
	h := newHarness(t)
	h.s.Features = &features.Switches{Source: fixedSource{site: []string{"copilot"}}}
	path := "/api/v1/tenants/" + tenantA + "/ai/features"
	agent := h.token(map[string]any{"sub": "user:9", "roles": []string{"agent"}})
	resp, body := h.do("GET", path, agent, nil)
	if resp.StatusCode != 200 || body["can_edit"] != false {
		t.Fatalf("GET as agent: %d %v", resp.StatusCode, body)
	}
	got := map[string]map[string]any{}
	for _, f := range body["features"].([]any) {
		m := f.(map[string]any)
		got[m["id"].(string)] = m
	}
	if len(got) != len(features.All) || got["copilot"]["enabled"] != false || got["copilot"]["off_by"] != "site" || got["voice_agent"]["enabled"] != true {
		t.Fatalf("states %v", got)
	}
	if resp, _ := h.do("PUT", path, agent, map[string]any{"off": []string{"copilot"}}); resp.StatusCode != 403 {
		t.Fatalf("PUT as agent: %d", resp.StatusCode)
	}
	admin := h.token(map[string]any{"sub": "user:1", "roles": []string{"tenant_admin"}})
	if resp, body := h.do("PUT", path, admin, map[string]any{"off": []string{"copilot"}}); resp.StatusCode != 503 || body["code"] != "no_database" {
		t.Fatalf("PUT without a database: %d %v", resp.StatusCode, body)
	}
	// No switches configured at all: everything on.
	h.s.Features = nil
	if resp, body := h.do("GET", path, agent, nil); resp.StatusCode != 200 || body["features"].([]any)[0].(map[string]any)["enabled"] != true {
		t.Fatalf("nil switches: %d %v", resp.StatusCode, body)
	}
}

func TestFeatureSwitchesSavedInTheDatabase(t *testing.T) {
	h := newSettingsHarness(t)
	h.s.Features = &features.Switches{Source: settingsSource(h)}
	pathA := "/api/v1/tenants/" + tenantA + "/ai/features"
	voiceA := h.token(map[string]any{"sub": "service:voice-agent"})
	voiceB := h.token(map[string]any{"sub": "service:voice-agent", "tid": tenantB})

	resp, body := h.do("PUT", pathA, h.tenantAdmin(), map[string]any{"off": []string{"voice_agent", "voice_agent"}})
	want(t, "company switch", resp, body, 200)
	if body["can_edit"] != true {
		t.Fatalf("can_edit %v", body)
	}
	if resp, body := h.do("POST", chatPath(tenantA), voiceA, userMsg("hi")); resp.StatusCode != 503 || body["off_by"] != "company" {
		t.Fatalf("tenant A voice: %d %v", resp.StatusCode, body)
	}
	if resp, body := h.do("POST", chatPath(tenantB), voiceB, userMsg("hi")); resp.StatusCode != 200 {
		t.Fatalf("tenant B voice must stay on: %d %v", resp.StatusCode, body)
	}
	if resp, body := h.do("PUT", pathA, h.tenantAdmin(), map[string]any{"off": []string{"nope"}}); resp.StatusCode != 422 {
		t.Fatalf("unknown feature: %d %v", resp.StatusCode, body)
	}
	// The site switch reaches every company; a company admin cannot change it.
	if resp, _ := h.do("PUT", "/api/v1/ai/platform/features", h.tenantAdmin(), map[string]any{"off": []string{"copilot"}}); resp.StatusCode != 403 {
		t.Fatalf("company admin on site switches: %d", resp.StatusCode)
	}
	resp, body = h.do("PUT", "/api/v1/ai/platform/features", h.site(), map[string]any{"off": []string{"copilot"}})
	want(t, "site switch", resp, body, 200)
	convB := h.token(map[string]any{"sub": "service:conv-intel", "tid": tenantB})
	in := userMsg("assist")
	in["route"] = "copilot"
	if resp, body := h.do("POST", chatPath(tenantB), convB, in); resp.StatusCode != 503 || body["off_by"] != "site" {
		t.Fatalf("tenant B copilot: %d %v", resp.StatusCode, body)
	}
	// Turning the company switch back on works at once (cache dropped on save).
	resp, body = h.do("PUT", pathA, h.tenantAdmin(), map[string]any{"off": []string{}})
	want(t, "company switch on", resp, body, 200)
	if resp, body := h.do("POST", chatPath(tenantA), voiceA, userMsg("hi")); resp.StatusCode != 200 {
		t.Fatalf("tenant A voice back on: %d %v", resp.StatusCode, body)
	}
	// The other AI settings are untouched by the switches.
	resp, body = h.do("GET", "/api/v1/tenants/"+tenantA+"/ai/settings", h.tenantAdmin(), nil)
	want(t, "settings", resp, body, 200)
}

func settingsSource(h *settingsHarness) features.Source {
	return settings.FeatureSource{Store: h.s.Settings.Store}
}
