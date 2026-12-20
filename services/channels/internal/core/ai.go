package core

// The messaging AI agent (build plan P4-03, P4-05, P4-07; ADR 0030).
//
// An account's routing config names an AI agent from the company's registry (bot.agent_id). The agent
// answers the conversation while its status is "bot": it reads business records and acts through the AI
// gateway's tool policy and services/integrations (the action framework the voice agent uses), records every
// source it read and action it took as a step with an audit row, and hands the customer to a queue when it
// cannot help. A person can step in at any time:
//
//   - typing in the conversation pauses the AI at once (a turn in flight is cancelled and its reply is not
//     sent); the AI resumes AIPause after the last keystroke if the person did not send anything;
//   - sending a message, or "Take over", gives the conversation to that person;
//   - "Release to AI" gives it back.
//
// On email the AI writes a draft that a person approves (089), unless the mailbox allows auto-send.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/agents"
	"github.com/khuram2025/zenconnect/services/channels/internal/events"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

// AIPause is how long the AI waits after a person's last keystroke before it answers again
// (Service.AIPause overrides it).
const AIPause = 30 * time.Second

func (s *Service) aiPause() time.Duration {
	if s.AIPause > 0 {
		return s.AIPause
	}
	return AIPause
}

// LegacyAgentID names the plain bot of an account with no registry agent.
const LegacyAgentID = "chat_bot"

// Bot runs one AI agent turn (services/channels/internal/bot over the AI gateway).
type Bot interface {
	Turn(ctx context.Context, tid string, in BotTurn) (BotResult, error)
}

// AgentLookup finds a company's published AI agent (the registry bucket, ADR 0026).
type AgentLookup interface {
	Get(tid, aid string) (agents.Agent, bool)
}

// PendingCall is a tool call waiting for the customer's yes (policy effect confirm).
type PendingCall struct {
	StepID     string          `json:"step_id,omitempty"`
	ToolCallID string          `json:"tool_call_id"`
	Tool       string          `json:"tool"`
	Arguments  json.RawMessage `json:"arguments"`
}

// StepRecord is a source the AI read or an action it took, reported by the bot as it happens.
type StepRecord struct {
	Kind       string // source | action | control
	Tool       string
	Label      string
	System     string
	Status     string
	Summary    string
	ToolCallID string
	GrantID    string
	RunID      string
	ArgsSHA256 string
	Pending    *PendingCall
	MS         int
}

// BotTurn is everything the bot needs for one turn.
type BotTurn struct {
	Agent    agents.Agent
	Conv     model.Conversation
	Route    string
	History  []model.Message
	Language string // answer in this language
	// HistoryNote describes the customer's earlier contacts (a "history" source).
	HistoryNote string
	// The customer answered a pending confirmation.
	Confirmed *PendingCall
	Declined  *PendingCall
	Turn      int
	Step      func(ctx context.Context, r StepRecord) error
}

// BotResult is one bot turn.
type BotResult struct {
	Text      string
	Handover  bool   // hand the conversation to a person
	Reason    string // why (tool, fallback, error, max_turns)
	Summary   string // the AI's one-line summary (hand-over or end)
	Resolved  bool   // the AI ended the conversation as resolved
	Awaiting  bool   // the AI asked the customer to confirm an action
	ToolCalls int
}

// ---------------------------------------------------------------------------- agent and session

type turnCancels struct {
	mu sync.Mutex
	m  map[string]context.CancelFunc
}

func (t *turnCancels) set(id string, c context.CancelFunc) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.m == nil {
		t.m = map[string]context.CancelFunc{}
	}
	t.m[id] = c
}

func (t *turnCancels) clear(id string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.m, id)
}

// cancel stops a turn in flight; true if one was running.
func (t *turnCancels) cancel(id string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	c, ok := t.m[id]
	if ok {
		c()
		delete(t.m, id)
	}
	return ok
}

// agentFor resolves the account's AI agent. ok is false when the account names an agent that is not
// published (archived, or not yet copied to this service).
func (s *Service) agentFor(tid string, cfg model.BotConfig) (agents.Agent, bool) {
	if cfg.AgentID == "" {
		sys := cfg.SystemPrompt
		if sys == "" {
			sys = DefaultSystemPrompt
		}
		return agents.Agent{TenantID: tid, ID: LegacyAgentID, Def: agents.Definition{
			Name: "AI assistant", Instructions: sys, Languages: []string{"en", "ar"}, DefaultLanguage: "en",
		}}, true
	}
	if s.Agents == nil {
		return agents.Agent{}, false
	}
	return s.Agents.Get(tid, cfg.AgentID)
}

// DefaultSystemPrompt is used by the plain bot when the account sets none.
const DefaultSystemPrompt = `You are the first-line assistant for this company's customer messages.
Answer briefly and politely. If you cannot help, the customer asks for a person, or the request needs
account access, call transfer_to_human with a one-line summary. Never invent policies, prices or
account details.`

