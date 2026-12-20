package core

import (
	"encoding/json"
	"testing"

	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

func TestResolvedByRule(t *testing.T) {
	active := &model.AISession{State: model.AIActive, Turns: 2}
	cases := []struct {
		name   string
		reason string
		sess   *model.AISession
		agent  int
		last   string
		want   string
	}{
		{"ai ended it", model.ClosedBot, active, 0, "bot", "ai"},
		{"customer left after the AI answered", model.ClosedByCustomer, active, 0, "bot", "ai"},
		{"customer went quiet after the AI answered", model.ClosedExpired, active, 0, "bot", "ai"},
		{"customer's message unanswered", model.ClosedByCustomer, active, 0, "customer", "none"},
		{"a person wrote", model.ClosedBot, active, 1, "bot", "agent"},
		{"handed over", model.ClosedExpired, &model.AISession{State: model.AIHandedOver, Turns: 1, Outcome: "handed_over"}, 0, "bot", "none"},
		{"taken over", model.ClosedByCustomer, &model.AISession{State: model.AITakenOver, Turns: 1, TakenOverBy: "u"}, 0, "bot", "none"},
		{"no AI turn", model.ClosedBot, &model.AISession{State: model.AIActive}, 0, "bot", "none"},
		{"no AI at all", model.ClosedByCustomer, nil, 0, "customer", "none"},
		{"overflow", model.ClosedOverflow, active, 1, "bot", "none"},
	}
	for _, c := range cases {
		if got := ResolvedBy(c.reason, c.sess, c.agent, c.last); got != c.want {
			t.Errorf("%s: got %q want %q", c.name, got, c.want)
		}
	}
}

func TestConfirmReply(t *testing.T) {
	for _, s := range []string{"yes", "Yes please", "OK", "go ahead", "نعم", "أكيد، شكرا", "تمام"} {
		if y, n := ConfirmReply(s); !y || n {
			t.Errorf("%q: want yes", s)
		}
	}
	for _, s := range []string{"no", "No thanks", "cancel it", "لا", "إلغاء"} {
		if y, n := ConfirmReply(s); y || !n {
			t.Errorf("%q: want no", s)
		}
	}
	for _, s := range []string{"what time?", "maybe tomorrow", "yesterday it failed"} {
		if y, n := ConfirmReply(s); y || n {
			t.Errorf("%q: want neither", s)
		}
	}
}

func TestLastCustomerText(t *testing.T) {
	ai := json.RawMessage(`{"ai":{"agent_id":"huda"}}`)
	h := []model.Message{{Author: "customer", Text: "hi"}, {Author: "bot", Text: "Welcome!"}}
	if s, ok := lastCustomerText(h); !ok || s != "hi" {
		t.Fatalf("greeting after the customer: %q %v", s, ok)
	}
	h = append(h, model.Message{Author: "bot", Text: "How can I help?", Content: ai})
	if _, ok := lastCustomerText(h); ok {
		t.Fatalf("AI answer counts as answered")
	}
	h = append(h, model.Message{Author: "customer", Text: "move it"}, model.Message{Author: "agent", Text: "on it"})
	if _, ok := lastCustomerText(h); ok {
		t.Fatalf("a person's answer counts as answered")
	}
}
