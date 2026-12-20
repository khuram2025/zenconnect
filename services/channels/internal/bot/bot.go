// Package bot runs the messaging AI agent (build plan P4-03, ADR 0030) through services/ai-gateway, never a
// model provider directly.
//
// One turn answers the customer's newest message. The agent's definition comes from the company's registry
// (ADR 0026, the same agents as voice); an account without one gets the plain bot. The model may call:
//
//   - the agent's business tools. Each call goes through the gateway's tool policy: deny, needs_confirmation
//     (the customer replies YES first), needs_approval (a person takes over) or allow. Before a tool runs the
//     bot asks for the binding authorisation with the trusted context; integration actions then run in
//     services/integrations with the gateway's single-use grant and canonical arguments (ADR 0023), knowledge
//     search in conv-intel, mock tools from the definition.
//   - transfer_to_human: hand the conversation to the agent's queue.
//   - end_conversation: the customer's need is met; the conversation closes as resolved.
//
// Every tool call is reported as a step (source or action) so the console can show what the AI used and did,
// each with an audit row (core.recordStep). The gateway removes tools that are not in the company's policy
// before the model sees them.
package bot

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/agents"
	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

// Control tools run by the bot itself. They need an entry in the company's gateway policy too.
const (
	ToolTransfer = "transfer_to_human"
	ToolEnd      = "end_conversation"
	// ToolTransferLegacy is the plain bot's old name; still honoured when a policy lists it.
	ToolTransferLegacy = "transfer_to_agent"
)

// TokenFunc mints a bearer token for a tenant.
type TokenFunc func(ctx context.Context, tenantID string) (string, error)

// Client calls the AI gateway, services/integrations and conv-intel's knowledge search.
type Client struct {
	BaseURL string // ai-gateway
	// Token returns the bearer token for ai-gateway (channels' own short-lived service token, ADR 0025).
	Token TokenFunc
	// IntegrationsURL and IntegrationsToken run integration actions (ADR 0023); empty: those tools fail.
	IntegrationsURL   string
	IntegrationsToken TokenFunc
	// KnowledgeURL and KnowledgeToken run knowledge tools (conv-intel); empty: those tools fail.
	KnowledgeURL   string
	KnowledgeToken TokenFunc
	HTTP           *http.Client

	catMu   sync.Mutex
	catalog map[string]catalogEntry // tenant -> integrations' action catalogue
}

type catalogEntry struct {
	at      time.Time
	actions map[string]action
}

type action struct {
	Name       string `json:"name"`
	Kind       string `json:"kind"` // read | write
	Capability string `json:"capability"`
}

// ---------------------------------------------------------------------------- gateway wire

type msg struct {
	Role       string     `json:"role"`
	Content    string     `json:"content,omitempty"`
	Name       string     `json:"name,omitempty"`
	ToolCalls  []toolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
}

type policy struct {
	Decision  string          `json:"decision"`
	Reasons   []string        `json:"reasons,omitempty"`
	Arguments json.RawMessage `json:"arguments,omitempty"`
}

type toolCall struct {
	ID        string          `json:"id,omitempty"`
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments,omitempty"`
	Policy    *policy         `json:"policy,omitempty"`
}

type tool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
}

type chatRequest struct {
	ConversationID  string         `json:"conversation_id"`
	Route           string         `json:"route,omitempty"`
	System          string         `json:"system,omitempty"`
	Messages        []msg          `json:"messages"`
	Tools           []tool         `json:"tools,omitempty"`
	MaxOutputTokens int            `json:"max_output_tokens,omitempty"`
	Context         map[string]any `json:"context,omitempty"`
	DenyTopics      []string       `json:"deny_topics,omitempty"`
	TopicAction     string         `json:"topic_action,omitempty"`
}

type chatResponse struct {
	OutputText string     `json:"output_text"`
	ToolCalls  []toolCall `json:"tool_calls"`
	StopReason string     `json:"stop_reason"`
	Guardrails struct {
		TopicBlocked string `json:"topic_blocked"`
	} `json:"guardrails"`
}

type problem struct {
	Code     string `json:"code"`
	Fallback *struct {
		Action string `json:"action"`
	} `json:"fallback"`
}

