// Package store is the dialer's PostgreSQL access (migration 012_dialer.sql).
// Every tenant query runs in a transaction that first sets app.tenant_id
// (ADR 0003 section 6), so row-level security scopes it to one tenant.
package store

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
	"github.com/khuram2025/zenconnect/services/dialer/internal/compliance"
)

// Errors.
var (
	ErrNotFound = campaign.ErrNotFound
	ErrConflict = errors.New("conflict")
)

var uuidRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// ValidUUID reports whether s is a lower-case UUID.
func ValidUUID(s string) bool { return uuidRe.MatchString(s) }

// Store wraps a connection pool.
type Store struct {
	Pool *pgxpool.Pool
	Log  *slog.Logger
}

// Open connects to PostgreSQL.
func Open(ctx context.Context, url string, log *slog.Logger) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, fmt.Errorf("database url: %w", err)
	}
	// pgx opens one connection per CPU by default: on a big server that is a large share of
	// max_connections (ci/check-limits.mjs adds up every service's pool).
	if cfg.MaxConns > 8 {
		cfg.MaxConns = 8
	}
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("database: %w", err)
	}
	return &Store{Pool: pool, Log: log}, nil
}

// Close closes the pool.
func (s *Store) Close() { s.Pool.Close() }

// Ping checks the database.
func (s *Store) Ping(ctx context.Context) error { return s.Pool.Ping(ctx) }

// Tx runs fn in a transaction scoped to tenant tid.
func (s *Store) Tx(ctx context.Context, tid string, fn func(pgx.Tx) error) error {
	if !ValidUUID(tid) {
		return ErrNotFound
	}
	return pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, tid); err != nil {
			return err
		}
		return fn(tx)
	})
}

