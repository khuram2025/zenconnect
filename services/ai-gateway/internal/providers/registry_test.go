package providers

import (
	"testing"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/config"
)

func TestBuildSkipsMissingKeys(t *testing.T) {
	cfgs := map[string]config.ProviderConfig{
		"claude": {Type: "anthropic", APIKeyEnv: "ANTHROPIC_API_KEY"},
		"openai": {Type: "openai", BaseURL: "https://api.openai.com/v1", APIKeyEnv: "OPENAI_API_KEY"},
		"vllm":   {Type: "openai", BaseURL: "http://127.0.0.1:8000/v1", Locality: "local"},
		"mock":   {Type: "mock"},
	}
	env := map[string]string{"OPENAI_API_KEY": "sk-test"}
	provs, missing := Build(cfgs, func(k string) string { return env[k] })
	if _, ok := provs["claude"]; ok || missing["claude"] == "" {
		t.Error("claude should be disabled without a key")
	}
	for _, n := range []string{"openai", "vllm", "mock"} {
		if _, ok := provs[n]; !ok {
			t.Errorf("%s missing", n)
		}
	}
	if provs["vllm"].Locality() != "local" {
		t.Error("vllm locality")
	}
}
