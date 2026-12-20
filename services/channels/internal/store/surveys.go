package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

// Satisfaction surveys (078, build plan P1-03).

const surveyCols = `id::text, channel, conversation_id, coalesce(customer_id::text, ''), handled_by, coalesce(agent_id, ''),
	coalesce(user_id::text, ''), coalesce(ai_agent_id, ''), coalesce(queue_id, ''), coalesce(queue_name, ''), coalesce(language, ''),
	status, score, sent_at, expires_at, answered_at`

func scanSurvey(row pgx.Row) (model.Survey, error) {
	var s model.Survey
	var score *int16
	err := row.Scan(&s.ID, &s.Channel, &s.ConversationID, &s.CustomerID, &s.HandledBy, &s.AgentID, &s.UserID, &s.AIAgentID,
		&s.QueueID, &s.QueueName, &s.Language, &s.Status, &score, &s.SentAt, &s.ExpiresAt, &s.AnsweredAt)
	if score != nil {
		v := int(*score)
		s.Score = &v
	}
	return s, mapErr(err)
}

// InsertSurvey stores a new survey; created=false when the conversation already has one.
func (t *Tx) InsertSurvey(ctx context.Context, s model.Survey) (model.Survey, bool, error) {
	var score *int16
	if s.Score != nil {
		v := int16(*s.Score)
		score = &v
	}
	out, err := scanSurvey(t.tx.QueryRow(ctx, `INSERT INTO chn_surveys (tenant_id, channel, conversation_id, customer_id, handled_by,
		agent_id, user_id, ai_agent_id, queue_id, queue_name, language, status, score, sent_at, expires_at, answered_at)
		VALUES (app_current_tenant(), $1, $2, nullif($3, '')::uuid, $4, nullif($5, ''), nullif($6, '')::uuid, nullif($7, ''),
		        nullif($8, ''), nullif($9, ''), nullif($10, ''), $11, $12, $13, $14, $15)
		ON CONFLICT (tenant_id, channel, conversation_id) DO NOTHING RETURNING `+surveyCols,
		s.Channel, s.ConversationID, s.CustomerID, s.HandledBy, s.AgentID, s.UserID, s.AIAgentID, s.QueueID, s.QueueName,
		s.Language, s.Status, score, s.SentAt, s.ExpiresAt, s.AnsweredAt))
	if errors.Is(err, ErrNotFound) {
		got, gerr := t.SurveyFor(ctx, s.Channel, s.ConversationID)
		return got, false, gerr
	}
	return out, err == nil, err
}

// SurveyFor returns a conversation's survey (ErrNotFound when none).
func (t *Tx) SurveyFor(ctx context.Context, channel, conversationID string) (model.Survey, error) {
	return scanSurvey(t.tx.QueryRow(ctx, `SELECT `+surveyCols+` FROM chn_surveys WHERE channel = $1 AND conversation_id = $2`,
		channel, conversationID))
}

// OpenSurvey returns the conversation's survey still waiting for an answer at now, locked.
func (t *Tx) OpenSurvey(ctx context.Context, channel, conversationID string, now time.Time) (model.Survey, error) {
	return scanSurvey(t.tx.QueryRow(ctx, `SELECT `+surveyCols+` FROM chn_surveys
		WHERE channel = $1 AND conversation_id = $2 AND status = 'sent' AND (expires_at IS NULL OR expires_at > $3) FOR UPDATE`,
		channel, conversationID, now))
}

// AnswerSurvey records the score.
func (t *Tx) AnswerSurvey(ctx context.Context, id string, score int, at time.Time) error {
	_, err := t.tx.Exec(ctx, `UPDATE chn_surveys SET status = 'answered', score = $2, answered_at = $3, updated_at = now()
		WHERE id = $1`, id, score, at)
	return mapErr(err)
}

// SetSurveyStatus moves a survey that was not answered to expired or declined.
func (t *Tx) SetSurveyStatus(ctx context.Context, id, status string) error {
	_, err := t.tx.Exec(ctx, `UPDATE chn_surveys SET status = $2, updated_at = now() WHERE id = $1 AND status = 'sent'`, id, status)
	return mapErr(err)
}

// SurveysOptedOut says whether the customer asked never to be surveyed.
func (t *Tx) SurveysOptedOut(ctx context.Context, customerID string) (bool, error) {
	var at *time.Time
	err := t.tx.QueryRow(ctx, `SELECT surveys_opted_out_at FROM chn_customers WHERE id = $1`, customerID).Scan(&at)
	if err != nil {
		return false, mapErr(err)
	}
	return at != nil, nil
}

// SetSurveysOptOut records (or, with nil, clears) a customer's opt-out.
func (t *Tx) SetSurveysOptOut(ctx context.Context, customerID string, at *time.Time) error {
	_, err := t.tx.Exec(ctx, `UPDATE chn_customers SET surveys_opted_out_at = $2, updated_at = now() WHERE id = $1`, customerID, at)
	return mapErr(err)
}

// SurveyFilter selects surveys for the list endpoint.
type SurveyFilter struct {
	From, To time.Time
	Status   string
	Channel  string
	Limit    int
}

// Surveys lists surveys sent in [From, To), newest first.
func (t *Tx) Surveys(ctx context.Context, f SurveyFilter) ([]model.Survey, error) {
	rows, err := t.tx.Query(ctx, `SELECT `+surveyCols+` FROM chn_surveys
		WHERE sent_at >= $1 AND sent_at < $2 AND ($3 = '' OR status = $3) AND ($4 = '' OR channel = $4)
		ORDER BY sent_at DESC, id LIMIT $5`, f.From, f.To, f.Status, f.Channel, f.Limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.Survey{}
	for rows.Next() {
		s, err := scanSurvey(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}