func botConfig(acct model.Account) model.BotConfig {
	r := Routing(acct)
	cfg := model.BotConfig{}
	if r.Bot != nil {
		cfg = *r.Bot
	}
	if cfg.MaxTurns <= 0 {
		cfg.MaxTurns = 6
	}
	return cfg
}

// answerLanguage: the language the customer is writing in (P5-07: the same rules as the voice agent, over all
// their messages, so "ok" or "thank you" in an Arabic conversation does not switch it), limited to the
// languages the agent speaks; the conversation's language is where it starts.
func answerLanguage(a agents.Agent, c model.Conversation, texts []string) string {
	langs := a.Def.Languages
	if len(langs) == 0 {
		langs = []string{"en", "ar"}
	}
	def := a.Def.DefaultLanguage
	if def == "" {
		def = "en"
	}
	return trackLanguage(langs, def, c.Language, texts)
}

func trackLanguage(langs []string, def, conv string, texts []string) string {
	initial, known := def, false
	for _, l := range langs {
		if conv != "" && strings.EqualFold(strings.SplitN(l, "-", 2)[0], conv) {
			initial, known = conv, true
		}
	}
	t := NewLanguageTracker(langs, initial, known)
	for _, x := range texts {
		t.Observe(x, "")
	}
	return t.Lang
}

// customerTexts: what the customer wrote in the conversation, oldest first.
func customerTexts(history []model.Message) []string {
	var out []string
	for _, m := range history {
		if m.Author == "customer" && strings.TrimSpace(m.Text) != "" {
			out = append(out, m.Text)
		}
	}
	return out
}

var yesRe = regexp.MustCompile(`(?i)^\s*(?:yes|yeah|yep|y|ok|okay|sure|confirm(?:ed)?|go ahead|please do|correct|نعم|ايوه|أيوه|ايوا|اكيد|أكيد|تمام|موافق|اوكي|أوكي|تأكيد|أكد|اكد)(?:[\s\p{P}]|$)`)
var noRe = regexp.MustCompile(`(?i)^\s*(?:no|nope|n|cancel|stop|don'?t|do not|لا|كلا|إلغاء|الغاء|لا شكرا)(?:[\s\p{P}]|$)`)

// ConfirmReply reads a customer's answer to "reply YES to confirm": yes, no, or neither.
func ConfirmReply(text string) (yes, no bool) {
	t := strings.TrimSpace(text)
	return yesRe.MatchString(t), noRe.MatchString(t)
}

// ResolvedBy is the one written rule for who resolved a messaging conversation (ADR 0030 section 4).
//
//   - "agent": a person wrote at least one message in it (an approved AI draft is the person's message).
//   - "ai": no person wrote, an AI agent answered at least once, nobody took it over and it was never handed
//     to a queue, and it closed because the AI ended it as resolved, or because the customer left or went
//     quiet after the AI's last answer (not with their own message unanswered).
//   - "none": everything else (overflow, abandoned, closed by staff without a reply).
func ResolvedBy(reason string, sess *model.AISession, agentMessages int, lastAuthor string) string {
	if reason == model.ClosedOverflow {
		return "none"
	}
	if agentMessages > 0 {
		return "agent"
	}
	if sess == nil || sess.Turns == 0 || sess.TakenOverBy != "" || sess.State == model.AITakenOver ||
		sess.State == model.AIHandedOver || sess.Outcome == "handed_over" || sess.Outcome == "taken_over" {
		return "none"
	}
	switch reason {
	case model.ClosedBot:
		return "ai"
	case model.ClosedByCustomer, model.ClosedExpired:
		if lastAuthor == "bot" {
			return "ai"
		}
	}
	return "none"
}

// finishAISession sets resolved_by and ends the AI session when a conversation closes (in closeConv's tx).
func (s *Service) finishAISession(ctx context.Context, tx *store.Tx, c *model.Conversation, reason string) error {
	var sess *model.AISession
	if a, err := tx.LockAISession(ctx, c.ID); err == nil {
		sess = &a
	} else if !errors.Is(err, store.ErrNotFound) {
		return err
	}
	n, err := tx.AgentMessages(ctx, c.ID)
	if err != nil {
		return err
	}
	last, err := tx.LastAuthor(ctx, c.ID)
	if err != nil {
		return err
	}
	c.ResolvedBy = ResolvedBy(reason, sess, n, last)
	if sess == nil {
		return nil
	}
	if sess.State == model.AIActive || sess.State == model.AIPaused {
		sess.State, sess.PausedUntil = model.AIEnded, nil
		if sess.Outcome == "" {
			if c.ResolvedBy == "ai" {
				sess.Outcome = "resolved"
			} else {
				sess.Outcome = "abandoned"
			}
		}
	}
	if sess.EndedAt == nil {
		sess.EndedAt = tp(s.now())
	}
	if err := tx.SaveAISession(ctx, *sess); err != nil {
		return err
	}
	return tx.SupersedeAIDrafts(ctx, c.ID)
}

// ---------------------------------------------------------------------------- steps

