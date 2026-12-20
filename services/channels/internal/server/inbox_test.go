package server

import (
	"testing"

	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

func TestChipFor(t *testing.T) {
	me := "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b10"
	paused := &model.AISession{State: model.AIPaused}
	cases := []struct {
		c     model.Conversation
		ai    *model.AISession
		draft bool
		last  string
		want  string
		label string
	}{
		{model.Conversation{Status: model.StatusClosed, ResolvedBy: "ai"}, nil, false, "", "ai_resolved", "AI resolved"},
		{model.Conversation{Status: model.StatusClosed, ResolvedBy: "agent"}, nil, false, "", "resolved", "Resolved"},
		{model.Conversation{Status: model.StatusClosed}, nil, false, "", "closed", "Closed"},
		{model.Conversation{Status: model.StatusQueued}, nil, true, "", "draft_ready", "Draft ready"},
		{model.Conversation{Status: model.StatusBot}, paused, false, "customer", "ai_paused", "AI paused"},
		{model.Conversation{Status: model.StatusBot}, nil, false, "customer", "ai_replying", "AI replying"},
		{model.Conversation{Status: model.StatusBot}, nil, false, "bot", "ai_handling", "AI handling"},
		{model.Conversation{Status: model.StatusAssigned, UserID: me}, nil, false, "", "with_person", "With you"},
		{model.Conversation{Status: model.StatusAssigned, UserID: "x"}, nil, false, "", "with_person", "With a person"},
		{model.Conversation{Status: model.StatusQueued, QueueName: "sales"}, nil, false, "", "needs_person", "Needs a person · sales"},
		{model.Conversation{Status: model.StatusOffered}, nil, false, "", "offered", "Offered"},
	}
	for _, c := range cases {
		got := ChipFor(c.c, c.ai, c.draft, c.last, me)
		if got.Kind != c.want || got.Label != c.label {
			t.Errorf("%+v: got %+v", c.c.Status, got)
		}
	}
}
