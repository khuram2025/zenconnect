package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
)

// ContactHours implements campaign.Store (migration 091).
func (s *Store) ContactHours(ctx context.Context, tid, phone string) ([24]campaign.HourStat, error) {
	var out [24]campaign.HourStat
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT hour_utc, dials, answers FROM dialer_contact_hours WHERE phone_e164 = $1`, phone)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var h int16
			var d, a int
			if err := rows.Scan(&h, &d, &a); err != nil {
				return err
			}
			if h >= 0 && h < 24 {
				out[h] = campaign.HourStat{Dials: d, Answers: a}
			}
		}
		return rows.Err()
	})
	return out, err
}

// RecordDialHour implements campaign.Store.
func (s *Store) RecordDialHour(ctx context.Context, tid, phone string, at time.Time, answered bool) error {
	a := 0
	if answered {
		a = 1
	}
	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO dialer_contact_hours (tenant_id, phone_e164, hour_utc, dials, answers)
		  VALUES ($1, $2, $3, 1, $4)
		  ON CONFLICT (tenant_id, phone_e164, hour_utc) DO UPDATE SET dials = dialer_contact_hours.dials + 1,
		    answers = dialer_contact_hours.answers + EXCLUDED.answers, updated_at = now()`,
			tid, phone, at.UTC().Hour(), a)
		return err
	})
}

// SaveAIResult implements campaign.Store: what the AI agent did on the call (voice.ended).
func (s *Store) SaveAIResult(ctx context.Context, tid, attemptID string, r campaign.AIResult) error {
	if len(r.Summary) > 2000 {
		r.Summary = r.Summary[:2000]
	}
	var ended *time.Time
	if !r.EndedAt.IsZero() {
		ended = &r.EndedAt
	}
	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `UPDATE dialer_attempts SET ai_outcome = $2, ai_flow_outcome = $3, ai_handoff_reason = $4,
		    ai_summary = $5, ai_disclosed = $6, ai_session_id = coalesce($7, ai_session_id), ai_agent_id = coalesce(ai_agent_id, $8),
		    ai_ended_at = coalesce($9, ai_ended_at)
		  WHERE id = $1 AND (NOT $10 OR ai_outcome IS NULL)`, attemptID, r.Outcome, nz(trunc(r.FlowOutcome, 64)), nz(trunc(r.HandoffReason, 64)), nz(r.Summary),
			r.Disclosed, nz(trunc(r.SessionID, 64)), nz(r.AgentID), ended, r.Provisional)
		if err == nil && ct.RowsAffected() == 0 && !r.Provisional {
			return ErrNotFound
		}
		return err
	})
}

func trunc(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

// ---------------------------------------------------------------- CRM write-back (P4-14)

// CRMWaitForDisposition is how long a call a person answered waits for the person's disposition before
// its result is written without one.
const CRMWaitForDisposition = 10 * time.Minute

// CRMDueTenants returns tenants with CRM writes due.
func (s *Store) CRMDueTenants(ctx context.Context, now time.Time) ([]string, error) {
	rows, err := s.Pool.Query(ctx, `SELECT t::text FROM dialer_crm_due_tenants($1) t`, now)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// CRMItem is one attempt to write, with what the CRM record needs.
type CRMItem struct {
	Attempt      campaign.Attempt
	CampaignName string
	ExternalRef  string
	CustomerName string
	CRMAttempts  int
}

// DueCRM returns up to limit attempts whose result is due for the CRM. A call a person answered waits for
// the person's disposition, at most CRMWaitForDisposition after it ended.
func (s *Store) DueCRM(ctx context.Context, tid string, now time.Time, limit int) ([]CRMItem, error) {
	var out []CRMItem
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT q.*, c.name, coalesce(r.external_ref, ''),
		    coalesce(r.fields->>'name', r.fields->>'customer_name', '')
		  FROM (SELECT `+attemptCols+`, crm_attempts AS x_tries, campaign_id::text AS x_cid, record_id::text AS x_rid
		          FROM dialer_attempts
		         WHERE crm_status = 'pending' AND crm_next_at <= $1 AND outcome IS NOT NULL
		           AND (connected_at IS NULL OR disposition IS NOT NULL OR ai_outcome = 'contained'
		                OR (ai_started_at IS NOT NULL AND agent_extension IS NULL)
		                OR ended_at <= $1 - make_interval(secs => $3))
		         ORDER BY crm_next_at LIMIT $2) q
		  JOIN dialer_campaigns c ON c.id = q.x_cid::uuid JOIN dialer_records r ON r.id = q.x_rid::uuid`,
			now, limit, CRMWaitForDisposition.Seconds())
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var it CRMItem
			var cid, rid string
			a, err := scanAttemptExtra(rows, &it.CRMAttempts, &cid, &rid, &it.CampaignName, &it.ExternalRef, &it.CustomerName)
			if err != nil {
				return err
			}
			it.Attempt = *a
			out = append(out, it)
		}
		return rows.Err()
	})
	return out, err
}

// MarkCRM records the result of one write (status written | failed | pending with the next try).
func (s *Store) MarkCRM(ctx context.Context, tid, attemptID, status, ref, runID, errText string, next *time.Time) error {
	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE dialer_attempts SET crm_status = $2, crm_ref = coalesce($3, crm_ref),
		    crm_run_id = coalesce($4, crm_run_id), crm_error = $5, crm_next_at = $6, crm_attempts = crm_attempts + 1,
		    crm_written_at = CASE WHEN $2 = 'written' THEN now() ELSE crm_written_at END
		  WHERE id = $1 AND crm_status = 'pending'`, attemptID, status, nz(trunc(ref, 200)), nz(trunc(runID, 64)),
			nz(trunc(errText, 300)), next)
		return err
	})
}

// CRMNow moves an attempt's pending CRM write to now (a disposition arrived).
func (s *Store) CRMNow(ctx context.Context, tid, attemptID string, now time.Time) error {
	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE dialer_attempts SET crm_next_at = least(crm_next_at, $2)
		  WHERE id = $1 AND crm_status = 'pending'`, attemptID, now)
		return err
	})
}
