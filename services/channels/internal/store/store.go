// Package store keeps conversations, messages, customers and accounts in
// PostgreSQL under row-level security (ADR 0003 section 6): every tenant
// query runs in a transaction that starts with set_config('app.tenant_id').
// Cross-tenant lookups (public entry points, background workers) go through
// the SECURITY DEFINER functions of migration 009, which return ids only.
package store

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

// ErrNotFound means the row does not exist in this tenant.
var ErrNotFound = errors.New("not found")

// ErrConflict means a unique constraint was violated.
var ErrConflict = errors.New("conflict")

// Store is the PostgreSQL store.
type Store struct {
	Pool *pgxpool.Pool
}

// Open connects to PostgreSQL.
func Open(ctx context.Context, url string) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	cfg.MaxConns = 16
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return &Store{Pool: pool}, nil
}

// Close closes the pool.
func (s *Store) Close() { s.Pool.Close() }

// Ping checks the database.
func (s *Store) Ping(ctx context.Context) error { return s.Pool.Ping(ctx) }

// Tx is a tenant transaction.
type Tx struct {
	tx       pgx.Tx
	TenantID string
}

// InTenant runs fn in a transaction scoped to tenantID.
func (s *Store) InTenant(ctx context.Context, tenantID string, fn func(*Tx) error) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.WithoutCancel(ctx)) //nolint:errcheck
	if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, tenantID); err != nil {
		return err
	}
	if err := fn(&Tx{tx: tx, TenantID: tenantID}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// TenantRef is a (tenant, id) pair from a definer function.
type TenantRef struct {
	TenantID string
	ID       string
}

func (s *Store) refs(ctx context.Context, sql string, args ...any) ([]TenantRef, error) {
	rows, err := s.Pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (TenantRef, error) {
		var t TenantRef
		err := r.Scan(&t.TenantID, &t.ID)
		return t, err
	})
}

// AccountByPublicKey resolves a public entry point to its tenant and account.
func (s *Store) AccountByPublicKey(ctx context.Context, kind, key string) (TenantRef, error) {
	refs, err := s.refs(ctx, `SELECT tenant_id::text, id::text FROM chn_account_by_public_key($1, $2)`, kind, key)
	if err != nil {
		return TenantRef{}, err
	}
	if len(refs) == 0 {
		return TenantRef{}, ErrNotFound
	}
	return refs[0], nil
}

// ActiveAccounts lists enabled accounts of a kind across tenants.
func (s *Store) ActiveAccounts(ctx context.Context, kind string) ([]TenantRef, error) {
	return s.refs(ctx, `SELECT tenant_id::text, id::text FROM chn_active_accounts($1)`, kind)
}

// DueOutbox lists outbound messages due for delivery.
func (s *Store) DueOutbox(ctx context.Context, limit int) ([]TenantRef, error) {
	return s.refs(ctx, `SELECT tenant_id::text, id::text FROM chn_due_outbox($1)`, limit)
}

// DueConversations lists expired offers, chat/WhatsApp conversations idle since
// idleBefore, and backlog conversations untouched since retryBefore.
func (s *Store) DueConversations(ctx context.Context, idleBefore, retryBefore time.Time, limit int) ([]TenantRef, error) {
	return s.refs(ctx, `SELECT tenant_id::text, id::text FROM chn_due_conversations($1, $2, $3)`, idleBefore, retryBefore, limit)
}

func mapErr(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		switch pe.Code {
		case "23505", "23503": // unique, or still referenced
			return ErrConflict
		case "22P02": // invalid uuid text
			return ErrNotFound
		}
	}
	return err
}

