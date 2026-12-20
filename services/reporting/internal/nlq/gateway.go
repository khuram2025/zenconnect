package nlq

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// The subset of the AI gateway API (services/ai-gateway/openapi.yaml) used here.

// Message is one conversation turn.
type Message struct {
	Role          string          `json:"role"`
	Content       string          `json:"content,omitempty"`
	ToolCalls     []ToolCall      `json:"tool_calls,omitempty"`
	ToolCallID    string          `json:"tool_call_id,omitempty"`
	Name          string          `json:"name,omitempty"`
	ProviderState json.RawMessage `json:"provider_state,omitempty"`
}

// Tool is offered to the model.
type Tool struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Parameters  map[string]any `json:"parameters"`
}

// ToolCall is a call the model proposed.
type ToolCall struct {
	ID        string          `json:"id,omitempty"`
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments,omitempty"`
	Policy    *Decision       `json:"policy,omitempty"`
}

// Decision is the gateway policy engine's verdict on a tool call.
type Decision struct {
	Decision   string          `json:"decision"`
	Reasons    []string        `json:"reasons,omitempty"`
	Violations []string        `json:"violations,omitempty"`
	Arguments  json.RawMessage `json:"arguments,omitempty"`
}

// ChatRequest is POST /api/v1/tenants/{tid}/ai/chat.
type ChatRequest struct {
	ConversationID  string    `json:"conversation_id,omitempty"`
	Route           string    `json:"route,omitempty"`
	System          string    `json:"system,omitempty"`
	Messages        []Message `json:"messages"`
	Tools           []Tool    `json:"tools,omitempty"`
	MaxOutputTokens int       `json:"max_output_tokens,omitempty"`
}

// ChatResponse is the gateway's reply.
type ChatResponse struct {
	ID            string          `json:"id"`
	OutputText    string          `json:"output_text"`
	ToolCalls     []ToolCall      `json:"tool_calls"`
	StopReason    string          `json:"stop_reason"`
	Provider      string          `json:"provider"`
	Model         string          `json:"model"`
	ProviderState json.RawMessage `json:"provider_state,omitempty"`
	Guardrails    struct {
		TopicBlocked string   `json:"topic_blocked,omitempty"`
		ToolsRemoved []string `json:"tools_removed,omitempty"`
	} `json:"guardrails"`
}

// Gateway sends chat turns.
type Gateway interface {
	Chat(ctx context.Context, tenantID, token string, req ChatRequest) (*ChatResponse, error)
}

// GatewayError is a non-2xx reply.
type GatewayError struct {
	Status int
	Code   string
	Detail string
}

func (e *GatewayError) Error() string {
	return fmt.Sprintf("AI gateway answered %d %s: %s", e.Status, e.Code, e.Detail)
}

// HTTPGateway calls services/ai-gateway over HTTP.
type HTTPGateway struct {
	BaseURL string
	Client  *http.Client
	// Sign mints reporting's own short-lived token (ADR 0025) when the request
	// carries none; web-admin normally forwards one minted for the asking user.
	Sign func(ctx context.Context, tenantID string) (string, error)
}

// Chat posts one turn.
func (g *HTTPGateway) Chat(ctx context.Context, tenantID, token string, req ChatRequest) (*ChatResponse, error) {
	if token == "" && g.Sign != nil {
		t, err := g.Sign(ctx, tenantID)
		if err != nil {
			return nil, err
		}
		token = t
	}
	if token == "" {
		return nil, errors.New("no AI gateway token: web-admin must send X-AI-Gateway-Token, or set AI_GATEWAY_SIGNING_KEY")
	}
	body, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	u := strings.TrimRight(g.BaseURL, "/") + "/api/v1/tenants/" + url.PathEscape(tenantID) + "/ai/chat"
	hr, err := http.NewRequestWithContext(ctx, http.MethodPost, u, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	hr.Header.Set("Content-Type", "application/json")
	hr.Header.Set("Authorization", "Bearer "+token)
	hr.Header.Set("X-Correlation-Id", req.ConversationID)
	c := g.Client
	if c == nil {
		c = &http.Client{Timeout: 90 * time.Second}
	}
	resp, err := c.Do(hr)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode/100 != 2 {
		var p struct {
			Code   string `json:"code"`
			Title  string `json:"title"`
			Detail string `json:"detail"`
		}
		_ = json.Unmarshal(b, &p)
		d := p.Detail
		if d == "" {
			d = p.Title
		}
		return nil, &GatewayError{Status: resp.StatusCode, Code: p.Code, Detail: d}
	}
	var out ChatResponse
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, fmt.Errorf("AI gateway reply: %w", err)
	}
	return &out, nil
}
