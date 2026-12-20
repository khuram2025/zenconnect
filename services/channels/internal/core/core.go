// Package core is the conversation engine: it turns inbound messages from
// any channel into customers, conversations and messages, routes
// conversations through the ACD (ADR 0009 section 4), runs the optional AI
// bot, handles agent actions and delivers outbound messages through the
// channel adapters with retries.
package core

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/events"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/secrets"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

// Adapter delivers outbound messages on one channel.
type Adapter interface {
	// Send delivers msg and returns the provider's message id. Errors wrapped
	// in *PermanentError are not retried.
	Send(ctx context.Context, d Delivery) (externalID string, err error)
}

// Delivery is everything an adapter needs to send one message.
type Delivery struct {
	Account      model.Account
	Secrets      map[string]string
	Conversation model.Conversation
	Customer     model.Customer
	Message      model.Message
	// Email threading: provider ids of earlier messages in the conversation,
	// and the address the customer last wrote from.
	ThreadIDs []string
	ReplyTo   string
}

// PermanentError marks a delivery failure that retrying cannot fix
// (bad recipient, template rejected, credentials missing).
type PermanentError struct{ Err error }

func (e *PermanentError) Error() string { return e.Err.Error() }
func (e *PermanentError) Unwrap() error { return e.Err }

// Permanent wraps err as permanent.
func Permanent(err error) error { return &PermanentError{Err: err} }

// Service is the conversation engine.
type Service struct {
	Store    *store.Store
	Bus      events.Bus
	Box      *secrets.Box
	Adapters map[string]Adapter // by channel
	Bot      Bot                // nil: bots disabled
	// Agents are the companies' published AI agents (ADR 0026); nil: only the plain bot.
	Agents AgentLookup
	// AIPause: how long the AI stays paused after a person's last keystroke (0: AIPause).
	AIPause time.Duration
	Log     *slog.Logger

	// DeliveryTTL is how long an outbound message is retried (default 24 h).
	DeliveryTTL time.Duration
	// DefaultOfferTimeout applies when the ACD sends none (seconds).
	DefaultOfferTimeout int
	// ACDTimeout bounds an enqueue request (default 2 s, ADR 0005).
	ACDTimeout time.Duration

	Now func() time.Time

	locks keyedMutex
	turns turnCancels // AI turns in flight, by conversation
	wg    sync.WaitGroup
	bg    context.Context
}

// Errors returned to the API layer.
var (
	ErrNotFound       = store.ErrNotFound
	ErrForbidden      = errors.New("forbidden")
	ErrState          = errors.New("conversation is not in a state that allows this")
	ErrTemplateNeeded = errors.New("the WhatsApp 24-hour window is closed: send an approved template")
	ErrInvalid        = errors.New("invalid")
)

// FieldError is a validation error on one field.
type FieldError struct{ Field, Message string }

func (e *FieldError) Error() string { return e.Field + ": " + e.Message }

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC()
	}
	return time.Now().UTC()
}

func (s *Service) log() *slog.Logger {
	if s.Log == nil {
		return slog.Default()
	}
	return s.Log
}

// Background sets the context for background work (bot turns, deliveries).
func (s *Service) Background(ctx context.Context) { s.bg = ctx }

// Wait blocks until background work started so far has finished (tests, shutdown).
func (s *Service) Wait() { s.wg.Wait() }

func (s *Service) goBG(fn func(ctx context.Context)) {
	ctx := s.bg
	if ctx == nil {
		ctx = context.Background()
	}
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		fn(ctx)
	}()
}

// keyedMutex serialises bot turns per conversation within this process.
type keyedMutex struct {
	mu sync.Mutex
	m  map[string]*sync.Mutex
}

func (k *keyedMutex) lock(key string) func() {
	k.mu.Lock()
	if k.m == nil {
		k.m = map[string]*sync.Mutex{}
	}
	l, ok := k.m[key]
	if !ok {
		l = &sync.Mutex{}
		k.m[key] = l
	}
	k.mu.Unlock()
	l.Lock()
	return l.Unlock
}

// Routing parses an account's routing config.
func Routing(a model.Account) model.Routing {
	var r model.Routing
	_ = json.Unmarshal(a.Config, &r)
	if r.ReopenHours <= 0 {
		r.ReopenHours = 24
	}
	if r.IdleCloseMins <= 0 {
		switch a.Kind {
		case model.ChannelChat:
			r.IdleCloseMins = 30
		case model.ChannelWhatsApp, model.ChannelMessenger, model.ChannelInstagram, model.ChannelTelegram, model.ChannelSMS:
			r.IdleCloseMins = 24 * 60
		}
	}
	if r.IdleCloseMins < 5 {
		r.IdleCloseMins = 5
	}
	return r
}

// languageSkill maps a detected language to an ACD skill (lang_<code>), the
// convention the IVR studio uses for calls.
func languageSkill(lang string) string {
	if lang == "" {
		return ""
	}
	return "lang_" + strings.SplitN(lang, "-", 2)[0]
}

// DetectLanguage is the language a text is clearly written in ("ar", "en"), or "" when it could be either
// ("ok", "thank you", digits). Arabic letters, Arabizi and English words count (Detect, P5-07).
func DetectLanguage(text string) string {
	if d := Detect(text); d.Strength >= langOpening {
		return d.Lang
	}
	return ""
}

func preview(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	r := []rune(s)
	if len(r) > 140 {
		return string(r[:139]) + "…"
	}
	return s
}

func tp(t time.Time) *time.Time { return &t }

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

func (s *Service) publish(ctx context.Context, tid, typ string, c model.Conversation, data map[string]any) {
	s.Bus.Publish(ctx, tid, "conversation."+typ, c.ID, "conversation/"+c.ID, data)
}

func (s *Service) statusChanged(ctx context.Context, c model.Conversation, prev string) {
	if prev == c.Status {
		return
	}
	s.publish(ctx, c.TenantID, "status_changed", c, map[string]any{
		"conversation_id": c.ID, "channel": c.Channel, "status": c.Status, "previous_status": prev,
		"queue_id": nullable(c.QueueID), "queue_name": nullable(c.QueueName), "agent_id": nullable(c.AgentID),
		"user_id": nullable(c.UserID),
	})
}