// OutboundTrunk implements campaign.Store: pbx-control dials campaign numbers (always +E.164) through the
// tenant's default outbound trunk (migrations 014 and 027).
func (s *Store) OutboundTrunk(ctx context.Context, tid string) (*campaign.Trunk, error) {
	var t campaign.Trunk
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT id::text, coalesce(max_channels, 0), coalesce(max_outbound, 0) FROM sip_trunks
		  WHERE is_default_outbound AND enabled AND allow_outbound`).Scan(&t.ID, &t.MaxChannels, &t.MaxOutbound)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &t, nil
}

// ActiveTenants returns tenants with running or paused campaigns.
func (s *Store) ActiveTenants(ctx context.Context) ([]string, error) {
	rows, err := s.Pool.Query(ctx, `SELECT t::text FROM dialer_active_tenants() t`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

func isUnique(err error) bool {
	var pe *pgconn.PgError
	return errors.As(err, &pe) && pe.Code == "23505"
}

func notFound(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	return err
}

func jsonb(v any) []byte {
	b, _ := json.Marshal(v)
	return b
}

func nz(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func str(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// EncodeCursor makes an opaque list cursor.
func EncodeCursor(s string) string { return base64.RawURLEncoding.EncodeToString([]byte(s)) }

// DecodeCursor reads a cursor ("" for none).
func DecodeCursor(c string) (string, error) {
	if c == "" {
		return "", nil
	}
	b, err := base64.RawURLEncoding.DecodeString(c)
	if err != nil {
		return "", errors.New("bad cursor")
	}
	return string(b), nil
}

// ---------------------------------------------------------------- campaigns

// settings is the jsonb part of a campaign.
type settings struct {
	RingTimeoutSeconds int                           `json:"ring_timeout_seconds"`
	AbandonPrompt      string                        `json:"abandon_prompt,omitempty"`
	AMD                campaign.AMD                  `json:"amd"`
	AIVoice            bool                          `json:"ai_voice"`
	Pacing             campaign.PacingSettings       `json:"pacing"`
	Restrictions       compliance.Restrictions       `json:"restrictions"`
	MaxAttempts        int                           `json:"max_attempts"`
	Retry              map[string]campaign.RetryRule `json:"retry"`
	Dispositions       []campaign.Disposition        `json:"dispositions"`
	DNCLists           []string                      `json:"dnc_lists"`
	PreviewSeconds     int                           `json:"preview_seconds"`
	PreviewAutoDial    bool                          `json:"preview_auto_dial"`
	AI                 campaign.AISettings           `json:"ai"`
	BestTime           campaign.BestTimeSettings     `json:"best_time"`
	ResultsToCRM       bool                          `json:"results_to_crm"`
	StartAt            *time.Time                    `json:"start_at,omitempty"`
	Source             string                        `json:"source,omitempty"`
}

const campaignCols = `id::text, tenant_id::text, name, coalesce(description, ''), mode, status, coalesce(status_reason, ''),
  coalesce(queue_id::text, ''), coalesce(queue_number, ''), coalesce(caller_id_number, ''), coalesce(caller_id_name, ''),
  default_country, priority, settings, created_at, updated_at, coalesce(ai_agent_id, '')`

func scanCampaign(row pgx.Row) (*campaign.Campaign, error) {
	var c campaign.Campaign
	var raw []byte
	var prio int16
	if err := row.Scan(&c.ID, &c.TenantID, &c.Name, &c.Description, &c.Mode, &c.Status, &c.StatusReason, &c.QueueID,
		&c.QueueNumber, &c.CallerIDNumber, &c.CallerIDName, &c.DefaultCountry, &prio, &raw, &c.CreatedAt, &c.UpdatedAt,
		&c.AIAgentID); err != nil {
		return nil, notFound(err)
	}
	c.Priority = int(prio)
	var st settings
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil, err
	}
	c.RingTimeoutSeconds, c.AbandonPrompt, c.AMD, c.AIVoice = st.RingTimeoutSeconds, st.AbandonPrompt, st.AMD, st.AIVoice
	c.Pacing, c.Restrictions, c.MaxAttempts, c.Retry = st.Pacing, st.Restrictions, st.MaxAttempts, st.Retry
	c.Dispositions, c.DNCLists, c.PreviewSeconds, c.PreviewAutoDial = st.Dispositions, st.DNCLists, st.PreviewSeconds, st.PreviewAutoDial
	c.AI, c.BestTime, c.ResultsToCRM, c.StartAt, c.Source = st.AI, st.BestTime, st.ResultsToCRM, st.StartAt, st.Source
	c.ApplyDefaults()
	return &c, nil
}

func settingsOf(c *campaign.Campaign) []byte {
	return jsonb(settings{RingTimeoutSeconds: c.RingTimeoutSeconds, AbandonPrompt: c.AbandonPrompt, AMD: c.AMD, AIVoice: c.AIVoice,
		Pacing: c.Pacing, Restrictions: c.Restrictions, MaxAttempts: c.MaxAttempts, Retry: c.Retry,
		Dispositions: c.Dispositions, DNCLists: c.DNCLists, PreviewSeconds: c.PreviewSeconds, PreviewAutoDial: c.PreviewAutoDial,
		AI: c.AI, BestTime: c.BestTime, ResultsToCRM: c.ResultsToCRM, StartAt: c.StartAt, Source: c.Source})
}

// CreateCampaign inserts a campaign (status draft).
func (s *Store) CreateCampaign(ctx context.Context, tid string, c *campaign.Campaign) error {
	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		row := tx.QueryRow(ctx, `INSERT INTO dialer_campaigns (tenant_id, name, description, mode, status, queue_id, queue_number,
		    caller_id_number, caller_id_name, default_country, priority, settings, ai_agent_id)
		  VALUES ($1, $2, $3, $4, 'draft', $5::uuid, $6, $7, $8, $9, $10, $11, $12) RETURNING `+campaignCols,
			tid, c.Name, nz(c.Description), c.Mode, nz(c.QueueID), nz(c.QueueNumber), nz(c.CallerIDNumber), nz(c.CallerIDName),
			c.DefaultCountry, c.Priority, settingsOf(c), nz(c.AIAgentID))
		got, err := scanCampaign(row)
		if isUnique(err) {
			return fmt.Errorf("%w: a campaign with this name exists", ErrConflict)
		}
		if err != nil {
			return err
		}
		*c = *got
		return nil
	})
}

// UpdateCampaign writes every field except status.
func (s *Store) UpdateCampaign(ctx context.Context, tid string, c *campaign.Campaign) error {
	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		row := tx.QueryRow(ctx, `UPDATE dialer_campaigns SET name=$2, description=$3, mode=$4, queue_id=$5::uuid, queue_number=$6,
		    caller_id_number=$7, caller_id_name=$8, default_country=$9, priority=$10, settings=$11, ai_agent_id=$12, updated_at=now()
		  WHERE id=$1 RETURNING `+campaignCols,
			c.ID, c.Name, nz(c.Description), c.Mode, nz(c.QueueID), nz(c.QueueNumber), nz(c.CallerIDNumber), nz(c.CallerIDName),
			c.DefaultCountry, c.Priority, settingsOf(c), nz(c.AIAgentID))
		got, err := scanCampaign(row)
		if isUnique(err) {
			return fmt.Errorf("%w: name or running queue already used", ErrConflict)
		}
		if err != nil {
			return err
		}
		*c = *got
		return nil
	})
}

// GetCampaign reads one campaign.
func (s *Store) GetCampaign(ctx context.Context, tid, id string) (*campaign.Campaign, error) {
	var c *campaign.Campaign
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		c, err = scanCampaign(tx.QueryRow(ctx, `SELECT `+campaignCols+` FROM dialer_campaigns WHERE id=$1`, id))
		return err
	})
	return c, err
}

// ListCampaigns lists campaigns by name. queues limits them to campaigns that use one of those queues; nil lists all.
func (s *Store) ListCampaigns(ctx context.Context, tid string, queues []string, status string, limit int, cursor string) ([]campaign.Campaign, string, error) {
	after, err := DecodeCursor(cursor)
	if err != nil {
		return nil, "", err
	}
	var out []campaign.Campaign
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+campaignCols+` FROM dialer_campaigns
		  WHERE ($1 = '' OR status = $1) AND name > $2 AND ($4::text[] IS NULL OR queue_id::text = ANY ($4))
		  ORDER BY name LIMIT $3`, status, after, limit+1, queues)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			c, err := scanCampaign(rows)
			if err != nil {
				return err
			}
			out = append(out, *c)
		}
		return rows.Err()
	})
	next := ""
	if len(out) > limit {
		out = out[:limit]
		next = EncodeCursor(out[limit-1].Name)
	}
	return out, next, err
}

// SetCampaignStatus changes status (and reason).
func (s *Store) SetCampaignStatus(ctx context.Context, tid, id, status, reason string) error {
	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `UPDATE dialer_campaigns SET status=$2, status_reason=$3, updated_at=now() WHERE id=$1`, id, status, nz(reason))
		if isUnique(err) {
			return fmt.Errorf("%w: another running campaign uses this queue", ErrConflict)
		}
		if err == nil && ct.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	})
}

// DeleteCampaign deletes a campaign that is not running.
func (s *Store) DeleteCampaign(ctx context.Context, tid, id string) error {
	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var st string
		if err := tx.QueryRow(ctx, `SELECT status FROM dialer_campaigns WHERE id=$1 FOR UPDATE`, id).Scan(&st); err != nil {
			return notFound(err)
		}
		if st == campaign.StatusRunning {
			return fmt.Errorf("%w: stop the campaign first", ErrConflict)
		}
		_, err := tx.Exec(ctx, `DELETE FROM dialer_campaigns WHERE id=$1`, id)
		return err
	})
}

// RunningCampaigns implements campaign.Store (running and paused).
func (s *Store) RunningCampaigns(ctx context.Context, tid string) ([]campaign.Campaign, error) {
	var out []campaign.Campaign
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+campaignCols+` FROM dialer_campaigns WHERE status IN ('running', 'paused')`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			c, err := scanCampaign(rows)
			if err != nil {
				return err
			}
			out = append(out, *c)
		}
		return rows.Err()
	})
	return out, err
}

// RecordCounts returns a campaign's records by status.
func (s *Store) RecordCounts(ctx context.Context, tid, campaignID string, now time.Time) (map[string]int, error) {
	out := map[string]int{}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT CASE WHEN status = 'pending' AND next_attempt_at <= $2 THEN 'due'
		    WHEN status = 'pending' THEN 'scheduled' ELSE status END, count(*)
		  FROM dialer_records WHERE campaign_id=$1 GROUP BY 1`, campaignID, now)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var k string
			var n int
			if err := rows.Scan(&k, &n); err != nil {
				return err
			}
			out[k] = n
		}
		return rows.Err()
	})
	return out, err
}

