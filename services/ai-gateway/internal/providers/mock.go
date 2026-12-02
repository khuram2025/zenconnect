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
	for _, t := range req.Tools {
		if strings.Contains(last, t.Name) {
			args := map[string]any{}
			if n := numberRe.FindString(last); n != "" {
				var f float64
				fmt.Sscan(n, &f)
				args["amount"] = f
			}
			b, _ := json.Marshal(args)
			out.ToolCalls = []ai.ToolCall{{ID: fmt.Sprintf("mock_call_%d", m.calls.Load()), Name: t.Name, Arguments: b}}
			out.StopReason = "tool_use"
			break
		}
	}
	if len(out.ToolCalls) == 0 {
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