func (s *Service) messageEvent(ctx context.Context, c model.Conversation, m model.Message) {
	typ := "message_sent"
	if m.Direction == "in" {
		typ = "message_received"
	}
	atts := make([]map[string]any, 0, len(m.Attachments))
	for _, a := range m.Attachments {
		atts = append(atts, map[string]any{"id": a.ID, "name": a.Filename, "type": a.ContentType, "size": a.Size})
	}
	at := m.CreatedAt
	data := map[string]any{
		"conversation_id": c.ID, "message_id": m.ID, "channel": c.Channel, "author": m.Author, "text": m.Text,
		"attachments": atts, "sent_at": at, "status": m.Status, "customer_id": c.CustomerID,
		"agent_id": nullable(m.AgentID), "user_id": nullable(m.AgentUserID),
	}
	if m.Author == "bot" {
		// The AI agent that wrote an AI answer (its registry id), for conversation scoring.
		var mc struct {
			AI struct {
				AgentID string `json:"agent_id"`
			} `json:"ai"`
		}
		if json.Unmarshal(m.Content, &mc) == nil && mc.AI.AgentID != "" {
			data["ai_agent_id"] = mc.AI.AgentID
		}
	}
	if c.Channel == model.ChannelEmail {
		var mc model.MessageContent
		_ = json.Unmarshal(m.Content, &mc)
		data["subject"] = mc.Subject
	}
	s.publish(ctx, c.TenantID, typ, c, data)
}

func (s *Service) messageStatusEvent(ctx context.Context, c model.Conversation, m model.Message) {
	s.publish(ctx, c.TenantID, "message_status", c, map[string]any{
		"conversation_id": c.ID, "message_id": m.ID, "status": m.Status, "error": nullable(m.Error),
	})
}

func (s *Service) endedEvent(ctx context.Context, c model.Conversation, reason string) {
	data := map[string]any{
		"conversation_id": c.ID, "contact_id": nullable(c.ContactID), "queue_id": nullable(c.QueueID),
		"channel": c.Channel, "reason": reason, "agent_id": nullable(c.AgentID), "resolved_by": nullable(c.ResolvedBy),
	}
	if reason != model.EndTransferred {
		if ai := s.aiEndSummary(ctx, c); ai != nil {
			data["ai"] = ai
		}
	}
	s.publish(ctx, c.TenantID, "ended", c, data)
}

// aiEndSummary is what the AI agent's session on a conversation came to, for conversation scoring
// (conv-intel scores AI-handled conversations with an AI scorecard, migration 100): nil when no AI
// agent worked on it. Counts only; no arguments, results or text.
func (s *Service) aiEndSummary(ctx context.Context, c model.Conversation) map[string]any {
	var out map[string]any
	_ = s.Store.InTenant(ctx, c.TenantID, func(tx *store.Tx) error {
		sess, err := tx.AISession(ctx, c.ID)
		if err != nil {
			return err
		}
		steps, err := tx.AISteps(ctx, c.ID, 500)
		if err != nil {
			return err
		}
		denied, failed := 0, 0
		for _, st := range steps {
			switch st.Status {
			case "denied":
				denied++
			case "failed":
				failed++
			}
		}
		out = map[string]any{
			"agent_id": sess.AgentID, "state": sess.State, "outcome": nullable(sess.Outcome),
			"handover_reason": nullable(sess.HandoverReason), "language": nullable(sess.Language),
			"turns": sess.Turns, "tool_calls": sess.ToolCalls, "tools_denied": denied, "tools_failed": failed,
		}
		return nil
	})
	return out
}

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// ---------------------------------------------------------------------------
// Inbound
// ---------------------------------------------------------------------------

// Inbound is a message from a customer on any channel.
type Inbound struct {
	AccountID string
	Identity  model.Identity   // primary identity (phone, email, visitor)
	Extra     []model.Identity // more identities to attach (e.g. email typed in the widget)
	Name      string
	Language  string
	Text      string
	HTML      string
	Content   *model.MessageContent
	Subject   string
	// ExternalID is the provider's message id (de-duplication; email Message-ID).
	ExternalID string
	// Email threading: In-Reply-To and References ids, and the [#ZC-xxxxxxxx] tag.
	ThreadRefs []string
	ThreadTag  string
	// ExternalThread identifies the thread on the provider (stored on new conversations).
	ExternalThread string
	// ConversationID: web chat names its conversation explicitly.
	ConversationID string
	Attachments    []model.Attachment
	// SkipRouting stores the message without starting routing (pre-chat form only).
	SkipRouting bool
	// Chat links (053): the link's queue overrides the account's, the conversation records
	// the link, and the link's greeting replaces the account's.
	QueueName string
	LinkID    string
	Greeting  *string
}

// InboundResult says what happened.
type InboundResult struct {
	Conversation model.Conversation
	Message      model.Message
	Duplicate    bool
	Created      bool
}

