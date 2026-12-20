package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// CopilotApproval is an agent's copilot action waiting for a supervisor (migration 082). Arguments are
// kept only while it waits.
type CopilotApproval struct {
	ID                string          `json:"id"`
	ConversationID    string          `json:"conversation_id"`
	CallID            string          `json:"call_id"`
	AgentExtension    *string         `json:"agent_extension"`
	SuggestionID      *string         `json:"suggestion_id"`
	Tool              string          `json:"tool"`
	Arguments         json.RawMessage `json:"arguments"`
	ArgsSHA256        string          `json:"args_sha256"`
	Reasons           []string        `json:"reasons"`
	ApproverRoles     []string        `json:"approver_roles"`
	ToolCallID        string          `json:"-"`
	CustomerConfirmed bool            `json:"customer_confirmed"`
	RequestedBy       string          `json:"requested_by"`
	RequestedRoles    []string        `json:"requested_roles"`
	Status            string          `json:"status"` // pending | approved | refused | expired
	DecidedBy         *string         `json:"decided_by"`
	DecidedRole       *string         `json:"decided_role"`
	DecidedAt         *time.Time      `json:"decided_at"`
	Note              *string         `json:"note"`
	CopilotActionID   *string         `json:"copilot_action_id"`
	ExpiresAt         time.Time       `json:"expires_at"`
	CreatedAt         time.Time       `json:"created_at"`
}

// ErrNotPending: the request was decided or expired already.
var ErrNotPending = errors.New("approval is no longer pending")

const copilotApprovalCols = `id, conversation_id, call_id, agent_extension, suggestion_id, tool, arguments, args_sha256, reasons,
	approver_roles, tool_call_id, customer_confirmed, requested_by, requested_roles, status, decided_by, decided_role, decided_at,
	note, copilot_action_id, expires_at, created_at`

func scanCopilotApproval(r pgx.Row) (CopilotApproval, error) {
	var a CopilotApproval
	var args []byte
	err := r.Scan(&a.ID, &a.ConversationID, &a.CallID, &a.AgentExtension, &a.SuggestionID, &a.Tool, &args, &a.ArgsSHA256, &a.Reasons,
		&a.ApproverRoles, &a.ToolCallID, &a.CustomerConfirmed, &a.RequestedBy, &a.RequestedRoles, &a.Status, &a.DecidedBy, &a.DecidedRole,
		&a.DecidedAt, &a.Note, &a.CopilotActionID, &a.ExpiresAt, &a.CreatedAt)
	if len(args) > 0 {
		a.Arguments = args
	}
	return a, err
}

// AddCopilotApproval files a request and audits it (copilot.approval.requested, the agent as actor).
func (s *Store) AddCopilotApproval(ctx context.Context, tid string, a CopilotApproval, wait time.Duration) (CopilotApproval, error) {
	if a.Reasons == nil {
		a.Reasons = []string{}
	}
	if a.RequestedRoles == nil {
		a.RequestedRoles = []string{}
	}
	var out CopilotApproval
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		out, err = scanCopilotApproval(tx.QueryRow(ctx, `INSERT INTO insight_copilot_approvals (tenant_id, conversation_id, call_id,
			agent_extension, suggestion_id, tool, arguments, args_sha256, reasons, approver_roles, tool_call_id, customer_confirmed,
			requested_by, requested_roles, expires_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now() + make_interval(secs => $15))
			RETURNING `+copilotApprovalCols, tid, a.ConversationID, a.CallID, a.AgentExtension, a.SuggestionID, a.Tool, []byte(a.Arguments),
			a.ArgsSHA256, a.Reasons, a.ApproverRoles, a.ToolCallID, a.CustomerConfirmed, a.RequestedBy, a.RequestedRoles, wait.Seconds()))
		if err != nil {
			return err
		}
		return auditApproval(ctx, tx, tid, out, "copilot.approval.requested", a.RequestedBy)
	})
	return out, mapErr(err)
}

func auditApproval(ctx context.Context, tx pgx.Tx, tid string, a CopilotApproval, action, actor string) error {
	detail, _ := json.Marshal(map[string]any{"call_id": a.CallID, "tool": a.Tool, "args_sha256": a.ArgsSHA256, "status": a.Status,
		"requested_by": a.RequestedBy, "approver_roles": a.ApproverRoles, "decided_by": a.DecidedBy, "decided_role": a.DecidedRole,
		"note": a.Note, "copilot_approval_id": a.ID, "copilot_action_id": a.CopilotActionID, "customer_confirmed": a.CustomerConfirmed})
	var who *string
	if uuidLike(actor) {
		who = &actor
	}
	_, err := tx.Exec(ctx, `INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail) VALUES ($1, $2, $3, $4, $5)`,
		tid, who, action, "conversation/"+a.CallID, detail)
	return err
}

