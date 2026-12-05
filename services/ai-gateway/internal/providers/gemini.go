package providers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
)

// Gemini speaks the Google Gemini API (generateContent). Vertex AI uses the
// same body with a different base URL and OAuth; only the API-key form is
// wired here.
type Gemini struct {
	name    string
	baseURL string // https://generativelanguage.googleapis.com/v1beta
	apiKey  string
	hc      *http.Client
}

func NewGemini(name, baseURL, apiKey string, hc *http.Client) *Gemini {
	if baseURL == "" {
		baseURL = "https://generativelanguage.googleapis.com/v1beta"
	}
	if hc == nil {
		hc = http.DefaultClient
	}
	return &Gemini{name: name, baseURL: strings.TrimRight(baseURL, "/"), apiKey: apiKey, hc: hc}
}

func (g *Gemini) Name() string          { return g.name }
func (g *Gemini) Locality() ai.Locality { return ai.Cloud }

type gmPart struct {
	Text             string          `json:"text,omitempty"`
	FunctionCall     *gmFunctionCall `json:"functionCall,omitempty"`
	FunctionResponse *gmFunctionResp `json:"functionResponse,omitempty"`
	Thought          bool            `json:"thought,omitempty"`
	ThoughtSignature string          `json:"thoughtSignature,omitempty"`
}

type gmFunctionCall struct {
	ID   string          `json:"id,omitempty"`
	Name string          `json:"name"`
	Args json.RawMessage `json:"args,omitempty"`
}

type gmFunctionResp struct {
	ID       string          `json:"id,omitempty"`
	Name     string          `json:"name"`
	Response json.RawMessage `json:"response"`
}

type gmContent struct {
	Role  string   `json:"role"`
	Parts []gmPart `json:"parts"`
}

type gmResponse struct {
	Candidates []struct {
		Content      gmContent `json:"content"`
		FinishReason string    `json:"finishReason"`
	} `json:"candidates"`
	UsageMetadata *struct {
		PromptTokenCount     int `json:"promptTokenCount"`
		CandidatesTokenCount int `json:"candidatesTokenCount"`
		ThoughtsTokenCount   int `json:"thoughtsTokenCount"`
	} `json:"usageMetadata"`
}

func (g *Gemini) body(req ai.Request) map[string]any {
	names := toolNamesByCallID(req.Messages)
	var contents []gmContent
	add := func(role string, parts ...gmPart) {
		if n := len(contents); n > 0 && contents[n-1].Role == role {
			contents[n-1].Parts = append(contents[n-1].Parts, parts...)
			return
		}
		contents = append(contents, gmContent{Role: role, Parts: parts})
	}
	for _, m := range req.Messages {
		switch m.Role {
		case ai.RoleUser:
			add("user", gmPart{Text: m.Content})
		case ai.RoleAssistant:
			if m.ProviderState != nil && m.ProviderState.Provider == g.name {
				var native gmContent
				if json.Unmarshal(m.ProviderState.Data, &native) == nil && len(native.Parts) > 0 {
					add("model", native.Parts...)
					continue
				}
			}
			var parts []gmPart
			if m.Content != "" {
				parts = append(parts, gmPart{Text: m.Content})
			}
			for _, tc := range m.ToolCalls {
				parts = append(parts, gmPart{FunctionCall: &gmFunctionCall{Name: tc.Name, Args: tc.Arguments}})
			}
			if len(parts) == 0 {
				parts = []gmPart{{Text: ""}}
			}
			add("model", parts...)
		case ai.RoleTool:
			name := m.Name
			if name == "" {
				name = names[m.ToolCallID]
			}
			add("user", gmPart{FunctionResponse: &gmFunctionResp{Name: name, Response: asJSONObject(m.Content)}})
		}
	}
	b := map[string]any{"contents": contents}
	if req.System != "" {
		b["systemInstruction"] = gmContent{Parts: []gmPart{{Text: req.System}}}
	}
	gen := map[string]any{}
	if req.MaxTokens > 0 {
		gen["maxOutputTokens"] = req.MaxTokens
	}
	if req.Temperature != nil {
		gen["temperature"] = *req.Temperature
	}
	if req.JSONMode {
		gen["responseMimeType"] = "application/json"
	}
	// Gemini 3+ thinking depth: low | medium | high (| xhigh on Gemini 4).
	if lvl := optString(req.Options, "thinking_level", ""); lvl != "" {
		gen["thinkingConfig"] = map[string]any{"thinkingLevel": lvl}
	}
	if len(gen) > 0 {
		b["generationConfig"] = gen
	}
	if len(req.Tools) > 0 {
		decls := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			decls = append(decls, map[string]any{"name": t.Name, "description": t.Description, "parametersJsonSchema": t.Parameters})
		}
		b["tools"] = []map[string]any{{"functionDeclarations": decls}}
	}
	return b
}

