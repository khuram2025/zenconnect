// Package ai holds the provider-neutral request and response types that every
// model adapter translates to and from. Nothing in here knows about a vendor.
package ai

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
)

// Roles used in Message.Role.
const (
	RoleUser      = "user"
	RoleAssistant = "assistant"
	RoleTool      = "tool"
)

// Message is one conversation turn.
type Message struct {
	Role    string `json:"role"`
	Content string `json:"content,omitempty"`
	// ToolCalls are the calls an assistant turn asked for.
	ToolCalls []ToolCall `json:"tool_calls,omitempty"`
	// ToolCallID and Name identify the call a tool-result turn answers.
	ToolCallID string `json:"tool_call_id,omitempty"`
	Name       string `json:"name,omitempty"`
	// ProviderState is opaque provider data returned on an assistant turn
	// (for example Claude thinking blocks). Callers pass it back unchanged;
	// an adapter uses it only when the same provider serves the next turn.
	ProviderState *ProviderState `json:"provider_state,omitempty"`
}

// ProviderState carries an adapter's native form of an assistant turn.
type ProviderState struct {
	Provider string          `json:"provider"`
	Data     json.RawMessage `json:"data"`
}

// Tool is a function the model may ask to call. Parameters is a JSON Schema.
type Tool struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	Parameters  json.RawMessage `json:"parameters"`
}

// ToolCall is a call proposed by the model. Arguments is a JSON object.
type ToolCall struct {
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
}

// Request is what the router hands to a provider.
type Request struct {
	Model       string
	System      string
	Messages    []Message
	Tools       []Tool
	MaxTokens   int
	Temperature *float64
	// JSONMode asks for a JSON object answer where the provider supports it.
	JSONMode bool
	// Options are per-target provider settings from the routing config,
	// e.g. {"effort": "low"} for Claude.
	Options map[string]any
}

// Usage counts tokens for metering.
type Usage struct {
	InputTokens  int `json:"input_tokens"`
	OutputTokens int `json:"output_tokens"`
}

// Response is a provider's completed answer.
type Response struct {
	Text          string         `json:"text"`
	ToolCalls     []ToolCall     `json:"tool_calls,omitempty"`
	StopReason    string         `json:"stop_reason"`
	Usage         Usage          `json:"usage"`
	Provider      string         `json:"provider"`
	Model         string         `json:"model"`
	ProviderState *ProviderState `json:"provider_state,omitempty"`
}

// Locality says whether a provider runs on the appliance's own network.
type Locality string

const (
	Local Locality = "local"
	Cloud Locality = "cloud"
)

// Provider is one model backend. Implementations must be safe for concurrent use.
type Provider interface {
	Name() string
	Locality() Locality
	Complete(ctx context.Context, req Request) (*Response, error)
	// Stream calls emit for every text delta and returns the full response
	// (including tool calls and usage) at the end. If emit returns an error
	// the stream stops with that error.
	Stream(ctx context.Context, req Request, emit func(delta string) error) (*Response, error)
}

// ProviderError is returned by adapters for HTTP-level failures.
type ProviderError struct {
	Provider string
	Status   int
	Message  string
}

func (e *ProviderError) Error() string {
	return fmt.Sprintf("%s: status %d: %s", e.Provider, e.Status, e.Message)
}

// ErrUnavailable means a provider cannot be used (no key configured, etc.).
var ErrUnavailable = errors.New("provider unavailable")
