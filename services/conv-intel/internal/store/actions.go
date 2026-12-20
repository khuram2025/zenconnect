package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"
)

// CopilotAction is one decided copilot action (P2-11, migration 081): run,
// failed, or refused before it ran. Rows are written once.
type CopilotAction struct {
	ID                string          `json:"id"`
	SuggestionID      *string         `json:"suggestion_id"`
	Tool              string          `json:"tool"`
	ArgsSHA256        string          `json:"args_sha256"`
	Status            string          `json:"status"` // succeeded | failed | refused | needs_approval | needs_confirmation
	Reason            *string         `json:"reason"`
	Summary           string          `json:"summary"`
	Result            json.RawMessage `json:"result"`
	RunID             *string         `json:"run_id"`
	GrantID           *string         `json:"grant_id"`
	ToolCallID        string          `json:"tool_call_id"`
	By                string          `json:"by"`
	ByRoles           []string        `json:"by_roles"`
	CustomerConfirmed bool            `json:"customer_confirmed"`
	DurationMS        int             `json:"duration_ms"`
	ApprovalID        *string         `json:"approval_id"`
	ApprovedBy        *string         `json:"approved_by"`
	CreatedAt         time.Time       `json:"created_at"`
}

const copilotActionCols = `id, suggestion_id, tool, args_sha256, status, reason, summary, result, run_id, grant_id, tool_call_id,
	by_user, by_roles, customer_confirmed, coalesce(duration_ms, 0), approval_id, approved_by, created_at`

func scanCopilotAction(r pgx.Row) (CopilotAction, error) {
	var a CopilotAction
	var res []byte
	err := r.Scan(&a.ID, &a.SuggestionID, &a.Tool, &a.ArgsSHA256, &a.Status, &a.Reason, &a.Summary, &res, &a.RunID, &a.GrantID,
		&a.ToolCallID, &a.By, &a.ByRoles, &a.CustomerConfirmed, &a.DurationMS, &a.ApprovalID, &a.ApprovedBy, &a.CreatedAt)
	if len(res) > 0 {
		a.Result = res
	}
	return a, err
}

// AddCopilotAction records a decided action and writes its audit row
// (copilot.action.<status>, with the person as actor) in one transaction.
func (s *Store) AddCopilotAction(ctx context.Context, tid, convID, callID string, a CopilotAction) (CopilotAction, error) {
	var res []byte
	if len(a.Result) > 0 {
		res = a.Result
	}
	if a.ByRoles == nil {
		a.ByRoles = []string{}
	}
	var out CopilotAction
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		out, err = scanCopilotAction(tx.QueryRow(ctx, `INSERT INTO insight_copilot_actions (tenant_id, conversation_id, suggestion_id, tool,
			args_sha256, status, reason, summary, result, run_id, grant_id, tool_call_id, by_user, by_roles, customer_confirmed, duration_ms,
			approval_id, approved_by)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
			RETURNING `+copilotActionCols, tid, convID, a.SuggestionID, a.Tool, a.ArgsSHA256, a.Status, a.Reason, trunc(a.Summary, 200), res,
			a.RunID, a.GrantID, a.ToolCallID, a.By, a.ByRoles, a.CustomerConfirmed, a.DurationMS, a.ApprovalID, a.ApprovedBy))
		if err != nil {
			return err
		}
		detail, _ := json.Marshal(map[string]any{"call_id": callID, "tool": a.Tool, "status": a.Status, "reason": a.Reason,
			"args_sha256": a.ArgsSHA256, "run_id": a.RunID, "grant_id": a.GrantID, "tool_call_id": a.ToolCallID,
			"suggestion_id": a.SuggestionID, "roles": a.ByRoles, "customer_confirmed": a.CustomerConfirmed, "copilot_action_id": out.ID,
			"copilot_approval_id": a.ApprovalID, "approved_by": a.ApprovedBy})
		var actor *string
		if uuidLike(a.By) {
			actor = &a.By
		}
		_, err = tx.Exec(ctx, `INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail)
			VALUES ($1, $2, $3, $4, $5)`, tid, actor, "copilot.action."+a.Status, "conversation/"+callID, detail)
		return err
	})
	return out, mapErr(err)
}

// CopilotActions lists a conversation's decided actions, oldest first.
func (s *Store) CopilotActions(ctx context.Context, tid, convID string) ([]CopilotAction, error) {
	out := []CopilotAction{}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+copilotActionCols+` FROM insight_copilot_actions
			WHERE tenant_id = $1 AND conversation_id = $2 ORDER BY created_at`, tid, convID)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (CopilotAction, error) { return scanCopilotAction(r) })
		return err
	})
	if out == nil {
		out = []CopilotAction{}
	}
	return out, mapErr(err)
}

func uuidLike(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i, c := range s {
		switch i {
		case 8, 13, 18, 23:
			if c != '-' {
				return false
			}
		default:
			if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
				return false
			}
		}
	}
	return true
}
