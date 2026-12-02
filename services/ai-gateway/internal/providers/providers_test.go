package providers

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
)

type capture struct {
	mu     sync.Mutex
	bodies []map[string]any
	paths  []string
	hdrs   []http.Header
}

func (c *capture) record(r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	c.mu.Lock()
	c.bodies = append(c.bodies, m)
	c.paths = append(c.paths, r.URL.String())
	c.hdrs = append(c.hdrs, r.Header.Clone())
	c.mu.Unlock()
}

func (c *capture) last() (map[string]any, string, http.Header) {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := len(c.bodies) - 1
	return c.bodies[n], c.paths[n], c.hdrs[n]
}

var lookupTool = ai.Tool{Name: "lookup_order", Description: "Find an order", Parameters: json.RawMessage(`{"type":"object","properties":{"order_id":{"type":"string"}},"required":["order_id"],"additionalProperties":false}`)}

// history exercises every role: a user turn, an assistant tool call, two tool
// results, and a follow-up user turn.
func history() []ai.Message {
	return []ai.Message{
		{Role: ai.RoleUser, Content: "where is my order?"},
		{Role: ai.RoleAssistant, Content: "Let me check.", ToolCalls: []ai.ToolCall{{ID: "call_1", Name: "lookup_order", Arguments: json.RawMessage(`{"order_id":"A-1"}`)}, {ID: "call_2", Name: "lookup_order", Arguments: json.RawMessage(`{"order_id":"B-2"}`)}}},
		{Role: ai.RoleTool, ToolCallID: "call_1", Content: `{"status":"shipped"}`},
		{Role: ai.RoleTool, ToolCallID: "call_2", Content: "not found"},
		{Role: ai.RoleUser, Content: "thanks"},
	}
}

func sse(w http.ResponseWriter, events ...string) {
	w.Header().Set("Content-Type", "text/event-stream")
	for _, e := range events {
		fmt.Fprint(w, e+"\n\n")
		w.(http.Flusher).Flush()
	}
}

func TestOpenAICompat(t *testing.T) {
	cap := &capture{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cap.record(r)
		if cap.bodies[len(cap.bodies)-1]["stream"] == true {
			sse(w,
				`data: {"choices":[{"delta":{"content":"Hel"}}]}`,
				`data: {"choices":[{"delta":{"content":"lo"}}]}`,
				`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","type":"function","function":{"name":"lookup_order","arguments":"{\"order_"}}]}}]}`,
				`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"id\":\"Z-9\"}"}}]},"finish_reason":"tool_calls"}]}`,
				`data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":7}}`,
				`data: [DONE]`)
			return
		}
		fmt.Fprint(w, `{"choices":[{"message":{"role":"assistant","content":null,"tool_calls":[{"id":"call_3","type":"function","function":{"name":"lookup_order","arguments":"{\"order_id\":\"C-3\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":30,"completion_tokens":9}}`)
	}))
	defer srv.Close()

	p := NewOpenAICompat(OpenAICompatConfig{Name: "azure", BaseURL: srv.URL + "/v1", APIKey: "k", AuthHeader: "api-key", Query: "api-version=2024-10-21", MaxTokensField: "max_completion_tokens"})
	req := ai.Request{Model: "gpt-x", System: "be brief", Messages: history(), Tools: []ai.Tool{lookupTool}, MaxTokens: 100, JSONMode: true}
	resp, err := p.Complete(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	if len(resp.ToolCalls) != 1 || resp.ToolCalls[0].Name != "lookup_order" || string(resp.ToolCalls[0].Arguments) != `{"order_id":"C-3"}` || resp.StopReason != "tool_use" || resp.Usage.InputTokens != 30 {
		t.Fatalf("bad response: %+v", resp)
	}
	body, path, hdr := cap.last()
	if path != "/v1/chat/completions?api-version=2024-10-21" || hdr.Get("api-key") != "k" || hdr.Get("Authorization") != "" {
		t.Errorf("path/auth: %s %v", path, hdr)
	}
	if body["max_completion_tokens"] != 100.0 || body["response_format"] == nil {
		t.Errorf("body fields: %v", body)
	}
	msgs := body["messages"].([]any)
	if len(msgs) != 6 || msgs[0].(map[string]any)["role"] != "system" || msgs[3].(map[string]any)["tool_call_id"] != "call_1" {
		t.Errorf("messages: %v", msgs)
	}
	asst := msgs[2].(map[string]any)
	if calls := asst["tool_calls"].([]any); len(calls) != 2 || calls[0].(map[string]any)["function"].(map[string]any)["arguments"] != `{"order_id":"A-1"}` {
		t.Errorf("assistant tool calls: %v", asst)
	}

	var deltas []string
	resp, err = p.Stream(context.Background(), req, func(d string) error { deltas = append(deltas, d); return nil })
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(deltas, "") != "Hello" || resp.Text != "Hello" || len(resp.ToolCalls) != 1 || string(resp.ToolCalls[0].Arguments) != `{"order_id":"Z-9"}` || resp.Usage.OutputTokens != 7 {
		t.Fatalf("stream: %v %+v", deltas, resp)
	}
}