// ---------------------------------------------------------------- lists and records

// List is an import batch.
type List struct {
	ID         string    `json:"id"`
	CampaignID string    `json:"campaign_id"`
	Name       string    `json:"name"`
	Source     string    `json:"source"`
	Added      int       `json:"added"`
	Rejected   int       `json:"rejected"`
	CreatedAt  time.Time `json:"created_at"`
}

// NewRecord is one validated row to import.
type NewRecord struct {
	Phone       string
	Timezone    string
	Consent     map[string]bool
	Fields      map[string]any
	ExternalRef string
	Priority    int
}

// ImportRecords creates a list and inserts its records, skipping numbers the
// campaign already has. It returns the list with added and duplicate counts.
func (s *Store) ImportRecords(ctx context.Context, tid, campaignID, name, source string, recs []NewRecord, rejected int, now time.Time) (*List, int, error) {
	l := &List{CampaignID: campaignID, Name: name, Source: source}
	dupes := 0
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `INSERT INTO dialer_lists (tenant_id, campaign_id, name, source) VALUES ($1, $2, $3, $4)
		  RETURNING id::text, created_at`, tid, campaignID, name, source).Scan(&l.ID, &l.CreatedAt); err != nil {
			if strings.Contains(err.Error(), "foreign key") {
				return ErrNotFound
			}
			return err
		}
		phones, tzs, consents, fields, refs := make([]string, len(recs)), make([]*string, len(recs)), make([]string, len(recs)), make([]string, len(recs)), make([]*string, len(recs))
		prios := make([]int16, len(recs))
		for i, r := range recs {
			phones[i], tzs[i], refs[i], prios[i] = r.Phone, nz(r.Timezone), nz(r.ExternalRef), int16(r.Priority)
			if r.Consent == nil {
				r.Consent = map[string]bool{}
			}
			if r.Fields == nil {
				r.Fields = map[string]any{}
			}
			consents[i], fields[i] = string(jsonb(r.Consent)), string(jsonb(r.Fields))
		}
		ct, err := tx.Exec(ctx, `INSERT INTO dialer_records (tenant_id, campaign_id, list_id, phone_e164, timezone, consent, fields,
		    external_ref, priority, next_attempt_at)
		  SELECT $1, $2, $3, p, tz, c::jsonb, f::jsonb, r, pr, $10
		  FROM unnest($4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::smallint[]) AS u(p, tz, c, f, r, pr)
		  ON CONFLICT (campaign_id, phone_e164) DO NOTHING`, tid, campaignID, l.ID, phones, tzs, consents, fields, refs, prios, now)
		if err != nil {
			return err
		}
		l.Added = int(ct.RowsAffected())
		dupes = len(recs) - l.Added
		l.Rejected = rejected + dupes
		_, err = tx.Exec(ctx, `UPDATE dialer_lists SET added=$2, rejected=$3 WHERE id=$1`, l.ID, l.Added, l.Rejected)
		return err
	})
	return l, dupes, err
}

