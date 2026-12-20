// Package policy is the deterministic tool-call policy engine. It runs
// outside the model: whatever the model proposes, a tool call is executed
// only if this engine says "allow" for the arguments and the verified call
// context that the runtime (never the model) supplies.
package policy

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

// Effects, from least to most restrictive.
const (
	EffAllow   = "allow"
	EffConfirm = "confirm" // the caller must confirm this specific call
	EffApprove = "approve" // a human with an approver role must approve
	EffDeny    = "deny"
)

var rank = map[string]int{EffAllow: 0, EffConfirm: 1, EffApprove: 2, EffDeny: 3}

// Decision outcomes returned to callers.
const (
	Allow             = "allow"
	Deny              = "deny"
	NeedsConfirmation = "needs_confirmation"
	NeedsApproval     = "needs_approval"
)

// Config is a tenant's tool policy, as written in the policy file.
type Config struct {
	// DefaultEffect applies to tools that have no entry. Default: deny.
	DefaultEffect string `json:"default_effect,omitempty"`
	// MaxToolCallsPerConversation caps allowed calls across all tools (0 = no cap).
	MaxToolCallsPerConversation int                   `json:"max_tool_calls_per_conversation,omitempty"`
	Tools                       map[string]ToolConfig `json:"tools"`
}

// ToolConfig is the policy for one tool.
type ToolConfig struct {
	// Effect is the baseline effect when no rule raises it. Default: allow.
	Effect                  string          `json:"effect,omitempty"`
	Schema                  json.RawMessage `json:"schema,omitempty"`
	MaxCallsPerConversation int             `json:"max_calls_per_conversation,omitempty"`
	Rules                   []Rule          `json:"rules,omitempty"`
}

// Rule raises the effect when When matches. If Require is set and does not
// hold, the call is denied.
type Rule struct {
	Name          string   `json:"name"`
	When          *Cond    `json:"when,omitempty"`
	Require       *Cond    `json:"require,omitempty"`
	Effect        string   `json:"effect,omitempty"`
	ApproverRoles []string `json:"approver_roles,omitempty"`
	Reason        string   `json:"reason,omitempty"`
}

// Cond is a boolean expression over the evaluation document
// {"tool", "args", "facts", "conversation"}.
type Cond struct {
	All   []Cond `json:"all,omitempty"`
	Any   []Cond `json:"any,omitempty"`
	Not   *Cond  `json:"not,omitempty"`
	Path  string `json:"path,omitempty"`
	Op    string `json:"op,omitempty"`
	Value any    `json:"value,omitempty"`
	re    *regexp.Regexp
}

// CallContext is what the runtime knows about the call, from systems it
// trusts (identity checks, the caller's DTMF/voice confirmation, a
// supervisor's click). It must never be filled from model output.
type CallContext struct {
	CallerConfirmed bool           `json:"caller_confirmed,omitempty"`
	Approvals       []Approval     `json:"approvals,omitempty"`
	Facts           map[string]any `json:"facts,omitempty"`
	// AgentID is the AI agent on the conversation, for a company's per-agent
	// permissions (P3-03). Set by the runtime, never from model output.
	AgentID string `json:"agent_id,omitempty"`
	// OnBehalfOf is the person who started a copilot action (P2-11): the
	// action runs under their permission as well as the copilot's. Honoured
	// only from the copilot's own service token (service:conv-intel).
	OnBehalfOf *Person `json:"on_behalf_of,omitempty"`
}

// Person is a signed-in user as the copilot verified them.
type Person struct {
	UserID string   `json:"user_id"`
	Roles  []string `json:"roles"`
}

// Approval records a human approval.
type Approval struct {
	Role string `json:"role"`
	By   string `json:"by"`
}

// Usage is the conversation's tool-call history known to the gateway.
type Usage struct {
	TotalCalls int
	ToolCalls  int // calls of this tool
}

// Decision is the engine's verdict on one tool call.
type Decision struct {
	Tool          string   `json:"tool"`
	CallID        string   `json:"call_id,omitempty"`
	Decision      string   `json:"decision"`
	Required      string   `json:"required_effect"`
	Reasons       []string `json:"reasons,omitempty"`
	Rules         []string `json:"matched_rules,omitempty"`
	ApproverRoles []string `json:"approver_roles,omitempty"`
	Violations    []string `json:"violations,omitempty"`
	// Arguments is the canonical form of the arguments that were checked.
	// When the decision is allow, the runtime executes the tool with exactly
	// these bytes, not with the model's original text.
	Arguments json.RawMessage `json:"arguments,omitempty"`
}

