package ingest

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
)

// Conversations (ADR 0022, migration 068) are rebuilt from the per-call facts by
// rpt_conversation_refresh(). Every call, queue and AI event refreshes its call's
// conversation in the same transaction, so the conversation is never behind the
// facts it is built from, whatever order the events arrive in.

type convRef struct {
	CallID    *string `json:"call_id"`
	ContactID *string `json:"contact_id"`
}

// conversationCall returns the call id an event belongs to, or "" when it has none.
func conversationCall(ctx context.Context, tx pgx.Tx, e *Envelope) (string, error) {
	switch {
	case e.Type == "zc.call.started", e.Type == "zc.call.answered", e.Type == "zc.call.ended",
		strings.HasPrefix(e.Type, "zc.queue.contact."), e.Type == "zc.voice.ended":
	default:
		return "", nil
	}
	var r convRef
	if err := json.Unmarshal(e.Data, &r); err != nil {
		return "", nil
	}
	if r.CallID != nil && *r.CallID != "" {
		return *r.CallID, nil
	}
	if e.Type == "zc.voice.ended" {
		return e.Correlation, nil
	}
	if r.ContactID == nil || !uuidRe.MatchString(*r.ContactID) {
		return "", nil
	}
	// Later queue events may leave out the call id: the queue visit already has it.
	var call *string
	err := tx.QueryRow(ctx, `SELECT call_id FROM rpt_queue_legs WHERE contact_id = $1 AND call_id IS NOT NULL
	                         ORDER BY leg_started_at LIMIT 1`, *r.ContactID).Scan(&call)
	if err == pgx.ErrNoRows || call == nil {
		return "", nil
	}
	return *call, err
}

func refreshConversation(ctx context.Context, tx pgx.Tx, e *Envelope) error {
	call, err := conversationCall(ctx, tx, e)
	if err != nil || call == "" || len(call) > 100 {
		return err
	}
	_, err = tx.Exec(ctx, `SELECT rpt_conversation_refresh($1::uuid, $2)`, e.TenantID, call)
	return err
}

// ConversationModelVersion is the version of the conversation rules in the newest migration (070 = 3).
// Rows built with older rules are rebuilt by the builder.
const ConversationModelVersion = 3

// ConversationBuilder backfills conversations for calls that have none (calls
// recorded before migration 068, demo data written straight to rpt_calls, rows built with older rules) and
// closes conversations whose call never ended.
type ConversationBuilder struct {
	DB    *store.Store
	Log   *slog.Logger
	Batch int
}

// RunOnce handles one batch per tenant and reports how many calls it built.
func (b *ConversationBuilder) RunOnce(ctx context.Context) (int, error) {
	tenants, err := b.DB.AllTenants(ctx)
	if err != nil {
		return 0, err
	}
	batch := b.Batch
	if batch <= 0 {
		batch = 2000
	}
	total := 0
	for _, tid := range tenants {
		var built, closed int
		err := b.DB.InTenant(ctx, tid, func(tx pgx.Tx) error {
			if err := tx.QueryRow(ctx, `SELECT count(rpt_conversation_refresh($1::uuid, c.call_id)) FROM (
			    SELECT call_id FROM rpt_calls c WHERE c.direction IN ('inbound', 'outbound')
			      AND c.ended_at IS NOT NULL
			      AND NOT EXISTS (SELECT 1 FROM rpt_conversations v WHERE v.tenant_id = c.tenant_id AND v.call_id = c.call_id
			                        AND v.model_version >= $3)
			    ORDER BY c.started_at DESC LIMIT $2) c`, tid, batch, ConversationModelVersion).Scan(&built); err != nil {
				return err
			}
			return tx.QueryRow(ctx, `SELECT rpt_conversation_close_stale($1::uuid)`, tid).Scan(&closed)
		})
		if err != nil {
			return total, err
		}
		if built > 0 || closed > 0 {
			b.Log.Info("conversations built", "tenant", tid, "built", built, "closed_stale", closed)
		}
		total += built
	}
	return total, nil
}

// Loop runs RunOnce at once and then every interval; a full batch runs again straight away.
func (b *ConversationBuilder) Loop(ctx context.Context, every time.Duration) {
	for {
		n, err := b.RunOnce(ctx)
		if err != nil && ctx.Err() == nil {
			b.Log.Warn("conversation backfill failed", "err", err)
		}
		wait := every
		if err == nil && n > 0 {
			wait = time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}