// ListLists returns a campaign's lists, newest first.
func (s *Store) ListLists(ctx context.Context, tid, campaignID string) ([]List, error) {
	var out []List
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id::text, campaign_id::text, name, source, added, rejected, created_at
		  FROM dialer_lists WHERE campaign_id=$1 ORDER BY created_at DESC LIMIT 500`, campaignID)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (List, error) {
			var l List
			err := r.Scan(&l.ID, &l.CampaignID, &l.Name, &l.Source, &l.Added, &l.Rejected, &l.CreatedAt)
			return l, err
		})
		return err
	})
	return out, err
}

const recordCols = `id::text, campaign_id::text, coalesce(list_id::text, ''), phone_e164, coalesce(timezone, ''), consent, fields,
  coalesce(external_ref, ''), priority, status, attempts, outcome_counts, next_attempt_at, coalesce(last_outcome, ''),
  last_attempt_at, coalesce(block_reason, ''), callback_at, coalesce(callback_extension, ''), created_at`

func scanRecord(row pgx.Row) (*campaign.Record, error) {
	var r campaign.Record
	var consent, fields, counts []byte
	var prio int16
	if err := row.Scan(&r.ID, &r.CampaignID, &r.ListID, &r.Phone, &r.Timezone, &consent, &fields, &r.ExternalRef, &prio,
		&r.Status, &r.Attempts, &counts, &r.NextAttemptAt, &r.LastOutcome, &r.LastAttemptAt, &r.BlockReason, &r.CallbackAt,
		&r.CallbackExtension, &r.CreatedAt); err != nil {
		return nil, notFound(err)
	}
	r.Priority = int(prio)
	_ = json.Unmarshal(consent, &r.Consent)
	_ = json.Unmarshal(fields, &r.Fields)
	_ = json.Unmarshal(counts, &r.OutcomeCounts)
	return &r, nil
}

// ClaimRecords implements campaign.Store.
func (s *Store) ClaimRecords(ctx context.Context, tid, campaignID string, now time.Time, n int, forExt string) ([]campaign.Record, error) {
	var out []campaign.Record
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `WITH c AS (
		    SELECT id FROM dialer_records
		    WHERE campaign_id=$1 AND status='pending' AND next_attempt_at <= $2
		      AND ($4 = '' OR callback_extension IS NULL OR callback_extension = $4)
		    ORDER BY (callback_at IS NOT NULL) DESC, priority DESC, next_attempt_at, id
		    LIMIT $3 FOR UPDATE SKIP LOCKED)
		  , u AS (UPDATE dialer_records r SET status='dialing', updated_at=now() FROM c WHERE r.id = c.id RETURNING r.id)
		  SELECT `+recordCols+` FROM dialer_records WHERE id IN (SELECT id FROM u)`, campaignID, now, n, forExt)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			r, err := scanRecord(rows)
			if err != nil {
				return err
			}
			r.Status = campaign.RecDialing // the select sees the row before the update
			out = append(out, *r)
		}
		return rows.Err()
	})
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if (a.CallbackAt != nil) != (b.CallbackAt != nil) {
			return a.CallbackAt != nil
		}
		if a.Priority != b.Priority {
			return a.Priority > b.Priority
		}
		return a.NextAttemptAt.Before(b.NextAttemptAt)
	})
	return out, err
}

// SaveRecord implements campaign.Store (updates the mutable fields).
func (s *Store) SaveRecord(ctx context.Context, tid string, r *campaign.Record) error {
	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE dialer_records SET status=$2, attempts=$3, outcome_counts=$4, next_attempt_at=$5,
		    last_outcome=$6, last_attempt_at=$7, block_reason=$8, callback_at=$9, callback_extension=$10, updated_at=now()
		  WHERE id=$1`, r.ID, r.Status, r.Attempts, jsonb(orEmpty(r.OutcomeCounts)), r.NextAttemptAt, nz(r.LastOutcome),
			r.LastAttemptAt, nz(r.BlockReason), r.CallbackAt, nz(r.CallbackExtension))
		return err
	})
}

func orEmpty(m map[string]int) map[string]int {
	if m == nil {
		return map[string]int{}
	}
	return m
}

// GetRecord implements campaign.Store.
func (s *Store) GetRecord(ctx context.Context, tid, id string) (*campaign.Record, error) {
	var r *campaign.Record
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		r, err = scanRecord(tx.QueryRow(ctx, `SELECT `+recordCols+` FROM dialer_records WHERE id=$1`, id))
		return err
	})
	return r, err
}

// ListRecords lists a campaign's records by id.
func (s *Store) ListRecords(ctx context.Context, tid, campaignID, status, phone string, limit int, cursor string) ([]campaign.Record, string, error) {
	after, err := DecodeCursor(cursor)
	if err != nil {
		return nil, "", err
	}
	if after == "" {
		after = "00000000-0000-0000-0000-000000000000"
	}
	var out []campaign.Record
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+recordCols+` FROM dialer_records WHERE campaign_id=$1 AND ($2 = '' OR status=$2)
		  AND ($3 = '' OR phone_e164 = $3) AND id > $4::uuid ORDER BY id LIMIT $5`, campaignID, status, phone, after, limit+1)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			r, err := scanRecord(rows)
			if err != nil {
				return err
			}
			out = append(out, *r)
		}
		return rows.Err()
	})
	next := ""
	if len(out) > limit {
		out = out[:limit]
		next = EncodeCursor(out[limit-1].ID)
	}
	return out, next, err
}