// auditAction maps a step kind to its audit_log action.
func auditAction(kind string) string {
	switch kind {
	case "source":
		return "ai.chat.source_used"
	case "action":
		return "ai.chat.action_taken"
	}
	return "ai.chat.control"
}

// recordStep writes one step and its audit row, and tells the inbox.
func (s *Service) recordStep(ctx context.Context, tid string, c model.Conversation, sess *model.AISession, turn int, actor string, r StepRecord) (model.AIStep, error) {
	st := model.AIStep{
		ID: events.UUIDv7(), ConversationID: c.ID, Turn: turn, Kind: r.Kind, Tool: r.Tool, Label: r.Label,
		System: r.System, Status: r.Status, Summary: r.Summary, ToolCallID: r.ToolCallID, GrantID: r.GrantID, RunID: r.RunID,
		ArgsSHA256: r.ArgsSHA256, CreatedAt: s.now(),
	}
	if r.MS > 0 {
		ms := r.MS
		st.MS = &ms
	}
	if r.Pending != nil {
		st.Pending, _ = json.Marshal(r.Pending)
	}
	if st.Label == "" {
		st.Label = r.Tool
	}
	detail := map[string]any{
		"conversation_id": c.ID, "step_id": st.ID, "channel": c.Channel, "kind": r.Kind, "tool": r.Tool,
		"system": nullable(r.System), "status": r.Status, "turn": turn,
		"tool_call_id": nullable(r.ToolCallID), "grant_id": nullable(r.GrantID), "run_id": nullable(r.RunID),
		"args_sha256": nullable(r.ArgsSHA256),
	}
	if sess != nil {
		detail["ai_agent_id"] = sess.AgentID
		if sess.AgentVersion != nil {
			detail["ai_agent_version"] = *sess.AgentVersion
		}
	}
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		return tx.InsertAIStep(ctx, &st, actor, auditAction(r.Kind), detail)
	})
	if err != nil {
		return st, err
	}
	s.publish(ctx, tid, "ai_step", c, map[string]any{
		"conversation_id": c.ID, "step_id": st.ID, "kind": st.Kind, "tool": st.Tool, "status": st.Status,
		"system": nullable(st.System), "audit_id": st.AuditID,
	})
	return st, nil
}

func (s *Service) aiStateEvent(ctx context.Context, c model.Conversation, sess model.AISession) {
	s.publish(ctx, c.TenantID, "ai_state", c, map[string]any{
		"conversation_id": c.ID, "agent_id": sess.AgentID, "state": sess.State, "paused_until": sess.PausedUntil,
		"outcome": nullable(sess.Outcome),
	})
}

// ---------------------------------------------------------------------------- the turn