var transferTool = tool{
	Name:        ToolTransfer,
	Description: "Hand the conversation to a human colleague when the customer asks for one, when policy requires it, or when you cannot help. Write a one-line summary for them.",
	Parameters:  json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"reason":{"enum":["caller_request","policy","low_confidence","other"]},"summary":{"type":"string","maxLength":500}},"required":["reason"]}`),
}

var endTool = tool{
	Name:        ToolEnd,
	Description: "End the conversation when the customer's need is met and they have nothing else. Say your closing sentence first.",
	Parameters:  json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"outcome":{"enum":["resolved"]},"summary":{"type":"string","maxLength":500}},"required":["outcome"]}`),
}

var langNames = map[string]string{"en": "English", "ar": "Arabic"}

func langName(l string) string {
	if n, ok := langNames[l]; ok {
		return n
	}
	return l
}

// system builds the agent's instructions for this turn.
func system(in core.BotTurn) string {
	a := in.Agent
	var b strings.Builder
	name := a.Def.Name
	if name == "" {
		name = "the AI assistant"
	}
	fmt.Fprintf(&b, "You are %s, this company's AI agent, answering a customer by %s.\n", name, channelName(in.Conv.Channel))
	if a.Def.Instructions != "" {
		b.WriteString(strings.TrimSpace(a.Def.Instructions))
		b.WriteString("\n")
	}
	fmt.Fprintf(&b, "\nAlways answer in %s, the language the customer is writing in.", langName(in.Language))
	if in.Conv.Channel == model.ChannelEmail {
		b.WriteString(" Write a complete, polite email reply with a greeting and a sign-off; no subject line.")
	} else {
		b.WriteString(" Keep each message short, as in a chat. Ask one question at a time.")
	}
	b.WriteString("\nUse your tools to look things up and act; never invent policies, prices, bookings or account details.")
	fmt.Fprintf(&b, "\nIf the customer asks for a person, or you cannot help, call %s with a one-line summary.", ToolTransfer)
	fmt.Fprintf(&b, "\nWhen the customer's need is met and they have nothing else, say goodbye and call %s.", ToolEnd)
	if in.HistoryNote != "" {
		b.WriteString("\n\n")
		b.WriteString(in.HistoryNote)
	}
	return b.String()
}

func channelName(ch string) string {
	switch ch {
	case model.ChannelChat:
		return "web chat"
	case model.ChannelWhatsApp:
		return "WhatsApp"
	case model.ChannelEmail:
		return "email"
	case model.ChannelSMS:
		return "SMS"
	}
	return ch
}

func (c *Client) http() *http.Client {
	if c.HTTP != nil {
		return c.HTTP
	}
	return &http.Client{Timeout: 25 * time.Second}
}