// CancelRecord stops a record from being called (unless a dial is open).
func (s *Store) CancelRecord(ctx context.Context, tid, campaignID, id string) error {
	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var st string
		if err := tx.QueryRow(ctx, `SELECT status FROM dialer_records WHERE id=$1 AND campaign_id=$2 FOR UPDATE`, id, campaignID).Scan(&st); err != nil {
			return notFound(err)
		}
		if st == campaign.RecDialing {
			return fmt.Errorf("%w: a call is in progress", ErrConflict)
		}
		_, err := tx.Exec(ctx, `UPDATE dialer_records SET status='cancelled', updated_at=now() WHERE id=$1`, id)
		return err
	})
}

// RequeueDialing puts records stuck in 'dialing' with no open attempt back to
// pending (after a crash). Returns how many.
func (s *Store) RequeueDialing(ctx context.Context, tid, campaignID string, now time.Time) (int, error) {
	var n int64
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `UPDATE dialer_records r SET status='pending', next_attempt_at=$2, updated_at=now()
		  WHERE r.campaign_id=$1 AND r.status='dialing'
		    AND NOT EXISTS (SELECT 1 FROM dialer_attempts a WHERE a.record_id = r.id AND a.outcome IS NULL)`, campaignID, now)
		n = ct.RowsAffected()
		return err
	})
	return int(n), err
}

// ---------------------------------------------------------------- attempts

const attemptCols = `id::text, campaign_id::text, record_id::text, coalesce(list_id::text, ''), mode, coalesce(call_id, ''),
  phone_e164, attempt_no, created_at, dialed_at, answered_at, coalesce(amd_result, ''), enqueued_at, connected_at, ended_at,
  coalesce(outcome, ''), abandoned, coalesce(hangup_cause, ''), coalesce(agent_extension, ''), wait_to_connect_ms, talk_seconds,
  coalesce(disposition, ''), coalesce(disposition_note, ''), dispositioned_at, coalesce(dispositioned_by, ''), callback_at,
  coalesce(pack_id, ''), coalesce(pack_status, ''), coalesce(block_reason, ''), coalesce(preview_agent, ''), preview_until,
  coalesce(ai_agent_id, ''), coalesce(ai_session_id, ''), ai_started_at, ai_ended_at, coalesce(ai_outcome, ''),
  coalesce(ai_flow_outcome, ''), coalesce(ai_handoff_reason, ''), ai_disclosed, coalesce(ai_summary, ''),
  coalesce(best_time_group, ''), best_hour, coalesce(crm_status, ''), crm_next_at, coalesce(crm_ref, ''), crm_written_at,
  coalesce(crm_error, '')`

func scanAttempt(row pgx.Row) (*campaign.Attempt, error) { return scanAttemptExtra(row) }

// scanAttemptExtra scans attemptCols followed by extra columns.
func scanAttemptExtra(row pgx.Row, extra ...any) (*campaign.Attempt, error) {
	var a campaign.Attempt
	var talk *int32
	var best *int16
	dest := []any{&a.ID, &a.CampaignID, &a.RecordID, &a.ListID, &a.Mode, &a.CallID, &a.Phone, &a.AttemptNo, &a.CreatedAt,
		&a.DialedAt, &a.AnsweredAt, &a.AMDResult, &a.EnqueuedAt, &a.ConnectedAt, &a.EndedAt, &a.Outcome, &a.Abandoned,
		&a.HangupCause, &a.AgentExtension, &a.WaitToConnectMS, &talk, &a.Disposition, &a.DispositionNote, &a.DispositionedAt,
		&a.DispositionedBy, &a.CallbackAt, &a.PackID, &a.PackStatus, &a.BlockReason, &a.PreviewAgent, &a.PreviewUntil,
		&a.AIAgentID, &a.AISessionID, &a.AIStartedAt, &a.AIEndedAt, &a.AIOutcome, &a.AIFlowOutcome, &a.AIHandoffReason,
		&a.AIDisclosed, &a.AISummary, &a.BestTimeGroup, &best, &a.CRMStatus, &a.CRMNextAt, &a.CRMRef, &a.CRMWrittenAt,
		&a.CRMError}
	if err := row.Scan(append(dest, extra...)...); err != nil {
		return nil, notFound(err)
	}
	if best != nil {
		b := int(*best)
		a.BestHour = &b
	}
	if talk != nil {
		t := int(*talk)
		a.TalkSeconds = &t
	}
	return &a, nil
}

