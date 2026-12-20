package engine

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/events"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/qa"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/redact"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// AI-handled conversations (migration 100). Every AI voice session becomes a conversation of its own,
// built from the runtime's voice.* events (ADR 0011 section 4): the call id is AICallPrefix + the session
// id, so a call the AI hands to a person keeps a separate conversation for the person's part (scored with
// the people's scorecards). The session's facts (disclosure, outcome, handover reason, tool problems) are
// kept with it, and the post-call job scores it with the AI agents' scorecards. No live analysis runs on
// these lines: copilot hints and spoken-compliance timers are for people.

// AICallPrefix starts the call id of an AI voice session's conversation.
const AICallPrefix = "ai:"

// OnVoiceEvent handles a voice runtime event. It returns false to ask for redelivery.
func (e *Engine) OnVoiceEvent(ctx context.Context, ev events.VoiceEvent) bool {
	var err error
	switch ev.Name {
	case "started", "utterance", "ended", "tool_failed", "tool_denied", "provider_failed":
		err = e.onVoice(ctx, ev)
	}
	if err != nil && !errors.Is(err, store.ErrNotFound) && !errors.Is(err, ErrEnded) {
		e.Log.Error("voice event", "event", ev.Name, "tenant", ev.TenantID, "session_id", ev.Data.SessionID, "err", err)
		return false
	}
	return true
}

func (e *Engine) onVoice(ctx context.Context, ev events.VoiceEvent) error {
	if ev.EventID != "" && e.seen.has(ev.TenantID+"/"+ev.EventID) {
		return nil
	}
	st, err := e.Store.Settings(ctx, ev.TenantID)
	if err != nil {
		return err
	}
	if st.Mode == "off" {
		return nil
	}
	d := ev.Data
	n := store.NewConversation{CallID: AICallPrefix + d.SessionID, Channel: "voice", Source: "api",
		AIAgentID: short(d.AgentID), ContactID: short(d.ContactID), StartedAt: ev.Time}
	if d.Direction == "inbound" || d.Direction == "outbound" {
		n.Direction = d.Direction
	}
	if len(d.Language) <= 20 {
		n.Language = d.Language
	}
	if t, err := time.Parse(time.RFC3339Nano, d.StartedAt); err == nil {
		n.StartedAt = t
	}
	conv, err := e.Store.UpsertConversation(ctx, ev.TenantID, n)
	if err != nil {
		return err
	}
	if conv.Status != "live" {
		return nil // a late or repeated event of a scored session
	}
	switch ev.Name {
	case "utterance":
		err = e.aiLine(ctx, ev.TenantID, conv, d.Role, d.Text, d.Language, ev.Time)
	case "tool_failed":
		err = e.Store.CountAIFact(ctx, ev.TenantID, conv.ID, "tools_failed")
	case "tool_denied":
		err = e.Store.CountAIFact(ctx, ev.TenantID, conv.ID, "tools_denied")
	case "provider_failed":
		err = e.Store.CountAIFact(ctx, ev.TenantID, conv.ID, "provider_failures")
	case "ended":
		facts := map[string]any{"outcome": d.Outcome, "turns": d.Turns, "tools_called": d.ToolsCalled}
		if d.HandoffReason != "" {
			facts["handoff_reason"] = d.HandoffReason
		}
		if d.Disclosed != nil {
			facts["disclosed"] = *d.Disclosed
		}
		if err = e.Store.MergeAIFacts(ctx, ev.TenantID, conv.ID, facts); err != nil {
			return err
		}
		ended := ev.Time
		if t, perr := time.Parse(time.RFC3339Nano, d.EndedAt); perr == nil {
			ended = t
		}
		err = e.endConversation(ctx, ev.TenantID, conv, st, ended, true, time.Time{})
	}
	if err == nil && ev.EventID != "" {
		e.seen.add(ev.TenantID + "/" + ev.EventID)
	}
	return err
}

// aiLine stores one sentence of an AI voice session. The runtime sends final sentences without timings:
// the event time is when the caller's sentence was recognised (its end) and when the agent's reply was
// queued (its start); the other end is estimated from the length of the text.
func (e *Engine) aiLine(ctx context.Context, tid string, conv store.Conversation, role, text, lang string, at time.Time) error {
	speaker := "agent"
	if role == "caller" || role == "customer" || role == "user" {
		speaker = "customer"
	}
	text = strings.TrimSpace(text)
	if text == "" {
		return nil
	}
	if utf8.RuneCountInString(text) > maxMessageRunes {
		text = string([]rune(text)[:maxMessageRunes]) + " …"
	}
	text, _ = redact.Text(text, redact.Options{})
	if text == "" {
		return nil
	}
	ms := max(at.Sub(conv.StartedAt).Milliseconds(), 0)
	dur := min(max(int64(utf8.RuneCountInString(text))*60, 500), 20000)
	start, end := ms, ms+dur
	if speaker == "customer" {
		start, end = max(ms-dur, 0), ms
	}
	if len(lang) > 20 {
		lang = ""
	}
	_, err := e.Store.AddSegment(ctx, tid, conv.ID, store.Segment{Speaker: speaker, Text: text, Lang: lang, StartMS: start, EndMS: end})
	return err
}

// digitalAIFacts turns the channels AI session summary (conversation.ended) into scoring facts.
func digitalAIFacts(a *events.ConversationAI) map[string]any {
	f := map[string]any{"turns": a.Turns, "tools_called": a.ToolCalls, "tools_denied": a.ToolsDenied, "tools_failed": a.ToolsFailed}
	switch a.Outcome {
	case "resolved":
		f["outcome"] = "contained"
	case "handed_over":
		f["outcome"] = "handoff"
		f["handoff_reason"] = a.HandoverReason
	case "taken_over":
		f["outcome"], f["handoff_reason"] = "handoff", "taken_over"
	case "abandoned":
		f["outcome"] = "abandoned"
	}
	return f
}

// aiInput prepares the scoring input of an AI-handled conversation: its facts, and for chats the AI
// agent's messages as the agent's lines (channels stores them as bot messages, kept as system lines so
// that a person who takes over is never credited with the AI's words).
func aiInput(conv store.Conversation, in *qa.Input) {
	if conv.AIFacts != nil {
		f := *conv.AIFacts
		in.AI = &f
	} else {
		in.AI = &qa.Facts{}
	}
	if conv.Channel == "voice" {
		return
	}
	for i := range in.Segments {
		if in.Segments[i].Speaker == "system" {
			in.Segments[i].Speaker = "agent"
		}
	}
}