// Receive stores an inbound message and starts routing when it opens or reopens a conversation.
func (s *Service) Receive(ctx context.Context, tid string, in Inbound) (InboundResult, error) {
	if in.Identity.Kind == "" || in.Identity.Value == "" {
		return InboundResult{}, &FieldError{"identity", "required"}
	}
	var res InboundResult
	var prevStatus string
	var reopened, start bool
	var acct model.Account
	var sv *surveyReply
	now := s.now()
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		acct, err = tx.Account(ctx, in.AccountID)
		if err != nil {
			return err
		}
		r := Routing(acct)
		if in.ExternalID != "" {
			if dup, err := tx.HasExternalMessage(ctx, acct.ID, in.ExternalID); err != nil {
				return err
			} else if dup {
				res.Duplicate = true
				return nil
			}
		}
		lang := in.Language
		if lang == "" {
			lang = DetectLanguage(in.Text)
		}
		custID, _, err := tx.FindOrCreateCustomer(ctx, events.UUIDv7(), in.Identity, in.Name, lang)
		if err != nil {
			return err
		}
		for _, id := range in.Extra {
			if err := tx.AddIdentity(ctx, custID, id); err != nil && !errors.Is(err, store.ErrConflict) {
				return err
			}
		}
		// STOP over SMS or WhatsApp: no more reminders or other messages on any channel (P4-06); START undoes it.
		if acct.Kind == model.ChannelSMS || acct.Kind == model.ChannelWhatsApp {
			if stop, start := messagesOptOutKeyword(in.Text); stop {
				if err := tx.SetMessagesOptOut(ctx, custID, &now, acct.Kind); err != nil {
					return err
				}
			} else if start {
				if err := tx.SetMessagesOptOut(ctx, custID, nil, ""); err != nil {
					return err
				}
			}
		}
		conv, err := s.findConversation(ctx, tx, acct, custID, in)
		switch {
		case errors.Is(err, store.ErrNotFound):
			conv = model.Conversation{}
		case err != nil:
			return err
		}
		if conv.ID != "" && conv.Status == model.StatusClosed {
			// A score or STOP in reply to the closing survey is the answer, not a new request (P1-03).
			if sv, err = s.matchSurveyReply(ctx, tx, conv, in.Text, now); err != nil {
				return err
			}
		}
		if conv.ID != "" && conv.Status == model.StatusClosed && sv == nil {
			if conv.ClosedAt != nil && now.Sub(*conv.ClosedAt) < time.Duration(r.ReopenHours)*time.Hour {
				reopened = true
			} else {
				conv = model.Conversation{}
			}
		}
		if conv.ID == "" {
			subject := in.Subject
			conv = model.Conversation{
				ID: events.UUIDv7(), TenantID: tid, AccountID: acct.ID, Channel: acct.Kind, CustomerID: custID,
				Status: model.StatusQueued, Subject: subject, Language: firstNonEmpty(r.Language, lang),
				Priority: r.Priority, RequiredSkills: append([]string{}, r.RequiredSkills...), QueueName: firstNonEmpty(in.QueueName, r.QueueName),
				ExternalThread: in.ExternalThread, LinkID: in.LinkID, CreatedAt: now,
			}
			if prev, err := s.lastAgentFor(ctx, tx, custID); err == nil {
				conv.LastAgentID = prev
			}
			if err := tx.InsertConversation(ctx, conv); err != nil {
				return err
			}
			res.Created, start = true, true
		}
		prevStatus = conv.Status
		if res.Created {
			prevStatus = ""
		}
		if reopened {
			conv.Status, conv.ClosedAt, conv.CloseReason, conv.Disposition, conv.Note = model.StatusQueued, nil, "", "", ""
			conv.ContactID, conv.QueueID, conv.AgentID, conv.UserID = "", "", "", ""
			conv.QueueName = firstNonEmpty(in.QueueName, r.QueueName)
			start = true
		}
		if in.SkipRouting {
			start = false
			if res.Created {
				conv.Status = model.StatusBacklog
			}
		}
		if start && r.Bot != nil && r.Bot.Enabled && s.Bot != nil {
			conv.Status = model.StatusBot
		}
		if conv.Language == "" {
			conv.Language = lang
		}
		msg := model.Message{
			ID: events.UUIDv7(), TenantID: tid, ConversationID: conv.ID, AccountID: acct.ID, Direction: "in",
			Author: "customer", Text: in.Text, HTML: in.HTML, ExternalID: in.ExternalID, Status: model.MsgReceived,
			CreatedAt: now, Attachments: in.Attachments,
		}
		for i := range msg.Attachments {
			if msg.Attachments[i].ID == "" {
				msg.Attachments[i].ID = events.UUIDv7()
			}
		}
		if in.Content != nil {
			msg.Content, _ = json.Marshal(in.Content)
		}
		ok, err := tx.InsertMessage(ctx, msg)
		if err != nil {
			return err
		}
		if !ok {
			res.Duplicate = true
			return nil
		}
		if in.Text != "" || len(in.Attachments) > 0 {
			conv.LastCustomerMessageAt = tp(now)
			conv.LastMessageAt = tp(now)
		} else if conv.LastMessageAt == nil {
			conv.LastMessageAt = tp(now)
		}
		if err := tx.SaveConversation(ctx, conv); err != nil {
			return err
		}
		res.Conversation, res.Message = conv, msg
		return nil
	})
	if err != nil || res.Duplicate {
		return res, err
	}
	c := res.Conversation
	if res.Created {
		s.publish(ctx, tid, "created", c, map[string]any{
			"conversation_id": c.ID, "channel": c.Channel, "customer_id": c.CustomerID, "status": c.Status,
			"subject": c.Subject, "language": c.Language, "account_id": c.AccountID,
		})
	}
	s.messageEvent(ctx, c, res.Message)
	s.statusChanged(ctx, c, prevStatus)
	if sv != nil {
		s.afterSurveyReply(ctx, c, acct, *sv)
		return res, nil
	}
	if !start {
		if c.Status == model.StatusBot {
			s.goBG(func(ctx context.Context) { s.botTurn(ctx, tid, c.ID) })
		}
		return res, nil
	}
	r := Routing(acct)
	if in.Greeting != nil {
		r.GreetingText = *in.Greeting
	}
	if c.Status == model.StatusBot {
		greeting := r.GreetingText
		if greeting == "" && res.Created && r.Bot != nil && c.Channel != model.ChannelEmail {
			// The AI agent's own greeting (registry), in the customer's language.
			if ag, ok := s.agentFor(tid, *r.Bot); ok && ag.ID != LegacyAgentID {
				greeting = ag.Text(ag.Def.Greeting, answerLanguage(ag, c, []string{in.Text}))
			}
		}
		if greeting != "" && res.Created {
			_, _ = s.systemMessage(ctx, tid, c.ID, "bot", greeting)
		}
		s.goBG(func(ctx context.Context) { s.botTurn(ctx, tid, c.ID) })
		return res, nil
	}
	if res.Created && r.GreetingText != "" {
		_, _ = s.systemMessage(ctx, tid, c.ID, "system", r.GreetingText)
	}
	s.goBG(func(ctx context.Context) { s.enqueue(ctx, tid, c.ID, enqueueOpts{announce: true}) })
	return res, nil
}

func firstNonEmpty(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}

func (s *Service) lastAgentFor(ctx context.Context, tx *store.Tx, customerID string) (string, error) {
	list, _, err := tx.Conversations(ctx, store.ConversationFilter{CustomerID: customerID, Limit: 5})
	if err != nil {
		return "", err
	}
	for _, c := range list {
		if c.LastAgentID != "" {
			return c.LastAgentID, nil
		}
	}
	return "", store.ErrNotFound
}

