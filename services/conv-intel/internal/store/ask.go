package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

// "Why" answers of Ask your contact center (build plan P2-16): the conversations behind a topic.

// TopicDetail is what the conversations found under some topic keys say, in [from, to).
type TopicDetail struct {
	Conversations int            `json:"conversations"`
	WithSentiment int            `json:"with_sentiment"`
	Negative      int            `json:"negative"` // customer sentiment <= -0.25
	Positive      int            `json:"positive"` // >= 0.25
	WithSummary   int            `json:"with_summary"`
	Resolved      int            `json:"resolved"`  // summary disposition "resolved"
	Customers     int            `json:"customers"` // distinct known customers (contact id)
	Callable      int            `json:"callable"`  // customers with a phone number: the campaign audience (P4-15)
	Languages     map[string]int `json:"languages"`
	TopQueue      *QueueShare    `json:"top_queue"`
	Examples      []TopicExample `json:"examples"`
}

// QueueShare is the queue that took the most of a topic's conversations.
type QueueShare struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Conversations int    `json:"conversations"`
}

// TopicExample is one recent conversation of a topic, as evidence.
type TopicExample struct {
	CallID         string    `json:"call_id"`
	StartedAt      time.Time `json:"started_at"`
	Channel        string    `json:"channel"`
	Language       *string   `json:"language"`
	AgentExtension *string   `json:"agent_extension"`
	Sentiment      *float64  `json:"sentiment"`
	Summary        *string   `json:"summary"`
	Quote          *string   `json:"quote"`    // the customer's first line, when there is a transcript
	QuoteMS        *int64    `json:"quote_ms"` // where it is in the call
}

// audienceSQL follows a topic's conversations (CTE c) to the customers behind them (P4-15): the conversation
// facts' customer (070: voice callers are customers), a merged customer counted as the one it was merged into,
// and only customers with a phone number (their newest). CTE a: customer_id, name, language, phone, conversations,
// last_at. The same rows give the answer's count and the campaign's list, so the two always agree.
const audienceSQL = `,
			k AS (
			  SELECT coalesce(cu.merged_into, cu.id) AS customer_id, count(*) AS n, max(c.started_at) AS last_at
			    FROM c JOIN rpt_conversations r ON r.tenant_id = app_current_tenant() AND r.call_id = c.call_id
			    JOIN chn_customers cu ON cu.id = r.customer_id
			   GROUP BY 1),
			a AS (
			  SELECT k.customer_id, m.display_name, m.language, p.value AS phone, k.n, k.last_at
			    FROM k JOIN chn_customers m ON m.id = k.customer_id AND m.merged_into IS NULL
			    JOIN LATERAL (SELECT i.value FROM chn_customer_identities i
			                   WHERE i.customer_id = k.customer_id AND i.kind = 'phone' ORDER BY i.created_at DESC LIMIT 1) p ON true)`

// AudienceMember is one customer of a topic's campaign audience.
type AudienceMember struct {
	CustomerID    string    `json:"customer_id"`
	Name          *string   `json:"name"`
	Language      *string   `json:"language"`
	Phone         string    `json:"phone"`
	Conversations int       `json:"conversations"` // about the topic in the period
	LastAt        time.Time `json:"last_contact_at"`
}

// TopicAudience lists the customers with a phone number behind the conversations found under any of keys
// in [from, to), newest contact first, at most limit; total counts them all (TopicDetail.Callable).
func (s *Store) TopicAudience(ctx context.Context, tid string, keys []string, from, to time.Time, limit int) (int, []AudienceMember, error) {
	total, out := 0, []AudienceMember{}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, topicConvSQL+audienceSQL+` SELECT count(*) FROM a`, from, to, keys).Scan(&total); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, topicConvSQL+audienceSQL+`
			SELECT customer_id::text, display_name, language, phone, n, last_at FROM a ORDER BY last_at DESC, customer_id LIMIT $4`,
			from, to, keys, limit)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (AudienceMember, error) {
			var m AudienceMember
			return m, r.Scan(&m.CustomerID, &m.Name, &m.Language, &m.Phone, &m.Conversations, &m.LastAt)
		})
		return err
	})
	if out == nil {
		out = []AudienceMember{}
	}
	return total, out, mapErr(err)
}

