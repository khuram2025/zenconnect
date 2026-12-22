package engine

import (
	"context"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/gateway"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/qa"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// coach looks for coaching moments in a finished conversation a person handled (ADR 0060), when the company
// switched that on. It uses the quality scoring route, so the qa_score off switch stops it too. Moments are
// extra: a failure is logged and never holds up or repeats the summary and the scoring.
func (e *Engine) coach(ctx context.Context, tid string, conv store.Conversation, segs []store.Segment) {
	if e.Gateway == nil || conv.HandledByAI() || conv.AgentExtension == nil {
		return
	}
	lines := make([]qa.Segment, 0, len(segs))
	for _, s := range segs {
		lines = append(lines, qa.Segment{Seq: s.Seq, Speaker: s.Speaker, Text: s.Text, StartMS: s.StartMS, EndMS: s.EndMS})
	}
	if !qa.Coachable(lines) {
		return
	}
	log := e.Log.With("call", conv.CallID)
	if ok, err := e.Store.CoachingWanted(ctx, tid, conv.ID); err != nil || !ok {
		if err != nil {
			log.Warn("coaching settings", "err", err)
		}
		return
	}
	sys, user := qa.CoachPrompt(lines)
	reply, err := e.Gateway.JSON(ctx, gateway.Request{TenantID: tid, ConversationID: conv.CallID + ":coach", CorrelationID: conv.CallID,
		Route: "qa-score", System: sys, User: user, MaxTokens: 900})
	if err != nil {
		log.Warn("coaching moments", "err", err)
		return
	}
	if reply.Mock() {
		return
	}
	moments, dropped, err := qa.ParseMoments(reply.Text, lines)
	if err != nil {
		log.Warn("coaching moments", "err", err)
		return
	}
	if dropped > 0 {
		log.Info("coaching moments left out", "dropped", dropped, "kept", len(moments))
	}
	if err := e.Store.SaveCoaching(ctx, tid, conv.ID, moments, reply.Provider+"/"+reply.Model); err != nil {
		log.Warn("save coaching moments", "err", err)
	}
}