// Turn runs one AI agent turn.
func (c *Client) Turn(ctx context.Context, tid string, in core.BotTurn) (core.BotResult, error) {
	req := chatRequest{
		ConversationID: in.Conv.ID, Route: in.Route, System: system(in), MaxOutputTokens: 700,
		Context: map[string]any{"facts": map[string]any{"channel": in.Conv.Channel, "language": in.Language}},
	}
	if req.Route == "" {
		req.Route = "default"
	}
	if in.Agent.ID != core.LegacyAgentID {
		req.Context["agent_id"] = in.Agent.ID
		if len(in.Agent.Def.Handoff.Topics) > 0 {
			req.DenyTopics, req.TopicAction = in.Agent.Def.Handoff.Topics, "handover"
		}
	}
	for _, t := range in.Agent.Def.Tools {
		req.Tools = append(req.Tools, tool{Name: t.Name, Description: t.Description, Parameters: t.Parameters})
	}
	req.Tools = append(req.Tools, transferTool, endTool)
	for _, m := range in.History {
		if m.Text == "" {
			continue
		}
		switch m.Author {
		case "customer":
			req.Messages = append(req.Messages, msg{Role: "user", Content: m.Text})
		case "bot":
			req.Messages = append(req.Messages, msg{Role: "assistant", Content: m.Text})
		case "agent":
			req.Messages = append(req.Messages, msg{Role: "assistant", Content: "[a colleague wrote] " + m.Text})
		}
	}
	// Providers need the conversation to start with the user; automatic texts after the customer's newest
	// message (a greeting) are not part of the exchange the model answers.
	for len(req.Messages) > 0 && req.Messages[0].Role != "user" {
		req.Messages = req.Messages[1:]
	}
	for len(req.Messages) > 0 && req.Messages[len(req.Messages)-1].Role != "user" {
		req.Messages = req.Messages[:len(req.Messages)-1]
	}
	if len(req.Messages) == 0 {
		return core.BotResult{Handover: true, Reason: "no_customer_text"}, nil
	}
	res := core.BotResult{}

	// The customer answered a pending confirmation: run (or drop) that call, then let the model answer.
	if p := firstNonNil(in.Confirmed, in.Declined); p != nil {
		tc := toolCall{ID: p.ToolCallID, Name: p.Tool, Arguments: p.Arguments}
		req.Messages = append(req.Messages, msg{Role: "assistant", ToolCalls: []toolCall{tc}})
		var out any = map[string]any{"error": "customer_declined"}
		if in.Confirmed != nil {
			o, stop, err := c.runTool(ctx, tid, in, tc, true, &res)
			if err != nil {
				return res, err
			}
			if stop {
				return res, nil
			}
			out = o
		}
		req.Messages = append(req.Messages, msg{Role: "tool", ToolCallID: tc.ID, Name: tc.Name, Content: jsonString(out)})
	}

	rounds := in.Agent.Def.MaxToolRounds
	if rounds <= 0 {
		rounds = 4
	}
	for round := 0; round <= rounds; round++ {
		cr, handover, err := c.chat(ctx, tid, in.Conv.ID, req)
		if err != nil {
			return res, err
		}
		if handover != "" {
			res.Handover, res.Reason = true, handover
			return res, nil
		}
		text := strings.TrimSpace(cr.OutputText)
		if cr.Guardrails.TopicBlocked != "" {
			res.Text, res.Handover, res.Reason = text, true, "topic"
			return res, nil
		}
		if len(cr.ToolCalls) == 0 {
			res.Text = text
			if cr.StopReason == "refusal" || cr.StopReason == "blocked" {
				res.Handover, res.Reason = true, "model_"+cr.StopReason
			}
			if res.Text == "" && !res.Handover {
				res.Handover, res.Reason = true, "empty_answer"
			}
			return res, nil
		}
		if round == rounds {
			break
		}
		req.Messages = append(req.Messages, msg{Role: "assistant", Content: text, ToolCalls: cr.ToolCalls})
		var results []msg
		for _, tc := range cr.ToolCalls {
			out, stop, err := c.runTool(ctx, tid, in, tc, false, &res)
			if err != nil {
				return res, err
			}
			if stop {
				// Hand-over, end or a question to the customer: this turn ends with the model's text, if any.
				if res.Text == "" {
					res.Text = text
				}
				return res, nil
			}
			results = append(results, msg{Role: "tool", ToolCallID: tc.ID, Name: tc.Name, Content: jsonString(out)})
		}
		req.Messages = append(req.Messages, results...)
	}
	res.Handover, res.Reason = true, "tool_rounds"
	return res, nil
}

func firstNonNil(a, b *core.PendingCall) *core.PendingCall {
	if a != nil {
		return a
	}
	return b
}

func jsonString(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return `{"error":"unreadable result"}`
	}
	return string(b)
}

// chat calls POST /ai/chat. handover is set when the gateway says a person must take over.
func (c *Client) chat(ctx context.Context, tid, convID string, req chatRequest) (chatResponse, string, error) {
	var cr chatResponse
	body, _ := json.Marshal(req)
	u := strings.TrimRight(c.BaseURL, "/") + "/api/v1/tenants/" + url.PathEscape(tid) + "/ai/chat"
	status, rb, err := c.do(ctx, http.MethodPost, u, c.Token, tid, convID, body)
	if err != nil {
		return cr, "", fmt.Errorf("ai-gateway unreachable: %w", err)
	}
	if status != 200 {
		var p problem
		_ = json.Unmarshal(rb, &p)
		if p.Fallback != nil {
			return cr, "gateway_fallback_" + p.Fallback.Action, nil
		}
		return cr, "", fmt.Errorf("ai-gateway %d %s", status, p.Code)
	}
	if err := json.Unmarshal(rb, &cr); err != nil {
		return cr, "", errors.New("ai-gateway sent an unreadable answer")
	}
	return cr, "", nil
}