// topicConvSQL is CTE c of TopicConversations: the conversations of the topic in the period, once each.
const topicConvSQL = `WITH c AS (
			  SELECT DISTINCT c.id, c.call_id, c.channel, c.language, c.agent_extension, c.queue_id, c.contact_id,
			         c.customer_sentiment, c.started_at
			    FROM insight_conversations c JOIN insight_call_insights i ON i.conversation_id = c.id
			   WHERE c.started_at >= $1 AND c.started_at < $2
			     AND EXISTS (SELECT 1 FROM unnest(i.topics) x WHERE ` + foldSQL + ` = ANY($3)))`

// TopicConversations describes the conversations found under any of keys (folded topic keys) in [from, to).
func (s *Store) TopicConversations(ctx context.Context, tid string, keys []string, from, to time.Time, examples int) (TopicDetail, error) {
	d := TopicDetail{Languages: map[string]int{}, Examples: []TopicExample{}}
	err := s.Tx(ctx, tid, func(tx pgx.Tx) error {
		// The conversations of the topic, once each (a conversation may carry two merged labels).
		const conv = topicConvSQL
		err := tx.QueryRow(ctx, conv+`
			SELECT count(*), count(customer_sentiment), count(*) FILTER (WHERE customer_sentiment <= -0.25),
			       count(*) FILTER (WHERE customer_sentiment >= 0.25), count(sm.conversation_id),
			       count(*) FILTER (WHERE sm.disposition = 'resolved'), count(DISTINCT c.contact_id)
			  FROM c LEFT JOIN insight_summaries sm ON sm.conversation_id = c.id`, from, to, keys).
			Scan(&d.Conversations, &d.WithSentiment, &d.Negative, &d.Positive, &d.WithSummary, &d.Resolved, &d.Customers)
		if err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, conv+audienceSQL+` SELECT count(*) FROM a`, from, to, keys).Scan(&d.Callable); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, conv+` SELECT coalesce(language, ''), count(*) FROM c GROUP BY 1`, from, to, keys)
		if err != nil {
			return err
		}
		for rows.Next() {
			var l string
			var n int
			if err := rows.Scan(&l, &n); err != nil {
				rows.Close()
				return err
			}
			if l == "" {
				l = "unknown"
			}
			d.Languages[l] = n
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		var q QueueShare
		err = tx.QueryRow(ctx, conv+`
			SELECT c.queue_id::text, coalesce(nullif(q.display_name, ''), q.name, c.queue_id::text), count(*)
			  FROM c LEFT JOIN acd_queues q ON q.id::text = c.queue_id::text
			 WHERE c.queue_id IS NOT NULL GROUP BY 1, 2 ORDER BY 3 DESC, 2 LIMIT 1`, from, to, keys).Scan(&q.ID, &q.Name, &q.Conversations)
		if err == nil {
			d.TopQueue = &q
		} else if err != pgx.ErrNoRows {
			return err
		}
		rows, err = tx.Query(ctx, conv+`
			SELECT c.call_id, c.started_at, c.channel, c.language, c.agent_extension, c.customer_sentiment, sm.summary, g.text, g.start_ms
			  FROM c LEFT JOIN insight_summaries sm ON sm.conversation_id = c.id
			  LEFT JOIN LATERAL (SELECT left(g.text, 240) AS text, g.start_ms FROM insight_segments g
			                      WHERE g.conversation_id = c.id AND g.speaker = 'customer' ORDER BY g.seq LIMIT 1) g ON true
			 ORDER BY (g.text IS NOT NULL) DESC, c.started_at DESC LIMIT $4`, from, to, keys, examples)
		if err != nil {
			return err
		}
		d.Examples, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (TopicExample, error) {
			var e TopicExample
			return e, r.Scan(&e.CallID, &e.StartedAt, &e.Channel, &e.Language, &e.AgentExtension, &e.Sentiment, &e.Summary, &e.Quote, &e.QuoteMS)
		})
		if d.Examples == nil {
			d.Examples = []TopicExample{}
		}
		return err
	})
	return d, mapErr(err)
}
