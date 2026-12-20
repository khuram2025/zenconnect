package store

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

// Chat links (053): branded hosted chat pages at /l/<alias>.

// LinkRef is a published link resolved from its alias.
type LinkRef struct {
	TenantID  string
	ID        string
	AccountID string
}

// LinkByAlias resolves a public alias. Unpublished, expired, unknown links and links of a
// disabled account all answer ErrNotFound (chn_link_by_alias, SECURITY DEFINER).
func (s *Store) LinkByAlias(ctx context.Context, alias string) (LinkRef, error) {
	var r LinkRef
	err := s.Pool.QueryRow(ctx, `SELECT tenant_id::text, id::text, account_id::text FROM chn_link_by_alias($1)`, alias).
		Scan(&r.TenantID, &r.ID, &r.AccountID)
	return r, mapErr(err)
}

const linkCols = `id::text, account_id::text, alias, target_type, queue_name, department_id::text, title, subtitle,
  greeting_text, color, language, published, published_at, expires_at, created_by::text, created_at, updated_at`

func scanLink(r pgx.Row, tid string) (model.ChatLink, error) {
	var l model.ChatLink
	var dep, sub, greet, lang, by *string
	err := r.Scan(&l.ID, &l.AccountID, &l.Alias, &l.TargetType, &l.QueueName, &dep, &l.Title, &sub, &greet, &l.Color,
		&lang, &l.Published, &l.PublishedAt, &l.ExpiresAt, &by, &l.CreatedAt, &l.UpdatedAt)
	if err != nil {
		return l, mapErr(err)
	}
	l.TenantID = tid
	l.DepartmentID, l.Subtitle, l.GreetingText, l.Language, l.CreatedBy = strOr(dep), strOr(sub), strOr(greet), strOr(lang), strOr(by)
	return l, nil
}

// ChatLinks lists the tenant's links, newest first.
func (t *Tx) ChatLinks(ctx context.Context) ([]model.ChatLink, error) {
	rows, err := t.tx.Query(ctx, `SELECT `+linkCols+` FROM chn_chat_links ORDER BY created_at DESC, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.ChatLink{}
	for rows.Next() {
		l, err := scanLink(rows, t.TenantID)
		if err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

// ChatLink loads one link.
func (t *Tx) ChatLink(ctx context.Context, id string) (model.ChatLink, error) {
	return scanLink(t.tx.QueryRow(ctx, `SELECT `+linkCols+` FROM chn_chat_links WHERE id = $1`, id), t.TenantID)
}

// InsertChatLink creates a link (l.ID set by the caller).
func (t *Tx) InsertChatLink(ctx context.Context, l model.ChatLink) error {
	_, err := t.tx.Exec(ctx, `INSERT INTO chn_chat_links (id, tenant_id, account_id, alias, target_type, queue_name,
	  department_id, title, subtitle, greeting_text, color, language, published, published_at, expires_at, created_by)
	  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
		l.ID, t.TenantID, l.AccountID, l.Alias, l.TargetType, l.QueueName, ns(l.DepartmentID), l.Title, ns(l.Subtitle),
		ns(l.GreetingText), l.Color, ns(l.Language), l.Published, l.PublishedAt, l.ExpiresAt, ns(l.CreatedBy))
	return mapErr(err)
}

// SaveChatLink writes every mutable field of a link.
func (t *Tx) SaveChatLink(ctx context.Context, l model.ChatLink) error {
	ct, err := t.tx.Exec(ctx, `UPDATE chn_chat_links SET account_id = $2, alias = $3, target_type = $4, queue_name = $5,
	  department_id = $6, title = $7, subtitle = $8, greeting_text = $9, color = $10, language = $11, published = $12,
	  published_at = $13, expires_at = $14, updated_at = now() WHERE id = $1`,
		l.ID, l.AccountID, l.Alias, l.TargetType, l.QueueName, ns(l.DepartmentID), l.Title, ns(l.Subtitle),
		ns(l.GreetingText), l.Color, ns(l.Language), l.Published, l.PublishedAt, l.ExpiresAt)
	if err != nil {
		return mapErr(err)
	}
	if ct.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// DeleteChatLink removes a link; its conversations keep their history.
func (t *Tx) DeleteChatLink(ctx context.Context, id string) error {
	ct, err := t.tx.Exec(ctx, `DELETE FROM chn_chat_links WHERE id = $1`, id)
	if err != nil {
		return mapErr(err)
	}
	if ct.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// DepartmentExists reports whether a department exists in the tenant (033).
func (t *Tx) DepartmentExists(ctx context.Context, id string) (bool, error) {
	var ok bool
	err := t.tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM departments WHERE id = $1)`, id).Scan(&ok)
	if err != nil {
		if mapErr(err) == ErrNotFound {
			return false, nil
		}
		return false, err
	}
	return ok, nil
}