// SaveAttempt implements campaign.Store (insert or update).
func (s *Store) SaveAttempt(ctx context.Context, tid string, a *campaign.Attempt) error {
	amd := nz(a.AMDResult)
	if amd != nil && *amd != "human" && *amd != "machine" {
		u := "unknown"
		amd = &u
	}
	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO dialer_attempts (id, tenant_id, campaign_id, record_id, list_id, mode, call_id, phone_e164,
		    attempt_no, created_at, dialed_at, answered_at, amd_result, enqueued_at, connected_at, ended_at, outcome, abandoned,
		    hangup_cause, agent_extension, wait_to_connect_ms, talk_seconds, disposition, disposition_note, dispositioned_at,
		    dispositioned_by, callback_at, pack_id, pack_status, block_reason, preview_agent, preview_until,
		    ai_agent_id, ai_session_id, ai_started_at, ai_ended_at, best_time_group, best_hour, crm_status, crm_next_at)
		  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24,
		    $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39, $40)
		  ON CONFLICT (id) DO UPDATE SET call_id=EXCLUDED.call_id, dialed_at=EXCLUDED.dialed_at, answered_at=EXCLUDED.answered_at,
		    amd_result=EXCLUDED.amd_result, enqueued_at=EXCLUDED.enqueued_at, connected_at=EXCLUDED.connected_at,
		    ended_at=EXCLUDED.ended_at, outcome=EXCLUDED.outcome, abandoned=EXCLUDED.abandoned, hangup_cause=EXCLUDED.hangup_cause,
		    agent_extension=EXCLUDED.agent_extension, wait_to_connect_ms=EXCLUDED.wait_to_connect_ms,
		    talk_seconds=EXCLUDED.talk_seconds,
		    disposition=coalesce(dialer_attempts.disposition, EXCLUDED.disposition),
		    disposition_note=coalesce(dialer_attempts.disposition_note, EXCLUDED.disposition_note),
		    dispositioned_at=coalesce(dialer_attempts.dispositioned_at, EXCLUDED.dispositioned_at),
		    dispositioned_by=coalesce(dialer_attempts.dispositioned_by, EXCLUDED.dispositioned_by),
		    callback_at=coalesce(dialer_attempts.callback_at, EXCLUDED.callback_at),
		    block_reason=EXCLUDED.block_reason, preview_until=EXCLUDED.preview_until,
		    ai_agent_id=coalesce(EXCLUDED.ai_agent_id, dialer_attempts.ai_agent_id),
		    ai_session_id=coalesce(EXCLUDED.ai_session_id, dialer_attempts.ai_session_id),
		    ai_started_at=coalesce(EXCLUDED.ai_started_at, dialer_attempts.ai_started_at),
		    ai_ended_at=coalesce(dialer_attempts.ai_ended_at, EXCLUDED.ai_ended_at),
		    best_time_group=coalesce(dialer_attempts.best_time_group, EXCLUDED.best_time_group),
		    best_hour=coalesce(dialer_attempts.best_hour, EXCLUDED.best_hour),
		    crm_status=coalesce(dialer_attempts.crm_status, EXCLUDED.crm_status),
		    crm_next_at=CASE WHEN dialer_attempts.crm_status IS NULL THEN EXCLUDED.crm_next_at ELSE dialer_attempts.crm_next_at END`,
			a.ID, tid, a.CampaignID, a.RecordID, nz(a.ListID), a.Mode, nz(a.CallID), a.Phone, a.AttemptNo, a.CreatedAt, a.DialedAt,
			a.AnsweredAt, amd, a.EnqueuedAt, a.ConnectedAt, a.EndedAt, nz(a.Outcome), a.Abandoned, nz(a.HangupCause),
			nz(a.AgentExtension), a.WaitToConnectMS, a.TalkSeconds, nz(a.Disposition), nz(a.DispositionNote), a.DispositionedAt,
			nz(a.DispositionedBy), a.CallbackAt, nz(a.PackID), nz(a.PackStatus), nz(a.BlockReason), nz(a.PreviewAgent), a.PreviewUntil,
			nz(a.AIAgentID), nz(a.AISessionID), a.AIStartedAt, a.AIEndedAt, nz(a.BestTimeGroup), a.BestHour, nz(a.CRMStatus), a.CRMNextAt)
		return err
	})
}

// GetAttempt implements campaign.Store.
func (s *Store) GetAttempt(ctx context.Context, tid, id string) (*campaign.Attempt, error) {
	var a *campaign.Attempt
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		a, err = scanAttempt(tx.QueryRow(ctx, `SELECT `+attemptCols+` FROM dialer_attempts WHERE id=$1`, id))
		return err
	})
	return a, err
}

// OpenAttempts implements campaign.Store.
func (s *Store) OpenAttempts(ctx context.Context, tid, campaignID string) ([]campaign.Attempt, error) {
	return s.attempts(ctx, tid, `campaign_id=$1 AND outcome IS NULL`, campaignID)
}

func (s *Store) attempts(ctx context.Context, tid, where string, args ...any) ([]campaign.Attempt, error) {
	var out []campaign.Attempt
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+attemptCols+` FROM dialer_attempts WHERE `+where, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			a, err := scanAttempt(rows)
			if err != nil {
				return err
			}
			out = append(out, *a)
		}
		return rows.Err()
	})
	return out, err
}

// ListAttempts lists a campaign's attempts, newest first (optionally one record's).
func (s *Store) ListAttempts(ctx context.Context, tid, campaignID, recordID string, limit int, cursor string) ([]campaign.Attempt, string, error) {
	after, err := DecodeCursor(cursor)
	if err != nil {
		return nil, "", err
	}
	if after == "" {
		after = "ffffffff-ffff-ffff-ffff-ffffffffffff"
	}
	out, err := s.attempts(ctx, tid, `campaign_id=$1 AND ($2 = '' OR record_id::text = $2) AND id < $3::uuid ORDER BY id DESC LIMIT $4`,
		campaignID, recordID, after, limit+1)
	next := ""
	if len(out) > limit {
		out = out[:limit]
		next = EncodeCursor(out[limit-1].ID)
	}
	return out, next, err
}

// NumberHistory implements campaign.Store. Attempts that never called the number (campaign.neverPlaced) are
// left out: a full trunk must not use up a number's calls per day.
func (s *Store) NumberHistory(ctx context.Context, tid, phone string, now time.Time) (compliance.History, error) {
	var h compliance.History
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT dialed_at, abandoned, coalesce(outcome, '') = 'machine' FROM dialer_attempts
		  WHERE tenant_id=$1 AND phone_e164=$2 AND dialed_at > $3
		    AND NOT (coalesce(outcome, '') = 'skipped' AND coalesce(hangup_cause, '') <> 'timeout')`, tid, phone, now.Add(-8*24*time.Hour))
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var at time.Time
			var ab, machine bool
			if err := rows.Scan(&at, &ab, &machine); err != nil {
				return err
			}
			h.Attempts = append(h.Attempts, at)
			if ab && at.After(h.LastAbandon) {
				h.LastAbandon = at
			}
			if machine && at.After(h.LastMachine) {
				h.LastMachine = at
			}
		}
		return rows.Err()
	})
	return h, err
}

