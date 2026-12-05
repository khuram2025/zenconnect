// Package config loads the gateway's provider, pricing and tenant policy file.
// API keys are never in the file: each provider names the environment
// variable that holds its key.
package config

import (
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/guard"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/policy"
)

// File is the on-disk policy file.
type File struct {
	Providers map[string]ProviderConfig `json:"providers"`
	// Pricing is keyed by "<provider>/<model>". Unknown pairs cost 0 and are
	// reported as unpriced in the usage event.
	Pricing map[string]Price        `json:"pricing"`
	Tenants map[string]TenantConfig `json:"tenants"`
}

// ProviderConfig describes one model backend.
type ProviderConfig struct {
	Type           string `json:"type"` // anthropic | openai | gemini | mock
	BaseURL        string `json:"base_url,omitempty"`
	APIKeyEnv      string `json:"api_key_env,omitempty"`
	Locality       string `json:"locality,omitempty"`    // local | cloud (default: cloud, mock: local)
	AuthHeader     string `json:"auth_header,omitempty"` // openai: bearer | api-key
	Query          string `json:"query,omitempty"`       // openai: e.g. api-version=2024-10-21
	MaxTokensField string `json:"max_tokens_field,omitempty"`
	// Mock only: simulate an outage with this HTTP status, or slowness.
	MockFailStatus int `json:"mock_fail_status,omitempty"`
	MockLatencyMS  int `json:"mock_latency_ms,omitempty"`
}

// Price is USD per million tokens.
type Price struct {
	InputPerMTok  float64 `json:"input_per_mtok"`
	OutputPerMTok float64 `json:"output_per_mtok"`
}

// TenantConfig is one tenant's AI policy.
type TenantConfig struct {
	Name string `json:"name,omitempty"`
	// OnPremOnly: prompts never leave the appliance; cloud providers are skipped.
	OnPremOnly bool `json:"on_prem_only,omitempty"`
	// RedactBeforeCloud lists the categories removed from every message sent
	// to a cloud provider. nil means the default (card, iban, national_id).
	RedactBeforeCloud []string `json:"redact_before_cloud,omitempty"`
	// RedactBeforeLocal is the same for on-premises models. Default: card.
	RedactBeforeLocal []string `json:"redact_before_local,omitempty"`
	// AuditContent: "redacted" (default) stores fully redacted prompt and
	// answer text in the audit event; "none" stores only metadata.
	AuditContent string `json:"audit_content,omitempty"`
	// Injection: "block" (default) withholds tool output that looks like
	// instructions; "flag" only records it.
	Injection      string           `json:"injection,omitempty"`
	DenyTopics     []string         `json:"deny_topics,omitempty"`
	RefusalMessage string           `json:"refusal_message,omitempty"`
	Routes         map[string]Route `json:"routes"`
	Limits         Limits           `json:"limits"`
	ToolPolicy     policy.Config    `json:"tool_policy"`
}

// Limits are hard caps enforced before a model is called.
type Limits struct {
	MonthlyBudgetUSD          float64 `json:"monthly_budget_usd,omitempty"`
	MaxCostPerConversationUSD float64 `json:"max_cost_per_conversation_usd,omitempty"`
	MaxTurnsPerConversation   int     `json:"max_turns_per_conversation,omitempty"`
	MaxOutputTokens           int     `json:"max_output_tokens,omitempty"`
}

// Route is an ordered failover chain.
type Route struct {
	Targets             []Target  `json:"targets"`
	AttemptTimeoutMS    int       `json:"attempt_timeout_ms,omitempty"`
	FirstTokenTimeoutMS int       `json:"first_token_timeout_ms,omitempty"`
	Fallback            *Fallback `json:"fallback,omitempty"`
}

// Target is one provider+model in a chain.
type Target struct {
	Provider string         `json:"provider"`
	Model    string         `json:"model"`
	Options  map[string]any `json:"options,omitempty"`
	// Instance is set for targets that come from admin-console settings (a
	// tenant or platform key) rather than the policy file; Provider is then
	// "cred:<credential id>", which keys the circuit breaker.
	Instance ai.Provider `json:"-"`
}

// Fallback is the deterministic, non-AI next step when every target fails,
// e.g. {"action": "human_queue", "target": "support"} or {"action": "dtmf_menu"}.
type Fallback struct {
	Action string `json:"action"`
	Target string `json:"target,omitempty"`
}

func (r Route) AttemptTimeout() time.Duration {
	if r.AttemptTimeoutMS <= 0 {
		return 15 * time.Second
	}
	return time.Duration(r.AttemptTimeoutMS) * time.Millisecond
}

func (r Route) FirstTokenTimeout() time.Duration {
	if r.FirstTokenTimeoutMS <= 0 {
		return r.AttemptTimeout()
	}
	return time.Duration(r.FirstTokenTimeoutMS) * time.Millisecond
}