func (c *Client) do(ctx context.Context, method, u string, token TokenFunc, tid, corr string, body []byte) (int, []byte, error) {
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	hreq, err := http.NewRequestWithContext(ctx, method, u, rd)
	if err != nil {
		return 0, nil, err
	}
	if body != nil {
		hreq.Header.Set("Content-Type", "application/json")
	}
	if corr != "" {
		hreq.Header.Set("X-Correlation-Id", corr)
	}
	if token != nil {
		tok, err := token(ctx, tid)
		if err != nil {
			return 0, nil, err
		}
		if tok != "" {
			hreq.Header.Set("Authorization", "Bearer "+tok)
		}
	}
	resp, err := c.http().Do(hreq)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	rb, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, rb, err
}

// authorize is the binding check right before a tool runs (fails closed).
func (c *Client) authorize(ctx context.Context, tid string, in core.BotTurn, tc toolCall, confirmed bool) (policy, string, string) {
	ctxb := map[string]any{"facts": map[string]any{"channel": in.Conv.Channel}}
	if in.Agent.ID != core.LegacyAgentID {
		ctxb["agent_id"] = in.Agent.ID
	}
	if confirmed {
		ctxb["caller_confirmed"] = true
	}
	body, _ := json.Marshal(map[string]any{"conversation_id": in.Conv.ID, "tool_call": tc, "context": ctxb})
	u := strings.TrimRight(c.BaseURL, "/") + "/api/v1/tenants/" + url.PathEscape(tid) + "/ai/tool_authorizations"
	actx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	status, rb, err := c.do(actx, http.MethodPost, u, c.Token, tid, in.Conv.ID, body)
	if err != nil || status != 200 {
		return policy{Decision: "deny", Reasons: []string{"authorization unavailable"}}, "", ""
	}
	var out struct {
		Policy  *policy `json:"policy"`
		Grant   string  `json:"grant"`
		GrantID string  `json:"grant_id"`
	}
	if json.Unmarshal(rb, &out) != nil || out.Policy == nil {
		return policy{Decision: "deny", Reasons: []string{"no policy in reply"}}, "", ""
	}
	return *out.Policy, out.Grant, out.GrantID
}

