package providers

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
)

// Mock is a deterministic, offline provider for development and tests.
//
// Default behaviour: if the last user message names a tool that the request
// offers (e.g. "please issue_refund 250"), it proposes a call to that tool
// with the first number found as {"amount": N}; otherwise it answers
// "mock reply: <last user message>".
//
// FailStatus, Latency and Handler let tests simulate outages, slowness and
// arbitrary answers.
type Mock struct {
	name       string
	locality   ai.Locality
	FailStatus int
	Latency    time.Duration
	Handler    func(ai.Request) (*ai.Response, error)
	calls      atomic.Int64
}

func NewMock(name string, locality ai.Locality) *Mock {
	if locality == "" {
		locality = ai.Local
	}
	return &Mock{name: name, locality: locality}
}

func (m *Mock) Name() string          { return m.name }
func (m *Mock) Locality() ai.Locality { return m.locality }
func (m *Mock) Calls() int64          { return m.calls.Load() }

var numberRe = regexp.MustCompile(`\d+(\.\d+)?`)

func (m *Mock) Complete(ctx context.Context, req ai.Request) (*ai.Response, error) {
	m.calls.Add(1)
	if m.Latency > 0 {
		select {
		case <-time.After(m.Latency):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if m.FailStatus != 0 {
		return nil, &ai.ProviderError{Provider: m.name, Status: m.FailStatus, Message: "simulated failure"}
	}
	if m.Handler != nil {
		r, err := m.Handler(req)
		if r != nil {
			r.Provider, r.Model = m.name, req.Model
		}
		return r, err
	}
	last := ""
	for i := len(req.Messages) - 1; i >= 0; i-- {
		if req.Messages[i].Role == ai.RoleUser {
			last = req.Messages[i].Content
			break
		}
	}
	out := &ai.Response{Provider: m.name, Model: req.Model, StopReason: "end_turn"}
	if n := len(req.Messages); n > 0 && req.Messages[n-1].Role == ai.RoleTool {
		// A tool result came back: answer once instead of calling the same tool again.
		res := req.Messages[n-1].Content
		if len(res) > 80 {
			res = res[:80]
		}
		out.Text = fmt.Sprintf("mock reply: %s returned %s", req.Messages[n-1].Name, res)
	} else {
		for _, t := range req.Tools {
			if i := strings.Index(last, t.Name); i >= 0 {
				b, _ := json.Marshal(mockArgs(t.Parameters, last, strings.Fields(last[i+len(t.Name):])))
				out.ToolCalls = []ai.ToolCall{{ID: fmt.Sprintf("mock_call_%d", m.calls.Load()), Name: t.Name, Arguments: b}}
				out.StopReason = "tool_use"
				break
			}
		}
	}
	if len(out.ToolCalls) == 0 && out.Text == "" {
		out.Text = "mock reply: " + last
	}
	in := len(req.System)
	for _, msg := range req.Messages {
		in += len(msg.Content)
	}
	out.Usage = ai.Usage{InputTokens: in/4 + 1, OutputTokens: len(out.Text)/4 + 1}
	return out, nil
}

func (m *Mock) Stream(ctx context.Context, req ai.Request, emit func(string) error) (*ai.Response, error) {
	r, err := m.Complete(ctx, req)
	if err != nil {
		return nil, err
	}
	for _, w := range strings.SplitAfter(r.Text, " ") {
		if w == "" {
			continue
		}
		if err := emit(w); err != nil {
			return nil, err
		}
	}
	return r, nil
}

// mockArgs fills a tool call's arguments for dev and tests: "amount" from the first number in the text, and
// each other required property from the words after the tool name (or a placeholder), so that the call
// passes the tool's schema. Without a readable schema only "amount" is set.
func mockArgs(schema json.RawMessage, text string, after []string) map[string]any {
	args := map[string]any{}
	var sc struct {
		Properties map[string]struct {
			Type string `json:"type"`
			Enum []any  `json:"enum"`
		} `json:"properties"`
		Required []string `json:"required"`
	}
	known := json.Unmarshal(schema, &sc) == nil && sc.Properties != nil
	if n := numberRe.FindString(text); n != "" {
		if _, ok := sc.Properties["amount"]; ok || !known {
			var f float64
			fmt.Sscan(n, &f)
			args["amount"] = f
		}
	}
	if !known {
		return args
	}
	for i, name := range sc.Required {
		if _, ok := args[name]; ok {
			continue
		}
		p := sc.Properties[name]
		switch {
		case len(p.Enum) > 0:
			args[name] = p.Enum[0]
		case p.Type == "number" || p.Type == "integer":
			args[name] = 1
		case p.Type == "boolean":
			args[name] = true
		default:
			v := "test"
			if i < len(after) {
				v = strings.Trim(after[i], ".,?!")
			}
			args[name] = v
		}
	}
	return args
}
