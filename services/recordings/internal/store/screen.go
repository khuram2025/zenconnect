package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/recordings/internal/policy"
)

// ScreenPolicyRow is a stored screen recording policy.
type ScreenPolicyRow struct {
	Policy    policy.Screen `json:"policy"`
	UpdatedAt *time.Time    `json:"updated_at"`
	IsDefault bool          `json:"is_default"`
}

// ScreenPolicy returns the tenant's screen recording policy, or the default (off).
func (s *Store) ScreenPolicy(ctx context.Context, tid string) (ScreenPolicyRow, error) {
	out := ScreenPolicyRow{Policy: policy.DefaultScreen(), IsDefault: true}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var raw []byte
		var at time.Time
		err := tx.QueryRow(ctx, "SELECT policy, updated_at FROM rec_screen_policies WHERE tenant_id = $1", tid).Scan(&raw, &at)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		p := policy.DefaultScreen()
		if err := json.Unmarshal(raw, &p); err != nil {
			return fmt.Errorf("stored screen policy: %w", err)
		}
		out = ScreenPolicyRow{Policy: p, UpdatedAt: &at}
		return nil
	})
	return out, mapErr(err)
}

// PutScreenPolicy saves the tenant's screen recording policy.
func (s *Store) PutScreenPolicy(ctx context.Context, tid string, p policy.Screen, by string) (ScreenPolicyRow, error) {
	raw, err := json.Marshal(p)
	if err != nil {
		return ScreenPolicyRow{}, err
	}
	var at time.Time
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `INSERT INTO rec_screen_policies (tenant_id, policy, updated_at, updated_by) VALUES ($1, $2, now(), $3)
			ON CONFLICT (tenant_id) DO UPDATE SET policy = EXCLUDED.policy, updated_at = now(), updated_by = EXCLUDED.updated_by
			RETURNING updated_at`, tid, raw, trunc(by, 200)).Scan(&at)
	})
	return ScreenPolicyRow{Policy: p, UpdatedAt: &at}, mapErr(err)
}

// ---------- consent ----------

// Consent is a person's answer to the notice.
type Consent struct {
	UserID     string    `json:"user_id"`
	Name       *string   `json:"name,omitempty"`
	Decision   string    `json:"decision"`
	NoticeHash string    `json:"notice_hash"`
	At         time.Time `json:"at"`
}

// Consent returns a person's newest answer; ok is false when they never answered.
func (s *Store) Consent(ctx context.Context, tid, user string) (c Consent, ok bool, err error) {
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT user_id, decision, notice_hash, at FROM rec_screen_consents
			WHERE tenant_id = $1 AND user_id = $2 ORDER BY id DESC LIMIT 1`, tid, user).Scan(&c.UserID, &c.Decision, &c.NoticeHash, &c.At)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return c, false, nil
	}
	return c, err == nil, mapErr(err)
}

// AddConsent stores an answer with the words it was given to.
func (s *Store) AddConsent(ctx context.Context, tid, user, decision, notice, hash string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `INSERT INTO rec_screen_consents (tenant_id, user_id, decision, notice, notice_hash)
			VALUES ($1, $2, $3, $4, $5)`, tid, user, decision, notice, hash); err != nil {
			return err
		}
		return audit(ctx, tx, tid, user, "recording.screen_consent_"+decision, "user:"+user)
	}))
}

// Consents lists the newest answer of everyone who answered.
func (s *Store) Consents(ctx context.Context, tid string) ([]Consent, error) {
	out := []Consent{}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT c.user_id, u.display_name, c.decision, c.notice_hash, c.at FROM
			(SELECT DISTINCT ON (user_id) * FROM rec_screen_consents WHERE tenant_id = $1 ORDER BY user_id, id DESC) c
			JOIN web_users u ON u.id = c.user_id ORDER BY u.display_name, c.user_id LIMIT 2000`, tid)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var c Consent
			if err := rows.Scan(&c.UserID, &c.Name, &c.Decision, &c.NoticeHash, &c.At); err != nil {
				return err
			}
			out = append(out, c)
		}
		return rows.Err()
	})
	return out, mapErr(err)
}