// historyNote summarises the customer's earlier contacts for the prompt (a "history" source step).
func (s *Service) historyNote(ctx context.Context, tx *store.Tx, c model.Conversation) (string, int) {
	items, err := tx.Timeline(ctx, c.CustomerID, c.CreatedAt, 5)
	if err != nil || len(items) == 0 {
		return "", 0
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Earlier contacts with this customer (newest first):")
	n := 0
	for _, it := range items {
		if it.ConversationID == c.ID {
			continue
		}
		n++
		what := it.Channel
		if it.Kind == "call" {
			what = "call"
		}
		line := it.Subject
		if line == "" {
			line = it.Preview
		}
		if line == "" && it.Disposition != "" {
			line = it.Disposition
		}
		fmt.Fprintf(&b, "\n- %s, %s", it.At.UTC().Format("2 Jan 2006"), what)
		if line != "" {
			fmt.Fprintf(&b, ": %s", preview(line))
		}
	}
	if n == 0 {
		return "", 0
	}
	return b.String(), n
}

// botTurn answers the latest customer message with the AI agent, or hands over.
func (s *Service) botTurn(ctx context.Context, tid, convID string) {
	unlock := s.locks.lock(convID)
	defer unlock()
	var c model.Conversation
	var acct model.Account
	var history []model.Message
	var sess model.AISession
	var hadSession bool
	var pending *model.AIStep
	var note string
	var noteCount int
	now := s.now()
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		if c, err = tx.Conversation(ctx, convID); err != nil {
			return err
		}
		if acct, err = tx.Account(ctx, c.AccountID); err != nil {
			return err
		}
		if history, err = tx.RecentMessages(ctx, convID, 20); err != nil {
			return err
		}
		sess, err = tx.AISession(ctx, convID)
		switch {
		case err == nil:
			hadSession = true
		case !errors.Is(err, store.ErrNotFound):
			return err
		}
		if p, err := tx.PendingAIStep(ctx, convID); err == nil {
			pending = &p
		} else if !errors.Is(err, store.ErrNotFound) {
			return err
		}
		if !hadSession {
			note, noteCount = s.historyNote(ctx, tx, c)
		}
		return nil
	})
	if err != nil || c.Status != model.StatusBot {
		return
	}
	if hadSession && sess.State == model.AIPaused && sess.PausedUntil != nil && sess.PausedUntil.After(now) {
		return // a person is typing; the resume timer answers later
	}
	// Only answer when the customer wrote last (automatic texts such as the greeting do not count).
	last, waiting := lastCustomerText(history)
	if !waiting {
		return
	}
	cfg := botConfig(acct)
	agent, found := s.agentFor(tid, cfg)
	lang := answerLanguage(agent, c, customerTexts(history))

	if !hadSession || sess.State != model.AIActive || sess.AgentID != agent.ID || versionOf(sess) != agent.Version {
		name := agent.Def.Name
		if name == "" {
			name = "AI agent"
		}
		sess.ConversationID, sess.AgentID, sess.AgentName = c.ID, agent.ID, name
		if agent.ID == "" {
			sess.AgentID = LegacyAgentID
		}
		if agent.Version > 0 {
			v := agent.Version
			sess.AgentVersion = &v
		}
		sess.State, sess.PausedUntil, sess.Outcome, sess.EndedAt = model.AIActive, nil, "", nil
		if sess.StartedAt.IsZero() {
			sess.StartedAt = now
		}
	}
	sess.Language = lang
	err = s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		// A person may have started typing since the read above: their pause wins.
		if cur, err := tx.LockAISession(ctx, convID); err == nil && cur.State == model.AIPaused &&
			cur.PausedUntil != nil && cur.PausedUntil.After(s.now()) {
			return errAlready
		}
		if lang != c.Language {
			if err := tx.SetConversationLanguage(ctx, c.ID, lang); err != nil {
				return err
			}
		}
		return tx.SaveAISession(ctx, sess)
	})
	if errors.Is(err, errAlready) {
		return
	}
	if err != nil {
		s.log().Warn("ai session", "conversation_id", convID, "err", err)
		return
	}
	if !hadSession {
		s.aiStateEvent(ctx, c, sess)
		if note != "" {
			_, _ = s.recordStep(ctx, tid, c, &sess, sess.Turns+1, "", StepRecord{
				Kind: "source", Tool: "customer_history", Label: "Read the customer's earlier contacts", System: "history",
				Status: "done", Summary: fmt.Sprintf("%d earlier contact(s)", noteCount),
			})
		}
	}

	turn := sess.Turns + 1
	in := BotTurn{Agent: agent, Conv: c, Route: cfg.Route, History: history, Language: lang, HistoryNote: note, Turn: turn}
	in.Step = func(ctx context.Context, r StepRecord) error {
		_, err := s.recordStep(ctx, tid, c, &sess, turn, "", r)
		return err
	}
	if pending != nil {
		var pc PendingCall
		_ = json.Unmarshal(pending.Pending, &pc)
		pc.StepID = pending.ID
		yes, _ := ConfirmReply(last)
		status := "declined"
		if yes {
			status, in.Confirmed = "confirmed", &pc
		} else {
			in.Declined = &pc
		}
		_ = s.Store.InTenant(ctx, tid, func(tx *store.Tx) error { return tx.SetAIStepStatus(ctx, pending.ID, status) })
	}

	res := BotResult{Handover: true, Reason: "customer_asked"}
	switch {
	case s.Bot == nil || !cfg.Enabled:
		res.Reason = "bot_disabled"
	case !found:
		res.Reason = "agent_unavailable"
	case WantsHuman(last) && (agent.Def.Handoff.OnCallerRequest == nil || *agent.Def.Handoff.OnCallerRequest) && in.Confirmed == nil:
	case c.BotTurns >= maxTurns(cfg, agent):
		res.Reason = "max_turns"
	default:
		tctx, cancel := context.WithTimeout(ctx, 45*time.Second)
		s.turns.set(convID, cancel)
		res, err = s.Bot.Turn(tctx, tid, in)
		stopped := errors.Is(tctx.Err(), context.Canceled) && ctx.Err() == nil
		s.turns.clear(convID)
		cancel()
		if stopped {
			// A person started typing or took over: drop this turn's reply.
			_, _ = s.recordStep(ctx, tid, c, &sess, turn, "", StepRecord{Kind: "control", Tool: "reply_withheld",
				Label: "Stopped: a person stepped in", Status: "discarded", System: "zenconnect"})
			return
		}
		if err != nil {
			s.log().Warn("ai agent unavailable, handing over", "conversation_id", convID, "err", err)
			res = BotResult{Handover: true, Reason: "bot_error"}
		}
	}
	s.afterTurn(ctx, tid, convID, acct, agent, cfg, lang, turn, res)
}

// lastCustomerText: the customer's newest message, if nobody (the AI or a person) answered it yet.
func lastCustomerText(history []model.Message) (string, bool) {
	for i := len(history) - 1; i >= 0; i-- {
		m := history[i]
		switch {
		case m.Author == "customer":
			return m.Text, true
		case m.Author == "agent":
			return "", false
		case m.Author == "bot" && isAIAnswer(m):
			return "", false
		}
	}
	return "", false
}

