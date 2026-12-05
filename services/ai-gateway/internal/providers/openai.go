package providers

import (
	"context"
	"encoding/json"
	"net/http"
	"sort"
	"strings"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
)

// OpenAICompat speaks the OpenAI Chat Completions wire format. The same
// adapter serves OpenAI, Azure OpenAI and every OpenAI-compatible server:
// vLLM, Ollama (/v1), llama.cpp server, TGI, NVIDIA NIM, Groq, DeepSeek,
// Mistral, xAI.
type OpenAICompat struct {
	name     string
	locality ai.Locality
	baseURL  string // e.g. https://api.openai.com/v1 or http://127.0.0.1:11434/v1
	apiKey   string
	// authHeader is "bearer" (Authorization: Bearer) or "api-key" (Azure).
	authHeader string
	// query is appended to the URL (Azure needs api-version=...).
	query string
	// maxTokensField is "max_tokens" (most servers) or "max_completion_tokens".
	maxTokensField string
	hc             *http.Client
}

// OpenAICompatConfig configures an OpenAICompat provider.
type OpenAICompatConfig struct {
	Name           string
	Locality       ai.Locality
	BaseURL        string
	APIKey         string
	AuthHeader     string
	Query          string
	MaxTokensField string
	HTTPClient     *http.Client
}

func NewOpenAICompat(c OpenAICompatConfig) *OpenAICompat {
	p := &OpenAICompat{
		name: c.Name, locality: c.Locality, baseURL: strings.TrimRight(c.BaseURL, "/"),
		apiKey: c.APIKey, authHeader: c.AuthHeader, query: c.Query,
		maxTokensField: c.MaxTokensField, hc: c.HTTPClient,
	}
	if p.authHeader == "" {
		p.authHeader = "bearer"
	}
	if p.maxTokensField == "" {
		p.maxTokensField = "max_tokens"
	}
	if p.hc == nil {
		p.hc = http.DefaultClient
	}
	return p
}

func (p *OpenAICompat) Name() string          { return p.name }
func (p *OpenAICompat) Locality() ai.Locality { return p.locality }

type oaMessage struct {
	Role       string       `json:"role"`
	Content    *string      `json:"content"`
	ToolCalls  []oaToolCall `json:"tool_calls,omitempty"`
	ToolCallID string       `json:"tool_call_id,omitempty"`
}