// LiveAnswers implements campaign.Store.
func (s *Store) LiveAnswers(ctx context.Context, tid, campaignID string, since time.Time) ([]campaign.LiveAnswer, error) {
	var out []campaign.LiveAnswer
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT answered_at, abandoned FROM dialer_attempts WHERE campaign_id=$1 AND answered_at > $2
		  AND outcome IN ('connected', 'abandoned', 'caller_hung_up')`, campaignID, since)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (campaign.LiveAnswer, error) {
			var l campaign.LiveAnswer
			err := r.Scan(&l.At, &l.Abandoned)
			return l, err
		})
		return err
	})
	return out, err
}

// ---------------------------------------------------------------- DNC

// IsDNC implements campaign.Store.
func (s *Store) IsDNC(ctx context.Context, tid, phone string, lists []string, now time.Time) (bool, error) {
	var hit bool
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM dialer_dnc WHERE tenant_id=$1 AND phone_e164=$2 AND list = ANY($3)
		  AND (expires_at IS NULL OR expires_at > $4))`, tid, phone, lists, now).Scan(&hit)
	})
	return hit, err
}

// DNCMatches returns which of phones (E.164) are on any of lists and not expired (build plan P4-10: do-not-call
// numbers are removed when a list is added, and counted for the launch preview).
func (s *Store) DNCMatches(ctx context.Context, tid string, phones, lists []string, now time.Time) (map[string]bool, error) {
	out := map[string]bool{}
	if len(phones) == 0 {
		return out, nil
	}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT DISTINCT phone_e164 FROM dialer_dnc WHERE tenant_id=$1 AND phone_e164 = ANY($2)
		  AND list = ANY($3) AND (expires_at IS NULL OR expires_at > $4)`, tid, phones, lists, now)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var p string
			if err := rows.Scan(&p); err != nil {
				return err
			}
			out[p] = true
		}
		return rows.Err()
	})
	return out, err
}

// AddDNC implements campaign.Store (upsert).
func (s *Store) AddDNC(ctx context.Context, tid string, e campaign.DNCEntry) error {
	_, err := s.AddDNCBatch(ctx, tid, []campaign.DNCEntry{e})
	return err
}

// AddDNCBatch upserts entries and returns how many were new.
func (s *Store) AddDNCBatch(ctx context.Context, tid string, es []campaign.DNCEntry) (int, error) {
	var n int64
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		lists, phones, sources, reasons, by := make([]string, len(es)), make([]string, len(es)), make([]string, len(es)), make([]*string, len(es)), make([]*string, len(es))
		exp := make([]*time.Time, len(es))
		for i, e := range es {
			lists[i], phones[i], sources[i], reasons[i], by[i], exp[i] = e.List, e.Phone, e.Source, nz(e.Reason), nz(e.AddedBy), e.ExpiresAt
		}
		rows, err := tx.Query(ctx, `INSERT INTO dialer_dnc (tenant_id, list, phone_e164, source, reason, added_by, expires_at)
		  SELECT $1, l, p, s, r, b, x FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::timestamptz[]) AS u(l, p, s, r, b, x)
		  ON CONFLICT (tenant_id, list, phone_e164) DO UPDATE SET expires_at = EXCLUDED.expires_at,
		    reason = coalesce(EXCLUDED.reason, dialer_dnc.reason)
		  RETURNING (xmax = 0)`, tid, lists, phones, sources, reasons, by, exp)
		if err != nil {
			return err
		}
		inserted, err := pgx.CollectRows(rows, pgx.RowTo[bool])
		for _, ins := range inserted {
			if ins {
				n++
			}
		}
		return err
	})
	return int(n), err
}

// ListDNC lists a DNC list by phone.
func (s *Store) ListDNC(ctx context.Context, tid, list, phone string, limit int, cursor string) ([]campaign.DNCEntry, string, error) {
	after, err := DecodeCursor(cursor)
	if err != nil {
		return nil, "", err
	}
	var out []campaign.DNCEntry
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT list, phone_e164, source, coalesce(reason, ''), expires_at, coalesce(added_by, ''), created_at
		  FROM dialer_dnc WHERE ($1 = '' OR list=$1) AND ($2 = '' OR phone_e164=$2) AND list || '|' || phone_e164 > $3
		  ORDER BY list || '|' || phone_e164 LIMIT $4`, list, phone, after, limit+1)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (campaign.DNCEntry, error) {
			var e campaign.DNCEntry
			err := r.Scan(&e.List, &e.Phone, &e.Source, &e.Reason, &e.ExpiresAt, &e.AddedBy, &e.CreatedAt)
			return e, err
		})
		return err
	})
	next := ""
	if len(out) > limit {
		out = out[:limit]
		next = EncodeCursor(out[limit-1].List + "|" + out[limit-1].Phone)
	}
	return out, next, err
}