// runTool handles one tool call of the model. stop ends the turn (hand-over, end, or a question to the customer).
func (c *Client) runTool(ctx context.Context, tid string, in core.BotTurn, tc toolCall, confirmed bool, res *core.BotResult) (any, bool, error) {
	var args map[string]any
	_ = json.Unmarshal(tc.Arguments, &args)
	decision := "allow"
	var reasons []string
	if tc.Policy != nil {
		decision, reasons = tc.Policy.Decision, tc.Policy.Reasons
	}
	switch tc.Name {
	case ToolTransfer, ToolTransferLegacy:
		if decision == "deny" {
			// A hand-over is never refused to the customer.
			decision = "allow"
		}
		res.Handover, res.Reason = true, "transfer_to_agent"
		if r, _ := args["reason"].(string); r == "caller_request" || r == "customer_request" {
			res.Reason = "customer_asked"
		}
		res.Summary, _ = args["summary"].(string)
		return map[string]any{"ok": true}, true, nil
	case ToolEnd:
		if decision == "deny" {
			return map[string]any{"error": "denied"}, false, nil
		}
		res.Resolved = true
		res.Summary, _ = args["summary"].(string)
		return map[string]any{"ok": true}, true, nil
	}
	spec, ok := in.Agent.Tool(tc.Name)
	if !ok {
		return map[string]any{"error": "unknown_tool"}, false, nil
	}
	kind, system := c.classify(ctx, tid, spec)
	label := labelOf(spec)
	step := core.StepRecord{Kind: kind, Tool: spec.Name, Label: label, System: system, ToolCallID: tc.ID}
	canon := tc.Arguments
	if tc.Policy != nil && len(tc.Policy.Arguments) > 0 {
		canon = tc.Policy.Arguments
	}
	step.ArgsSHA256 = argsHash(canon)
	switch decision {
	case "deny":
		step.Status, step.Summary = "denied", strings.Join(reasons, "; ")
		if err := in.Step(ctx, step); err != nil {
			return nil, false, err
		}
		return map[string]any{"error": "denied", "reasons": reasons}, false, nil
	case "needs_approval":
		step.Status, step.Summary = "needs_approval", "A supervisor must approve this; a person takes over."
		if err := in.Step(ctx, step); err != nil {
			return nil, false, err
		}
		res.Handover, res.Reason = true, "approval_needed"
		return nil, true, nil
	case "needs_confirmation":
		if !confirmed {
			return c.askConfirmation(ctx, in, spec, tc, canon, step, res)
		}
	}
	// Binding check with the trusted context (the customer's yes, the agent id).
	pol, grant, grantID := c.authorize(ctx, tid, in, toolCall{ID: tc.ID, Name: tc.Name, Arguments: canon}, confirmed)
	if pol.Decision == "needs_confirmation" && !confirmed {
		return c.askConfirmation(ctx, in, spec, tc, canon, step, res)
	}
	if pol.Decision != "allow" {
		step.Status, step.Summary = "denied", strings.Join(pol.Reasons, "; ")
		if pol.Decision == "needs_approval" {
			step.Status = "needs_approval"
		}
		if err := in.Step(ctx, step); err != nil {
			return nil, false, err
		}
		if pol.Decision == "needs_approval" {
			res.Handover, res.Reason = true, "approval_needed"
			return nil, true, nil
		}
		return map[string]any{"error": "denied", "reasons": pol.Reasons}, false, nil
	}
	if len(pol.Arguments) > 0 {
		canon = pol.Arguments
		step.ArgsSHA256 = argsHash(canon)
	}
	step.GrantID = grantID
	res.ToolCalls++
	t0 := time.Now()
	out, meta, err := c.execute(ctx, tid, in, spec, canon, grant, tc.ID)
	step.MS = int(time.Since(t0).Milliseconds())
	if meta.runID != "" {
		step.RunID = meta.runID
	}
	if meta.grantID != "" {
		step.GrantID = meta.grantID
	}
	if err != nil {
		step.Status, step.Summary = "failed", truncate(err.Error(), 200)
		if serr := in.Step(ctx, step); serr != nil {
			return nil, false, serr
		}
		return map[string]any{"error": "tool_failed"}, false, nil
	}
	step.Status, step.Summary = "done", summarize(spec.Name, canon, out)
	if err := in.Step(ctx, step); err != nil {
		return nil, false, err
	}
	return out, false, nil
}

// askConfirmation records the call as waiting and asks the customer (policy effect confirm).
func (c *Client) askConfirmation(ctx context.Context, in core.BotTurn, spec agents.Tool, tc toolCall, canon json.RawMessage,
	step core.StepRecord, res *core.BotResult) (any, bool, error) {
	step.Status = "needs_confirmation"
	step.Summary = summarize(spec.Name, canon, nil)
	step.Pending = &core.PendingCall{ToolCallID: tc.ID, Tool: tc.Name, Arguments: canon}
	if err := in.Step(ctx, step); err != nil {
		return nil, false, err
	}
	var args map[string]any
	_ = json.Unmarshal(canon, &args)
	q := in.Agent.Text(spec.ConfirmPrompt, in.Language)
	if q != "" {
		q = fill(q, args)
	} else if in.Language == "ar" {
		q = "هل تريد أن أتابع: " + labelOf(spec) + "؟"
	} else {
		q = "Shall I go ahead: " + lowerFirst(labelOf(spec)) + "?"
	}
	if in.Language == "ar" {
		q += " أرسل «نعم» للتأكيد أو «لا» للإلغاء."
	} else {
		q += " Reply YES to confirm or NO to cancel."
	}
	res.Text, res.Awaiting = q, true
	return nil, true, nil
}

// fill replaces {name} in a confirm prompt with the call's arguments.
func fill(s string, args map[string]any) string {
	for k, v := range args {
		s = strings.ReplaceAll(s, "{"+k+"}", fmt.Sprint(v))
	}
	return s
}

func labelOf(t agents.Tool) string {
	d := strings.TrimSpace(t.Description)
	if i := strings.IndexAny(d, ".\n"); i > 0 {
		d = d[:i]
	}
	if d == "" {
		d = strings.ReplaceAll(t.Name, "_", " ")
	}
	return truncate(d, 80)
}

var readPrefixes = []string{"get_", "find_", "search_", "lookup_", "look_up_", "check_", "list_", "verify_", "read_", "fetch_", "crm_lookup"}

