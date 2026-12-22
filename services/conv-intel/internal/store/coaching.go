package store

import (
	"context"
	"encoding/json"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/qa"
)

// CoachingWanted reports whether the company lets the AI look for coaching moments (coach_settings, migration
// 161; no row means no) and this conversation was not read before.
func (s *Store) CoachingWanted(ctx context.Context, tid, convID string) (bool, error) {
	var ok bool
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM coach_settings WHERE ai_moments)
			AND NOT EXISTS (SELECT 1 FROM insight_coaching WHERE conversation_id = $1)`, convID).Scan(&ok)
	})
	return ok, mapErr(err)
}

// SaveCoaching stores what the AI found in a conversation, also when that is nothing, so it is read once.
func (s *Store) SaveCoaching(ctx context.Context, tid, convID string, moments []qa.Moment, model string) error {
	if moments == nil {
		moments = []qa.Moment{}
	}
	for i := range moments {
		m := &moments[i]
		m.Title, m.Detail, m.Suggestion, m.Quote = SafeText(m.Title), SafeText(m.Detail), SafeText(m.Suggestion), SafeText(m.Quote)
	}
	b, err := json.Marshal(moments)
	if err != nil {
		return err
	}
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO insight_coaching (tenant_id, conversation_id, moments, model) VALUES ($1, $2, $3, $4)
			ON CONFLICT (tenant_id, conversation_id) DO NOTHING`, tid, convID, b, nullIf(clipStr(model, 200)))
		return err
	}))
}