// isAIAnswer: a message the AI agent wrote (content.ai), not an automatic text.
func isAIAnswer(m model.Message) bool {
	var c map[string]json.RawMessage
	if len(m.Content) == 0 || json.Unmarshal(m.Content, &c) != nil {
		return false
	}
	_, ok := c["ai"]
	return ok
}

func versionOf(a model.AISession) int {
	if a.AgentVersion == nil {
		return 0
	}
	return *a.AgentVersion
}

func maxTurns(cfg model.BotConfig, a agents.Agent) int {
	if a.ID != LegacyAgentID && a.Def.MaxTurns > 0 {
		return a.Def.MaxTurns
	}
	return cfg.MaxTurns
}

// afterTurn sends (or drafts) the reply and applies a hand-over or an end, unless a person stepped in.
func (s *Service) afterTurn(ctx context.Context, tid, convID string, acct model.Account, agent agents.Agent, cfg model.BotConfig,
	lang string, turn int, res BotResult) {
	var c model.Conversation
	var sess model.AISession
	var prev string
	withheld := false
	now := s.now()
	email := acct.Kind == model.ChannelEmail
	draft := email && !cfg.EmailAutoSend && res.Text != "" && !res.Handover
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		cc, err := tx.LockConversation(ctx, convID)
		if err != nil {
			return err
		}
		ss, err := tx.LockAISession(ctx, convID)
		if err != nil {
			return err
		}
		if cc.Status != model.StatusBot || ss.State != model.AIActive {
			withheld = true
			c, sess = cc, ss
			return nil
		}
		prev = cc.Status
		cc.BotTurns++
		ss.Turns, ss.ToolCalls, ss.LastTurnAt, ss.Language = turn, ss.ToolCalls+res.ToolCalls, tp(now), lang
		if res.Summary != "" {
			ss.Summary = res.Summary
		}
		if draft {
			// Email: the AI's answer waits for a person (089); the conversation goes to the mailbox's queue.
			d := model.AIDraft{ID: events.UUIDv7(), ConversationID: cc.ID, AgentID: ss.AgentID, AgentVersion: ss.AgentVersion,
				Subject: replySubject(cc.Subject), Text: res.Text}
			if m, err := tx.RecentMessages(ctx, convID, 1); err == nil && len(m) == 1 && m[0].Author == "customer" {
				d.ReplyToMessageID = m[0].ID
			}
			if err := tx.InsertAIDraft(ctx, d); err != nil {
				return err
			}
			res.Handover, res.Reason = true, "draft_ready"
		}
		if res.Handover {
			cc.Status = model.StatusQueued
			ss.State, ss.Outcome, ss.HandoverReason, ss.EndedAt = model.AIHandedOver, "handed_over", res.Reason, tp(now)
		} else if res.Resolved {
			ss.Outcome = "resolved"
		}
		if err := tx.SaveAISession(ctx, ss); err != nil {
			return err
		}
		c, sess = cc, ss
		return tx.SaveConversation(ctx, cc)
	})
	if err != nil {
		s.log().Warn("ai turn", "conversation_id", convID, "err", err)
		return
	}
	if withheld {
		if res.Text != "" {
			_, _ = s.recordStep(ctx, tid, c, &sess, turn, "", StepRecord{Kind: "control", Tool: "reply_withheld",
				Label: "Reply not sent: a person stepped in", Status: "discarded", System: "zenconnect"})
		}
		return
	}
	if res.Text != "" && !draft {
		meta := map[string]any{"agent_id": sess.AgentID, "agent_name": sess.AgentName, "turn": turn}
		if sess.AgentVersion != nil {
			meta["agent_version"] = *sess.AgentVersion
		}
		if _, err := s.systemMessageContent(ctx, tid, convID, "bot", res.Text, map[string]any{"ai": meta}); err != nil {
			s.log().Warn("ai reply", "conversation_id", convID, "err", err)
			if errors.Is(err, ErrTemplateNeeded) && !res.Handover {
				s.handOverNow(ctx, tid, convID, "template_needed")
				return
			}
		}
	}
	if draft {
		s.publish(ctx, tid, "ai_draft", c, map[string]any{"conversation_id": c.ID, "status": "ready"})
	}
	if res.Handover {
		s.log().Info("ai agent handed over", "conversation_id", convID, "reason", res.Reason)
		_, _ = s.recordStep(ctx, tid, c, &sess, turn, "", StepRecord{Kind: "control", Tool: "transfer_to_human",
			Label: handoverLabel(res.Reason), Status: "done", System: "zenconnect", Summary: res.Summary})
		s.aiStateEvent(ctx, c, sess)
		s.statusChanged(ctx, c, prev)
		s.enqueue(ctx, tid, convID, enqueueOpts{announce: res.Reason != "draft_ready", queueName: agent.Def.Handoff.Queue})
		return
	}
	if res.Resolved {
		_, _ = s.recordStep(ctx, tid, c, &sess, turn, "", StepRecord{Kind: "control", Tool: "end_conversation",
			Label: "Ended the conversation as resolved", Status: "done", System: "zenconnect", Summary: res.Summary})
		_, _ = s.closeConv(ctx, tid, convID, model.ClosedBot, nil, CloseRequest{})
	}
}