// Tenant is a validated tenant policy with its compiled tool engine.
type Tenant struct {
	ID string
	TenantConfig
	Engine *policy.Engine
}

// Loaded is the validated configuration.
type Loaded struct {
	Providers map[string]ProviderConfig
	Pricing   map[string]Price
	Tenants   map[string]*Tenant
}

var uuidRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// IsUUID reports whether s is a lower-case UUID as used for tenant IDs.
func IsUUID(s string) bool { return uuidRe.MatchString(s) }

// Load reads and validates a policy file.
func Load(path string) (*Loaded, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return Parse(b)
}

// Parse validates a policy document.
func Parse(b []byte) (*Loaded, error) {
	var f File
	dec := json.NewDecoder(strings.NewReader(string(b)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&f); err != nil {
		return nil, fmt.Errorf("policy file: %w", err)
	}
	l := &Loaded{Providers: f.Providers, Pricing: f.Pricing, Tenants: map[string]*Tenant{}}
	if l.Pricing == nil {
		l.Pricing = map[string]Price{}
	}
	for name, p := range f.Providers {
		switch p.Type {
		case "anthropic", "openai", "gemini", "mock":
		default:
			return nil, fmt.Errorf("provider %s: unknown type %q", name, p.Type)
		}
		if p.Locality != "" && p.Locality != string(ai.Local) && p.Locality != string(ai.Cloud) {
			return nil, fmt.Errorf("provider %s: locality must be local or cloud", name)
		}
		if p.Type == "openai" && p.BaseURL == "" {
			return nil, fmt.Errorf("provider %s: base_url is required", name)
		}
	}
	known := map[string]bool{}
	for _, c := range guard.AllCategories {
		known[c] = true
	}
	for id, tc := range f.Tenants {
		if id != "default" && !IsUUID(id) {
			return nil, fmt.Errorf("tenant key %q must be a tenant UUID or \"default\"", id)
		}
		if tc.RedactBeforeCloud == nil {
			tc.RedactBeforeCloud = []string{guard.Card, guard.IBAN, guard.NationalID}
		}
		if tc.RedactBeforeLocal == nil {
			tc.RedactBeforeLocal = []string{guard.Card}
		}
		for _, c := range append(append([]string{}, tc.RedactBeforeCloud...), tc.RedactBeforeLocal...) {
			if !known[c] {
				return nil, fmt.Errorf("tenant %s: unknown redaction category %q", id, c)
			}
		}
		if tc.AuditContent == "" {
			tc.AuditContent = "redacted"
		}
		if tc.AuditContent != "redacted" && tc.AuditContent != "none" {
			return nil, fmt.Errorf("tenant %s: audit_content must be redacted or none", id)
		}
		if tc.Injection == "" {
			tc.Injection = "block"
		}
		if tc.Injection != "block" && tc.Injection != "flag" {
			return nil, fmt.Errorf("tenant %s: injection must be block or flag", id)
		}
		if tc.RefusalMessage == "" {
			tc.RefusalMessage = "I'm sorry, I can't help with that topic. I can transfer you to a colleague."
		}
		if _, ok := tc.Routes["default"]; !ok {
			return nil, fmt.Errorf("tenant %s: a \"default\" route is required", id)
		}
		for rn, r := range tc.Routes {
			if len(r.Targets) == 0 {
				return nil, fmt.Errorf("tenant %s route %s: no targets", id, rn)
			}
			for _, t := range r.Targets {
				if _, ok := f.Providers[t.Provider]; !ok {
					return nil, fmt.Errorf("tenant %s route %s: unknown provider %q", id, rn, t.Provider)
				}
				if t.Model == "" {
					return nil, fmt.Errorf("tenant %s route %s: target %s has no model", id, rn, t.Provider)
				}
			}
		}
		eng, err := policy.Compile(tc.ToolPolicy)
		if err != nil {
			return nil, fmt.Errorf("tenant %s tool_policy: %w", id, err)
		}
		l.Tenants[id] = &Tenant{ID: id, TenantConfig: tc, Engine: eng}
	}
	return l, nil
}

// Tenant returns the policy for id, falling back to "default" if present.
func (l *Loaded) Tenant(id string) (*Tenant, bool) {
	if t, ok := l.Tenants[id]; ok {
		return t, true
	}
	if t, ok := l.Tenants["default"]; ok {
		return t, true
	}
	return nil, false
}

// LocalityOf returns a provider's configured locality.
func (p ProviderConfig) LocalityOf() ai.Locality {
	if p.Locality != "" {
		return ai.Locality(p.Locality)
	}
	if p.Type == "mock" {
		return ai.Local
	}
	return ai.Cloud
}