func audit(ctx context.Context, tx pgx.Tx, tid, user, action, target string) error {
	_, err := tx.Exec(ctx, "INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail) VALUES ($1, $2, $3, $4, '{}')", tid, user, action, target)
	return err
}

// ---------- pauses ----------

// Pause is a time in a call when nothing may be recorded.
type Pause struct {
	Kind  string     `json:"kind"` // payment, agent, stopped
	Start time.Time  `json:"started_at"`
	End   *time.Time `json:"ended_at"`
}

// Overlaps reports whether a part touches the pause. Before is how long before the pause a part has to end.
func (p Pause) Overlaps(from, to time.Time, before time.Duration) bool {
	return to.After(p.Start.Add(-before)) && (p.End == nil || from.Before(*p.End))
}

// lockCall makes pauses and new parts of one call take turns, so a part is either refused or found by the pause.
func lockCall(ctx context.Context, tx pgx.Tx, tid, callID string) error {
	_, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('rec_screen/' || $1 || '/' || $2, 0))", tid, callID)
	return err
}

// OpenPause notes that a call's recording is held from at. A pause that is already open keeps its start.
func (s *Store) OpenPause(ctx context.Context, tid, callID, kind string, at time.Time, actor string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		if err := lockCall(ctx, tx, tid, callID); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `INSERT INTO rec_call_pauses (tenant_id, call_id, kind, started_at) SELECT $1, $2, $3, $4
			WHERE NOT EXISTS (SELECT 1 FROM rec_call_pauses WHERE tenant_id = $1 AND call_id = $2 AND kind = $3 AND started_at = $4)
			ON CONFLICT (tenant_id, call_id, kind) WHERE ended_at IS NULL DO NOTHING`, tid, callID, kind, at)
		if err != nil || tag.RowsAffected() == 0 || kind != "payment" {
			return err
		}
		return addEvent(ctx, tx, tid, "", callID, "payment_pause", actor, nil)
	}))
}