// handOverNow moves a bot conversation to a queue (the AI cannot answer on this channel now).
func (s *Service) handOverNow(ctx context.Context, tid, convID, reason string) {
	var c model.Conversation
	var sess model.AISession
	var queue string
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		cc, err := tx.LockConversation(ctx, convID)
		if err != nil {
			return err
		}
		if cc.Status != model.StatusBot {
			return ErrState
		}
		if ss, err := tx.LockAISession(ctx, convID); err == nil {
			ss.State, ss.Outcome, ss.HandoverReason, ss.EndedAt, ss.PausedUntil = model.AIHandedOver, "handed_over", reason, tp(s.now()), nil
			if err := tx.SaveAISession(ctx, ss); err != nil {
				return err
			}
			sess = ss
			if s.Agents != nil {
				if a, ok := s.Agents.Get(tid, ss.AgentID); ok {
					queue = a.Def.Handoff.Queue
				}
			}
		}
		cc.Status = model.StatusQueued
		c = cc
		return tx.SaveConversation(ctx, cc)
	})
	if err != nil {
		return
	}
	if sess.AgentID != "" {
		s.aiStateEvent(ctx, c, sess)
	}
	s.statusChanged(ctx, c, model.StatusBot)
	s.enqueue(ctx, tid, convID, enqueueOpts{announce: true, queueName: queue})
}

func handoverLabel(reason string) string {
	switch reason {
	case "customer_asked":
		return "Handed to a person: the customer asked for one"
	case "draft_ready":
		return "Drafted a reply for a person to approve"
	case "approval_needed":
		return "Handed to a person: the action needs a supervisor's approval"
	case "topic":
		return "Handed to a person: a topic only people handle"
	case "max_turns":
		return "Handed to a person: the conversation ran long"
	case "bot_error", "agent_unavailable", "bot_disabled":
		return "Handed to a person: the AI agent is not available"
	}
	return "Handed to a person"
}

func replySubject(s string) string {
	if s == "" || strings.HasPrefix(strings.ToLower(s), "re:") {
		return s
	}
	return "Re: " + s
}

// ---------------------------------------------------------------------------- people stepping in

// PauseAI pauses the AI because a person is typing in the conversation. It stops a turn in flight at once.
// paused is false when the AI is not answering this conversation.
func (s *Service) PauseAI(ctx context.Context, tid, convID string, a Actor) (bool, error) {
	var c model.Conversation
	var sess model.AISession
	var started bool
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		cc, err := tx.LockConversation(ctx, convID)
		if err != nil {
			return err
		}
		if cc.Status != model.StatusBot {
			return errAlready
		}
		ss, err := tx.LockAISession(ctx, convID)
		if errors.Is(err, store.ErrNotFound) {
			// The first turn has not saved its session yet: start one so the pause holds.
			ss = model.AISession{ConversationID: cc.ID, AgentID: LegacyAgentID, AgentName: "AI agent", StartedAt: s.now()}
			if acct, err := tx.Account(ctx, cc.AccountID); err == nil {
				if ag, ok := s.agentFor(tid, botConfig(acct)); ok && ag.ID != "" {
					ss.AgentID, ss.AgentName = ag.ID, ag.Def.Name
					if ag.Version > 0 {
						v := ag.Version
						ss.AgentVersion = &v
					}
				}
			}
		} else if err != nil {
			return err
		}
		if ss.State != model.AIActive && ss.State != model.AIPaused && ss.State != "" {
			return errAlready
		}
		started = ss.State != model.AIPaused
		ss.State, ss.PausedUntil, ss.PausedBy = model.AIPaused, tp(s.now().Add(s.aiPause())), a.UserID
		c, sess = cc, ss
		return tx.SaveAISession(ctx, ss)
	})
	if errors.Is(err, errAlready) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	s.turns.cancel(convID)
	if started {
		_, _ = s.recordStep(ctx, tid, c, &sess, sess.Turns, a.UserID, StepRecord{Kind: "control", Tool: "pause",
			Label: "Paused: a person is typing", Status: "done", System: "zenconnect"})
		s.aiStateEvent(ctx, c, sess)
	}
	return true, nil
}

// ResumeAIOnce resumes paused sessions whose pause ran out (timer loop).
func (s *Service) ResumeAIOnce(ctx context.Context) {
	refs, err := s.Store.DueAIResumes(ctx, s.now(), 200)
	if err != nil {
		if ctx.Err() == nil {
			s.log().Warn("ai resume scan", "err", err)
		}
		return
	}
	for _, r := range refs {
		s.resumeAI(ctx, r.TenantID, r.ID)
	}
}

