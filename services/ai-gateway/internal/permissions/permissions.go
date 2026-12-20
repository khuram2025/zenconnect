// Package permissions holds each company's AI action permissions (build plan
// P3-03, migration 075, ADR 0023 section 8): for one action (a tool in the
// policy) and one actor (an AI agent, all AI agents, the copilot, the chat bot,
// people by role, or everyone), the effect it needs (allow, confirm, approve,
// deny), who may approve, and an amount limit.
//
// Permissions only make the policy file stricter. A tool with no rows follows
// the policy file. Once a company has any row for a tool, the tool is managed:
// an actor that no row names is denied (default deny).
package permissions

import (
	"context"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/policy"
)

// Row is one saved permission.
type Row struct {
	Tool          string    `json:"tool"`
	Actor         string    `json:"actor"`
	Effect        string    `json:"effect"`
	MaxAmount     *float64  `json:"max_amount"`
	ApproverRoles []string  `json:"approver_roles"`
	Note          string    `json:"note"`
	UpdatedBy     *string   `json:"updated_by,omitempty"`
	UpdatedAt     time.Time `json:"updated_at"`
}

// Effects a row can require.
var Effects = []string{policy.EffAllow, policy.EffConfirm, policy.EffApprove, policy.EffDeny}

var (
	reTool  = regexp.MustCompile(`^[a-z][a-z0-9_]{1,63}$`)
	reActor = regexp.MustCompile(`^(\*|ai_agent|copilot|chat_bot|agent:[a-z0-9][a-z0-9_-]{0,63}|role:[a-z_]{1,40})$`)
	reRole  = regexp.MustCompile(`^[a-z_]{1,40}$`)
)

// Validate checks one row and returns field errors.
func Validate(r Row) map[string]string {
	errs := map[string]string{}
	if !reTool.MatchString(r.Tool) {
		errs["tool"] = "not a tool name"
	}
	if !reActor.MatchString(r.Actor) {
		errs["actor"] = "one of *, ai_agent, copilot, chat_bot, agent:<id>, role:<role>"
	}
	ok := false
	for _, e := range Effects {
		ok = ok || r.Effect == e
	}
	if !ok {
		errs["effect"] = "one of allow, confirm, approve, deny"
	}
	if r.MaxAmount != nil && *r.MaxAmount <= 0 {
		errs["max_amount"] = "must be more than 0"
	}
	if len(r.ApproverRoles) > 5 {
		errs["approver_roles"] = "at most 5"
	}
	for _, role := range r.ApproverRoles {
		if !reRole.MatchString(role) {
			errs["approver_roles"] = "not a role: " + role
		}
	}
	if len(r.Note) > 200 {
		errs["note"] = "at most 200 characters"
	}
	return errs
}

// Actors lists who is asking, most specific first. subject is the token's
// subject (service:voice-agent for AI agents, service:conv-intel for the
// copilot, service:channels for the chat bot, a user id for people), roles the
// token's roles, agentID the AI agent the runtime says is on the call.
func Actors(subject string, roles []string, agentID string) []string {
	var out []string
	switch subject {
	case "service:voice-agent":
		if agentID != "" {
			out = append(out, "agent:"+strings.ToLower(agentID))
		}
		out = append(out, "ai_agent")
	case "service:channels":
		if agentID != "" {
			out = append(out, "agent:"+strings.ToLower(agentID))
		}
		out = append(out, "chat_bot")
	case "service:conv-intel":
		out = append(out, "copilot")
	default:
		if !strings.HasPrefix(subject, "service:") {
			rs := append([]string{}, roles...)
			sort.Strings(rs)
			for _, r := range rs {
				out = append(out, "role:"+r)
			}
		}
	}
	return append(out, "*")
}

// Rules turns a company's rows for one tool into extra policy rules for the
// actors (most specific first). managed is false when the company has no row
// for the tool (the policy file alone decides). matched names the row used.
func Rules(rows []Row, tool string, actors []string) (extra []policy.Rule, managed bool, matched string) {
	byActor := map[string]Row{}
	for _, r := range rows {
		if r.Tool == tool {
			byActor[r.Actor] = r
		}
	}
	if len(byActor) == 0 {
		return nil, false, ""
	}
	for _, a := range actors {
		r, ok := byActor[a]
		if !ok {
			continue
		}
		name := "company:" + a
		extra = append(extra, policy.Rule{Name: name, Effect: r.Effect, ApproverRoles: r.ApproverRoles,
			Reason: reason(r)})
		if r.MaxAmount != nil {
			extra = append(extra, policy.Rule{Name: name + ":amount", Effect: policy.EffDeny,
				When:   &policy.Cond{Path: "args.amount", Op: "gt", Value: *r.MaxAmount},
				Reason: fmt.Sprintf("Over this company's limit of %s for %s", trim(*r.MaxAmount), Label(a))})
		}
		return extra, true, a
	}
	return []policy.Rule{{Name: "company:default-deny", Effect: policy.EffDeny,
		Reason: fmt.Sprintf("This company has not allowed %s to use %s", Label(actors[0]), tool)}}, true, ""
}