func (s *Service) findConversation(ctx context.Context, tx *store.Tx, acct model.Account, custID string, in Inbound) (model.Conversation, error) {
	switch {
	case in.ConversationID != "":
		c, err := tx.LockConversation(ctx, in.ConversationID)
		if err != nil {
			return c, err
		}
		if c.AccountID != acct.ID || c.CustomerID != custID {
			return model.Conversation{}, store.ErrNotFound
		}
		return c, nil
	case acct.Kind == model.ChannelEmail:
		if c, err := tx.ConversationByMessageExternalID(ctx, acct.ID, in.ThreadRefs); err == nil {
			return c, nil
		} else if !errors.Is(err, store.ErrNotFound) {
			return c, err
		}
		if in.ThreadTag != "" {
			if c, err := tx.ConversationByShortID(ctx, acct.ID, in.ThreadTag); err == nil && c.CustomerID == custID {
				return c, nil
			}
		}
		return model.Conversation{}, store.ErrNotFound
	case acct.Kind == model.ChannelChat:
		// A visitor without a conversation id starts a new chat.
		return model.Conversation{}, store.ErrNotFound
	default:
		return tx.LatestConversation(ctx, acct.ID, custID, "")
	}
}

// ---------------------------------------------------------------------------
// Routing through the ACD
// ---------------------------------------------------------------------------

type enqueueOpts struct {
	preferredAgent string
	stickySeconds  int
	replaces       string
	queueName      string
	announce       bool // first enqueue: send the queued text even though the status is already queued
}

// EnqueueRequest is the data of zc.<tid>.queue.cmd.enqueue for a conversation (ADR 0009 §4).
type EnqueueRequest struct {
	Channel           string   `json:"channel"`
	ConversationID    string   `json:"conversation_id"`
	QueueName         string   `json:"queue_name,omitempty"`
	CallerNumber      string   `json:"caller_number,omitempty"`
	CallerName        string   `json:"caller_name,omitempty"`
	Priority          *int     `json:"priority,omitempty"`
	RequiredSkills    []string `json:"required_skills,omitempty"`
	Language          string   `json:"language,omitempty"`
	PreferredAgentID  string   `json:"preferred_agent_id,omitempty"`
	StickySeconds     int      `json:"sticky_seconds,omitempty"`
	ReplacesContactID string   `json:"replaces_contact_id,omitempty"`
}

// EnqueueReply is the ACD's reply.
type EnqueueReply struct {
	OK        bool            `json:"ok"`
	ContactID string          `json:"contact_id"`
	QueueID   string          `json:"queue_id"`
	Position  int             `json:"position"`
	Code      string          `json:"code"`
	Message   string          `json:"message"`
	Fallback  json.RawMessage `json:"fallback"`
}

// enqueue hands a queued conversation to the ACD. On failure the conversation is
// parked in the backlog (retried by the timer loop) with the account's offline reply.
func (s *Service) enqueue(ctx context.Context, tid, convID string, o enqueueOpts) {
	var req EnqueueRequest
	var acct model.Account
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		c, err := tx.Conversation(ctx, convID)
		if err != nil {
			return err
		}
		if c.Status != model.StatusQueued && c.Status != model.StatusBacklog {
			return ErrState
		}
		acct, err = tx.Account(ctx, c.AccountID)
		if err != nil {
			return err
		}
		cust, err := tx.Customer(ctx, c.CustomerID)
		if err != nil {
			return err
		}
		qn := firstNonEmpty(o.queueName, c.QueueName, Routing(acct).QueueName)
		skills := append([]string{}, c.RequiredSkills...)
		if r := Routing(acct); r.LanguageSkills && r.Language == "" && c.Language != "en" {
			sk := languageSkill(c.Language)
			if sk != "" {
				skills = appendUnique(skills, sk)
			}
		}
		req = EnqueueRequest{
			Channel: c.Channel, ConversationID: c.ID, QueueName: qn, CallerName: cust.DisplayName,
			CallerNumber: handle(cust, c.Channel), Priority: c.Priority, RequiredSkills: skills, Language: c.Language,
			PreferredAgentID: o.preferredAgent, StickySeconds: o.stickySeconds, ReplacesContactID: o.replaces,
		}
		if req.PreferredAgentID == "" && c.LastAgentID != "" {
			req.PreferredAgentID, req.StickySeconds = c.LastAgentID, 60
		}
		return nil
	})
	if err != nil {
		if !errors.Is(err, ErrState) {
			s.log().Warn("enqueue: load conversation", "conversation_id", convID, "err", err)
		}
		return
	}
	rctx, cancel := context.WithTimeout(ctx, s.acdTimeout())
	var rep EnqueueReply
	err = s.Bus.Request(rctx, tid, "queue.cmd.enqueue", convID, req, &rep)
	cancel()
	if err != nil {
		rep = EnqueueReply{OK: false, Code: "acd_unreachable", Message: err.Error()}
	}
	var changed model.Conversation
	var prev string
	var parkedNow bool
	err = s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		c, err := tx.LockConversation(ctx, convID)
		if err != nil {
			return err
		}
		prev = c.Status
		if rep.OK {
			// An offer may already have arrived for this contact (the ACD routes at once).
			if c.Status == model.StatusQueued || c.Status == model.StatusBacklog {
				c.Status = model.StatusQueued
			}
			if c.ContactID == "" || c.Status == model.StatusQueued {
				c.ContactID = rep.ContactID
			}
			c.QueueID = firstNonEmpty(rep.QueueID, c.QueueID)
			c.QueueName = req.QueueName
		} else {
			if c.Status != model.StatusQueued && c.Status != model.StatusBacklog {
				return nil
			}
			parkedNow = c.Status != model.StatusBacklog
			c.Status, c.ContactID = model.StatusBacklog, ""
		}
		if err := tx.SaveConversation(ctx, c); err != nil {
			return err
		}
		changed = c
		return nil
	})
	if err != nil {
		s.log().Warn("enqueue: save", "conversation_id", convID, "err", err)
		return
	}
	if changed.ID == "" {
		return
	}
	s.statusChanged(ctx, changed, prev)
	r := Routing(acct)
	if rep.OK && r.QueuedText != "" && prev != model.StatusOffered && (prev != model.StatusQueued || o.announce) {
		_, _ = s.systemMessage(ctx, tid, convID, "system", r.QueuedText)
	}
	if !rep.OK {
		s.log().Info("conversation parked in backlog", "conversation_id", convID, "code", rep.Code, "message", rep.Message)
		if parkedNow && r.OfflineText != "" {
			_, _ = s.systemMessage(ctx, tid, convID, "system", r.OfflineText)
		}
	}
}

func (s *Service) acdTimeout() time.Duration {
	if s.ACDTimeout > 0 {
		return s.ACDTimeout
	}
	return 2 * time.Second
}

