package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// VoicemailText reports whether the company wants voicemail as text (migration 156), and its phone system domain.
func (s *Store) VoicemailText(ctx context.Context, tid string) (on bool, domain string, err error) {
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT coalesce((SELECT transcribe FROM pbx_voicemail_policy WHERE tenant_id = $1), false),
			coalesce((SELECT sip_domain FROM tenants WHERE id = $1), '')`, tid).Scan(&on, &domain)
	})
	return on, domain, mapErr(err)
}

// StartVoicemail claims a message; false when it was claimed before (a claim older than ten minutes is taken over).
func (s *Store) StartVoicemail(ctx context.Context, tid, id, ext string) (bool, error) {
	fresh := false
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		t, err := tx.Exec(ctx, `INSERT INTO voicemail_transcripts AS v (tenant_id, message_id, extension) VALUES ($1, $2, $3)
			ON CONFLICT (tenant_id, message_id) DO UPDATE SET updated_at = now()
			 WHERE v.status = 'pending' AND v.updated_at < now() - interval '10 minutes'`, tid, id, ext)
		fresh = t.RowsAffected() == 1
		return err
	})
	return fresh, mapErr(err)
}

// FinishVoicemail stores the outcome. A message deleted meanwhile has no row any more and gets none.
func (s *Store) FinishVoicemail(ctx context.Context, tid, id, status, text, lang string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE voicemail_transcripts SET status = $3, text = NULLIF($4, ''), language = NULLIF($5, ''),
			updated_at = now() WHERE tenant_id = $1 AND message_id = $2`, tid, id, status, text, lang)
		return err
	}))
}

// Voicemail returns a stored transcript.
func (s *Store) Voicemail(ctx context.Context, tid, id string) (status, text, lang string, err error) {
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT status, coalesce(text, ''), coalesce(language, '') FROM voicemail_transcripts
			WHERE tenant_id = $1 AND message_id = $2`, tid, id).Scan(&status, &text, &lang)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", "", ErrNotFound
	}
	return status, text, lang, mapErr(err)
}