// ClosePause ends the open pause of this kind, if any.
func (s *Store) ClosePause(ctx context.Context, tid, callID, kind string, at time.Time, actor string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE rec_call_pauses SET ended_at = greatest($4, started_at)
			WHERE tenant_id = $1 AND call_id = $2 AND kind = $3 AND ended_at IS NULL AND started_at <= $4`, tid, callID, kind, at)
		if err != nil || tag.RowsAffected() == 0 || kind != "payment" {
			return err
		}
		return addEvent(ctx, tx, tid, "", callID, "payment_resume", actor, nil)
	}))
}

// Pauses returns the call's pauses, oldest first.
func (s *Store) Pauses(ctx context.Context, tid, callID string) ([]Pause, error) {
	var out []Pause
	err := s.Tx(ctx, tid, func(tx pgx.Tx) (err error) {
		out, err = pauses(ctx, tx, tid, callID)
		return err
	})
	return out, mapErr(err)
}

func pauses(ctx context.Context, tx pgx.Tx, tid, callID string) ([]Pause, error) {
	rows, err := tx.Query(ctx, "SELECT kind, started_at, ended_at FROM rec_call_pauses WHERE tenant_id = $1 AND call_id = $2 ORDER BY started_at", tid, callID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (p Pause, err error) {
		err = r.Scan(&p.Kind, &p.Start, &p.End)
		return p, err
	})
}

// ---------- parts ----------

// ScreenPart is one stored piece of a screen recording.
type ScreenPart struct {
	ID          string    `json:"id"`
	RecordingID string    `json:"-"`
	CallID      string    `json:"-"`
	UserID      string    `json:"user_id"`
	UserName    *string   `json:"user_name"`
	Extension   *string   `json:"extension"`
	Path        string    `json:"-"`
	Mime        string    `json:"mime"`
	StartedAt   time.Time `json:"started_at"`
	EndedAt     time.Time `json:"ended_at"`
	SizeBytes   int64     `json:"size_bytes"`
	SHA256      string    `json:"-"`
	KeyID       string    `json:"-"`
}

const partCols = `p.id, p.recording_id, p.call_id, p.user_id, (SELECT u.display_name FROM web_users u WHERE u.id = p.user_id), p.extension,
	p.path, p.mime, p.started_at, p.ended_at, p.size_bytes, p.sha256, p.enc_key_id`

func (s *Store) screenParts(ctx context.Context, tid, where string, args ...any) ([]ScreenPart, error) {
	var out []ScreenPart
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, "SELECT "+partCols+" FROM rec_screen_parts p WHERE p.tenant_id = $1 AND p.status = 'ready' AND "+where,
			append([]any{tid}, args...)...)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (p ScreenPart, err error) {
			err = r.Scan(&p.ID, &p.RecordingID, &p.CallID, &p.UserID, &p.UserName, &p.Extension, &p.Path, &p.Mime, &p.StartedAt, &p.EndedAt,
				&p.SizeBytes, &p.SHA256, &p.KeyID)
			return p, err
		})
		return err
	})
	return out, mapErr(err)
}

// ScreenPartsOfCall returns the call's stored parts in order.
func (s *Store) ScreenPartsOfCall(ctx context.Context, tid, callID string) ([]ScreenPart, error) {
	return s.screenParts(ctx, tid, "p.call_id = $2 ORDER BY p.started_at, p.id", callID)
}

// ScreenPartsOfRecording returns the parts that belong to one call recording.
func (s *Store) ScreenPartsOfRecording(ctx context.Context, tid, recordingID string) ([]ScreenPart, error) {
	return s.screenParts(ctx, tid, "p.recording_id = $2 ORDER BY p.started_at, p.id", recordingID)
}

// ScreenPartsDue returns parts older than days whose call is not on legal hold.
func (s *Store) ScreenPartsDue(ctx context.Context, tid string, days, limit int) ([]ScreenPart, error) {
	return s.screenParts(ctx, tid, `p.started_at < now() - make_interval(days => $2) AND NOT EXISTS (SELECT 1 FROM rec_recordings r
		WHERE r.tenant_id = p.tenant_id AND r.id = p.recording_id AND r.legal_hold) ORDER BY p.started_at LIMIT $3`, days, limit)
}

// ScreenPartsToRekey returns parts stored under another key than the current one.
func (s *Store) ScreenPartsToRekey(ctx context.Context, tid, key string, limit int) ([]ScreenPart, error) {
	return s.screenParts(ctx, tid, "p.enc_key_id <> $2 ORDER BY p.started_at DESC LIMIT $3", key, limit)
}

// ScreenPartsAfter lists stored parts in the order of their ids.
func (s *Store) ScreenPartsAfter(ctx context.Context, tid, after string, limit int) ([]ScreenPart, error) {
	return s.screenParts(ctx, tid, "($2 = '' OR p.id > nullif($2, '')::uuid) ORDER BY p.id LIMIT $3", after, limit)
}

// SetScreenPartKey notes the key a part is now stored under.
func (s *Store) SetScreenPartKey(ctx context.Context, tid, id, key string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, "UPDATE rec_screen_parts SET enc_key_id = $3 WHERE tenant_id = $1 AND id = $2", tid, id, key)
		return err
	}))
}

// ErrPaused means a part touches a time when nothing may be recorded.
var ErrPaused = errors.New("the recording was paused at that time")

// AddScreenPart stores the row of a part whose file is written, unless it touches a pause. A part sent twice is
// stored once (added is false).
func (s *Store) AddScreenPart(ctx context.Context, tid string, p ScreenPart, before time.Duration) (added bool, err error) {
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		if err := lockCall(ctx, tx, tid, p.CallID); err != nil {
			return err
		}
		held, err := pauses(ctx, tx, tid, p.CallID)
		if err != nil {
			return err
		}
		for _, h := range held {
			if h.Overlaps(p.StartedAt, p.EndedAt, before) {
				return ErrPaused
			}
		}
		var gone bool
		if err := tx.QueryRow(ctx, "SELECT status = 'deleted' FROM rec_recordings WHERE tenant_id = $1 AND id = $2", tid, p.RecordingID).Scan(&gone); err != nil {
			return err
		}
		if gone {
			return ErrNotFound
		}
		var first bool
		if err := tx.QueryRow(ctx, "SELECT NOT EXISTS (SELECT 1 FROM rec_screen_parts WHERE tenant_id = $1 AND recording_id = $2 AND user_id = $3)",
			tid, p.RecordingID, p.UserID).Scan(&first); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `INSERT INTO rec_screen_parts (id, tenant_id, recording_id, call_id, user_id, extension, path, mime, started_at,
			ended_at, size_bytes, sha256, enc_key_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT DO NOTHING`,
			p.ID, tid, p.RecordingID, p.CallID, p.UserID, p.Extension, p.Path, p.Mime, p.StartedAt, p.EndedAt, p.SizeBytes, p.SHA256, p.KeyID)
		if err != nil {
			return err
		}
		if added = tag.RowsAffected() == 1; added && first {
			return addEvent(ctx, tx, tid, p.RecordingID, p.CallID, "screen_started", p.UserID, nil)
		}
		return nil
	})
	return added && err == nil, mapErr(err)
}

// HasScreenPart reports whether a part with this id was stored, now or before it was deleted.
func (s *Store) HasScreenPart(ctx context.Context, tid, id string) (ok bool, err error) {
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM rec_screen_parts WHERE tenant_id = $1 AND id = $2)", tid, id).Scan(&ok)
	})
	return ok, mapErr(err)
}

// ScreenPartsDeleted marks parts deleted after their files are gone, with one line in the call's history.
func (s *Store) ScreenPartsDeleted(ctx context.Context, tid string, parts []ScreenPart, reason, actor string) error {
	if len(parts) == 0 {
		return nil
	}
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		count := map[[2]string]int{}
		for _, p := range parts {
			tag, err := tx.Exec(ctx, `UPDATE rec_screen_parts SET status = 'deleted', deleted_at = now(), deleted_reason = $3
				WHERE tenant_id = $1 AND id = $2 AND status = 'ready'`, tid, p.ID, reason)
			if err != nil {
				return err
			}
			count[[2]string{p.RecordingID, p.CallID}] += int(tag.RowsAffected())
		}
		action := "screen_deleted"
		if reason == "pause" {
			action = "screen_discarded"
		}
		for k, n := range count {
			if n == 0 {
				continue
			}
			if err := addEvent(ctx, tx, tid, k[0], k[1], action, actor, map[string]any{"reason": reason, "parts": n}); err != nil {
				return err
			}
		}
		return nil
	}))
}

// ScreenPlayed notes that a person watched a call's screen recording.
func (s *Store) ScreenPlayed(ctx context.Context, tid, recordingID, callID, user string) error {
	return mapErr(s.Tx(ctx, tid, func(tx pgx.Tx) error {
		if err := addEvent(ctx, tx, tid, recordingID, callID, "screen_played", user, nil); err != nil {
			return err
		}
		return audit(ctx, tx, tid, user, "recording.screen_played", "call:"+callID)
	}))
}

// LiveCallsOf lists the calls being recorded that an extension is or was on, newest first.
func (s *Store) LiveCallsOf(ctx context.Context, tid, ext string) ([]string, error) {
	var out []string
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT call_id FROM rec_recordings
			WHERE tenant_id = $1 AND status IN ('recording', 'paused') AND started_at > now() - interval '1 day'
			  AND (agent_extension = $2 OR $2 = ANY (extensions)) ORDER BY started_at DESC LIMIT 5`, tid, ext)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, pgx.RowTo[string])
		return err
	})
	return out, mapErr(err)
}
