package store

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// ToConvert returns finished recordings whose file is not stored under the key want ("" = plain audio), newest
// first. A file that failed is left alone for an hour.
func (s *Store) ToConvert(ctx context.Context, tid, want string, limit int) ([]Recording, error) {
	var out []Recording
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, "SELECT "+recCols+` FROM rec_recordings WHERE tenant_id = $1 AND status = 'ready'
			AND enc_key_id IS DISTINCT FROM $2 AND (enc_tried_at IS NULL OR enc_tried_at < now() - interval '1 hour')
			ORDER BY ready_at DESC LIMIT $3`, tid, nullStr(want), limit)
		if err != nil {
			return err
		}
		out, err = collect(rows)
		return err
	})
	return out, mapErr(err)
}

// Converted notes that a recording's file is now stored under the key to ("" = plain audio).
func (s *Store) Converted(ctx context.Context, tid string, r Recording, from, to, sha string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `UPDATE rec_recordings SET enc_key_id = $3, encrypted_at = CASE WHEN $3::text IS NULL THEN NULL ELSE now() END,
			enc_error = NULL, enc_tried_at = NULL, sha256 = coalesce(sha256, $4), updated_at = now() WHERE tenant_id = $1 AND id = $2`,
			tid, r.ID, nullStr(to), sha); err != nil {
			return err
		}
		action := "encrypted"
		switch {
		case to == "":
			action = "decrypted"
		case from != "" && from != to:
			action = "rekeyed"
		}
		return addEvent(ctx, tx, tid, r.ID, r.CallID, action, "recordings", map[string]any{"key_id": to})
	}))
}

// ConvertFailed notes why a file could not be converted.
func (s *Store) ConvertFailed(ctx context.Context, tid, id, callID, reason string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var again bool
		if err := tx.QueryRow(ctx, `UPDATE rec_recordings n SET enc_error = $3, enc_tried_at = now() FROM rec_recordings o
			WHERE n.tenant_id = $1 AND n.id = $2 AND o.id = n.id RETURNING o.enc_error IS NOT DISTINCT FROM $3`,
			tid, id, trunc(reason, 300)).Scan(&again); err != nil || again {
			return err // the same failure every hour is one line in the history
		}
		return addEvent(ctx, tx, tid, id, callID, "encrypt_failed", "recordings", map[string]any{"reason": trunc(reason, 300)})
	}))
}

// EncryptionCounts says how much of a tenant's archive is encrypted.
type EncryptionCounts struct {
	Total     int     `json:"total"`
	Encrypted int     `json:"encrypted"`
	Failed    int     `json:"failed"`
	LastError *string `json:"last_error"`
}

// EncryptionCounts counts the tenant's finished recordings.
func (s *Store) EncryptionCounts(ctx context.Context, tid string) (EncryptionCounts, error) {
	var c EncryptionCounts
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT count(*), count(enc_key_id), count(enc_error),
			(array_agg(enc_error ORDER BY enc_tried_at DESC) FILTER (WHERE enc_error IS NOT NULL))[1]
			FROM rec_recordings WHERE tenant_id = $1 AND status = 'ready'`, tid).Scan(&c.Total, &c.Encrypted, &c.Failed, &c.LastError)
	})
	return c, mapErr(err)
}
