// Package bot runs the optional AI bot through services/ai-gateway (never a
// model provider directly). The bot hands the conversation to a person when it
// calls the transfer_to_agent tool, when the gateway answers with a
// human_queue fallback, or when the gateway cannot be reached (an offline
// appliance with no local model).
//
// The tenant's ai-gateway tool policy must list transfer_to_agent (effect
// allow); the gateway removes tools it does not know before the model sees them.
package bot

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

	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

// DefaultSystemPrompt is used when the account sets none.
const DefaultSystemPrompt = `You are the first-line assistant for this company's customer chat.
Answer briefly and politely in the customer's language (Arabic or English).
If you cannot help, the customer asks for a person, or the request needs account
access, call transfer_to_agent with a one-line summary. Never invent policies,
prices or account details.`

// Client calls POST /api/v1/tenants/{tid}/ai/chat.
type Client struct {
	BaseURL string
	// Token returns the bearer token (a service JWT for audience ai-gateway).
	Token func(ctx context.Context, tenantID string) (string, error)
	HTTP  *http.Client
}

type msg struct {
	Role       string     `json:"role"`
	Content    string     `json:"content,omitempty"`
	ToolCalls  []toolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
}

type toolCall struct {
	ID        string          `json:"id,omitempty"`
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments,omitempty"`
	Policy    *struct {
		Decision string `json:"decision"`
	} `json:"policy,omitempty"`
}

type chatRequest struct {
	ConversationID  string         `json:"conversation_id"`
	Route           string         `json:"route,omitempty"`
	System          string         `json:"system,omitempty"`
	Messages        []msg          `json:"messages"`
	Tools           []tool         `json:"tools,omitempty"`
	MaxOutputTokens int            `json:"max_output_tokens,omitempty"`
	Context         map[string]any `json:"context,omitempty"`
}

type tool struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Parameters  map[string]any `json:"parameters"`
}

type chatResponse struct {
	OutputText string     `json:"output_text"`
	ToolCalls  []toolCall `json:"tool_calls"`
	StopReason string     `json:"stop_reason"`
}

type problem struct {
	Code     string `json:"code"`
	Fallback *struct {
		Action string `json:"action"`
	} `json:"fallback"`
}

var transferTool = tool{
	Name:        "transfer_to_agent",
	Description: "Hand the conversation to a human agent.",
	Parameters: map[string]any{
		"type": "object", "additionalProperties": false,
		"properties": map[string]any{"summary": map[string]any{"type": "string", "maxLength": 500}},
	},
}

// Reply runs one bot turn.
func (c *Client) Reply(ctx context.Context, tid string, cfg model.BotConfig, conv model.Conversation, history []model.Message) (core.BotResult, error) {
	req := chatRequest{
		ConversationID: conv.ID, Route: cfg.Route, System: cfg.SystemPrompt, Tools: []tool{transferTool},
		MaxOutputTokens: 500, Context: map[string]any{"facts": map[string]any{"channel": conv.Channel}},
	}
	if req.Route == "" {
		req.Route = "chat"
	}
	if req.System == "" {
		req.System = DefaultSystemPrompt
	}
	for _, m := range history {
		if m.Text == "" {
			continue
		}
		switch m.Author {
		case "customer":
			req.Messages = append(req.Messages, msg{Role: "user", Content: m.Text})
		case "bot":
			req.Messages = append(req.Messages, msg{Role: "assistant", Content: m.Text})
		}
	}
	if len(req.Messages) == 0 || req.Messages[0].Role != "user" {
		// Providers need the conversation to start with the user.
		for len(req.Messages) > 0 && req.Messages[0].Role != "user" {
			req.Messages = req.Messages[1:]
		}
		if len(req.Messages) == 0 {
			return core.BotResult{Handover: true, Reason: "no_customer_text"}, nil
		}
	}
	body, _ := json.Marshal(req)
	u := strings.TrimRight(c.BaseURL, "/") + "/api/v1/tenants/" + url.PathEscape(tid) + "/ai/chat"
	hreq, err := http.NewRequestWithContext(ctx, http.MethodPost, u, bytes.NewReader(body))
	if err != nil {
		return core.BotResult{}, err
	}
	hreq.Header.Set("Content-Type", "application/json")
	hreq.Header.Set("X-Correlation-Id", conv.ID)
	if c.Token != nil {
		tok, err := c.Token(ctx, tid)
		if err != nil {
			return core.BotResult{}, err
		}
		if tok != "" {
			hreq.Header.Set("Authorization", "Bearer "+tok)
		}
	}
	hc := c.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: 20 * time.Second}
	}
	resp, err := hc.Do(hreq)
	if err != nil {
		return core.BotResult{}, fmt.Errorf("ai-gateway unreachable: %w", err)
	}
	defer resp.Body.Close()
	rb, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != 200 {
		var p problem
		_ = json.Unmarshal(rb, &p)
		if p.Fallback != nil {
			return core.BotResult{Handover: true, Reason: "gateway_fallback_" + p.Fallback.Action}, nil
		}
		return core.BotResult{}, fmt.Errorf("ai-gateway %d %s", resp.StatusCode, p.Code)
	}
	var cr chatResponse
	if err := json.Unmarshal(rb, &cr); err != nil {
		return core.BotResult{}, errors.New("ai-gateway sent an unreadable answer")
	}
	res := core.BotResult{Text: strings.TrimSpace(cr.OutputText)}
	for _, tc := range cr.ToolCalls {
		if tc.Name == transferTool.Name && (tc.Policy == nil || tc.Policy.Decision != "deny") {
			res.Handover, res.Reason = true, "transfer_to_agent"
		}
	}
	if cr.StopReason == "refusal" || cr.StopReason == "blocked" {
		res.Handover, res.Reason = true, "model_"+cr.StopReason
	}
	if res.Text == "" && !res.Handover {
		res.Handover, res.Reason = true, "empty_answer"
	}
	return res, nil
}