func ns(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func strOr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

const accountCols = `id::text, kind, name, public_key, enabled, config, secret_key_id, secret_ciphertext,
  secret_fields, status, status_detail, last_checked_at, poll_state, created_at, updated_at`

func scanAccount(r pgx.Row, tid string) (model.Account, error) {
	var a model.Account
	var keyID, detail *string
	var cfg, poll []byte
	err := r.Scan(&a.ID, &a.Kind, &a.Name, &a.PublicKey, &a.Enabled, &cfg, &keyID, &a.SecretCT,
		&a.SecretFields, &a.Status, &detail, &a.LastCheckedAt, &poll, &a.CreatedAt, &a.UpdatedAt)
	if err != nil {
		return a, mapErr(err)
	}
	a.TenantID, a.Config, a.SecretKeyID, a.StatusDetail = tid, cfg, strOr(keyID), strOr(detail)
	a.PollState = map[string]any{}
	_ = json.Unmarshal(poll, &a.PollState)
	if a.SecretFields == nil {
		a.SecretFields = []string{}
	}
	return a, nil
}

// Account loads one account.
func (t *Tx) Account(ctx context.Context, id string) (model.Account, error) {
	return scanAccount(t.tx.QueryRow(ctx, `SELECT `+accountCols+` FROM chn_accounts WHERE id = $1`, id), t.TenantID)
}

// Accounts lists the tenant's accounts, optionally of one kind.
func (t *Tx) Accounts(ctx context.Context, kind string) ([]model.Account, error) {
	rows, err := t.tx.Query(ctx, `SELECT `+accountCols+` FROM chn_accounts
	  WHERE ($1 = '' OR kind = $1) ORDER BY kind, name`, kind)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.Account{}
	for rows.Next() {
		a, err := scanAccount(rows, t.TenantID)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// InsertAccount creates an account; a.ID and a.PublicKey must be set.
func (t *Tx) InsertAccount(ctx context.Context, a model.Account) error {
	_, err := t.tx.Exec(ctx, `INSERT INTO chn_accounts (id, tenant_id, kind, name, public_key, enabled, config,
	  secret_key_id, secret_ciphertext, secret_fields) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
		a.ID, t.TenantID, a.Kind, a.Name, a.PublicKey, a.Enabled, []byte(a.Config), ns(a.SecretKeyID), a.SecretCT, nonNil(a.SecretFields))
	return mapErr(err)
}

// UpdateAccount saves name, enabled, config and secrets.
func (t *Tx) UpdateAccount(ctx context.Context, a model.Account) error {
	ct, err := t.tx.Exec(ctx, `UPDATE chn_accounts SET name = $2, enabled = $3, config = $4, secret_key_id = $5,
	  secret_ciphertext = $6, secret_fields = $7, updated_at = now() WHERE id = $1`,
		a.ID, a.Name, a.Enabled, []byte(a.Config), ns(a.SecretKeyID), a.SecretCT, nonNil(a.SecretFields))
	if err != nil {
		return mapErr(err)
	}
	if ct.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// DeleteAccount removes an account and its conversations.
func (t *Tx) DeleteAccount(ctx context.Context, id string) error {
	ct, err := t.tx.Exec(ctx, `DELETE FROM chn_accounts WHERE id = $1`, id)
	if err != nil {
		return mapErr(err)
	}
	if ct.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// SetAccountStatus records a health check.
func (t *Tx) SetAccountStatus(ctx context.Context, id, status, detail string) (changed bool, err error) {
	var prev string
	err = t.tx.QueryRow(ctx, `WITH old AS (SELECT status FROM chn_accounts WHERE id = $1)
	  UPDATE chn_accounts SET status = $2, status_detail = $3, last_checked_at = now() WHERE id = $1
	  RETURNING (SELECT status FROM old)`, id, status, ns(detail)).Scan(&prev)
	return prev != status, mapErr(err)
}

// SavePollState stores a mailbox poller's progress (UIDVALIDITY, last UID).
func (t *Tx) SavePollState(ctx context.Context, id string, state map[string]any) error {
	b, _ := json.Marshal(state)
	_, err := t.tx.Exec(ctx, `UPDATE chn_accounts SET poll_state = $2 WHERE id = $1`, id, b)
	return mapErr(err)
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------

// CustomerByIdentity returns the customer holding an identity (following merges).
func (t *Tx) CustomerByIdentity(ctx context.Context, id model.Identity) (string, error) {
	var cid string
	err := t.tx.QueryRow(ctx, `SELECT customer_id::text FROM chn_customer_identities WHERE kind = $1 AND value = $2`,
		id.Kind, id.Value).Scan(&cid)
	return cid, mapErr(err)
}

// HasCallsFrom says whether the call history holds an incoming call from one of these numbers. A call is
// written there when it ends, so the call that is ringing now does not count.
func (t *Tx) HasCallsFrom(ctx context.Context, numbers []string) (bool, error) {
	var ok bool
	err := t.tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM cdrs WHERE caller_id_number = ANY ($1::text[]))`, numbers).Scan(&ok)
	return ok, mapErr(err)
}

// FindOrCreateCustomer returns the customer for an identity, creating one if needed.
// A name is filled in when the customer has none yet.
func (t *Tx) FindOrCreateCustomer(ctx context.Context, newID string, id model.Identity, name, lang string) (string, bool, error) {
	cid, err := t.CustomerByIdentity(ctx, id)
	if err == nil {
		if name != "" {
			_, _ = t.tx.Exec(ctx, `UPDATE chn_customers SET display_name = $2, updated_at = now()
			  WHERE id = $1 AND (display_name IS NULL OR display_name = '')`, cid, trunc(name, 200))
		}
		return cid, false, nil
	}
	if !errors.Is(err, ErrNotFound) {
		return "", false, err
	}
	if _, err := t.tx.Exec(ctx, `INSERT INTO chn_customers (id, tenant_id, display_name, language) VALUES ($1, $2, $3, $4)`,
		newID, t.TenantID, ns(trunc(name, 200)), ns(lang)); err != nil {
		return "", false, mapErr(err)
	}
	// ON CONFLICT: a concurrent insert of the same identity wins; use its customer.
	var got string
	err = t.tx.QueryRow(ctx, `INSERT INTO chn_customer_identities (tenant_id, customer_id, kind, value)
	  VALUES ($1, $2, $3, $4) ON CONFLICT (tenant_id, kind, value) DO UPDATE SET kind = EXCLUDED.kind
	  RETURNING customer_id::text`, t.TenantID, newID, id.Kind, id.Value).Scan(&got)
	if err != nil {
		return "", false, mapErr(err)
	}
	if got != newID {
		_, _ = t.tx.Exec(ctx, `DELETE FROM chn_customers WHERE id = $1`, newID)
		return got, false, nil
	}
	return newID, true, nil
}

// AddIdentity attaches an identity to a customer. It fails with ErrConflict
// if another customer holds it.
func (t *Tx) AddIdentity(ctx context.Context, customerID string, id model.Identity) error {
	// A visitor may provide an unverified address already held by someone
	// else. Receive ignores that conflict, so keep its transaction usable
	// without transferring the identity or merging the two customers.
	tag, err := t.tx.Exec(ctx, `INSERT INTO chn_customer_identities (tenant_id, customer_id, kind, value)
	  VALUES ($1, $2, $3, $4) ON CONFLICT (tenant_id, kind, value) DO NOTHING`, t.TenantID, customerID, id.Kind, id.Value)
	if err != nil {
		return mapErr(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrConflict
	}
	return nil
}

// Customer loads a customer with identities.
func (t *Tx) Customer(ctx context.Context, id string) (model.Customer, error) {
	var c model.Customer
	var name, lang, merged *string
	err := t.tx.QueryRow(ctx, `SELECT id::text, display_name, language, merged_into::text, messages_opted_out_at, created_at, updated_at
	  FROM chn_customers WHERE id = $1`, id).Scan(&c.ID, &name, &lang, &merged, &c.MessagesOptedOutAt, &c.CreatedAt, &c.UpdatedAt)
	if err != nil {
		return c, mapErr(err)
	}
	c.DisplayName, c.Language, c.MergedInto = strOr(name), strOr(lang), strOr(merged)
	c.Identities, err = t.identities(ctx, id)
	return c, err
}

func (t *Tx) identities(ctx context.Context, customerID string) ([]model.Identity, error) {
	rows, err := t.tx.Query(ctx, `SELECT kind, value FROM chn_customer_identities WHERE customer_id = $1
	  ORDER BY kind, value`, customerID)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (model.Identity, error) {
		var i model.Identity
		return i, r.Scan(&i.Kind, &i.Value)
	})
	if out == nil {
		out = []model.Identity{}
	}
	return out, err
}

// UpdateCustomer changes name and language.
func (t *Tx) UpdateCustomer(ctx context.Context, c model.Customer) error {
	ct, err := t.tx.Exec(ctx, `UPDATE chn_customers SET display_name = $2, language = $3, updated_at = now()
	  WHERE id = $1 AND merged_into IS NULL`, c.ID, ns(c.DisplayName), ns(c.Language))
	if err != nil {
		return mapErr(err)
	}
	if ct.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// SearchCustomers finds customers by name or identity (prefix/substring).
func (t *Tx) SearchCustomers(ctx context.Context, q string, limit int, cursor string) ([]model.Customer, string, error) {
	after := time.Now().Add(24 * time.Hour)
	afterID := ""
	if cursor != "" {
		if ts, id, ok := decodeCursor(cursor); ok {
			after, afterID = ts, id
		}
	}
	like := "%" + escapeLike(strings.ToLower(q)) + "%"
	rows, err := t.tx.Query(ctx, `SELECT c.id::text, c.display_name, c.language, c.created_at, c.updated_at
	  FROM chn_customers c
	  WHERE c.merged_into IS NULL
	    AND ($1 = '%%' OR lower(coalesce(c.display_name, '')) LIKE $1 OR EXISTS (
	      SELECT 1 FROM chn_customer_identities i WHERE i.customer_id = c.id AND lower(i.value) LIKE $1))
	    AND (c.created_at, c.id::text) < ($2, $3)
	  ORDER BY c.created_at DESC, c.id::text DESC LIMIT $4`, like, after, ifEmpty(afterID, "\uffff"), limit+1)
	if err != nil {
		return nil, "", err
	}
	var out []model.Customer
	for rows.Next() {
		var c model.Customer
		var name, lang *string
		if err := rows.Scan(&c.ID, &name, &lang, &c.CreatedAt, &c.UpdatedAt); err != nil {
			rows.Close()
			return nil, "", err
		}
		c.DisplayName, c.Language = strOr(name), strOr(lang)
		out = append(out, c)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	next := ""
	if len(out) > limit {
		out = out[:limit]
		last := out[len(out)-1]
		next = encodeCursor(last.CreatedAt, last.ID)
	}
	for i := range out {
		if out[i].Identities, err = t.identities(ctx, out[i].ID); err != nil {
			return nil, "", err
		}
	}
	if out == nil {
		out = []model.Customer{}
	}
	return out, next, nil
}

// TimelineItem is one entry of a customer's history.
type TimelineItem struct {
	Kind           string     `json:"kind"` // conversation | call
	At             time.Time  `json:"at"`
	ConversationID string     `json:"conversation_id,omitempty"`
	Channel        string     `json:"channel"`
	Status         string     `json:"status,omitempty"`
	Subject        string     `json:"subject,omitempty"`
	Preview        string     `json:"preview,omitempty"`
	ClosedAt       *time.Time `json:"closed_at,omitempty"`
	Disposition    string     `json:"disposition,omitempty"`
	CallID         string     `json:"call_id,omitempty"`
	Direction      string     `json:"direction,omitempty"`
	Number         string     `json:"number,omitempty"`
	DurationSec    *int       `json:"duration_sec,omitempty"`
	Answered       *bool      `json:"answered,omitempty"`
	AIAgent        string     `json:"ai_agent,omitempty"` // the AI agent that took part in the call
}

// Timeline merges the customer's conversations with calls (cdrs) on their phone numbers (with the AI agent
// that took part, from reporting's AI sessions),
// newest first. Phone identities are E.164; cdrs may hold numbers with or without
// "+", so both forms are matched.
func (t *Tx) Timeline(ctx context.Context, customerID string, before time.Time, limit int) ([]TimelineItem, error) {
	// The calls are read per number spelling through the cdrs caller / destination indexes (an OR join made the
	// planner walk the company's whole call history by time), and the AI agent through the call index of
	// rpt_ai_sessions. The call id is turned into text before that lookup: under row level security a
	// comparison holding the (not leakproof) uuid::text cast cannot drive an index scan.
	rows, err := t.tx.Query(ctx, `
	  WITH nums AS (
	    SELECT DISTINCT ON (n.v) n.v, i.value AS orig
	      FROM chn_customer_identities i
	     CROSS JOIN LATERAL unnest(ARRAY[i.value, ltrim(i.value, '+'), '+' || ltrim(i.value, '+')]) AS n(v)
	     WHERE i.customer_id = $1 AND i.kind = 'phone'
	     ORDER BY n.v, i.value),
	  calls AS (
	    SELECT d.call_uuid::text AS call_id, d.start_stamp, d.end_stamp, d.billsec, d.answer_stamp, 'in' AS dir, n.orig
	      FROM nums n CROSS JOIN LATERAL (
	        SELECT * FROM cdrs d WHERE d.caller_id_number = n.v AND d.start_stamp < $2
	         ORDER BY d.start_stamp DESC LIMIT $3) d
	    UNION ALL
	    SELECT d.call_uuid::text, d.start_stamp, d.end_stamp, d.billsec, d.answer_stamp, 'out', n.orig
	      FROM nums n CROSS JOIN LATERAL (
	        SELECT * FROM cdrs d WHERE d.destination_number = n.v AND d.start_stamp < $2
	           AND NOT coalesce(d.caller_id_number = ANY (SELECT v FROM nums), false)
	         ORDER BY d.start_stamp DESC LIMIT $3) d)
	  SELECT 'conversation', c.created_at, c.id::text, c.channel, c.status, coalesce(c.subject, ''),
	         coalesce((SELECT left(m.text, 140) FROM chn_messages m WHERE m.conversation_id = c.id
	                    ORDER BY m.created_at DESC, m.id DESC LIMIT 1), ''),
	         c.closed_at, coalesce(c.disposition, ''), '', '', '', NULL::int, NULL::boolean, ''
	    FROM chn_conversations c
	   WHERE c.customer_id = $1 AND c.created_at < $2
	  UNION ALL
	  SELECT 'call', k.start_stamp, '', 'voice', '', '', '', k.end_stamp, '', k.call_id, k.dir, k.orig,
	         k.billsec, k.answer_stamp IS NOT NULL,
	         coalesce((SELECT (array_agg(a.agent_name ORDER BY a.started_at))[1] FROM rpt_ai_sessions a
	                    WHERE a.call_id = k.call_id AND a.call_id IS NOT NULL), '')
	    FROM calls k
	  ORDER BY 2 DESC LIMIT $3`, customerID, before, limit)
	if err != nil {
		return nil, err
	}
	out := []TimelineItem{}
	for rows.Next() {
		var it TimelineItem
		if err := rows.Scan(&it.Kind, &it.At, &it.ConversationID, &it.Channel, &it.Status, &it.Subject, &it.Preview,
			&it.ClosedAt, &it.Disposition, &it.CallID, &it.Direction, &it.Number, &it.DurationSec, &it.Answered, &it.AIAgent); err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, it)
	}
	rows.Close()
	return out, rows.Err()
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

const convCols = `id::text, account_id::text, channel, customer_id::text, status, subject, language, priority,
  required_skills, queue_name, queue_id::text, contact_id::text, offer_attempt, offer_agent_id::text,
  offer_user_id::text, offer_expires_at, agent_id::text, user_id::text, last_agent_id::text, external_thread,
  last_customer_message_at, last_message_at, first_response_at, assigned_at, closed_at, close_reason,
  disposition, note, bot_turns, created_at, updated_at, offer_candidates, link_id::text, resolved_by`

func scanConv(r pgx.Row, tid string) (model.Conversation, error) {
	return scanConvExtra(r, tid, nil)
}

// scanConvExtra scans convCols and then the extra columns of a wider select into extra.
func scanConvExtra(r pgx.Row, tid string, extra []any) (model.Conversation, error) {
	var c model.Conversation
	var subject, lang, qn, qid, cid, oa, ou, aid, uid, la, ext, cr, disp, note, link, rb *string
	var prio *int16
	var cands []byte
	dest := []any{&c.ID, &c.AccountID, &c.Channel, &c.CustomerID, &c.Status, &subject, &lang, &prio,
		&c.RequiredSkills, &qn, &qid, &cid, &c.OfferAttempt, &oa, &ou, &c.OfferExpiresAt, &aid, &uid, &la, &ext,
		&c.LastCustomerMessageAt, &c.LastMessageAt, &c.FirstResponseAt, &c.AssignedAt, &c.ClosedAt, &cr,
		&disp, &note, &c.BotTurns, &c.CreatedAt, &c.UpdatedAt, &cands, &link, &rb}
	err := r.Scan(append(dest, extra...)...)
	if err != nil {
		return c, mapErr(err)
	}
	c.TenantID = tid
	c.LinkID = strOr(link)
	c.ResolvedBy = strOr(rb)
	if len(cands) > 2 {
		if err := json.Unmarshal(cands, &c.OfferCandidates); err != nil {
			return c, err
		}
	}
	c.Subject, c.Language, c.QueueName, c.QueueID, c.ContactID = strOr(subject), strOr(lang), strOr(qn), strOr(qid), strOr(cid)
	c.OfferAgentID, c.OfferUserID, c.AgentID, c.UserID, c.LastAgentID = strOr(oa), strOr(ou), strOr(aid), strOr(uid), strOr(la)
	c.ExternalThread, c.CloseReason, c.Disposition, c.Note = strOr(ext), strOr(cr), strOr(disp), strOr(note)
	if prio != nil {
		p := int(*prio)
		c.Priority = &p
	}
	if c.RequiredSkills == nil {
		c.RequiredSkills = []string{}
	}
	return c, nil
}

// Conversation loads a conversation.
func (t *Tx) Conversation(ctx context.Context, id string) (model.Conversation, error) {
	return scanConv(t.tx.QueryRow(ctx, `SELECT `+convCols+` FROM chn_conversations WHERE id = $1`, id), t.TenantID)
}

// LockConversation loads a conversation and locks it until the transaction ends.
func (t *Tx) LockConversation(ctx context.Context, id string) (model.Conversation, error) {
	return scanConv(t.tx.QueryRow(ctx, `SELECT `+convCols+` FROM chn_conversations WHERE id = $1 FOR UPDATE`, id), t.TenantID)
}

// LatestConversation returns the newest conversation of a customer on an account
// (optionally only with the given external thread), locked.
func (t *Tx) LatestConversation(ctx context.Context, accountID, customerID, thread string) (model.Conversation, error) {
	return scanConv(t.tx.QueryRow(ctx, `SELECT `+convCols+` FROM chn_conversations
	  WHERE account_id = $1 AND ($2 = '' OR customer_id::text = $2) AND ($3 = '' OR external_thread = $3)
	  ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, accountID, customerID, thread), t.TenantID)
}

// ConversationByMessageExternalID finds the conversation holding a message with this
// provider id (email Message-ID threading), locked.
func (t *Tx) ConversationByMessageExternalID(ctx context.Context, accountID string, ids []string) (model.Conversation, error) {
	if len(ids) == 0 {
		return model.Conversation{}, ErrNotFound
	}
	var cid string
	err := t.tx.QueryRow(ctx, `SELECT conversation_id::text FROM chn_messages
	  WHERE account_id = $1 AND external_id = ANY($2) ORDER BY created_at DESC LIMIT 1`, accountID, ids).Scan(&cid)
	if err != nil {
		return model.Conversation{}, mapErr(err)
	}
	return t.LockConversation(ctx, cid)
}

// ConversationByShortID finds a conversation whose id starts with the given hex prefix
// (the [#ZC-xxxxxxxx] subject tag), locked.
func (t *Tx) ConversationByShortID(ctx context.Context, accountID, short string) (model.Conversation, error) {
	return scanConv(t.tx.QueryRow(ctx, `SELECT `+convCols+` FROM chn_conversations
	  WHERE account_id = $1 AND left(replace(id::text, '-', ''), 8) = $2 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
		accountID, strings.ToLower(short)), t.TenantID)
}

func pint(p *int) any {
	if p == nil {
		return nil
	}
	return *p
}

// InsertConversation creates a conversation (c.ID set by the caller).
func (t *Tx) InsertConversation(ctx context.Context, c model.Conversation) error {
	_, err := t.tx.Exec(ctx, `INSERT INTO chn_conversations (id, tenant_id, account_id, channel, customer_id, status,
	  subject, language, priority, required_skills, queue_name, external_thread, last_agent_id, link_id, created_at, updated_at)
	  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now(), now())`,
		c.ID, t.TenantID, c.AccountID, c.Channel, c.CustomerID, c.Status, ns(trunc(c.Subject, 500)), ns(c.Language),
		pint(c.Priority), nonNil(c.RequiredSkills), ns(c.QueueName), ns(trunc(c.ExternalThread, 998)), ns(c.LastAgentID),
		ns(c.LinkID))
	return mapErr(err)
}

// SetConversationLanguage records the language the customer now writes in (P5-07), so a handover to a
// person routes with the right language skill.
func (t *Tx) SetConversationLanguage(ctx context.Context, id, lang string) error {
	_, err := t.tx.Exec(ctx, `UPDATE chn_conversations SET language = $2, updated_at = now() WHERE id = $1 AND language IS DISTINCT FROM $2`, id, lang)
	return mapErr(err)
}

// SaveConversation writes every mutable field of c.
func (t *Tx) SaveConversation(ctx context.Context, c model.Conversation) error {
	ct, err := t.tx.Exec(ctx, `UPDATE chn_conversations SET status = $2, subject = $3, language = $4, priority = $5,
	  required_skills = $6, queue_name = $7, queue_id = $8, contact_id = $9, offer_attempt = $10, offer_agent_id = $11,
	  offer_user_id = $12, offer_expires_at = $13, agent_id = $14, user_id = $15, last_agent_id = $16,
	  last_customer_message_at = $17, last_message_at = $18, first_response_at = $19, assigned_at = $20,
	  closed_at = $21, close_reason = $22, disposition = $23, note = $24, bot_turns = $25, customer_id = $26,
	  external_thread = $27, offer_candidates = $28, link_id = $29, resolved_by = $30, updated_at = now()
	  WHERE id = $1`,
		c.ID, c.Status, ns(trunc(c.Subject, 500)), ns(c.Language), pint(c.Priority), nonNil(c.RequiredSkills), ns(c.QueueName),
		ns(c.QueueID), ns(c.ContactID), c.OfferAttempt, ns(c.OfferAgentID), ns(c.OfferUserID), c.OfferExpiresAt,
		ns(c.AgentID), ns(c.UserID), ns(c.LastAgentID), c.LastCustomerMessageAt, c.LastMessageAt, c.FirstResponseAt,
		c.AssignedAt, c.ClosedAt, ns(c.CloseReason), ns(c.Disposition), ns(c.Note), c.BotTurns, c.CustomerID,
		ns(trunc(c.ExternalThread, 998)), candidatesJSON(c.OfferCandidates), ns(c.LinkID), ns(c.ResolvedBy))
	if err != nil {
		return mapErr(err)
	}
	if ct.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

func candidatesJSON(c []model.OfferCandidate) []byte {
	if len(c) == 0 {
		return []byte("[]")
	}
	b, _ := json.Marshal(c)
	return b
}

// ConversationFilter selects conversations to list.
// Scope limits a list to conversations through these queues or handled (or offered) by these web users: a
// supervisor limited to their own queues (migration 115, ADR 0035 s16). The zero value limits nothing.
type Scope struct {
	On     bool
	Queues []string
	Users  []string
}

// scopeSQL is the condition for a scope whose on, queues and users are the parameters p1, p2 and p3.
func scopeSQL(alias, p1, p2, p3 string) string {
	return "(NOT " + p1 + "::bool OR " + alias + "queue_id::text = ANY(" + p2 + "::text[]) OR " + alias + "user_id::text = ANY(" + p3 + "::text[]) OR " +
		alias + "offer_user_id::text = ANY(" + p3 + "::text[]))"
}

func (s Scope) args() []any { return []any{s.On, nonNil(s.Queues), nonNil(s.Users)} }

type ConversationFilter struct {
	Scope      Scope
	Status     []string // empty = all
	Channel    string
	UserID     string // assigned to (or offered to) this web user
	CustomerID string
	QueueName  string
	Limit      int
	Cursor     string
}

// Conversations lists conversations, most recent activity first.
func (t *Tx) Conversations(ctx context.Context, f ConversationFilter) ([]model.Conversation, string, error) {
	after, afterID := time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC), ""
	if f.Cursor != "" {
		if ts, id, ok := decodeCursor(f.Cursor); ok {
			after, afterID = ts, id
		}
	}
	rows, err := t.tx.Query(ctx, `SELECT `+convCols+` FROM chn_conversations
	  WHERE (cardinality($1::text[]) = 0 OR status = ANY($1))
	    AND ($2 = '' OR channel = $2)
	    AND ($3 = '' OR user_id::text = $3 OR (status = 'offered' AND (offer_user_id::text = $3
	         OR offer_candidates @> jsonb_build_array(jsonb_build_object('user_id', $3::text)))))
	    AND ($4 = '' OR customer_id::text = $4)
	    AND ($5 = '' OR queue_name = $5)
	    AND (coalesce(last_message_at, created_at), id::text) < ($6, $7)
	    AND `+scopeSQL("", "$9", "$10", "$11")+`
	  ORDER BY coalesce(last_message_at, created_at) DESC, id::text DESC LIMIT $8`,
		append([]any{nonNil(f.Status), f.Channel, f.UserID, f.CustomerID, f.QueueName, after, ifEmpty(afterID, "\uffff"), f.Limit + 1}, f.Scope.args()...)...)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	out := []model.Conversation{}
	for rows.Next() {
		c, err := scanConv(rows, t.TenantID)
		if err != nil {
			return nil, "", err
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	next := ""
	if len(out) > f.Limit {
		out = out[:f.Limit]
		last := out[len(out)-1]
		at := last.CreatedAt
		if last.LastMessageAt != nil {
			at = *last.LastMessageAt
		}
		next = encodeCursor(at, last.ID)
	}
	return out, next, nil
}

func ifEmpty(s, d string) string {
	if s == "" {
		return d
	}
	return s
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

const msgCols = `id::text, conversation_id::text, account_id::text, direction, author, agent_user_id::text,
  agent_id::text, text, html, content, external_id, status, error, attempts, next_attempt_at, created_at, sent_at`

func scanMsg(r pgx.Row, tid string) (model.Message, error) {
	var m model.Message
	var uid, aid, html, ext, errS *string
	var content []byte
	err := r.Scan(&m.ID, &m.ConversationID, &m.AccountID, &m.Direction, &m.Author, &uid, &aid, &m.Text, &html,
		&content, &ext, &m.Status, &errS, &m.Attempts, &m.NextAttemptAt, &m.CreatedAt, &m.SentAt)
	if err != nil {
		return m, mapErr(err)
	}
	m.TenantID, m.AgentUserID, m.AgentID, m.HTML, m.ExternalID, m.Error = tid, strOr(uid), strOr(aid), strOr(html), strOr(ext), strOr(errS)
	if len(content) > 2 {
		m.Content = content
	}
	m.Attachments = []model.Attachment{}
	return m, nil
}

// InsertMessage stores a message and its attachments. For inbound messages with an
// external id that is already stored it returns inserted=false and stores nothing.
func (t *Tx) InsertMessage(ctx context.Context, m model.Message) (bool, error) {
	content := []byte(m.Content)
	if len(content) == 0 {
		content = []byte("{}")
	}
	ct, err := t.tx.Exec(ctx, `INSERT INTO chn_messages (id, tenant_id, conversation_id, account_id, direction, author,
	  agent_user_id, agent_id, text, html, content, external_id, status, next_attempt_at, created_at, sent_at)
	  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
	  ON CONFLICT (tenant_id, account_id, direction, external_id) WHERE external_id IS NOT NULL DO NOTHING`,
		m.ID, t.TenantID, m.ConversationID, m.AccountID, m.Direction, m.Author, ns(m.AgentUserID), ns(m.AgentID),
		trunc(m.Text, 65536), ns(m.HTML), content, ns(trunc(m.ExternalID, 998)), m.Status, m.NextAttemptAt, m.CreatedAt, m.SentAt)
	if err != nil {
		return false, mapErr(err)
	}
	if ct.RowsAffected() == 0 {
		return false, nil
	}
	for _, a := range m.Attachments {
		if _, err := t.tx.Exec(ctx, `INSERT INTO chn_attachments (id, tenant_id, message_id, filename, content_type, size, content, external_ref)
		  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, a.ID, t.TenantID, m.ID, trunc(a.Filename, 255), trunc(a.ContentType, 255),
			a.Size, a.Content, ns(a.ExternalRef)); err != nil {
			return false, mapErr(err)
		}
	}
	return true, nil
}

// HasExternalMessage reports whether an inbound message with this provider id is stored.
func (t *Tx) HasExternalMessage(ctx context.Context, accountID, externalID string) (bool, error) {
	var n int
	err := t.tx.QueryRow(ctx, `SELECT count(*) FROM chn_messages WHERE account_id = $1 AND direction = 'in' AND external_id = $2`,
		accountID, externalID).Scan(&n)
	return n > 0, err
}

// Message loads a message with attachment metadata.
func (t *Tx) Message(ctx context.Context, id string) (model.Message, error) {
	m, err := scanMsg(t.tx.QueryRow(ctx, `SELECT `+msgCols+` FROM chn_messages WHERE id = $1`, id), t.TenantID)
	if err != nil {
		return m, err
	}
	atts, err := t.attachments(ctx, []string{m.ID}, false)
	m.Attachments = atts[m.ID]
	if m.Attachments == nil {
		m.Attachments = []model.Attachment{}
	}
	return m, err
}

// LockMessage loads a message for update (outbox delivery).
func (t *Tx) LockMessage(ctx context.Context, id string) (model.Message, error) {
	m, err := scanMsg(t.tx.QueryRow(ctx, `SELECT `+msgCols+` FROM chn_messages WHERE id = $1 FOR UPDATE SKIP LOCKED`, id), t.TenantID)
	if err != nil {
		return m, err
	}
	atts, err := t.attachments(ctx, []string{m.ID}, true)
	m.Attachments = atts[m.ID]
	return m, err
}

// Messages lists a conversation's messages oldest first, after the cursor.
func (t *Tx) Messages(ctx context.Context, conversationID, cursor string, limit int) ([]model.Message, string, error) {
	after, afterID := time.Time{}, ""
	if cursor != "" {
		if ts, id, ok := decodeCursor(cursor); ok {
			after, afterID = ts, id
		}
	}
	rows, err := t.tx.Query(ctx, `SELECT `+msgCols+` FROM chn_messages WHERE conversation_id = $1
	  AND (created_at, id::text) > ($2, $3) ORDER BY created_at, id::text LIMIT $4`, conversationID, after, afterID, limit+1)
	if err != nil {
		return nil, "", err
	}
	out := []model.Message{}
	for rows.Next() {
		m, err := scanMsg(rows, t.TenantID)
		if err != nil {
			rows.Close()
			return nil, "", err
		}
		out = append(out, m)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	next := ""
	if len(out) > limit {
		out = out[:limit]
	}
	if len(out) > 0 {
		last := out[len(out)-1]
		next = encodeCursor(last.CreatedAt, last.ID)
	}
	ids := make([]string, len(out))
	for i := range out {
		ids[i] = out[i].ID
	}
	atts, err := t.attachments(ctx, ids, false)
	if err != nil {
		return nil, "", err
	}
	for i := range out {
		if a := atts[out[i].ID]; a != nil {
			out[i].Attachments = a
		}
	}
	return out, next, nil
}

// RecentMessages returns up to n of the newest messages, oldest first (bot context).
func (t *Tx) RecentMessages(ctx context.Context, conversationID string, n int) ([]model.Message, error) {
	rows, err := t.tx.Query(ctx, `SELECT * FROM (SELECT `+msgCols+` FROM chn_messages WHERE conversation_id = $1
	  ORDER BY created_at DESC, id DESC LIMIT $2) x ORDER BY created_at, id`, conversationID, n)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []model.Message
	for rows.Next() {
		m, err := scanMsg(rows, t.TenantID)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (t *Tx) attachments(ctx context.Context, msgIDs []string, withContent bool) (map[string][]model.Attachment, error) {
	out := map[string][]model.Attachment{}
	if len(msgIDs) == 0 {
		return out, nil
	}
	contentCol := "NULL::bytea"
	if withContent {
		contentCol = "content"
	}
	rows, err := t.tx.Query(ctx, `SELECT id::text, message_id::text, filename, content_type, size, `+contentCol+`, external_ref
	  FROM chn_attachments WHERE message_id::text = ANY($1) ORDER BY created_at, id`, msgIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var a model.Attachment
		var mid string
		var ref *string
		if err := rows.Scan(&a.ID, &mid, &a.Filename, &a.ContentType, &a.Size, &a.Content, &ref); err != nil {
			return nil, err
		}
		a.ExternalRef = strOr(ref)
		out[mid] = append(out[mid], a)
	}
	return out, rows.Err()
}

// Attachment loads one attachment with its content, checking it belongs to the conversation.
func (t *Tx) Attachment(ctx context.Context, conversationID, id string) (model.Attachment, error) {
	var a model.Attachment
	var ref *string
	err := t.tx.QueryRow(ctx, `SELECT a.id::text, a.filename, a.content_type, a.size, a.content, a.external_ref
	  FROM chn_attachments a JOIN chn_messages m ON m.id = a.message_id
	  WHERE a.id = $1 AND m.conversation_id = $2`, id, conversationID).Scan(&a.ID, &a.Filename, &a.ContentType, &a.Size, &a.Content, &ref)
	a.ExternalRef = strOr(ref)
	return a, mapErr(err)
}

// SetMessageDelivery records a delivery attempt result.
func (t *Tx) SetMessageDelivery(ctx context.Context, id, status, externalID, errText string, attempts int, next *time.Time) error {
	_, err := t.tx.Exec(ctx, `UPDATE chn_messages SET status = $2, external_id = coalesce($3, external_id), error = $4,
	  attempts = $5, next_attempt_at = $6, sent_at = CASE WHEN $2 = 'sent' THEN coalesce(sent_at, now()) ELSE sent_at END,
	  updated_at = now() WHERE id = $1`, id, status, ns(trunc(externalID, 998)), ns(trunc(errText, 500)), attempts, next)
	return mapErr(err)
}

// MessageStatusByExternalID moves an outbound message forward (sent < delivered < read; failed
// at any point) by provider id. It returns the message when its status changed.
func (t *Tx) MessageStatusByExternalID(ctx context.Context, accountID, externalID, status, errText string) (model.Message, bool, error) {
	rank := map[string]int{model.MsgQueued: 0, model.MsgSent: 1, model.MsgDelivered: 2, model.MsgRead: 3, model.MsgFailed: 4}
	m, err := scanMsg(t.tx.QueryRow(ctx, `SELECT `+msgCols+` FROM chn_messages WHERE account_id = $1 AND direction = 'out'
	  AND external_id = $2 FOR UPDATE`, accountID, externalID), t.TenantID)
	if err != nil {
		return m, false, err
	}
	if rank[status] <= rank[m.Status] && status != model.MsgFailed || m.Status == model.MsgFailed || m.Status == status {
		return m, false, nil
	}
	if _, err := t.tx.Exec(ctx, `UPDATE chn_messages SET status = $2, error = $3, updated_at = now() WHERE id = $1`,
		m.ID, status, ns(trunc(errText, 500))); err != nil {
		return m, false, err
	}
	m.Status, m.Error = status, errText
	return m, true, nil
}

// ---------------------------------------------------------------------------
// Cursors
// ---------------------------------------------------------------------------

func encodeCursor(t time.Time, id string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(t.UTC().Format(time.RFC3339Nano) + "|" + id))
}

func decodeCursor(s string) (time.Time, string, bool) {
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return time.Time{}, "", false
	}
	ts, id, ok := strings.Cut(string(b), "|")
	if !ok {
		return time.Time{}, "", false
	}
	t, err := time.Parse(time.RFC3339Nano, ts)
	if err != nil {
		return time.Time{}, "", false
	}
	return t, id, true
}

func escapeLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

func trunc(s string, n int) string {
	if len(s) <= n {
		return s
	}
	// cut on a rune boundary
	for n > 0 && n < len(s) && (s[n]&0xC0) == 0x80 {
		n--
	}
	return s[:n]
}

// Describe is used in error messages.
func Describe(err error) string { return fmt.Sprint(err) }

// SupervisorScope reads what a supervisor limited to their own queues may see (migration 115, ADR 0035 s16): the
// queues they supervise, and the web users with those queues' agents' extensions or their own. No row (the subject
// is not a person of this company) means not limited.
func (t *Tx) SupervisorScope(ctx context.Context, user string) (limited bool, queues, users []string, err error) {
	var exts []string
	err = t.tx.QueryRow(ctx, `SELECT scoped, coalesce(queue_ids::text[], '{}'), coalesce(extensions, '{}')
		FROM access_supervisor_scope($1::uuid)`, user).Scan(&limited, &queues, &exts)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil, nil, nil
	}
	if err != nil || !limited {
		return limited, queues, nil, err
	}
	rows, err := t.tx.Query(ctx, `SELECT u.id::text FROM web_users u JOIN sip_subscribers s ON s.id = u.sip_subscriber_id
		WHERE s.username = ANY($1::text[])`, exts)
	if err != nil {
		return false, nil, nil, err
	}
	users, err = pgx.CollectRows(rows, pgx.RowTo[string])
	return true, queues, append(users, user), err
}