// classify says whether a tool reads (source) or changes something (action), and in which system.
func (c *Client) classify(ctx context.Context, tid string, t agents.Tool) (kind, system string) {
	kind = "action"
	for _, p := range readPrefixes {
		if strings.HasPrefix(t.Name, p) {
			kind = "source"
		}
	}
	switch t.Executor.Type {
	case "knowledge":
		return "source", "knowledge"
	case "integration":
		name := t.Executor.Tool
		if name == "" {
			name = t.Name
		}
		system = "records"
		if a, ok := c.action(ctx, tid, name); ok {
			if a.Kind == "read" {
				kind = "source"
			} else {
				kind = "action"
			}
			if a.Capability == "contact_lookup" {
				system = "crm"
			}
		} else if name == "crm_lookup_contact" {
			kind, system = "source", "crm"
		}
		return kind, system
	}
	return kind, "test_data"
}

// action looks an action up in integrations' catalogue (cached five minutes per company).
func (c *Client) action(ctx context.Context, tid, name string) (action, bool) {
	if c.IntegrationsURL == "" {
		return action{}, false
	}
	c.catMu.Lock()
	e, ok := c.catalog[tid]
	c.catMu.Unlock()
	if !ok || time.Since(e.at) > 5*time.Minute {
		u := strings.TrimRight(c.IntegrationsURL, "/") + "/api/v1/tenants/" + url.PathEscape(tid) + "/integrations/tools"
		lctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		status, rb, err := c.do(lctx, http.MethodGet, u, c.IntegrationsToken, tid, "", nil)
		cancel()
		e = catalogEntry{at: time.Now(), actions: map[string]action{}}
		if err == nil && status == 200 {
			var page struct {
				Items []action `json:"items"`
			}
			if json.Unmarshal(rb, &page) == nil {
				for _, a := range page.Items {
					e.actions[a.Name] = a
				}
			}
		}
		c.catMu.Lock()
		if c.catalog == nil {
			c.catalog = map[string]catalogEntry{}
		}
		c.catalog[tid] = e
		c.catMu.Unlock()
	}
	a, ok := e.actions[name]
	return a, ok
}

type execMeta struct{ runID, grantID string }

// execute runs a business tool with the checked arguments.
func (c *Client) execute(ctx context.Context, tid string, in core.BotTurn, t agents.Tool, args json.RawMessage, grant, toolCallID string) (any, execMeta, error) {
	ex := t.Executor
	timeout := time.Duration(ex.TimeoutMS) * time.Millisecond
	switch ex.Type {
	case "", "mock":
		if ex.DelayMS > 0 {
			select {
			case <-time.After(time.Duration(ex.DelayMS) * time.Millisecond):
			case <-ctx.Done():
				return nil, execMeta{}, ctx.Err()
			}
		}
		if ex.Error != "" {
			return nil, execMeta{}, errors.New(ex.Error)
		}
		raw := ex.Result
		if ex.ResultsByArgument != nil {
			var m map[string]any
			_ = json.Unmarshal(args, &m)
			if v, ok := ex.ResultsByArgument.Values[fmt.Sprint(m[ex.ResultsByArgument.Argument])]; ok {
				raw = v
			}
		}
		if len(raw) == 0 {
			raw = json.RawMessage(`{"ok":true}`)
		}
		var out any
		_ = json.Unmarshal(raw, &out)
		return out, execMeta{}, nil
	case "integration":
		if c.IntegrationsURL == "" {
			return nil, execMeta{}, errors.New("integrations service is not connected")
		}
		if timeout <= 0 {
			timeout = 8 * time.Second
		}
		name := ex.Tool
		if name == "" {
			name = t.Name
		}
		body, _ := json.Marshal(map[string]any{"arguments": args, "grant": grant, "conversation_id": in.Conv.ID, "tool_call_id": toolCallID})
		u := strings.TrimRight(c.IntegrationsURL, "/") + "/api/v1/tenants/" + url.PathEscape(tid) + "/integrations/tools/" + url.PathEscape(name) + "/invoke"
		ictx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		status, rb, err := c.do(ictx, http.MethodPost, u, c.IntegrationsToken, tid, in.Conv.ID, body)
		if err != nil {
			return nil, execMeta{}, err
		}
		var out struct {
			Result  any    `json:"result"`
			RunID   string `json:"run_id"`
			GrantID string `json:"grant_id"`
			Code    string `json:"code"`
		}
		_ = json.Unmarshal(rb, &out)
		if status >= 300 {
			return nil, execMeta{}, fmt.Errorf("%s: HTTP %d %s", name, status, out.Code)
		}
		return out.Result, execMeta{runID: out.RunID, grantID: out.GrantID}, nil
	case "knowledge":
		if c.KnowledgeURL == "" {
			return nil, execMeta{}, errors.New("knowledge search is not connected")
		}
		if timeout <= 0 {
			timeout = 3 * time.Second
		}
		var m map[string]any
		_ = json.Unmarshal(args, &m)
		q := fmt.Sprint(firstOf(m, "query", "q"))
		limit := ex.Limit
		if limit <= 0 {
			limit = 3
		}
		v := url.Values{"q": {truncate(q, 300)}, "limit": {strconv.Itoa(limit)}}
		if in.Language != "" {
			v.Set("lang", in.Language)
		}
		u := strings.TrimRight(c.KnowledgeURL, "/") + "/api/v1/tenants/" + url.PathEscape(tid) + "/knowledge/search?" + v.Encode()
		kctx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		status, rb, err := c.do(kctx, http.MethodGet, u, c.KnowledgeToken, tid, in.Conv.ID, nil)
		if err != nil {
			return nil, execMeta{}, err
		}
		if status >= 300 {
			return nil, execMeta{}, fmt.Errorf("knowledge search HTTP %d", status)
		}
		var page struct {
			Items []struct {
				Title     string `json:"title"`
				Snippet   string `json:"snippet"`
				SourceURL string `json:"source_url"`
			} `json:"items"`
		}
		_ = json.Unmarshal(rb, &page)
		results := []map[string]any{}
		for _, it := range page.Items {
			results = append(results, map[string]any{"title": it.Title, "snippet": it.Snippet, "source": it.SourceURL})
		}
		return map[string]any{"results": results}, execMeta{}, nil
	}
	return nil, execMeta{}, fmt.Errorf("executor %q is not allowed", ex.Type)
}

