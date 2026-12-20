package engine

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/events"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// Digital conversations (chat, WhatsApp, email) arrive as the channels
// service's zc.<tid>.conversation.* events (ADR 0009 section 5). Each
// message becomes a transcript line keyed by the conversation id; the
// conversation's end runs the same summary and QA as a call.

var uuidRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// maxMessageRunes keeps a long e-mail inside the transcript's 8000-character
// limit after redaction masks are inserted.
const maxMessageRunes = 6000

// digitalChannel maps a channels service channel to the transcript channel.
func digitalChannel(c string) string {
	if c == "email" {
		return "email"
	}
	return "chat" // chat, whatsapp
}

// OnConversationEvent handles a channels event. It returns false to ask for
// redelivery (database unavailable).
func (e *Engine) OnConversationEvent(ctx context.Context, ev events.ConversationEvent) bool {
	var err error
	switch ev.Name {
	case "message_received", "message_sent":
		err = e.onMessage(ctx, ev)
	case "accepted":
		err = e.onAccepted(ctx, ev)
	case "ended":
		err = e.onConversationEnded(ctx, ev)
	}
	if err != nil && !errors.Is(err, store.ErrNotFound) && !errors.Is(err, ErrEnded) {
		e.Log.Error("conversation event", "event", ev.Name, "tenant", ev.TenantID,
			"conversation_id", ev.Data.ConversationID, "err", err)
		return false
	}
	return true
}

func (e *Engine) onMessage(ctx context.Context, ev events.ConversationEvent) error {
	d := ev.Data
	if d.MessageID != "" && e.seen.has(ev.TenantID+"/"+d.MessageID) {
		return nil
	}
	speaker := "system"
	switch d.Author {
	case "customer":
		speaker = "customer"
	case "agent":
		speaker = "agent"
	}
	text := strings.TrimSpace(d.Text)
	if d.Subject != "" && d.Author == "customer" {
		// The subject often states the customer's issue.
		text = strings.TrimSpace(d.Subject + "\n" + text)
	}
	if text == "" {
		return nil // attachments only
	}
	if utf8.RuneCountInString(text) > maxMessageRunes {
		text = string([]rune(text)[:maxMessageRunes]) + " …"
	}
	st, err := e.Store.Settings(ctx, ev.TenantID)
	if err != nil {
		return err
	}
	if st.Mode == "off" {
		return nil
	}
	at := parseTime(d.SentAt, ev.Time)
	create := &store.NewConversation{CallID: d.ConversationID, Channel: digitalChannel(d.Channel), Source: "api",
		QueueID: short(d.QueueID), ContactID: short(d.ContactID), StartedAt: at}
	if speaker == "agent" && uuidRe.MatchString(d.AgentID) {
		create.AgentID = d.AgentID
	}
	if d.Author == "bot" && len(d.AIAgentID) <= 100 {
		create.AIAgentID = d.AIAgentID // the AI agent's answer (the line stays a system line)
	}
	lc, err := e.liveFor(ctx, ev.TenantID, d.ConversationID, create)
	if err != nil {
		return err
	}
	lc.mu.Lock()
	started := lc.conv.StartedAt
	lc.mu.Unlock()
	ms := max(at.Sub(started).Milliseconds(), 0)
	if _, err := e.AddSegment(ctx, ev.TenantID, d.ConversationID, SegmentIn{Speaker: speaker, Text: text,
		StartMS: ms, EndMS: ms}, nil); err != nil {
		return err
	}
	if d.MessageID != "" {
		e.seen.add(ev.TenantID + "/" + d.MessageID)
	}
	return nil
}

func (e *Engine) onAccepted(ctx context.Context, ev events.ConversationEvent) error {
	d := ev.Data
	if !uuidRe.MatchString(d.AgentID) {
		return nil
	}
	// Messages come first on the stream (the customer writes, then the
	// conversation is queued and accepted; an agent-started one opens with
	// message_sent carrying the agent), so an unknown conversation has
	// nothing to attach the agent to yet.
	conv, err := e.Store.ConversationByCall(ctx, ev.TenantID, d.ConversationID)
	if err != nil || conv.Status != "live" {
		return err
	}
	conv, err = e.Store.SetAgent(ctx, ev.TenantID, conv.ID, d.AgentID)
	if err != nil {
		return err
	}
	e.mu.Lock()
	lc := e.live[key(ev.TenantID, d.ConversationID)]
	e.mu.Unlock()
	if lc != nil {
		lc.mu.Lock()
		lc.conv = conv
		lc.mu.Unlock()
	}
	return nil
}

func (e *Engine) onConversationEnded(ctx context.Context, ev events.ConversationEvent) error {
	if ev.Data.Reason == "transferred" {
		return nil // the same conversation continues with another queue or agent
	}
	conv, err := e.Store.ConversationByCall(ctx, ev.TenantID, ev.Data.ConversationID)
	if err != nil {
		return err
	}
	if conv.Status != "live" {
		return nil
	}
	if ai := ev.Data.AI; ai != nil && ai.AgentID != "" && len(ai.AgentID) <= 100 {
		// An AI agent worked on it: keep which one and what its session came to (scored with the AI
		// agents' scorecards when no person took the conversation, migration 100).
		if conv, err = e.Store.UpsertConversation(ctx, ev.TenantID, store.NewConversation{CallID: conv.CallID,
			Channel: conv.Channel, AIAgentID: ai.AgentID}); err != nil {
			return err
		}
		if err := e.Store.MergeAIFacts(ctx, ev.TenantID, conv.ID, digitalAIFacts(ai)); err != nil {
			return err
		}
	}
	st, err := e.Store.Settings(ctx, ev.TenantID)
	if err != nil {
		return err
	}
	return e.endConversation(ctx, ev.TenantID, conv, st, parseTime("", ev.Time), st.Mode != "off", time.Time{})
}

func parseTime(s string, fallback time.Time) time.Time {
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t
	}
	if !fallback.IsZero() {
		return fallback
	}
	return time.Now()
}

// short drops ids too long for the conversation columns.
func short(s string) string {
	if len(s) > 100 {
		return ""
	}
	return s
}

// seenIDs remembers recent message ids so a redelivered event does not add
// the same line twice.
type seenIDs struct {
	mu   sync.Mutex
	set  map[string]struct{}
	ring []string
	next int
}

const seenMax = 8192

func (s *seenIDs) has(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.set[id]
	return ok
}

func (s *seenIDs) add(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.set == nil {
		s.set = map[string]struct{}{}
		s.ring = make([]string, seenMax)
	}
	if _, ok := s.set[id]; ok {
		return
	}
	if old := s.ring[s.next]; old != "" {
		delete(s.set, old)
	}
	s.ring[s.next] = id
	s.set[id] = struct{}{}
	s.next = (s.next + 1) % seenMax
}