func appendUnique(list []string, v string) []string {
	for _, x := range list {
		if x == v {
			return list
		}
	}
	return append(list, v)
}

// handle is the customer's address on a channel, shown on the wallboard snapshot.
func handle(c model.Customer, channel string) string {
	want := model.IdentVisitor
	switch channel {
	case model.ChannelWhatsApp:
		want = model.IdentPhone
	case model.ChannelEmail:
		want = model.IdentEmail
	}
	for _, id := range c.Identities {
		if id.Kind == want {
			return id.Value
		}
	}
	for _, id := range c.Identities {
		if id.Kind != model.IdentVisitor {
			return id.Value
		}
	}
	return ""
}

// ---------------------------------------------------------------------------
// ACD commands (zc.<tid>.conversation.cmd.*)
// ---------------------------------------------------------------------------

// OfferCommand is the data of conversation.cmd.offer.
type OfferCommand struct {
	ConversationID      string `json:"conversation_id"`
	ContactID           string `json:"contact_id"`
	QueueID             string `json:"queue_id"`
	Attempt             int    `json:"attempt"`
	AgentID             string `json:"agent_id"`
	UserID              string `json:"user_id"`
	OfferTimeoutSeconds int    `json:"offer_timeout_seconds"`
	AutoAccept          bool   `json:"auto_accept"`
	// Offers: a first_responder offer (052) to several agents at once, each with its own
	// attempt; the first to accept wins. AgentID/UserID/Attempt then name the first leg
	// and Attempt is the offer's base attempt.
	Offers []model.OfferCandidate `json:"offers,omitempty"`
	Target *struct {
		Type  string `json:"type"`
		Value string `json:"value"`
	} `json:"target,omitempty"`
}