func (s *Service) resumeAI(ctx context.Context, tid, convID string) {
	var c model.Conversation
	var sess model.AISession
	answer := false
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		ss, err := tx.LockAISession(ctx, convID)
		if err != nil {
			return err
		}
		if ss.State != model.AIPaused || ss.PausedUntil == nil || ss.PausedUntil.After(s.now()) {
			return errAlready
		}
		cc, err := tx.Conversation(ctx, convID)
		if err != nil {
			return err
		}
		ss.State, ss.PausedUntil, ss.PausedBy = model.AIActive, nil, ""
		if cc.Status != model.StatusBot {
			ss.State = model.AIEnded
		}
		last, err := tx.LastAuthor(ctx, convID)
		if err != nil {
			return err
		}
		answer = cc.Status == model.StatusBot && last == "customer"
		c, sess = cc, ss
		return tx.SaveAISession(ctx, ss)
	})
	if err != nil {
		return
	}
	_, _ = s.recordStep(ctx, tid, c, &sess, sess.Turns, "", StepRecord{Kind: "control", Tool: "resume",
		Label: "Resumed: nobody wrote for a while", Status: "done", System: "zenconnect"})
	s.aiStateEvent(ctx, c, sess)
	if answer {
		s.goBG(func(ctx context.Context) { s.botTurn(ctx, tid, convID) })
	}
}

// takeOverTx gives a bot conversation to a person (in the caller's transaction).
func (s *Service) takeOverTx(ctx context.Context, tx *store.Tx, c *model.Conversation, a Actor) (model.AISession, bool, error) {
	now := s.now()
	c.Status, c.UserID, c.AgentID, c.AssignedAt, c.OfferExpiresAt = model.StatusAssigned, a.UserID, "", tp(now), nil
	ss, err := tx.LockAISession(ctx, c.ID)
	if errors.Is(err, store.ErrNotFound) {
		return ss, false, nil
	}
	if err != nil {
		return ss, false, err
	}
	ss.State, ss.PausedUntil, ss.TakenOverBy, ss.TakenOverAt, ss.Outcome, ss.EndedAt =
		model.AITakenOver, nil, a.UserID, tp(now), "taken_over", tp(now)
	return ss, true, tx.SaveAISession(ctx, ss)
}

// TakeOver gives a conversation the AI is handling to the person asking.
func (s *Service) TakeOver(ctx context.Context, tid, convID string, a Actor) (model.Conversation, error) {
	if a.UserID == "" {
		return model.Conversation{}, ErrForbidden
	}
	var c model.Conversation
	var sess model.AISession
	var had bool
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		c, err = tx.LockConversation(ctx, convID)
		if err != nil {
			return err
		}
		if !a.Oversees(c) {
			return ErrForbidden
		}
		if c.Status != model.StatusBot {
			return ErrState
		}
		if sess, had, err = s.takeOverTx(ctx, tx, &c, a); err != nil {
			return err
		}
		return tx.SaveConversation(ctx, c)
	})
	if err != nil {
		return c, err
	}
	s.afterTakeOver(ctx, tid, c, sess, had, a)
	return c, nil
}

func (s *Service) afterTakeOver(ctx context.Context, tid string, c model.Conversation, sess model.AISession, had bool, a Actor) {
	s.turns.cancel(c.ID)
	if had {
		_, _ = s.recordStep(ctx, tid, c, &sess, sess.Turns, a.UserID, StepRecord{Kind: "control", Tool: "take_over",
			Label: "Taken over by a person", Status: "done", System: "zenconnect"})
		s.aiStateEvent(ctx, c, sess)
	}
	s.statusChanged(ctx, c, model.StatusBot)
}

// ReleaseToAI gives a conversation a person holds back to the account's AI agent.
func (s *Service) ReleaseToAI(ctx context.Context, tid, convID string, a Actor) (model.Conversation, error) {
	var c model.Conversation
	var sess model.AISession
	var old model.Conversation
	var answer bool
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		c, err = tx.LockConversation(ctx, convID)
		if err != nil {
			return err
		}
		if !a.owns(c) {
			return ErrForbidden
		}
		if c.Status != model.StatusAssigned {
			return ErrState
		}
		acct, err := tx.Account(ctx, c.AccountID)
		if err != nil {
			return err
		}
		cfg := botConfig(acct)
		ag, ok := s.agentFor(tid, cfg)
		if s.Bot == nil || !cfg.Enabled || !ok {
			return &FieldError{"conversation", "this channel has no AI agent to release to"}
		}
		ss, err := tx.LockAISession(ctx, convID)
		if errors.Is(err, store.ErrNotFound) {
			ss = model.AISession{ConversationID: c.ID, StartedAt: s.now()}
		} else if err != nil {
			return err
		}
		ss.AgentID, ss.AgentName = ag.ID, ag.Def.Name
		if ag.Version > 0 {
			v := ag.Version
			ss.AgentVersion = &v
		}
		ss.State, ss.PausedUntil, ss.PausedBy, ss.Outcome, ss.HandoverReason, ss.EndedAt =
			model.AIActive, nil, "", "", "", nil
		if err := tx.SaveAISession(ctx, ss); err != nil {
			return err
		}
		old = c
		c.Status, c.UserID, c.AgentID, c.ContactID, c.QueueID, c.OfferExpiresAt, c.OfferCandidates =
			model.StatusBot, "", "", "", "", nil, nil
		last, err := tx.LastAuthor(ctx, convID)
		if err != nil {
			return err
		}
		answer = last == "customer"
		sess = ss
		return tx.SaveConversation(ctx, c)
	})
	if err != nil {
		return c, err
	}
	if old.ContactID != "" {
		// The ACD contact ends; the conversation goes on with the AI (as a transfer does).
		s.endedEvent(ctx, old, model.EndTransferred)
	}
	_, _ = s.recordStep(ctx, tid, c, &sess, sess.Turns, a.UserID, StepRecord{Kind: "control", Tool: "release",
		Label: "Released back to the AI agent", Status: "done", System: "zenconnect"})
	s.aiStateEvent(ctx, c, sess)
	s.statusChanged(ctx, c, model.StatusAssigned)
	if answer {
		s.goBG(func(ctx context.Context) { s.botTurn(ctx, tid, convID) })
	}
	return c, nil
}