func TestOpenAICompatHTTPError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(529)
		fmt.Fprint(w, `{"error":"overloaded"}`)
	}))
	defer srv.Close()
	p := NewOpenAICompat(OpenAICompatConfig{Name: "vllm", BaseURL: srv.URL})
	_, err := p.Complete(context.Background(), ai.Request{Model: "m", Messages: []ai.Message{{Role: "user", Content: "hi"}}})
	pe, ok := err.(*ai.ProviderError)
	if !ok || pe.Status != 529 {
		t.Fatalf("err = %v", err)
	}
}

func TestGemini(t *testing.T) {
	cap := &capture{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cap.record(r)
		if strings.Contains(r.URL.Path, "streamGenerateContent") {
			sse(w,
				`data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Mar"}]}}]}`,
				`data: {"candidates":[{"content":{"role":"model","parts":[{"text":"haba"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":3}}`)
			return
		}
		fmt.Fprint(w, `{"candidates":[{"content":{"role":"model","parts":[{"text":"checking","thoughtSignature":"sig-abc"},{"functionCall":{"name":"lookup_order","args":{"order_id":"D-4"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":40,"candidatesTokenCount":6,"thoughtsTokenCount":4}}`)
	}))
	defer srv.Close()
	g := NewGemini("gemini", srv.URL+"/v1beta", "gk", nil)
	req := ai.Request{Model: "gemini-x", System: "sys", Messages: history(), Tools: []ai.Tool{lookupTool}, JSONMode: true}
	resp, err := g.Complete(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StopReason != "tool_use" || len(resp.ToolCalls) != 1 || resp.ToolCalls[0].ID == "" || resp.Usage.OutputTokens != 10 || resp.ProviderState == nil {
		t.Fatalf("resp %+v", resp)
	}
	body, path, hdr := cap.last()
	if path != "/v1beta/models/gemini-x:generateContent" || hdr.Get("x-goog-api-key") != "gk" {
		t.Errorf("path/key: %s", path)
	}
	contents := body["contents"].([]any)
	// user, model(text+2 calls), user(2 function responses + text) => 3 turns
	if len(contents) != 3 {
		t.Fatalf("contents: %v", contents)
	}
	parts := contents[2].(map[string]any)["parts"].([]any)
	fr := parts[0].(map[string]any)["functionResponse"].(map[string]any)
	if fr["name"] != "lookup_order" || fr["response"].(map[string]any)["status"] != "shipped" {
		t.Errorf("function response: %v", fr)
	}
	if parts[1].(map[string]any)["functionResponse"].(map[string]any)["response"].(map[string]any)["result"] != "not found" {
		t.Errorf("non-JSON tool output not wrapped: %v", parts[1])
	}
	if body["generationConfig"].(map[string]any)["responseMimeType"] != "application/json" {
		t.Error("json mode not set")
	}

	// The thought signature must go back unchanged on the next turn.
	next := append(history(), ai.Message{Role: ai.RoleAssistant, ToolCalls: resp.ToolCalls, ProviderState: resp.ProviderState},
		ai.Message{Role: ai.RoleTool, ToolCallID: resp.ToolCalls[0].ID, Content: "{}"})
	if _, err := g.Complete(context.Background(), ai.Request{Model: "gemini-x", Messages: next}); err != nil {
		t.Fatal(err)
	}
	body, _, _ = cap.last()
	raw, _ := json.Marshal(body)
	if !strings.Contains(string(raw), "sig-abc") {
		t.Error("thought signature not replayed")
	}

	var got strings.Builder
	resp, err = g.Stream(context.Background(), ai.Request{Model: "gemini-x", Messages: []ai.Message{{Role: "user", Content: "hi"}}}, func(d string) error { got.WriteString(d); return nil })
	if err != nil || got.String() != "Marhaba" || resp.StopReason != "end_turn" || resp.Usage.InputTokens != 5 {
		t.Fatalf("stream: %v %q %+v", err, got.String(), resp)
	}
}

