package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

// Merge is one merge of a customer into another (079 chn_customer_merges), with what moved.
type Merge struct {
	ID              string           `json:"id"`
	SurvivorID      string           `json:"survivor_id"`
	MergedID        string           `json:"merged_id"`
	MergedName      string           `json:"merged_name,omitempty"`
	Identities      []model.Identity `json:"identities"`
	Conversations   int              `json:"conversations"`
	Surveys         int              `json:"surveys"`
	MergedBy        string           `json:"merged_by,omitempty"`
	MergedAt        time.Time        `json:"merged_at"`
	UnmergedBy      string           `json:"unmerged_by,omitempty"`
	UnmergedAt      *time.Time       `json:"unmerged_at"`
	conversationIDs []string
	surveyIDs       []string
}

// MergeCustomers moves identities, conversations and survey answers from loser to survivor, records what
// moved (so the merge can be undone) and writes an audit_log row. actor is the user id or "".
func (t *Tx) MergeCustomers(ctx context.Context, survivor, loser, actor string) (string, error) {
	if survivor == loser {
		return "", ErrConflict
	}
	type before struct {
		merged     *string
		name, lang *string
		optOut     *time.Time
	}
	var st [2]before
	for i, id := range []string{survivor, loser} {
		if err := t.tx.QueryRow(ctx, `SELECT merged_into::text, display_name, language, surveys_opted_out_at
		  FROM chn_customers WHERE id = $1 FOR UPDATE`, id).Scan(&st[i].merged, &st[i].name, &st[i].lang, &st[i].optOut); err != nil {
			return "", mapErr(err)
		}
		if st[i].merged != nil {
			return "", ErrConflict
		}
	}
	idents, err := t.identities(ctx, loser)
	if err != nil {
		return "", err
	}
	identJSON, _ := json.Marshal(idents)
	var mergeID string
	err = t.tx.QueryRow(ctx, `WITH
	    i AS (UPDATE chn_customer_identities SET customer_id = $1 WHERE customer_id = $2 RETURNING 1),
	    c AS (UPDATE chn_conversations SET customer_id = $1 WHERE customer_id = $2 RETURNING id),
	    s AS (UPDATE chn_surveys SET customer_id = $1, updated_at = now() WHERE customer_id = $2 RETURNING id)
	  INSERT INTO chn_customer_merges (tenant_id, survivor_id, merged_id, identities, conversation_ids, survey_ids,
	    survivor_name_before, survivor_lang_before, survivor_optout_before, merged_by)
	  SELECT $3, $1, $2, $4, coalesce((SELECT array_agg(id) FROM c), '{}'), coalesce((SELECT array_agg(id) FROM s), '{}'),
	         $5, $6, $7, $8
	  RETURNING id::text`, survivor, loser, t.TenantID, identJSON, st[0].name, st[0].lang, st[0].optOut, ns(actor)).Scan(&mergeID)
	if err != nil {
		return "", mapErr(err)
	}
	// The staying customer keeps its own name and language and takes the other's where it has none; an opt-out
	// on either one stands.
	if _, err := t.tx.Exec(ctx, `UPDATE chn_customers s SET
	    display_name = coalesce(nullif(s.display_name, ''), l.display_name),
	    language = coalesce(s.language, l.language),
	    surveys_opted_out_at = coalesce(s.surveys_opted_out_at, l.surveys_opted_out_at), updated_at = now()
	  FROM chn_customers l WHERE s.id = $1 AND l.id = $2`, survivor, loser); err != nil {
		return "", err
	}
	if _, err := t.tx.Exec(ctx, `UPDATE chn_customers SET merged_into = $1, updated_at = now() WHERE id = $2`, survivor, loser); err != nil {
		return "", err
	}
	return mergeID, t.audit(ctx, actor, "customer.merged", survivor, map[string]any{
		"merge_id": mergeID, "merged_customer_id": loser, "identities": len(idents)})
}