func firstOf(m map[string]any, keys ...string) any {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			return v
		}
	}
	return ""
}

// argsHash is ADR 0023's canonical hash: parse, re-encode with sorted keys and no HTML escaping.
func argsHash(raw json.RawMessage) string {
	var v any
	if len(bytes.TrimSpace(raw)) == 0 {
		v = map[string]any{}
	} else if err := json.Unmarshal(raw, &v); err != nil {
		return ""
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return ""
	}
	sum := sha256.Sum256(bytes.TrimRight(buf.Bytes(), "\n"))
	return hex.EncodeToString(sum[:])
}

// summarize renders a call for the console's chip: tool(args) -> a few result fields.
func summarize(name string, args json.RawMessage, out any) string {
	var a map[string]any
	_ = json.Unmarshal(args, &a)
	s := name + "(" + truncate(scalars(a, 3, ", ", false), 60) + ")"
	if out == nil {
		return s
	}
	r := ""
	switch v := out.(type) {
	case map[string]any:
		if inner, ok := v["record"].(map[string]any); ok {
			v = inner
		}
		r = scalars(v, 3, " · ", true)
	case []any:
		r = fmt.Sprintf("%d result(s)", len(v))
	default:
		r = fmt.Sprint(v)
	}
	if r == "" {
		return s
	}
	return truncate(s+" → "+r, 200)
}

// scalars lists up to n simple values of an object (sorted keys), optionally with their keys.
func scalars(m map[string]any, n int, sep string, withKeys bool) string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var parts []string
	for _, k := range keys {
		switch v := m[k].(type) {
		case string, float64, bool, json.Number:
			s := fmt.Sprint(v)
			if withKeys {
				s = k + ": " + s
			}
			parts = append(parts, truncate(s, 60))
		case []any:
			if withKeys {
				parts = append(parts, fmt.Sprintf("%s: %d", k, len(v)))
			}
		}
		if len(parts) == n {
			break
		}
	}
	return strings.Join(parts, sep)
}

func lowerFirst(s string) string {
	r := []rune(s)
	if len(r) == 0 {
		return s
	}
	return strings.ToLower(string(r[0])) + string(r[1:])
}

func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n-1]) + "…"
}
