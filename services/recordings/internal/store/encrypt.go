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
		d := map[string]any{"key_id": to}
		if r.SHA256 != nil && *r.SHA256 != sha {
			d["changed"] = true // not the file that was recorded
		}
		return addEvent(ctx, tx, tid, r.ID, r.CallID, action, "recordings", d)
	}))
}

// StoredForm is how the index says that a recording is stored.
type StoredForm struct{ ID, Path, KeyID string }

// StoredForms lists finished recordings in the order of their ids: all, or those of the last day.
func (s *Store) StoredForms(ctx context.Context, tid string, all bool, after string, limit int) ([]StoredForm, error) {
	var out []StoredForm
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		recent := ""
		if !all {
			recent = " AND started_at > now() - interval '1 day'"
		}
		rows, err := tx.Query(ctx, `SELECT id::text, path, coalesce(enc_key_id, '') FROM rec_recordings WHERE tenant_id = $1 AND status = 'ready'`+
			recent+` AND ($2 = '' OR id > nullif($2, '')::uuid) ORDER BY id LIMIT $3`, tid, after, limit)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, pgx.RowToStructByPos[StoredForm])
		return err
	})
	return out, mapErr(err)
}

// SetStoredForm notes the form a file was found in: under the key, or "" for plain audio. encrypted_at stays, to tell
// that it was encrypted before.
func (s *Store) SetStoredForm(ctx context.Context, tid string, r Recording, key string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `UPDATE rec_recordings SET enc_key_id = $3, enc_error = NULL, enc_tried_at = NULL, updated_at = now()
			WHERE tenant_id = $1 AND id = $2`, tid, r.ID, nullStr(key)); err != nil || key != "" {
			return err
		}
		return addEvent(ctx, tx, tid, r.ID, r.CallID, "encrypt_failed", "recordings", map[string]any{"reason": "the stored file was found without encryption"})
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