// Reply is a command reply (ADR 0005 section 5 shape).
type Reply struct {
	OK      bool   `json:"ok"`
	Code    string `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
}

// HandleCommand serves the ACD's conversation commands.
func (s *Service) HandleCommand(ctx context.Context, tid, action string, env events.Envelope) any {
	var cmd OfferCommand
	if err := json.Unmarshal(env.Data, &cmd); err != nil || cmd.ConversationID == "" {
		return Reply{Code: "invalid", Message: "conversation_id is required"}
	}
	var err error
	switch action {
	case "offer":
		err = s.offer(ctx, tid, cmd)
	case "cancel_offer":
		err = s.cancelOffer(ctx, tid, cmd)
	case "transfer":
		err = s.overflow(ctx, tid, cmd)
	default:
		return Reply{Code: "invalid", Message: "unknown command " + action}
	}
	switch {
	case err == nil:
		return Reply{OK: true}
	case errors.Is(err, store.ErrNotFound), errors.Is(err, ErrState):
		return Reply{Code: "conversation_gone", Message: err.Error()}
	default:
		s.log().Error("conversation command", "action", action, "conversation_id", cmd.ConversationID, "err", err)
		return Reply{Code: "internal", Message: "internal error"}
	}
}

func (s *Service) offer(ctx context.Context, tid string, cmd OfferCommand) error {
	if cmd.Attempt <= 0 || cmd.AgentID == "" || cmd.ContactID == "" {
		return fmt.Errorf("%w: offer needs contact_id, attempt and agent_id", ErrInvalid)
	}
	timeout := cmd.OfferTimeoutSeconds
	if timeout <= 0 {
		timeout = s.DefaultOfferTimeout
	}
	if timeout <= 0 {
		timeout = 30
	}
	now := s.now()
	var c model.Conversation
	var prev string
	var repeat, preview_ bool
	var firstText string
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		c, err = tx.LockConversation(ctx, cmd.ConversationID)
		if err != nil {
			return err
		}
		prev = c.Status
		if c.Status == model.StatusClosed || c.Status == model.StatusBot {
			return ErrState
		}
		if c.ContactID == cmd.ContactID && c.OfferAttempt >= cmd.Attempt {
			repeat = true // retried command: already done
			return nil
		}
		if c.Status == model.StatusAssigned && c.ContactID != cmd.ContactID {
			return ErrState
		}
		c.ContactID, c.QueueID = cmd.ContactID, firstNonEmpty(cmd.QueueID, c.QueueID)
		c.OfferAttempt, c.OfferAgentID, c.OfferUserID = cmd.Attempt, cmd.AgentID, cmd.UserID
		c.OfferCandidates = nil
		if len(cmd.Offers) > 1 && !cmd.AutoAccept {
			// Offered to several agents: nobody holds it until one of them accepts.
			c.OfferAgentID, c.OfferUserID = "", ""
			c.OfferCandidates = append([]model.OfferCandidate(nil), cmd.Offers...)
		}
		if cmd.AutoAccept {
			c.Status, c.AgentID, c.UserID, c.LastAgentID = model.StatusAssigned, cmd.AgentID, cmd.UserID, cmd.AgentID
			c.AssignedAt, c.OfferExpiresAt = tp(now), nil
		} else {
			c.Status, c.OfferExpiresAt = model.StatusOffered, tp(now.Add(time.Duration(timeout)*time.Second))
		}
		msgs, err := tx.RecentMessages(ctx, c.ID, 20)
		if err != nil {
			return err
		}
		for i := len(msgs) - 1; i >= 0; i-- {
			if msgs[i].Author == "customer" && msgs[i].Text != "" {
				firstText = msgs[i].Text
				preview_ = true
				break
			}
		}
		return tx.SaveConversation(ctx, c)
	})
	if err != nil || repeat {
		return err
	}
	if !preview_ && c.Subject != "" {
		firstText = c.Subject
	}
	legs := c.OfferCandidates
	if len(legs) == 0 {
		legs = []model.OfferCandidate{{AgentID: c.OfferAgentID, UserID: c.OfferUserID, Attempt: c.OfferAttempt}}
	}
	for _, l := range legs { // one event per agent: each desktop shows its own offer
		s.publish(ctx, tid, "offered", c, map[string]any{
			"conversation_id": c.ID, "contact_id": c.ContactID, "queue_id": nullable(c.QueueID), "attempt": l.Attempt,
			"agent_id": l.AgentID, "user_id": nullable(l.UserID), "channel": c.Channel, "customer_id": c.CustomerID,
			"expires_at": c.OfferExpiresAt, "preview": preview(firstText), "auto_accept": cmd.AutoAccept,
			"first_responder": len(c.OfferCandidates) > 0,
		})
	}
	if cmd.AutoAccept {
		s.acceptedEvent(ctx, c)
	}
	s.statusChanged(ctx, c, prev)
	return nil
}

func (s *Service) acceptedEvent(ctx context.Context, c model.Conversation) {
	s.publish(ctx, c.TenantID, "accepted", c, map[string]any{
		"conversation_id": c.ID, "contact_id": c.ContactID, "queue_id": nullable(c.QueueID), "attempt": c.OfferAttempt,
		"agent_id": c.AgentID, "user_id": nullable(c.UserID), "channel": c.Channel,
	})
}

func (s *Service) cancelOffer(ctx context.Context, tid string, cmd OfferCommand) error {
	var c model.Conversation
	changed := false
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		c, err = tx.LockConversation(ctx, cmd.ConversationID)
		if err != nil {
			return err
		}
		if c.Status != model.StatusOffered || c.ContactID != cmd.ContactID || (cmd.Attempt != 0 && c.OfferAttempt != cmd.Attempt) {
			return nil // already resolved: idempotent
		}
		c.Status, c.OfferExpiresAt, c.OfferCandidates = model.StatusQueued, nil, nil
		changed = true
		return tx.SaveConversation(ctx, c)
	})
	if err == nil && changed {
		s.statusChanged(ctx, c, model.StatusOffered)
	}
	return err
}

// overflow handles conversation.cmd.transfer: the ACD sends a waiting conversation to a
// non-queue overflow target. It is parked in the backlog with the offline reply; a
// "hangup" target closes it.
func (s *Service) overflow(ctx context.Context, tid string, cmd OfferCommand) error {
	var c model.Conversation
	var prev string
	var acct model.Account
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		c, err = tx.LockConversation(ctx, cmd.ConversationID)
		if err != nil {
			return err
		}
		if c.ContactID != cmd.ContactID || c.Status == model.StatusClosed {
			prev = c.Status
			return nil
		}
		acct, err = tx.Account(ctx, c.AccountID)
		if err != nil {
			return err
		}
		prev = c.Status
		if cmd.Target != nil && cmd.Target.Type == "hangup" {
			c.Status, c.ClosedAt, c.CloseReason = model.StatusClosed, tp(s.now()), model.ClosedOverflow
		} else {
			c.Status = model.StatusBacklog
		}
		c.ContactID, c.OfferExpiresAt, c.OfferCandidates = "", nil, nil
		return tx.SaveConversation(ctx, c)
	})
	if err != nil || prev == c.Status {
		return err
	}
	r := Routing(acct)
	s.statusChanged(ctx, c, prev)
	if c.Status == model.StatusClosed {
		s.endedEvent(ctx, c, model.ClosedOverflow)
		if r.ClosedText != "" {
			_, _ = s.systemMessage(ctx, tid, c.ID, "system", r.ClosedText)
		}
	} else if r.OfflineText != "" {
		_, _ = s.systemMessage(ctx, tid, c.ID, "system", r.OfflineText)
	}
	return nil
}

// ---------------------------------------------------------------------------
// Agent actions
// ---------------------------------------------------------------------------

// Actor is the person (or service) acting through the API.
type Actor struct {
	UserID     string
	Supervisor bool // supervisor, tenant_admin, platform_admin or a service
	// Scope limits a supervisor to conversations through their queues or handled by their agents (migration
	// 115, ADR 0035 s16). nil: the whole company.
	Scope *Scope
}

// Scope is what a supervisor limited to their own queues oversees: queue ids and web user ids.
type Scope struct {
	Queues map[string]bool
	Users  map[string]bool
}

// Oversees reports whether the actor acts as a supervisor on this conversation.
func (a Actor) Oversees(c model.Conversation) bool {
	if !a.Supervisor {
		return false
	}
	if a.Scope == nil {
		return true
	}
	if (c.QueueID != "" && a.Scope.Queues[c.QueueID]) || (c.UserID != "" && a.Scope.Users[c.UserID]) ||
		(c.OfferUserID != "" && a.Scope.Users[c.OfferUserID]) {
		return true
	}
	for _, o := range c.OfferCandidates {
		if a.Scope.Users[o.UserID] {
			return true
		}
	}
	return false
}

func (a Actor) owns(c model.Conversation) bool {
	return a.Oversees(c) || (a.UserID != "" && a.UserID == c.UserID)
}

// Accept takes an offered conversation.
func (s *Service) Accept(ctx context.Context, tid, convID string, attempt int, a Actor) (model.Conversation, error) {
	var c model.Conversation
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		c, err = tx.LockConversation(ctx, convID)
		if err != nil {
			return err
		}
		if c.Status == model.StatusAssigned && c.UserID == a.UserID && (attempt == 0 || attempt == c.OfferAttempt) {
			return errAlready
		}
		if c.Status != model.StatusOffered {
			return ErrState
		}
		if len(c.OfferCandidates) > 0 {
			// First responder: the first candidate to accept takes it; the ACD withdraws the rest.
			leg, ok := c.CandidateFor(a.UserID)
			if !ok {
				return ErrForbidden
			}
			if attempt != 0 && attempt != c.OfferAttempt && attempt != leg.Attempt {
				return ErrState
			}
			c.OfferAttempt, c.OfferAgentID, c.OfferUserID, c.OfferCandidates = leg.Attempt, leg.AgentID, leg.UserID, nil
		} else if attempt != 0 && attempt != c.OfferAttempt {
			return ErrState
		}
		if c.OfferUserID == "" || c.OfferUserID != a.UserID {
			return ErrForbidden
		}
		c.Status, c.AgentID, c.UserID, c.LastAgentID = model.StatusAssigned, c.OfferAgentID, c.OfferUserID, c.OfferAgentID
		c.AssignedAt, c.OfferExpiresAt = tp(s.now()), nil
		return tx.SaveConversation(ctx, c)
	})
	if errors.Is(err, errAlready) {
		return c, nil
	}
	if err != nil {
		return c, err
	}
	s.acceptedEvent(ctx, c)
	s.statusChanged(ctx, c, model.StatusOffered)
	return c, nil
}

var errAlready = errors.New("already done")

// Decline refuses an offer; the ACD offers the conversation to someone else.
func (s *Service) Decline(ctx context.Context, tid, convID string, attempt int, a Actor) error {
	return s.declineOffer(ctx, tid, convID, attempt, "declined", &a)
}

func (s *Service) declineOffer(ctx context.Context, tid, convID string, attempt int, cause string, a *Actor) error {
	var c model.Conversation
	var agentID, userID string
	var evAttempt int
	partial := false
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		c, err = tx.LockConversation(ctx, convID)
		if err != nil {
			return err
		}
		if c.Status != model.StatusOffered {
			return ErrState
		}
		if a == nil && c.OfferExpiresAt != nil && c.OfferExpiresAt.After(s.now()) {
			return ErrState
		}
		evAttempt = c.OfferAttempt
		if len(c.OfferCandidates) > 0 && a != nil {
			// One agent of a first-responder offer says no: only their leg ends. A supervisor
			// declining (no leg of their own) ends the whole offer.
			if leg, ok := c.CandidateFor(a.UserID); ok {
				if attempt != 0 && attempt != c.OfferAttempt && attempt != leg.Attempt {
					return ErrState
				}
				agentID, userID, evAttempt = leg.AgentID, leg.UserID, leg.Attempt
				rest := make([]model.OfferCandidate, 0, len(c.OfferCandidates))
				for _, o := range c.OfferCandidates {
					if o.Attempt != leg.Attempt {
						rest = append(rest, o)
					}
				}
				c.OfferCandidates = rest
				if len(rest) > 0 {
					partial = true
					return tx.SaveConversation(ctx, c)
				}
			} else if !a.Oversees(c) {
				return ErrForbidden
			}
		} else {
			if attempt != 0 && attempt != c.OfferAttempt {
				return ErrState
			}
			if a != nil && !a.Oversees(c) && c.OfferUserID != a.UserID {
				return ErrForbidden
			}
			agentID, userID = c.OfferAgentID, c.OfferUserID
		}
		c.Status, c.OfferExpiresAt, c.OfferCandidates = model.StatusQueued, nil, nil
		return tx.SaveConversation(ctx, c)
	})
	if err != nil {
		return err
	}
	// A whole first-responder offer that ran out (or a supervisor's decline) carries no
	// agent_id and the base attempt: the ACD ends every leg (ADR 0005 section 13).
	s.publish(ctx, tid, "offer_declined", c, map[string]any{
		"conversation_id": c.ID, "contact_id": c.ContactID, "queue_id": nullable(c.QueueID), "attempt": evAttempt,
		"agent_id": agentID, "user_id": nullable(userID), "cause": cause, "channel": c.Channel,
	})
	if !partial {
		s.statusChanged(ctx, c, model.StatusOffered)
	}
	return nil
}

// ReplyRequest is an agent's outbound message.
type ReplyRequest struct {
	Text     string          `json:"text"`
	HTML     string          `json:"html,omitempty"`
	Template *model.Template `json:"template,omitempty"`
	// Email only
	Subject string   `json:"subject,omitempty"`
	Cc      []string `json:"cc,omitempty"`
	AgentID string   `json:"-"`
	// aiDraftID: the AI draft this message sends (ApproveDraft).
	aiDraftID string
}

// WhatsAppWindow is Meta's customer service window: free-form replies are allowed
// for 24 hours after the customer's last message.
const WhatsAppWindow = 24 * time.Hour

// WindowOpen reports whether a free-form WhatsApp reply is allowed now.
func WindowOpen(c model.Conversation, now time.Time) bool {
	return c.LastCustomerMessageAt != nil && now.Sub(*c.LastCustomerMessageAt) < WhatsAppWindow
}

// Reply sends an agent's message.
func (s *Service) Reply(ctx context.Context, tid, convID string, a Actor, req ReplyRequest) (model.Message, error) {
	req.Text = strings.TrimSpace(req.Text)
	if req.Text == "" && req.Template == nil {
		return model.Message{}, &FieldError{"text", "required"}
	}
	if len(req.Text) > 4096*4 {
		return model.Message{}, &FieldError{"text", "too long"}
	}
	var msg model.Message
	var c model.Conversation
	var sess model.AISession
	var tookOver, hadAI bool
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		c, err = tx.LockConversation(ctx, convID)
		if err != nil {
			return err
		}
		if !a.owns(c) {
			return ErrForbidden
		}
		if c.Status == model.StatusClosed && c.Channel == model.ChannelChat {
			return ErrState
		}
		if c.Status == model.StatusBot && a.UserID != "" {
			// A person writing in a conversation the AI is handling takes it over (P4-03).
			if sess, hadAI, err = s.takeOverTx(ctx, tx, &c, a); err != nil {
				return err
			}
			tookOver = true
		}
		if req.aiDraftID == "" {
			// The person answered themselves: an AI draft waiting here is no longer needed.
			if err := tx.SupersedeAIDrafts(ctx, c.ID); err != nil {
				return err
			}
		}
		now := s.now()
		content := model.MessageContent{}
		switch c.Channel {
		case model.ChannelWhatsApp:
			if req.Template != nil {
				if req.Template.Name == "" || req.Template.Language == "" {
					return &FieldError{"template", "name and language are required"}
				}
				content.Template = req.Template
				if req.Text == "" {
					req.Text = "[template " + req.Template.Name + "]"
				}
			} else if !WindowOpen(c, now) {
				return ErrTemplateNeeded
			}
		case model.ChannelEmail:
			content.Subject = req.Subject
			if content.Subject == "" {
				content.Subject = c.Subject
			}
			content.Cc = req.Cc
		}
		agentID := c.AgentID
		if c.UserID != a.UserID {
			agentID = ""
		}
		msg = model.Message{
			ID: events.UUIDv7(), TenantID: tid, ConversationID: c.ID, AccountID: c.AccountID, Direction: "out",
			Author: "agent", AgentUserID: a.UserID, AgentID: agentID, Text: req.Text, HTML: req.HTML,
			Status: model.MsgQueued, NextAttemptAt: tp(now), CreatedAt: now,
		}
		msg.Content, _ = json.Marshal(content)
		if req.aiDraftID != "" {
			msg.Content = mergeContent(msg.Content, map[string]any{"ai_draft_id": req.aiDraftID})
		}
		if _, err := tx.InsertMessage(ctx, msg); err != nil {
			return err
		}
		if c.FirstResponseAt == nil {
			c.FirstResponseAt = tp(now)
		}
		c.LastMessageAt = tp(now)
		return tx.SaveConversation(ctx, c)
	})
	if err != nil {
		return msg, err
	}
	if tookOver {
		s.afterTakeOver(ctx, tid, c, sess, hadAI, a)
	}
	s.messageEvent(ctx, c, msg)
	id := msg.ID
	s.goBG(func(ctx context.Context) { s.Deliver(ctx, tid, id) })
	return msg, nil
}

// mergeContent adds fields to a message's content object.
func mergeContent(raw json.RawMessage, extra map[string]any) json.RawMessage {
	m := map[string]any{}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &m)
	}
	for k, v := range extra {
		m[k] = v
	}
	b, _ := json.Marshal(m)
	return b
}

// CloseRequest closes a conversation.
type CloseRequest struct {
	Disposition string `json:"disposition"`
	Note        string `json:"note"`
}

// Close ends a conversation by an agent or supervisor.
func (s *Service) Close(ctx context.Context, tid, convID string, a Actor, req CloseRequest) (model.Conversation, error) {
	if len(req.Disposition) > 100 {
		return model.Conversation{}, &FieldError{"disposition", "at most 100 characters"}
	}
	if len(req.Note) > 4000 {
		return model.Conversation{}, &FieldError{"note", "at most 4000 characters"}
	}
	return s.closeConv(ctx, tid, convID, model.ClosedByAgent, func(c model.Conversation) error {
		if !a.owns(c) {
			return ErrForbidden
		}
		return nil
	}, req)
}

// CustomerClosed ends a conversation because the customer left (web chat "end chat").
func (s *Service) CustomerClosed(ctx context.Context, tid, convID string) (model.Conversation, error) {
	return s.closeConv(ctx, tid, convID, model.ClosedByCustomer, nil, CloseRequest{})
}

func (s *Service) closeConv(ctx context.Context, tid, convID, reason string, check func(model.Conversation) error, req CloseRequest) (model.Conversation, error) {
	var c model.Conversation
	var prev string
	var acct model.Account
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		c, err = tx.LockConversation(ctx, convID)
		if err != nil {
			return err
		}
		if check != nil {
			if err := check(c); err != nil {
				return err
			}
		}
		if c.Status == model.StatusClosed {
			return errAlready
		}
		acct, err = tx.Account(ctx, c.AccountID)
		if err != nil {
			return err
		}
		prev = c.Status
		c.Status, c.ClosedAt, c.CloseReason, c.OfferExpiresAt = model.StatusClosed, tp(s.now()), reason, nil
		if req.Disposition != "" {
			c.Disposition = req.Disposition
		}
		if req.Note != "" {
			c.Note = req.Note
		}
		if err := s.finishAISession(ctx, tx, &c, reason); err != nil {
			return err
		}
		return tx.SaveConversation(ctx, c)
	})
	if errors.Is(err, errAlready) {
		return c, nil
	}
	if err != nil {
		return c, err
	}
	s.turns.cancel(c.ID)
	s.endedEvent(ctx, c, reason)
	s.statusChanged(ctx, c, prev)
	if r := Routing(acct); r.ClosedText != "" && reason != model.ClosedByCustomer && c.Channel != model.ChannelEmail {
		_, _ = s.systemMessage(ctx, tid, c.ID, "system", r.ClosedText)
	}
	s.sendSurvey(ctx, c, acct)
	return c, nil
}

// TransferRequest moves a conversation to another queue or agent.
type TransferRequest struct {
	QueueName string `json:"queue_name"`
	AgentID   string `json:"agent_id"` // ACD agent id
}

// Transfer ends the current ACD contact and enqueues a new one.
func (s *Service) Transfer(ctx context.Context, tid, convID string, a Actor, req TransferRequest) (model.Conversation, error) {
	if req.QueueName == "" && req.AgentID == "" {
		return model.Conversation{}, &FieldError{"queue_name", "queue_name or agent_id is required"}
	}
	var c, old model.Conversation
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		c, err = tx.LockConversation(ctx, convID)
		if err != nil {
			return err
		}
		if !a.owns(c) {
			return ErrForbidden
		}
		if c.Status == model.StatusClosed || c.Status == model.StatusBot {
			return ErrState
		}
		old = c
		if req.QueueName != "" {
			c.QueueName = req.QueueName
		}
		c.Status, c.AgentID, c.UserID, c.OfferExpiresAt = model.StatusQueued, "", "", nil
		return tx.SaveConversation(ctx, c)
	})
	if err != nil {
		return c, err
	}
	if old.ContactID != "" {
		s.endedEvent(ctx, old, model.EndTransferred)
	}
	s.statusChanged(ctx, c, old.Status)
	o := enqueueOpts{replaces: old.ContactID, queueName: req.QueueName}
	if req.AgentID != "" {
		o.preferredAgent, o.stickySeconds = req.AgentID, 300
	}
	s.enqueue(ctx, tid, convID, o)
	return c, nil
}

// systemMessage sends an automatic message (greeting, queued, offline, closed) or a bot reply.
func (s *Service) systemMessage(ctx context.Context, tid, convID, author, text string) (model.Message, error) {
	return s.systemMessageContent(ctx, tid, convID, author, text, nil)
}

// systemMessageContent is systemMessage with extra content fields (an AI agent's answer carries "ai").
func (s *Service) systemMessageContent(ctx context.Context, tid, convID, author, text string, extra map[string]any) (model.Message, error) {
	var msg model.Message
	var c model.Conversation
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		c, err = tx.Conversation(ctx, convID)
		if err != nil {
			return err
		}
		now := s.now()
		if c.Channel == model.ChannelWhatsApp && !WindowOpen(c, now) {
			return ErrTemplateNeeded
		}
		msg = model.Message{
			ID: events.UUIDv7(), TenantID: tid, ConversationID: c.ID, AccountID: c.AccountID, Direction: "out",
			Author: author, Text: text, Status: model.MsgQueued, NextAttemptAt: tp(now), CreatedAt: now,
		}
		if c.Channel == model.ChannelEmail {
			msg.Content, _ = json.Marshal(model.MessageContent{Subject: c.Subject})
		}
		if len(extra) > 0 {
			msg.Content = mergeContent(msg.Content, extra)
		}
		if _, err := tx.InsertMessage(ctx, msg); err != nil {
			return err
		}
		c.LastMessageAt = tp(now)
		return tx.SaveConversation(ctx, c)
	})
	if err != nil {
		return msg, err
	}
	s.messageEvent(ctx, c, msg)
	id := msg.ID
	s.goBG(func(ctx context.Context) { s.Deliver(ctx, tid, id) })
	return msg, nil
}
