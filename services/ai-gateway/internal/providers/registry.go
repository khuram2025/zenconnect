package providers

import (
	"net"
	"net/http"
	"os"
	"time"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/config"
)

// Build creates providers from config. A cloud provider whose API key
// variable is unset is left out and reported in missing, so the gateway
// still starts (and routes to the next target) before keys are issued.
func Build(cfgs map[string]config.ProviderConfig, getenv func(string) string) (map[string]ai.Provider, map[string]string) {
	if getenv == nil {
		getenv = os.Getenv
	}
	hc := &http.Client{Transport: &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		MaxIdleConnsPerHost:   32,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: 60 * time.Second,
		ForceAttemptHTTP2:     true,
	}}
	out := map[string]ai.Provider{}
	missing := map[string]string{}
	for name, c := range cfgs {
		key := ""
		if c.APIKeyEnv != "" {
			key = getenv(c.APIKeyEnv)
		}
		needsKey := c.Type == "anthropic" || c.Type == "gemini" || (c.Type == "openai" && c.APIKeyEnv != "")
		if needsKey && key == "" {
			missing[name] = "environment variable " + c.APIKeyEnv + " is not set"
			continue
		}
		switch c.Type {
		case "anthropic":
			out[name] = NewAnthropic(name, c.BaseURL, key, hc)
		case "gemini":
			out[name] = NewGemini(name, c.BaseURL, key, hc)
		case "openai":
			out[name] = NewOpenAICompat(OpenAICompatConfig{
				Name: name, Locality: c.LocalityOf(), BaseURL: c.BaseURL, APIKey: key,
				AuthHeader: c.AuthHeader, Query: c.Query, MaxTokensField: c.MaxTokensField, HTTPClient: hc,
			})
		case "mock":
			m := NewMock(name, c.LocalityOf())
			m.FailStatus = c.MockFailStatus
			m.Latency = time.Duration(c.MockLatencyMS) * time.Millisecond
			out[name] = m
		}
	}
	return out, missing
}

// MockDisabledReason is logged for policy-file mock providers left out because
// AI_GATEWAY_ENABLE_MOCK_PROVIDER is not 1.
const MockDisabledReason = "mock provider gives fake answers; set AI_GATEWAY_ENABLE_MOCK_PROVIDER=1 to use it (dev and CI only)"

// DropMocks removes the policy file's mock providers from provs and records
// them in missing, so an installation with no real provider answers
// 503 providers_unavailable (with its fallback) instead of fake text.
func DropMocks(cfgs map[string]config.ProviderConfig, provs map[string]ai.Provider, missing map[string]string) {
	for name, c := range cfgs {
		if c.Type == "mock" {
			delete(provs, name)
			missing[name] = MockDisabledReason
		}
	}
}