// CopilotApproval reads one request.
func (s *Store) CopilotApproval(ctx context.Context, tid, id string) (CopilotApproval, error) {
	var out CopilotApproval
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		out, err = scanCopilotApproval(tx.QueryRow(ctx, `SELECT `+copilotApprovalCols+` FROM insight_copilot_approvals
			WHERE tenant_id = $1 AND id = $2`, tid, id))
		return err
	})
	return out, mapErr(err)
}

// CopilotApprovals lists a company's requests: pending only (oldest first), or one conversation's (all states).
func (s *Store) CopilotApprovals(ctx context.Context, tid, convID string) ([]CopilotApproval, error) {
	out := []CopilotApproval{}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		q, args := `SELECT `+copilotApprovalCols+` FROM insight_copilot_approvals
			WHERE tenant_id = $1 AND status = 'pending' AND expires_at > now() ORDER BY created_at LIMIT 200`, []any{tid}
		if convID != "" {
			q, args = `SELECT `+copilotApprovalCols+` FROM insight_copilot_approvals
				WHERE tenant_id = $1 AND conversation_id = $2 ORDER BY created_at`, []any{tid, convID}
		}
		rows, err := tx.Query(ctx, q, args...)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (CopilotApproval, error) { return scanCopilotApproval(r) })
		return err
	})
	if out == nil {
		out = []CopilotApproval{}
	}
	return out, mapErr(err)
}

// ClaimCopilotApproval marks a pending, unexpired request approved or refused by one person (only one
// decision wins) and audits it. It returns the request as it was filed, with its arguments, and
// ErrNotPending when someone else decided first or it expired.
func (s *Store) ClaimCopilotApproval(ctx context.Context, tid, id string, approved bool, by, role string, note *string) (CopilotApproval, error) {
	status := "refused"
	if approved {
		status = "approved"
	}
	var out CopilotApproval
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		before, err := scanCopilotApproval(tx.QueryRow(ctx, `SELECT `+copilotApprovalCols+` FROM insight_copilot_approvals
			WHERE tenant_id = $1 AND id = $2 AND status = 'pending' AND expires_at > now() FOR UPDATE`, tid, id))
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotPending
		}
		if err != nil {
			return err
		}
		out, err = scanCopilotApproval(tx.QueryRow(ctx, `UPDATE insight_copilot_approvals SET status = $3, decided_by = $4,
			decided_role = $5, decided_at = now(), note = $6, arguments = NULL
			WHERE tenant_id = $1 AND id = $2 RETURNING `+copilotApprovalCols, tid, id, status, by, role, note))
		if err != nil {
			return err
		}
		out.Arguments = before.Arguments
		return auditApproval(ctx, tx, tid, out, "copilot.approval."+status, by)
	})
	if errors.Is(err, ErrNotPending) {
		// Tell "not found" apart from "already decided".
		if _, gerr := s.CopilotApproval(ctx, tid, id); gerr != nil {
			return out, gerr
		}
		return out, ErrNotPending
	}
	return out, mapErr(err)
}

// LinkApprovalRun records the run made on approval (the one change allowed on a decided request).
func (s *Store) LinkApprovalRun(ctx context.Context, tid, approvalID, actionID string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE insight_copilot_approvals SET copilot_action_id = $3
			WHERE tenant_id = $1 AND id = $2 AND copilot_action_id IS NULL`, tid, approvalID, actionID)
		return err
	}))
}

// ExpireCopilotApprovals marks a company's overdue requests expired, clears their arguments and audits
// each; it returns the expired requests.
func (s *Store) ExpireCopilotApprovals(ctx context.Context, tid string) ([]CopilotApproval, error) {
	out := []CopilotApproval{}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `UPDATE insight_copilot_approvals SET status = 'expired', decided_at = now(), arguments = NULL
			WHERE tenant_id = $1 AND status = 'pending' AND expires_at <= now() RETURNING `+copilotApprovalCols, tid)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (CopilotApproval, error) { return scanCopilotApproval(r) })
		if err != nil {
			return err
		}
		for _, a := range out {
			if err := auditApproval(ctx, tx, tid, a, "copilot.approval.expired", ""); err != nil {
				return err
			}
		}
		return nil
	})
	return out, mapErr(err)
}

// ApprovalsDue lists companies with overdue requests (cross-tenant ids only).
func (s *Store) ApprovalsDue(ctx context.Context) ([]string, error) {
	rows, err := s.Pool.Query(ctx, `SELECT t::text FROM insight_copilot_approvals_due() t`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}
