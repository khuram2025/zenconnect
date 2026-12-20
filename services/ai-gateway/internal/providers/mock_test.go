package providers

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
)

func TestMockToolCallFillsRequiredArgsAndAnswersToolResult(t *testing.T) {
	m := NewMock("mock-local", ai.Local)
	tools := []ai.Tool{
		{Name: "lookup_order", Parameters: json.RawMessage(`{"type":"object","properties":{"order_id":{"type":"string"}},"required":["order_id"],"additionalProperties":false}`)},
		{Name: "issue_refund", Parameters: json.RawMessage(`{"type":"object","properties":{"amount":{"type":"number"},"currency":{"enum":["USD","AED"]}},"required":["amount","currency"]}`)},
	}
	msgs := []ai.Message{{Role: ai.RoleUser, Content: "please lookup_order A-12345."}}
	r, err := m.Complete(context.Background(), ai.Request{Messages: msgs, Tools: tools})
	if err != nil || len(r.ToolCalls) != 1 || string(r.ToolCalls[0].Arguments) != `{"order_id":"A-12345"}` {
		t.Fatalf("lookup_order call: %+v %v", r, err)
	}
	msgs = append(msgs, ai.Message{Role: ai.RoleAssistant, ToolCalls: r.ToolCalls},
		ai.Message{Role: ai.RoleTool, Name: "lookup_order", ToolCallID: r.ToolCalls[0].ID, Content: `{"status":"shipped"}`})
	r, err = m.Complete(context.Background(), ai.Request{Messages: msgs, Tools: tools})
	if err != nil || len(r.ToolCalls) != 0 || r.Text != `mock reply: lookup_order returned {"status":"shipped"}` {
		t.Fatalf("after the tool result: %+v %v", r, err)
	}
	r, _ = m.Complete(context.Background(), ai.Request{Messages: []ai.Message{{Role: ai.RoleUser, Content: "issue_refund 50"}}, Tools: tools})
	if len(r.ToolCalls) != 1 || string(r.ToolCalls[0].Arguments) != `{"amount":50,"currency":"USD"}` {
		t.Fatalf("issue_refund call: %+v", r)
	}
}
