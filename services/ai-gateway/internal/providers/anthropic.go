package providers

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/anthropics/anthropic-sdk-go/v2"
	"github.com/anthropics/anthropic-sdk-go/v2/option"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
)

// Anthropic calls Claude through the official Go SDK. Retries are off in the
// SDK because the router owns retries and failover.
type Anthropic struct {
	name   string
	client anthropic.Client
}

func NewAnthropic(name, baseURL, apiKey string, hc *http.Client) *Anthropic {
	opts := []option.RequestOption{option.WithAPIKey(apiKey), option.WithMaxRetries(0)}
	if baseURL != "" {
		opts = append(opts, option.WithBaseURL(baseURL))
	}
	if hc != nil {
		opts = append(opts, option.WithHTTPClient(hc))
	}
	return &Anthropic{name: name, client: anthropic.NewClient(opts...)}
}

func (a *Anthropic) Name() string          { return a.name }
func (a *Anthropic) Locality() ai.Locality { return ai.Cloud }

func (a *Anthropic) params(req ai.Request) (anthropic.MessageNewParams, error) {
	p := anthropic.MessageNewParams{
		Model:     anthropic.Model(req.Model),
		MaxTokens: int64(req.MaxTokens),
	}
	if p.MaxTokens <= 0 {
		p.MaxTokens = 16000
	}
	if req.System != "" {
		p.System = []anthropic.TextBlockParam{{Text: req.System}}
	}
	// Sampling parameters are rejected by current Claude models, so
	// req.Temperature is not sent. Depth/latency is set with effort.
	if effort := optString(req.Options, "effort", ""); effort != "" {
		p.OutputConfig = anthropic.OutputConfigParam{Effort: anthropic.OutputConfigEffort(effort)}
	}

	var msgs []anthropic.MessageParam
	// pending collects user-side blocks (tool results, user text) so that
	// consecutive ones go out as a single user message.
	var pending []anthropic.ContentBlockParamUnion
	flush := func() {
		if len(pending) > 0 {
			msgs = append(msgs, anthropic.NewUserMessage(pending...))
			pending = nil
		}
	}
	for _, m := range req.Messages {
		switch m.Role {
		case ai.RoleUser:
			pending = append(pending, anthropic.NewTextBlock(m.Content))
		case ai.RoleTool:
			pending = append(pending, anthropic.NewToolResultBlock(m.ToolCallID, m.Content, false))
		case ai.RoleAssistant:
			flush()
			if m.ProviderState != nil && m.ProviderState.Provider == a.name {
				var native anthropic.AssistantMessageParam
				if err := json.Unmarshal(m.ProviderState.Data, &native); err == nil && len(native.Content) > 0 {
					msgs = append(msgs, anthropic.MessageParam{OfAssistant: &native})
					continue
				}
			}
			var blocks []anthropic.ContentBlockParamUnion
			if m.Content != "" {
				blocks = append(blocks, anthropic.NewTextBlock(m.Content))
			}
			for _, tc := range m.ToolCalls {
				var input any = map[string]any{}
				if len(tc.Arguments) > 0 {
					if err := json.Unmarshal(tc.Arguments, &input); err != nil {
						return p, err
					}
				}
				blocks = append(blocks, anthropic.NewToolUseBlock(tc.ID, input, tc.Name))
			}
			msgs = append(msgs, anthropic.NewAssistantMessage(blocks...))
		}
	}
	flush()
	p.Messages = msgs

	for _, t := range req.Tools {
		var schema map[string]any
		if len(t.Parameters) > 0 {
			if err := json.Unmarshal(t.Parameters, &schema); err != nil {
				return p, err
			}
		}
		in := anthropic.ToolInputSchemaParam{}
		extra := map[string]any{}
		for k, v := range schema {
			switch k {
			case "type":
			case "properties":
				in.Properties = v
			case "required":
				if arr, ok := v.([]any); ok {
					for _, r := range arr {
						if s, ok := r.(string); ok {
							in.Required = append(in.Required, s)
						}
					}
				}
			default:
				extra[k] = v
			}
		}
		if len(extra) > 0 {
			in.ExtraFields = extra
		}
		tp := anthropic.ToolParam{Name: t.Name, InputSchema: in}
		if t.Description != "" {
			tp.Description = anthropic.String(t.Description)
		}
		p.Tools = append(p.Tools, anthropic.ToolUnionParam{OfTool: &tp})
	}
	return p, nil
}

func (a *Anthropic) convert(req ai.Request, msg *anthropic.Message) *ai.Response {
	out := &ai.Response{Provider: a.name, Model: req.Model}
	for _, block := range msg.Content {
		switch b := block.AsAny().(type) {
		case anthropic.TextBlock:
			out.Text += b.Text
		case anthropic.ToolUseBlock:
			out.ToolCalls = append(out.ToolCalls, ai.ToolCall{ID: b.ID, Name: b.Name, Arguments: argsOrEmpty(b.JSON.Input.Raw())})
		}
	}
	out.StopReason = normalizeStop(string(msg.StopReason))
	out.Usage = ai.Usage{InputTokens: int(msg.Usage.InputTokens), OutputTokens: int(msg.Usage.OutputTokens)}
	if data, err := json.Marshal(msg.ToParam()); err == nil {
		out.ProviderState = &ai.ProviderState{Provider: a.name, Data: data}
	}
	return out
}

func (a *Anthropic) mapErr(err error) error {
	var apiErr *anthropic.Error
	if errors.As(err, &apiErr) {
		return &ai.ProviderError{Provider: a.name, Status: apiErr.StatusCode, Message: http.StatusText(apiErr.StatusCode)}
	}
	return err
}

func (a *Anthropic) Complete(ctx context.Context, req ai.Request) (*ai.Response, error) {
	p, err := a.params(req)
	if err != nil {
		return nil, err
	}
	msg, err := a.client.Messages.New(ctx, p)
	if err != nil {
		return nil, a.mapErr(err)
	}
	return a.convert(req, msg), nil
}

func (a *Anthropic) Stream(ctx context.Context, req ai.Request, emit func(string) error) (*ai.Response, error) {
	p, err := a.params(req)
	if err != nil {
		return nil, err
	}
	stream := a.client.Messages.NewStreaming(ctx, p)
	defer stream.Close()
	msg := anthropic.Message{}
	for stream.Next() {
		ev := stream.Current()
		if err := msg.Accumulate(ev); err != nil {
			return nil, a.mapErr(err)
		}
		if d, ok := ev.AsAny().(anthropic.ContentBlockDeltaEvent); ok {
			if t, ok := d.Delta.AsAny().(anthropic.TextDelta); ok && t.Text != "" {
				if err := emit(t.Text); err != nil {
					return nil, err
				}
			}
		}
	}
	if err := stream.Err(); err != nil {
		return nil, a.mapErr(err)
	}
	return a.convert(req, &msg), nil
}