type oaToolCall struct {
	Index    *int   `json:"index,omitempty"`
	ID       string `json:"id,omitempty"`
	Type     string `json:"type,omitempty"`
	Function struct {
		Name      string `json:"name,omitempty"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

type oaUsage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
}

type oaResponse struct {
	Model   string `json:"model"`
	Choices []struct {
		Message      oaMessage `json:"message"`
		Delta        oaMessage `json:"delta"`
		FinishReason *string   `json:"finish_reason"`
	} `json:"choices"`
	Usage *oaUsage `json:"usage"`
}

func (p *OpenAICompat) body(req ai.Request, stream bool) map[string]any {
	msgs := make([]oaMessage, 0, len(req.Messages)+1)
	if req.System != "" {
		s := req.System
		msgs = append(msgs, oaMessage{Role: "system", Content: &s})
	}
	for _, m := range req.Messages {
		content := m.Content
		om := oaMessage{Role: m.Role, Content: &content}
		switch m.Role {
		case ai.RoleAssistant:
			for _, tc := range m.ToolCalls {
				var c oaToolCall
				c.ID, c.Type = tc.ID, "function"
				c.Function.Name, c.Function.Arguments = tc.Name, string(tc.Arguments)
				om.ToolCalls = append(om.ToolCalls, c)
			}
			if content == "" && len(om.ToolCalls) > 0 {
				om.Content = nil
			}
		case ai.RoleTool:
			om.ToolCallID = m.ToolCallID
		}
		msgs = append(msgs, om)
	}
	b := map[string]any{"model": req.Model, "messages": msgs}
	if req.MaxTokens > 0 {
		b[p.maxTokensField] = req.MaxTokens
	}
	if req.Temperature != nil {
		b["temperature"] = *req.Temperature
	}
	if req.JSONMode {
		b["response_format"] = map[string]any{"type": "json_object"}
	}
	// Reasoning depth from the route target's options: OpenAI and most compatible
	// servers take reasoning_effort; OpenRouter takes a reasoning object.
	if v := optString(req.Options, "reasoning_effort", ""); v != "" {
		b["reasoning_effort"] = v
	}
	if v, ok := req.Options["reasoning"].(map[string]any); ok {
		b["reasoning"] = v
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			tools = append(tools, map[string]any{"type": "function", "function": map[string]any{
				"name": t.Name, "description": t.Description, "parameters": t.Parameters,
			}})
		}
		b["tools"] = tools
	}
	if stream {
		b["stream"] = true
		b["stream_options"] = map[string]any{"include_usage": true}
	}
	return b
}

func (p *OpenAICompat) url() string {
	u := p.baseURL + "/chat/completions"
	if p.query != "" {
		u += "?" + p.query
	}
	return u
}

func (p *OpenAICompat) headers() map[string]string {
	h := map[string]string{}
	if p.apiKey != "" {
		if p.authHeader == "api-key" {
			h["api-key"] = p.apiKey
		} else {
			h["Authorization"] = "Bearer " + p.apiKey
		}
	}
	return h
}

func (p *OpenAICompat) Complete(ctx context.Context, req ai.Request) (*ai.Response, error) {
	resp, err := postJSON(ctx, p.hc, p.name, p.url(), p.headers(), p.body(req, false))
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var r oaResponse
	if err := json.NewDecoder(resp.Body).Decode(&r); err != nil {
		return nil, errf(p.name, "decode: %v", err)
	}
	if len(r.Choices) == 0 {
		return nil, errf(p.name, "no choices in response")
	}
	c := r.Choices[0]
	out := &ai.Response{Provider: p.name, Model: req.Model}
	if c.Message.Content != nil {
		out.Text = *c.Message.Content
	}
	for _, tc := range c.Message.ToolCalls {
		out.ToolCalls = append(out.ToolCalls, ai.ToolCall{ID: tc.ID, Name: tc.Function.Name, Arguments: argsOrEmpty(tc.Function.Arguments)})
	}
	if c.FinishReason != nil {
		out.StopReason = normalizeStop(*c.FinishReason)
	}
	if r.Usage != nil {
		out.Usage = ai.Usage{InputTokens: r.Usage.PromptTokens, OutputTokens: r.Usage.CompletionTokens}
	}
	return out, nil
}

func (p *OpenAICompat) Stream(ctx context.Context, req ai.Request, emit func(string) error) (*ai.Response, error) {
	resp, err := postJSON(ctx, p.hc, p.name, p.url(), p.headers(), p.body(req, true))
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	out := &ai.Response{Provider: p.name, Model: req.Model}
	var text strings.Builder
	type partial struct {
		id, name string
		args     strings.Builder
	}
	calls := map[int]*partial{}
	err = readSSE(resp.Body, func(_ string, data []byte) error {
		var r oaResponse
		if err := json.Unmarshal(data, &r); err != nil {
			return errf(p.name, "decode chunk: %v", err)
		}
		if r.Usage != nil {
			out.Usage = ai.Usage{InputTokens: r.Usage.PromptTokens, OutputTokens: r.Usage.CompletionTokens}
		}
		for _, c := range r.Choices {
			if c.Delta.Content != nil && *c.Delta.Content != "" {
				text.WriteString(*c.Delta.Content)
				if err := emit(*c.Delta.Content); err != nil {
					return err
				}
			}
			for i, tc := range c.Delta.ToolCalls {
				idx := i
				if tc.Index != nil {
					idx = *tc.Index
				}
				pc := calls[idx]
				if pc == nil {
					pc = &partial{}
					calls[idx] = pc
				}
				if tc.ID != "" {
					pc.id = tc.ID
				}
				if tc.Function.Name != "" {
					pc.name = tc.Function.Name
				}
				pc.args.WriteString(tc.Function.Arguments)
			}
			if c.FinishReason != nil {
				out.StopReason = normalizeStop(*c.FinishReason)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	out.Text = text.String()
	idxs := make([]int, 0, len(calls))
	for i := range calls {
		idxs = append(idxs, i)
	}
	sort.Ints(idxs)
	for _, i := range idxs {
		pc := calls[i]
		out.ToolCalls = append(out.ToolCalls, ai.ToolCall{ID: pc.id, Name: pc.name, Arguments: argsOrEmpty(pc.args.String())})
	}
	return out, nil
}

// normalizeStop maps vendor stop reasons onto: end_turn, tool_use, max_tokens, refusal, other.
func normalizeStop(s string) string {
	switch strings.ToLower(s) {
	case "stop", "end_turn", "stop_sequence":
		return "end_turn"
	case "tool_calls", "function_call", "tool_use":
		return "tool_use"
	case "length", "max_tokens":
		return "max_tokens"
	case "content_filter", "refusal", "safety", "recitation", "prohibited_content", "blocklist", "spii":
		return "refusal"
	default:
		return "other"
	}
}
