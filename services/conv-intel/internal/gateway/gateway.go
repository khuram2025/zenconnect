// Package gateway calls services/ai-gateway, which every model call in
// ZenConnect goes through (provider routing, redaction before cloud models,
// injection filtering, budgets).
package gateway

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/auth"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/speech"
)

// TokenSource returns a bearer token for a tenant.
type TokenSource func(tenantID string) (string, error)

// StaticToken always returns the same token (tests only: the service signs its
// own short-lived tokens, ADR 0025).
func StaticToken(tok string) TokenSource {
	return func(string) (string, error) { return tok, nil }
}

// SigningKey mints a 60-second service token (sub=service:conv-intel,
// aud=ai-gateway) for each call. The key's public half must be in the JWKS
// the gateway trusts; until web-admin publishes service keys, this is for
// dev setups where the gateway reads a JWKS file.
func SigningKey(path, kid string) (TokenSource, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return SigningKeyHex(string(b), kid)
}

// SigningKeyHex is SigningKey with the hex Ed25519 seed given directly
// (AI_GATEWAY_SIGNING_KEY, from an env file).
func SigningKeyHex(hexSeed, kid string) (TokenSource, error) {
	return SigningKeyHexFor(hexSeed, kid, "ai-gateway")
}

// SigningKeyHexFor mints the same 60-second service tokens for another
// audience: integrations accepts conv-intel's key for copilot actions (P2-11).
func SigningKeyHexFor(hexSeed, kid, aud string) (TokenSource, error) {
	seed, err := hex.DecodeString(strings.TrimSpace(hexSeed))
	if err != nil || len(seed) != ed25519.SeedSize {
		return nil, errors.New("signing key: want a hex Ed25519 seed")
	}
	priv := ed25519.NewKeyFromSeed(seed)
	return func(tid string) (string, error) {
		now := time.Now()
		return auth.Mint(priv, kid, map[string]any{
			"iss": "zenconnect", "sub": "service:conv-intel", "aud": aud, "tid": tid,
			"iat": now.Unix(), "exp": now.Add(60 * time.Second).Unix(), "jti": fmt.Sprint(now.UnixNano()),
		})
	}, nil
}

// Client calls POST /api/v1/tenants/{tid}/ai/chat.
type Client struct {
	BaseURL string
	Token   TokenSource
	HTTP    *http.Client
}

// Request is one JSON-mode turn.
type Request struct {
	TenantID       string
	ConversationID string
	CorrelationID  string
	Route          string
	System         string
	User           string
	MaxTokens      int
}

// Reply is the gateway's answer.
type Reply struct {
	Text     string
	Provider string
	Model    string
	CostUSD  float64
}

// Mock reports whether the answer came from the gateway's offline mock
// (which echoes rather than reasons), so callers fall back to their own
// deterministic logic.
func (r Reply) Mock() bool { return strings.HasPrefix(r.Provider, "mock") }

// ErrDisabled means no gateway is configured.
var ErrDisabled = errors.New("ai gateway not configured")

// Problem is the gateway's RFC 9457 error.
type Problem struct {
	Status   int    `json:"status"`
	Code     string `json:"code"`
	Detail   string `json:"detail"`
	Fallback any    `json:"fallback,omitempty"`
}

func (p *Problem) Error() string {
	return fmt.Sprintf("ai gateway %d %s: %s", p.Status, p.Code, p.Detail)
}