// ---------------------------------------------------------------------------- email drafts (P4-05)

// DraftDecision is a person's answer to an AI draft.
type DraftDecision struct {
	Text    *string `json:"text,omitempty"`    // edited text (approve only)
	Subject *string `json:"subject,omitempty"` // edited subject (approve only)
}

// ApproveDraft sends an AI draft (as written or edited) as the approving person's message.
func (s *Service) ApproveDraft(ctx context.Context, tid, convID, draftID string, a Actor, d DraftDecision) (model.AIDraft, model.Message, error) {
	if a.UserID == "" {
		return model.AIDraft{}, model.Message{}, ErrForbidden
	}
	var draft model.AIDraft
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		c, err := tx.Conversation(ctx, convID)
		if err != nil {
			return err
		}
		if !a.owns(c) {
			return ErrForbidden
		}
		draft, err = tx.LockAIDraft(ctx, convID, draftID)
		if err != nil {
			return err
		}
		if draft.Status != "ready" {
			return ErrState
		}
		return nil
	})
	if err != nil {
		return draft, model.Message{}, err
	}
	text, subject := draft.Text, draft.Subject
	if d.Text != nil {
		text = strings.TrimSpace(*d.Text)
	}
	if d.Subject != nil {
		subject = strings.TrimSpace(*d.Subject)
	}
	if text == "" {
		return draft, model.Message{}, &FieldError{"text", "required"}
	}
	// Send through the person's normal reply path: it checks ownership again and takes a bot conversation over.
	msg, err := s.Reply(ctx, tid, convID, a, ReplyRequest{Text: text, Subject: subject, aiDraftID: draft.ID})
	if err != nil {
		return draft, msg, err
	}
	now := s.now()
	draft.Edited = text != draft.Text || subject != draft.Subject
	draft.Text, draft.Subject, draft.Status, draft.SentMessageID, draft.DecidedBy, draft.DecidedAt =
		text, subject, "sent", msg.ID, a.UserID, tp(now)
	var c model.Conversation
	err = s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		if c, err = tx.Conversation(ctx, convID); err != nil {
			return err
		}
		if err := tx.DecideAIDraft(ctx, draft); err != nil {
			return err
		}
		_, err = tx.Audit(ctx, a.UserID, "ai.chat.draft_sent", "conversation/"+convID, map[string]any{
			"conversation_id": convID, "draft_id": draft.ID, "message_id": msg.ID, "edited": draft.Edited,
			"ai_agent_id": draft.AgentID,
		})
		return err
	})
	if err == nil {
		s.publish(ctx, tid, "ai_draft", c, map[string]any{"conversation_id": convID, "draft_id": draft.ID, "status": "sent", "edited": draft.Edited})
	}
	return draft, msg, err
}

// DiscardDraft drops an AI draft; the person answers another way.
func (s *Service) DiscardDraft(ctx context.Context, tid, convID, draftID string, a Actor) (model.AIDraft, error) {
	var draft model.AIDraft
	var c model.Conversation
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		c, err = tx.Conversation(ctx, convID)
		if err != nil {
			return err
		}
		if !a.owns(c) || a.UserID == "" {
			return ErrForbidden
		}
		draft, err = tx.LockAIDraft(ctx, convID, draftID)
		if err != nil {
			return err
		}
		if draft.Status != "ready" {
			return ErrState
		}
		draft.Status, draft.DecidedBy, draft.DecidedAt = "discarded", a.UserID, tp(s.now())
		if err := tx.DecideAIDraft(ctx, draft); err != nil {
			return err
		}
		_, err = tx.Audit(ctx, a.UserID, "ai.chat.draft_discarded", "conversation/"+convID, map[string]any{
			"conversation_id": convID, "draft_id": draft.ID, "ai_agent_id": draft.AgentID,
		})
		return err
	})
	if err == nil {
		s.publish(ctx, tid, "ai_draft", c, map[string]any{"conversation_id": convID, "draft_id": draft.ID, "status": "discarded"})
	}
	return draft, err
}