func TestAnthropic(t *testing.T) {
	cap := &capture{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cap.record(r)
		if r.URL.Path != "/v1/messages" {
			http.NotFound(w, r)
			return
		}
		if cap.bodies[len(cap.bodies)-1]["stream"] == true {
			sse(w,
				`event: message_start`+"\n"+`data: {"type":"message_start","message":{"id":"msg_2","type":"message","role":"assistant","model":"claude-opus-5-5","content":[],"stop_reason":null,"usage":{"input_tokens":11,"output_tokens":1}}}`,
				`event: content_block_start`+"\n"+`data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
				`event: content_block_delta`+"\n"+`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"One "}}`,
				`event: content_block_delta`+"\n"+`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"moment"}}`,
				`event: content_block_stop`+"\n"+`data: {"type":"content_block_stop","index":0}`,
				`event: content_block_start`+"\n"+`data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_2","name":"lookup_order","input":{}}}`,
				`event: content_block_delta`+"\n"+`data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"order_id\":"}}`,
				`event: content_block_delta`+"\n"+`data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\"E-5\"}"}}`,
				`event: content_block_stop`+"\n"+`data: {"type":"content_block_stop","index":1}`,
				`event: message_delta`+"\n"+`data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":21}}`,
				`event: message_stop`+"\n"+`data: {"type":"message_stop"}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"id":"msg_1","type":"message","role":"assistant","model":"claude-opus-5-5","content":[{"type":"thinking","thinking":"","signature":"sig-xyz"},{"type":"text","text":"Checking."},{"type":"tool_use","id":"toolu_1","name":"lookup_order","input":{"order_id":"A-1"}}],"stop_reason":"tool_use","usage":{"input_tokens":50,"output_tokens":12}}`)
	}))
	defer srv.Close()

	a := NewAnthropic("claude", srv.URL, "test-key", nil)
	req := ai.Request{Model: "claude-opus-5-5", System: "be brief", Messages: history(), Tools: []ai.Tool{lookupTool}, MaxTokens: 512, Options: map[string]any{"effort": "low"}}
	resp, err := a.Complete(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Text != "Checking." || len(resp.ToolCalls) != 1 || string(resp.ToolCalls[0].Arguments) != `{"order_id":"A-1"}` || resp.StopReason != "tool_use" || resp.Usage.InputTokens != 50 {
		t.Fatalf("resp: %+v", resp)
	}
	body, _, hdr := cap.last()
	if (hdr.Get("X-Api-Key") != "test-key" && hdr.Get("Authorization") != "Bearer test-key") || hdr.Get("Anthropic-Version") == "" {
		t.Errorf("headers: %v", hdr)
	}
	if body["output_config"].(map[string]any)["effort"] != "low" {
		t.Errorf("effort: %v", body["output_config"])
	}
	if _, ok := body["temperature"]; ok {
		t.Error("temperature must not be sent")
	}
	msgs := body["messages"].([]any)
	// user, assistant(text + 2 tool_use), user(2 tool_result + text)
	if len(msgs) != 3 {
		t.Fatalf("messages: %v", msgs)
	}
	last := msgs[2].(map[string]any)["content"].([]any)
	if len(last) != 3 || last[0].(map[string]any)["type"] != "tool_result" || last[2].(map[string]any)["type"] != "text" {
		t.Errorf("tool results not merged into one user turn: %v", last)
	}
	tool := body["tools"].([]any)[0].(map[string]any)
	if tool["input_schema"].(map[string]any)["additionalProperties"] != false {
		t.Errorf("schema extras lost: %v", tool)
	}

	// Next turn: the thinking block's signature must be replayed unchanged.
	next := append(history(), ai.Message{Role: ai.RoleAssistant, Content: resp.Text, ToolCalls: resp.ToolCalls, ProviderState: resp.ProviderState},
		ai.Message{Role: ai.RoleTool, ToolCallID: "toolu_1", Content: "shipped"})
	if _, err := a.Complete(context.Background(), ai.Request{Model: "claude-opus-5-5", Messages: next}); err != nil {
		t.Fatal(err)
	}
	body, _, _ = cap.last()
	raw, _ := json.Marshal(body["messages"])
	if !strings.Contains(string(raw), "sig-xyz") {
		t.Error("thinking signature not replayed")
	}

	var deltas strings.Builder
	resp, err = a.Stream(context.Background(), req, func(d string) error { deltas.WriteString(d); return nil })
	if err != nil {
		t.Fatal(err)
	}
	if deltas.String() != "One moment" || len(resp.ToolCalls) != 1 || string(resp.ToolCalls[0].Arguments) != `{"order_id":"E-5"}` || resp.Usage.OutputTokens != 21 {
		t.Fatalf("stream: %q %+v", deltas.String(), resp)
	}
}

func TestAnthropicError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(529)
		fmt.Fprint(w, `{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`)
	}))
	defer srv.Close()
	a := NewAnthropic("claude", srv.URL, "k", nil)
	_, err := a.Complete(context.Background(), ai.Request{Model: "m", Messages: []ai.Message{{Role: "user", Content: "hi"}}})
	pe, ok := err.(*ai.ProviderError)
	if !ok || pe.Status != 529 {
		t.Fatalf("err = %T %v", err, err)
	}
}