// UnmergeCustomer undoes a merge: what moved and is still on the staying customer moves back, the merged
// customer is a customer of its own again, and the staying customer's name, language and opt-out go back to
// what they were where the merge filled them. ErrConflict when the merge was undone already or the staying
// customer has been merged into another since.
func (t *Tx) UnmergeCustomer(ctx context.Context, survivor, mergeID, actor string) (Merge, error) {
	m, err := t.merge(ctx, mergeID, true)
	if err != nil {
		return m, err
	}
	if m.SurvivorID != survivor {
		return m, ErrNotFound
	}
	if m.UnmergedAt != nil {
		return m, ErrConflict
	}
	var sMerged, lMerged *string
	if err := t.tx.QueryRow(ctx, `SELECT merged_into::text FROM chn_customers WHERE id = $1 FOR UPDATE`, survivor).Scan(&sMerged); err != nil {
		return m, mapErr(err)
	}
	if err := t.tx.QueryRow(ctx, `SELECT merged_into::text FROM chn_customers WHERE id = $1 FOR UPDATE`, m.MergedID).Scan(&lMerged); err != nil {
		return m, mapErr(err)
	}
	if sMerged != nil || lMerged == nil || *lMerged != survivor {
		return m, ErrConflict
	}
	for _, id := range m.Identities {
		if _, err := t.tx.Exec(ctx, `UPDATE chn_customer_identities SET customer_id = $1
		  WHERE customer_id = $2 AND kind = $3 AND value = $4`, m.MergedID, survivor, id.Kind, id.Value); err != nil {
			return m, err
		}
	}
	if _, err := t.tx.Exec(ctx, `UPDATE chn_conversations SET customer_id = $1 WHERE customer_id = $2 AND id = ANY($3::uuid[])`,
		m.MergedID, survivor, m.conversationIDs); err != nil {
		return m, err
	}
	if _, err := t.tx.Exec(ctx, `UPDATE chn_surveys SET customer_id = $1, updated_at = now() WHERE customer_id = $2 AND id = ANY($3::uuid[])`,
		m.MergedID, survivor, m.surveyIDs); err != nil {
		return m, err
	}
	// Name, language and opt-out: put back the staying customer's own values where the merge filled them and
	// nobody changed them since.
	if _, err := t.tx.Exec(ctx, `UPDATE chn_customers s SET
	    display_name = CASE WHEN nullif(g.survivor_name_before, '') IS NULL AND s.display_name IS NOT DISTINCT FROM l.display_name
	                        THEN g.survivor_name_before ELSE s.display_name END,
	    language = CASE WHEN g.survivor_lang_before IS NULL AND s.language IS NOT DISTINCT FROM l.language
	                    THEN NULL ELSE s.language END,
	    surveys_opted_out_at = CASE WHEN g.survivor_optout_before IS NULL AND s.surveys_opted_out_at IS NOT DISTINCT FROM l.surveys_opted_out_at
	                                THEN NULL ELSE s.surveys_opted_out_at END,
	    updated_at = now()
	  FROM chn_customers l, chn_customer_merges g
	  WHERE s.id = $1 AND l.id = $2 AND g.id = $3`, survivor, m.MergedID, mergeID); err != nil {
		return m, err
	}
	if _, err := t.tx.Exec(ctx, `UPDATE chn_customers SET merged_into = NULL, updated_at = now() WHERE id = $1`, m.MergedID); err != nil {
		return m, err
	}
	if err := t.tx.QueryRow(ctx, `UPDATE chn_customer_merges SET unmerged_at = now(), unmerged_by = $2 WHERE id = $1
	  RETURNING unmerged_at`, mergeID, ns(actor)).Scan(&m.UnmergedAt); err != nil {
		return m, err
	}
	m.UnmergedBy = actor
	return m, t.audit(ctx, actor, "customer.unmerged", survivor, map[string]any{
		"merge_id": mergeID, "merged_customer_id": m.MergedID, "identities": len(m.Identities)})
}

const mergeCols = `g.id::text, g.survivor_id::text, g.merged_id::text, coalesce(l.display_name, ''), g.identities,
  g.conversation_ids::text[], g.survey_ids::text[], coalesce(g.merged_by::text, ''), g.merged_at,
  coalesce(g.unmerged_by::text, ''), g.unmerged_at`

func scanMerge(r pgx.Row) (Merge, error) {
	var m Merge
	var idents []byte
	err := r.Scan(&m.ID, &m.SurvivorID, &m.MergedID, &m.MergedName, &idents, &m.conversationIDs, &m.surveyIDs,
		&m.MergedBy, &m.MergedAt, &m.UnmergedBy, &m.UnmergedAt)
	if err != nil {
		return m, mapErr(err)
	}
	if err := json.Unmarshal(idents, &m.Identities); err != nil {
		return m, err
	}
	if m.Identities == nil {
		m.Identities = []model.Identity{}
	}
	m.Conversations, m.Surveys = len(m.conversationIDs), len(m.surveyIDs)
	return m, nil
}

func (t *Tx) merge(ctx context.Context, id string, lock bool) (Merge, error) {
	q := `SELECT ` + mergeCols + ` FROM chn_customer_merges g JOIN chn_customers l ON l.id = g.merged_id WHERE g.id = $1`
	if lock {
		q += ` FOR UPDATE OF g`
	}
	return scanMerge(t.tx.QueryRow(ctx, q, id))
}

// Merges lists the merges into a customer, newest first (undone ones included).
func (t *Tx) Merges(ctx context.Context, survivor string) ([]Merge, error) {
	rows, err := t.tx.Query(ctx, `SELECT `+mergeCols+` FROM chn_customer_merges g JOIN chn_customers l ON l.id = g.merged_id
	  WHERE g.survivor_id = $1 ORDER BY g.merged_at DESC LIMIT 50`, survivor)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Merge, error) { return scanMerge(r) })
	if out == nil {
		out = []Merge{}
	}
	return out, err
}

// audit appends a row to the company's audit log (003, sealed into its hash chain by 074).
func (t *Tx) audit(ctx context.Context, actor, action, customerID string, detail map[string]any) error {
	b, _ := json.Marshal(detail)
	_, err := t.tx.Exec(ctx, `INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail) VALUES ($1, $2, $3, $4, $5)`,
		t.TenantID, ns(actor), action, "customer:"+customerID, b)
	return err
}