// JSON runs one turn asking for a JSON object.
func (c *Client) JSON(ctx context.Context, r Request) (Reply, error) {
	if c == nil || c.BaseURL == "" {
		return Reply{}, ErrDisabled
	}
	body := map[string]any{
		"conversation_id":   r.ConversationID,
		"route":             r.Route,
		"system":            r.System,
		"messages":          []map[string]string{{"role": "user", "content": r.User}},
		"response_format":   map[string]string{"type": "json_object"},
		"max_output_tokens": r.MaxTokens,
	}
	b, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		strings.TrimRight(c.BaseURL, "/")+"/api/v1/tenants/"+r.TenantID+"/ai/chat", bytes.NewReader(b))
	if err != nil {
		return Reply{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	if r.CorrelationID != "" {
		req.Header.Set("X-Correlation-Id", r.CorrelationID)
	}
	if c.Token != nil {
		tok, err := c.Token(r.TenantID)
		if err != nil {
			return Reply{}, fmt.Errorf("ai gateway token: %w", err)
		}
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
	hc := c.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: 60 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return Reply{}, fmt.Errorf("ai gateway: %w", err)
	}
	defer resp.Body.Close()
	rb, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode != 200 {
		p := &Problem{Status: resp.StatusCode}
		_ = json.Unmarshal(rb, p)
		return Reply{}, p
	}
	var out struct {
		OutputText string  `json:"output_text"`
		Provider   string  `json:"provider"`
		Model      string  `json:"model"`
		CostUSD    float64 `json:"cost_usd"`
		StopReason string  `json:"stop_reason"`
	}
	if err := json.Unmarshal(rb, &out); err != nil {
		return Reply{}, fmt.Errorf("ai gateway: %w", err)
	}
	if out.StopReason == "blocked" || out.StopReason == "refusal" {
		return Reply{Provider: out.Provider, Model: out.Model}, fmt.Errorf("ai gateway: %s", out.StopReason)
	}
	return Reply{Text: out.OutputText, Provider: out.Provider, Model: out.Model, CostUSD: out.CostUSD}, nil
}

// SpeechTargets reads the speech provider picks for stt-live or stt-batch from
// the console's AI settings (GET /api/v1/tenants/{tid}/ai/speech/{task}). A 404
// means none were picked: (nil, nil). The answer holds API keys: callers must
// not log it.
func (c *Client) SpeechTargets(ctx context.Context, tid, task string) ([]speech.Target, error) {
	if c == nil || c.BaseURL == "" {
		return nil, ErrDisabled
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet,
		strings.TrimRight(c.BaseURL, "/")+"/api/v1/tenants/"+tid+"/ai/speech/"+task, nil)
	if err != nil {
		return nil, err
	}
	if c.Token != nil {
		tok, err := c.Token(tid)
		if err != nil {
			return nil, fmt.Errorf("ai gateway token: %w", err)
		}
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
	hc := c.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: 10 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return nil, fmt.Errorf("ai gateway: %w", err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	switch {
	case resp.StatusCode == http.StatusNotFound:
		return nil, nil
	case resp.StatusCode != http.StatusOK:
		return nil, fmt.Errorf("ai gateway speech settings: status %d", resp.StatusCode)
	}
	var out struct {
		Targets []speech.Target `json:"targets"`
	}
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, fmt.Errorf("ai gateway speech settings: bad answer")
	}
	return out.Targets, nil
}

// Person is the signed-in user a copilot action runs for (P2-11).
type Person struct {
	UserID string   `json:"user_id"`
	Roles  []string `json:"roles"`
}

// Approval is a person's approval of one tool call.
type Approval struct {
	Role string `json:"role"`
	By   string `json:"by"`
}

// AuthorizeRequest is the binding check before an action runs.
type AuthorizeRequest struct {
	TenantID        string
	ConversationID  string
	ToolCallID      string
	Tool            string
	Arguments       json.RawMessage
	CallerConfirmed bool
	Approvals       []Approval
	OnBehalfOf      *Person
}

// Decision is the gateway's verdict and, on allow, the single-use action grant.
type Decision struct {
	Decision      string          `json:"decision"`
	Required      string          `json:"required_effect"`
	Reasons       []string        `json:"reasons"`
	ApproverRoles []string        `json:"approver_roles"`
	Arguments     json.RawMessage `json:"arguments"`
	Grant         string          `json:"-"`
	GrantID       string          `json:"-"`
}

// Authorize calls POST /api/v1/tenants/{tid}/ai/tool_authorizations.
func (c *Client) Authorize(ctx context.Context, r AuthorizeRequest) (Decision, error) {
	if c == nil || c.BaseURL == "" {
		return Decision{}, ErrDisabled
	}
	cc := map[string]any{"caller_confirmed": r.CallerConfirmed}
	if len(r.Approvals) > 0 {
		cc["approvals"] = r.Approvals
	}
	if r.OnBehalfOf != nil {
		cc["on_behalf_of"] = r.OnBehalfOf
	}
	body, _ := json.Marshal(map[string]any{"conversation_id": r.ConversationID,
		"tool_call": map[string]any{"id": r.ToolCallID, "name": r.Tool, "arguments": r.Arguments}, "context": cc})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		strings.TrimRight(c.BaseURL, "/")+"/api/v1/tenants/"+r.TenantID+"/ai/tool_authorizations", bytes.NewReader(body))
	if err != nil {
		return Decision{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Correlation-Id", r.ConversationID)
	if c.Token != nil {
		tok, err := c.Token(r.TenantID)
		if err != nil {
			return Decision{}, fmt.Errorf("ai gateway token: %w", err)
		}
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
	hc := c.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: 10 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return Decision{}, fmt.Errorf("ai gateway: %w", err)
	}
	defer resp.Body.Close()
	rb, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != 200 {
		p := &Problem{Status: resp.StatusCode}
		_ = json.Unmarshal(rb, p)
		return Decision{}, p
	}
	var out struct {
		Policy  Decision `json:"policy"`
		Grant   string   `json:"grant"`
		GrantID string   `json:"grant_id"`
	}
	if err := json.Unmarshal(rb, &out); err != nil || out.Policy.Decision == "" {
		return Decision{}, fmt.Errorf("ai gateway: bad authorization answer")
	}
	out.Policy.Grant, out.Policy.GrantID = out.Grant, out.GrantID
	return out.Policy, nil
}