// OnBehalfRules is Rules for the copilot running an action that a person
// started (P2-11): the action runs under that person's permission and the
// copilot's, so the row for the person's most specific role and the copilot's
// row both apply (the stricter effect wins). With neither row the company's
// "everyone" row or its default deny decides, as for any actor.
func OnBehalfRules(rows []Row, tool string, personRoles []string) (extra []policy.Rule, managed bool, matched string) {
	var roleActors []string
	for _, a := range Actors("person", personRoles, "") {
		if a != "*" {
			roleActors = append(roleActors, a)
		}
	}
	var names []string
	for _, actors := range [][]string{roleActors, {"copilot"}} {
		if len(actors) == 0 {
			continue
		}
		if r, ok, m := Rules(rows, tool, actors); ok && m != "" {
			extra = append(extra, r...)
			names = append(names, m)
		} else if !ok {
			return nil, false, ""
		}
	}
	if len(names) > 0 {
		return extra, true, strings.Join(names, "+")
	}
	return Rules(rows, tool, []string{"copilot", "*"})
}

func reason(r Row) string {
	switch r.Effect {
	case policy.EffDeny:
		return fmt.Sprintf("This company does not allow %s to use %s", Label(r.Actor), r.Tool)
	case policy.EffApprove:
		return fmt.Sprintf("This company needs approval for %s to use %s", Label(r.Actor), r.Tool)
	case policy.EffConfirm:
		return fmt.Sprintf("This company needs the customer's confirmation for %s to use %s", Label(r.Actor), r.Tool)
	}
	return ""
}

func trim(f float64) string {
	s := fmt.Sprintf("%.2f", f)
	return strings.TrimSuffix(strings.TrimSuffix(s, "00"), ".")
}

// Label names an actor for people.
func Label(a string) string {
	switch {
	case a == "*":
		return "everyone"
	case a == "ai_agent":
		return "AI agents"
	case a == "copilot":
		return "the copilot"
	case a == "chat_bot":
		return "the chat bot"
	case strings.HasPrefix(a, "agent:"):
		return "AI agent " + strings.TrimPrefix(a, "agent:")
	case strings.HasPrefix(a, "role:"):
		return strings.ReplaceAll(strings.TrimPrefix(a, "role:"), "_", " ") + "s"
	}
	return a
}

// Source reads a company's rows.
type Source interface {
	Permissions(ctx context.Context, tid string) ([]Row, error)
}

// Set caches each company's rows for TTL (30 s by default, so a change made
// on another gateway instance applies within a minute; the instance that saves
// it forgets at once).
type Set struct {
	Source Source // nil: no company permissions (the policy file alone decides)
	TTL    time.Duration
	Now    func() time.Time

	mu    sync.Mutex
	cache map[string]cached
}

type cached struct {
	at   time.Time
	rows []Row
}

func (s *Set) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// For returns the company's rows. When the database cannot be read it returns
// the last rows it had (stale), or the error when it has none.
func (s *Set) For(ctx context.Context, tid string) ([]Row, error) {
	if s == nil || s.Source == nil {
		return nil, nil
	}
	ttl := s.TTL
	if ttl == 0 {
		ttl = 30 * time.Second
	}
	s.mu.Lock()
	c, ok := s.cache[tid]
	s.mu.Unlock()
	if ok && s.now().Sub(c.at) < ttl {
		return c.rows, nil
	}
	rows, err := s.Source.Permissions(ctx, tid)
	if err != nil {
		if ok {
			return c.rows, nil
		}
		return nil, err
	}
	s.mu.Lock()
	if s.cache == nil {
		s.cache = map[string]cached{}
	}
	s.cache[tid] = cached{at: s.now(), rows: rows}
	s.mu.Unlock()
	return rows, nil
}

// Forget drops a company's cached rows.
func (s *Set) Forget(tid string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	delete(s.cache, tid)
	s.mu.Unlock()
}

// ---- Postgres (migration 075) -------------------------------------------------------------------

// Querier is the part of pgx.Tx the store uses.
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// Load reads the company's rows (the transaction is scoped to the company by RLS).
func Load(ctx context.Context, q Querier) ([]Row, error) {
	rows, err := q.Query(ctx, `SELECT tool, actor, effect, max_amount::float8, approver_roles, coalesce(note, ''), updated_by::text, updated_at
		FROM ai_action_permissions ORDER BY tool, actor`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Row{}
	for rows.Next() {
		var r Row
		if err := rows.Scan(&r.Tool, &r.Actor, &r.Effect, &r.MaxAmount, &r.ApproverRoles, &r.Note, &r.UpdatedBy, &r.UpdatedAt); err != nil {
			return nil, err
		}
		if r.ApproverRoles == nil {
			r.ApproverRoles = []string{}
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// Replace sets the rows of one tool (none: the policy file alone decides again).
func Replace(ctx context.Context, q Querier, tid, tool string, rows []Row, by *string) error {
	if _, err := q.Exec(ctx, `DELETE FROM ai_action_permissions WHERE tool = $1`, tool); err != nil {
		return err
	}
	for _, r := range rows {
		roles := r.ApproverRoles
		if roles == nil {
			roles = []string{}
		}
		if _, err := q.Exec(ctx, `INSERT INTO ai_action_permissions (tenant_id, tool, actor, effect, max_amount, approver_roles, note, updated_by)
			VALUES ($1, $2, $3, $4, $5, $6, nullif($7, ''), $8)`, tid, tool, r.Actor, r.Effect, r.MaxAmount, roles, r.Note, by); err != nil {
			return err
		}
	}
	return nil
}