// ToolSummary describes one tool of the policy file for people (the console's
// permissions screen and report).
type ToolSummary struct {
	Name   string        `json:"name"`
	Effect string        `json:"effect"`
	Rules  []RuleSummary `json:"rules"`
}

// RuleSummary is one rule of a tool, without its conditions.
type RuleSummary struct {
	Name          string   `json:"name"`
	Effect        string   `json:"effect"`
	ApproverRoles []string `json:"approver_roles,omitempty"`
	Reason        string   `json:"reason,omitempty"`
}

// Tools lists the policy's tools by name.
func (e *Engine) Tools() []ToolSummary {
	out := make([]ToolSummary, 0, len(e.cfg.Tools))
	for name, tc := range e.cfg.Tools {
		t := ToolSummary{Name: name, Effect: tc.Effect, Rules: []RuleSummary{}}
		for _, r := range tc.Rules {
			t.Rules = append(t.Rules, RuleSummary{Name: r.Name, Effect: r.Effect, ApproverRoles: r.ApproverRoles, Reason: r.Reason})
		}
		out = append(out, t)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// Engine is a compiled policy. It is immutable and safe for concurrent use.
type Engine struct {
	cfg     Config
	schemas map[string]*Schema
}

// Compile validates cfg and returns an engine.
func Compile(cfg Config) (*Engine, error) {
	if cfg.DefaultEffect == "" {
		cfg.DefaultEffect = EffDeny
	}
	if _, ok := rank[cfg.DefaultEffect]; !ok {
		return nil, fmt.Errorf("default_effect %q is not one of allow, confirm, approve, deny", cfg.DefaultEffect)
	}
	e := &Engine{cfg: cfg, schemas: map[string]*Schema{}}
	tools := make(map[string]ToolConfig, len(cfg.Tools))
	for name, tc := range cfg.Tools {
		if tc.Effect == "" {
			tc.Effect = EffAllow
		}
		if _, ok := rank[tc.Effect]; !ok {
			return nil, fmt.Errorf("tool %s: effect %q is not one of allow, confirm, approve, deny", name, tc.Effect)
		}
		if len(tc.Schema) > 0 {
			s, err := CompileSchema(tc.Schema)
			if err != nil {
				return nil, fmt.Errorf("tool %s: %w", name, err)
			}
			e.schemas[name] = s
		}
		for i := range tc.Rules {
			r := &tc.Rules[i]
			if r.Name == "" {
				r.Name = fmt.Sprintf("%s#%d", name, i+1)
			}
			if r.Effect == "" {
				r.Effect = EffAllow
			}
			if _, ok := rank[r.Effect]; !ok {
				return nil, fmt.Errorf("tool %s rule %s: effect %q is not valid", name, r.Name, r.Effect)
			}
			for _, c := range []*Cond{r.When, r.Require} {
				if c != nil {
					if err := c.compile(); err != nil {
						return nil, fmt.Errorf("tool %s rule %s: %w", name, r.Name, err)
					}
				}
			}
		}
		tools[name] = tc
	}
	e.cfg.Tools = tools
	return e, nil
}

// Knows reports whether the policy could ever allow tool: it has an entry,
// or the default effect is not deny.
func (e *Engine) Knows(tool string) bool {
	_, ok := e.cfg.Tools[tool]
	return ok || e.cfg.DefaultEffect != EffDeny
}

// Evaluate decides one proposed tool call.
func (e *Engine) Evaluate(tool, callID string, rawArgs json.RawMessage, cc CallContext, u Usage) Decision {
	return e.EvaluateWith(tool, callID, rawArgs, cc, u, nil)
}

// EvaluateWith is Evaluate with extra rules after the tool's own (a company's
// permissions, build plan P3-03). Rules only raise the effect or deny, so
// extra rules can make a call stricter but never looser than the policy file.
// An extra rule whose conditions do not compile denies the call.
func (e *Engine) EvaluateWith(tool, callID string, rawArgs json.RawMessage, cc CallContext, u Usage, extra []Rule) Decision {
	d := Decision{Tool: tool, CallID: callID}
	deny := func(reason string) Decision {
		d.Decision, d.Required = Deny, EffDeny
		d.Reasons = append(d.Reasons, reason)
		return d
	}
	tc, known := e.cfg.Tools[tool]
	if !known {
		tc = ToolConfig{Effect: e.cfg.DefaultEffect}
		if tc.Effect == EffDeny {
			return deny("tool is not in the tenant's policy")
		}
	}

	var args any = map[string]any{}
	if len(bytes.TrimSpace(rawArgs)) > 0 {
		var err error
		if args, err = parseStrict(rawArgs); err != nil {
			d.Violations = []string{err.Error()}
			return deny("arguments are not valid, unambiguous JSON")
		}
	}
	if _, ok := args.(map[string]any); !ok {
		return deny("arguments must be a JSON object")
	}
	if s := e.schemas[tool]; s != nil {
		if v := s.Validate(args); len(v) > 0 {
			d.Violations = v
			return deny("arguments violate the tool schema")
		}
	}
	if e.cfg.MaxToolCallsPerConversation > 0 && u.TotalCalls >= e.cfg.MaxToolCallsPerConversation {
		return deny(fmt.Sprintf("conversation reached its limit of %d tool calls", e.cfg.MaxToolCallsPerConversation))
	}
	if tc.MaxCallsPerConversation > 0 && u.ToolCalls >= tc.MaxCallsPerConversation {
		return deny(fmt.Sprintf("tool reached its limit of %d calls in this conversation", tc.MaxCallsPerConversation))
	}

	facts := cc.Facts
	if facts == nil {
		facts = map[string]any{}
	}
	doc := map[string]any{
		"tool":         tool,
		"args":         args,
		"facts":        facts,
		"conversation": map[string]any{"tool_calls": float64(u.TotalCalls), "calls_of_tool": float64(u.ToolCalls)},
	}
	required := tc.Effect
	approvers := map[string]bool{}
	rules := tc.Rules
	if len(extra) > 0 {
		rules = append(append([]Rule{}, tc.Rules...), extra...)
		for i := range extra {
			for _, c := range []*Cond{extra[i].When, extra[i].Require} {
				if c == nil {
					continue
				}
				if err := c.compile(); err != nil {
					return deny("company permission rule " + extra[i].Name + " is not valid")
				}
			}
			if _, ok := rank[extra[i].Effect]; !ok && extra[i].Effect != "" {
				return deny("company permission rule " + extra[i].Name + " has an unknown effect")
			}
		}
	}
	for _, r := range rules {
		if r.When != nil && !r.When.eval(doc) {
			continue
		}
		d.Rules = append(d.Rules, r.Name)
		if r.Require != nil && !r.Require.eval(doc) {
			reason := r.Reason
			if reason == "" {
				reason = "rule " + r.Name + " requirement not met"
			}
			return deny(reason)
		}
		if rank[r.Effect] > rank[required] {
			required = r.Effect
		}
		if rank[r.Effect] >= rank[EffConfirm] && r.Reason != "" {
			d.Reasons = append(d.Reasons, r.Reason)
		}
		for _, role := range r.ApproverRoles {
			approvers[role] = true
		}
	}
	d.Required = required
	d.Arguments, _ = json.Marshal(args)
	switch required {
	case EffDeny:
		d.Decision = Deny
		if len(d.Reasons) == 0 {
			d.Reasons = []string{"denied by policy"}
		}
	case EffApprove:
		if len(approvers) == 0 {
			approvers["supervisor"] = true
		}
		for role := range approvers {
			d.ApproverRoles = append(d.ApproverRoles, role)
		}
		sort.Strings(d.ApproverRoles)
		if len(d.Reasons) == 0 {
			d.Reasons = []string{"this tool needs approval by " + strings.Join(d.ApproverRoles, " or ")}
		}
		d.Decision = NeedsApproval
		for _, a := range cc.Approvals {
			if approvers[a.Role] && strings.TrimSpace(a.By) != "" {
				d.Decision = Allow
			}
		}
	case EffConfirm:
		if len(d.Reasons) == 0 {
			d.Reasons = []string{"this tool needs the caller's confirmation"}
		}
		d.Decision = NeedsConfirmation
		if cc.CallerConfirmed {
			d.Decision = Allow
		}
	default:
		d.Decision = Allow
	}
	return d
}

var validOps = map[string]bool{
	"eq": true, "ne": true, "gt": true, "gte": true, "lt": true, "lte": true,
	"in": true, "not_in": true, "exists": true, "missing": true, "matches": true, "contains": true,
}

func (c *Cond) compile() error {
	n := 0
	if len(c.All) > 0 {
		n++
	}
	if len(c.Any) > 0 {
		n++
	}
	if c.Not != nil {
		n++
	}
	if c.Path != "" {
		n++
	}
	if n != 1 {
		return fmt.Errorf("a condition needs exactly one of all, any, not or path")
	}
	for i := range c.All {
		if err := c.All[i].compile(); err != nil {
			return err
		}
	}
	for i := range c.Any {
		if err := c.Any[i].compile(); err != nil {
			return err
		}
	}
	if c.Not != nil {
		return c.Not.compile()
	}
	if c.Path != "" {
		root := strings.SplitN(c.Path, ".", 2)[0]
		if root != "args" && root != "facts" && root != "conversation" && root != "tool" {
			return fmt.Errorf("path %q must start with args, facts, conversation or tool", c.Path)
		}
		if !validOps[c.Op] {
			return fmt.Errorf("op %q is not supported", c.Op)
		}
		if c.Op == "matches" {
			s, ok := c.Value.(string)
			if !ok {
				return fmt.Errorf("matches needs a string pattern")
			}
			re, err := regexp.Compile(s)
			if err != nil {
				return err
			}
			c.re = re
		}
		if c.Op == "in" || c.Op == "not_in" {
			if _, ok := c.Value.([]any); !ok {
				return fmt.Errorf("%s needs an array value", c.Op)
			}
		}
	}
	return nil
}

func lookup(doc map[string]any, path string) (any, bool) {
	var cur any = doc
	for _, part := range strings.Split(path, ".") {
		m, ok := cur.(map[string]any)
		if !ok {
			return nil, false
		}
		if cur, ok = m[part]; !ok {
			return nil, false
		}
	}
	return cur, true
}

// eval returns false for comparisons on missing or mistyped values (fail closed
// for "require", no match for "when").
func (c *Cond) eval(doc map[string]any) bool {
	switch {
	case len(c.All) > 0:
		for i := range c.All {
			if !c.All[i].eval(doc) {
				return false
			}
		}
		return true
	case len(c.Any) > 0:
		for i := range c.Any {
			if c.Any[i].eval(doc) {
				return true
			}
		}
		return false
	case c.Not != nil:
		return !c.Not.eval(doc)
	}
	v, ok := lookup(doc, c.Path)
	switch c.Op {
	case "exists":
		return ok && v != nil
	case "missing":
		return !ok || v == nil
	}
	if !ok {
		return false
	}
	switch c.Op {
	case "eq":
		return equalJSON(v, c.Value)
	case "ne":
		return !equalJSON(v, c.Value)
	case "gt", "gte", "lt", "lte":
		a, ok1 := v.(float64)
		b, ok2 := toFloat(c.Value)
		if !ok1 || !ok2 {
			return false
		}
		switch c.Op {
		case "gt":
			return a > b
		case "gte":
			return a >= b
		case "lt":
			return a < b
		default:
			return a <= b
		}
	case "in", "not_in":
		found := false
		for _, x := range c.Value.([]any) {
			if equalJSON(v, x) {
				found = true
			}
		}
		return found == (c.Op == "in")
	case "matches":
		s, ok := v.(string)
		return ok && c.re.MatchString(s)
	case "contains":
		switch x := v.(type) {
		case string:
			s, ok := c.Value.(string)
			return ok && strings.Contains(strings.ToLower(x), strings.ToLower(s))
		case []any:
			for _, it := range x {
				if equalJSON(it, c.Value) {
					return true
				}
			}
		}
	}
	return false
}

func toFloat(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case int:
		return float64(x), true
	}
	return 0, false
}