func (g *Gemini) url(model, method string) string {
	u := fmt.Sprintf("%s/models/%s:%s", g.baseURL, url.PathEscape(model), method)
	if method == "streamGenerateContent" {
		u += "?alt=sse"
	}
	return u
}

func (g *Gemini) headers() map[string]string {
	return map[string]string{"x-goog-api-key": g.apiKey}
}

// collect folds one response chunk into out and returns its new text.
func (g *Gemini) collect(r *gmResponse, out *ai.Response, native *gmContent) string {
	if r.UsageMetadata != nil {
		out.Usage = ai.Usage{InputTokens: r.UsageMetadata.PromptTokenCount, OutputTokens: r.UsageMetadata.CandidatesTokenCount + r.UsageMetadata.ThoughtsTokenCount}
	}
	if len(r.Candidates) == 0 {
		return ""
	}
	c := r.Candidates[0]
	var text strings.Builder
	for _, part := range c.Content.Parts {
		native.Parts = append(native.Parts, part)
		switch {
		case part.FunctionCall != nil:
			id := part.FunctionCall.ID
			if id == "" {
				id = fmt.Sprintf("call_%d", len(out.ToolCalls)+1)
			}
			args := part.FunctionCall.Args
			if len(args) == 0 {
				args = json.RawMessage("{}")
			}
			out.ToolCalls = append(out.ToolCalls, ai.ToolCall{ID: id, Name: part.FunctionCall.Name, Arguments: args})
		case part.Thought:
			// never surfaced
		default:
			text.WriteString(part.Text)
		}
	}
	if c.FinishReason != "" {
		out.StopReason = normalizeStop(c.FinishReason)
	}
	return text.String()
}

func (g *Gemini) finish(out *ai.Response, native *gmContent) {
	if len(out.ToolCalls) > 0 {
		out.StopReason = "tool_use"
	}
	native.Role = "model"
	if data, err := json.Marshal(native); err == nil {
		out.ProviderState = &ai.ProviderState{Provider: g.name, Data: data}
	}
}

func (g *Gemini) Complete(ctx context.Context, req ai.Request) (*ai.Response, error) {
	resp, err := postJSON(ctx, g.hc, g.name, g.url(req.Model, "generateContent"), g.headers(), g.body(req))
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var r gmResponse
	if err := json.NewDecoder(resp.Body).Decode(&r); err != nil {
		return nil, errf(g.name, "decode: %v", err)
	}
	if len(r.Candidates) == 0 {
		return nil, errf(g.name, "no candidates (prompt blocked?)")
	}
	out := &ai.Response{Provider: g.name, Model: req.Model}
	var native gmContent
	out.Text = g.collect(&r, out, &native)
	g.finish(out, &native)
	return out, nil
}

func (g *Gemini) Stream(ctx context.Context, req ai.Request, emit func(string) error) (*ai.Response, error) {
	resp, err := postJSON(ctx, g.hc, g.name, g.url(req.Model, "streamGenerateContent"), g.headers(), g.body(req))
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	out := &ai.Response{Provider: g.name, Model: req.Model}
	var native gmContent
	var text strings.Builder
	err = readSSE(resp.Body, func(_ string, data []byte) error {
		var r gmResponse
		if err := json.Unmarshal(data, &r); err != nil {
			return errf(g.name, "decode chunk: %v", err)
		}
		if t := g.collect(&r, out, &native); t != "" {
			text.WriteString(t)
			return emit(t)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	out.Text = text.String()
	g.finish(out, &native)
	return out, nil
}

// toolNamesByCallID maps tool-call IDs to tool names from earlier assistant turns.
func toolNamesByCallID(msgs []ai.Message) map[string]string {
	m := map[string]string{}
	for _, msg := range msgs {
		for _, tc := range msg.ToolCalls {
			m[tc.ID] = tc.Name
		}
	}
	return m
}

// asJSONObject returns s if it is a JSON object, else {"result": s}.
func asJSONObject(s string) json.RawMessage {
	t := strings.TrimSpace(s)
	if strings.HasPrefix(t, "{") && json.Valid([]byte(t)) {
		return json.RawMessage(t)
	}
	b, _ := json.Marshal(map[string]string{"result": s})
	return b
}
