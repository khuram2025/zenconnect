package config

import (
	"strings"
	"testing"
)

func TestDevPolicyFileLoads(t *testing.T) {
	l, err := Load("../../config/policy.dev.json")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := l.Tenant("6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"); !ok {
		t.Error("default tenant policy not applied")
	}
	s, _ := l.Tenant("00000000-0000-4000-8000-00000000a1a1")
	if !s.OnPremOnly {
		t.Error("sovereign tenant")
	}
	if l.Providers["vllm"].LocalityOf() != "local" || l.Providers["claude"].LocalityOf() != "cloud" {
		t.Error("locality")
	}
}

func TestRejectsBadConfig(t *testing.T) {
	bad := map[string]string{
		"unknown field":    `{"providers": {}, "tenants": {}, "oops": 1}`,
		"bad provider":     `{"providers": {"x": {"type": "magic"}}, "tenants": {}}`,
		"openai no url":    `{"providers": {"x": {"type": "openai"}}, "tenants": {}}`,
		"tenant not uuid":  `{"providers": {"m": {"type": "mock"}}, "tenants": {"acme": {"routes": {"default": {"targets": [{"provider": "m", "model": "x"}]}}}}}`,
		"no default route": `{"providers": {"m": {"type": "mock"}}, "tenants": {"default": {"routes": {"fast": {"targets": [{"provider": "m", "model": "x"}]}}}}}`,
		"unknown provider": `{"providers": {}, "tenants": {"default": {"routes": {"default": {"targets": [{"provider": "nope", "model": "x"}]}}}}}`,
		"bad category":     `{"providers": {"m": {"type": "mock"}}, "tenants": {"default": {"redact_before_cloud": ["dna"], "routes": {"default": {"targets": [{"provider": "m", "model": "x"}]}}}}}`,
		"bad tool policy":  `{"providers": {"m": {"type": "mock"}}, "tenants": {"default": {"routes": {"default": {"targets": [{"provider": "m", "model": "x"}]}}, "tool_policy": {"tools": {"t": {"schema": {"anyOf": []}}}}}}}`,
	}
	for name, doc := range bad {
		if _, err := Parse([]byte(doc)); err == nil {
			t.Errorf("%s: accepted", name)
		} else if strings.TrimSpace(err.Error()) == "" {
			t.Errorf("%s: empty error", name)
		}
	}
}