// DeleteDNC removes a number from a list.
func (s *Store) DeleteDNC(ctx context.Context, tid, list, phone string) error {
	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `DELETE FROM dialer_dnc WHERE list=$1 AND phone_e164=$2`, list, phone)
		if err == nil && ct.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	})
}

// ---------------------------------------------------------------- packs

// TenantPack is a tenant's pack row.
type TenantPack struct {
	compliance.Pack
	BasedOn   string    `json:"based_on,omitempty"`
	UpdatedAt time.Time `json:"updated_at"`
}

func scanPack(row pgx.Row) (*TenantPack, error) {
	var p TenantPack
	var raw []byte
	var id, country, name, status, basedOn, by string
	var reviewedAt *time.Time
	if err := row.Scan(&id, &country, &name, &status, &raw, &basedOn, &by, &reviewedAt, &p.UpdatedAt); err != nil {
		return nil, notFound(err)
	}
	if err := json.Unmarshal(raw, &p.Pack); err != nil {
		return nil, err
	}
	p.ID, p.Country, p.Name, p.Status, p.BasedOn, p.ReviewedBy, p.ReviewedAt = id, country, name, status, basedOn, by, reviewedAt
	return &p, nil
}

const packCols = `id::text, country, name, status, rules, coalesce(based_on, ''), coalesce(reviewed_by, ''), reviewed_at, updated_at`

// ListPacks returns the tenant's own packs.
func (s *Store) ListPacks(ctx context.Context, tid string) ([]TenantPack, error) {
	var out []TenantPack
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+packCols+` FROM dialer_country_packs ORDER BY country`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			p, err := scanPack(rows)
			if err != nil {
				return err
			}
			out = append(out, *p)
		}
		return rows.Err()
	})
	return out, err
}

// PutPack creates or replaces the tenant's pack for a country.
func (s *Store) PutPack(ctx context.Context, tid string, p *compliance.Pack, basedOn string) (*TenantPack, error) {
	var out *TenantPack
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var err error
		out, err = scanPack(tx.QueryRow(ctx, `INSERT INTO dialer_country_packs (tenant_id, country, name, status, rules, based_on,
		    reviewed_by, reviewed_at)
		  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		  ON CONFLICT (tenant_id, country) DO UPDATE SET name=EXCLUDED.name, status=EXCLUDED.status, rules=EXCLUDED.rules,
		    based_on=EXCLUDED.based_on, reviewed_by=EXCLUDED.reviewed_by, reviewed_at=EXCLUDED.reviewed_at, updated_at=now()
		  RETURNING `+packCols, tid, p.Country, p.Name, p.Status, jsonb(p), nz(basedOn), nz(p.ReviewedBy), p.ReviewedAt))
		return err
	})
	return out, err
}

// DeletePack removes the tenant's pack for a country.
func (s *Store) DeletePack(ctx context.Context, tid, country string) error {
	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `DELETE FROM dialer_country_packs WHERE country=$1`, country)
		if err == nil && ct.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	})
}

// PackFor implements campaign.Store.
func (s *Store) PackFor(ctx context.Context, tid, country, fallback string) (compliance.Pack, error) {
	if country == "" {
		country = fallback
	}
	var own map[string]*TenantPack
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+packCols+` FROM dialer_country_packs WHERE country = ANY($1)`, []string{country, "*"})
		if err != nil {
			return err
		}
		defer rows.Close()
		own = map[string]*TenantPack{}
		for rows.Next() {
			p, err := scanPack(rows)
			if err != nil {
				return err
			}
			own[p.Country] = p
		}
		return rows.Err()
	})
	if err != nil {
		return compliance.Pack{}, err
	}
	for _, k := range []string{country, "*"} {
		if k == "" {
			continue
		}
		if p, ok := own[k]; ok {
			return p.Pack, nil
		}
		if p, ok := compliance.Builtin(k); ok {
			return p, nil
		}
	}
	p, _ := compliance.Builtin("*")
	return p, nil
}
