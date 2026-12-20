package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

// Card is the Customer 360 card's ZenConnect part (build plan P1-08): who the customer is, when they were last
// in touch, what is open, how satisfied they were and their recent history. The console adds CRM and ERP fields
// from the integrations service next to it.
type Card struct {
	Customer     model.Customer     `json:"customer"`
	LastContact  *TimelineItem      `json:"last_contact"`
	Open         []CardConversation `json:"open_conversations"`
	Satisfaction CardSatisfaction   `json:"satisfaction"`
	Counts       CardCounts         `json:"counts_90d"`
	Timeline     []TimelineItem     `json:"timeline"`
	Merges       int                `json:"merges"` // merges into this customer that still stand
}

// CardConversation is an open conversation of the customer.
type CardConversation struct {
	ID            string     `json:"id"`
	Channel       string     `json:"channel"`
	Status        string     `json:"status"`
	Subject       string     `json:"subject,omitempty"`
	QueueName     string     `json:"queue_name,omitempty"`
	CreatedAt     time.Time  `json:"created_at"`
	LastMessageAt *time.Time `json:"last_message_at"`
}

// CardSatisfaction sums the customer's survey answers (078) on every channel.
type CardSatisfaction struct {
	Answers     int        `json:"answers"`
	Average     *float64   `json:"average"`
	LastScore   *int       `json:"last_score"`
	LastAt      *time.Time `json:"last_at"`
	LastChannel string     `json:"last_channel,omitempty"`
	OptedOutAt  *time.Time `json:"opted_out_at"`
}

// CardCounts are the customer's contacts in the last 90 days.
type CardCounts struct {
	Conversations int `json:"conversations"`
	Calls         int `json:"calls"`
}

// CustomerCard builds the card for a customer (a merged-away id gives the customer it was merged into).
func (t *Tx) CustomerCard(ctx context.Context, id string, timeline int) (Card, error) {
	var card Card
	c, err := t.Customer(ctx, id)
	if err != nil {
		return card, err
	}
	for i := 0; c.MergedInto != "" && i < 5; i++ {
		if c, err = t.Customer(ctx, c.MergedInto); err != nil {
			return card, err
		}
	}
	card.Customer = c
	rows, err := t.tx.Query(ctx, `SELECT id::text, channel, status, coalesce(subject, ''), coalesce(queue_name, ''), created_at,
	    last_message_at FROM chn_conversations WHERE customer_id = $1 AND status <> $2
	  ORDER BY coalesce(last_message_at, created_at) DESC LIMIT 10`, c.ID, model.StatusClosed)
	if err != nil {
		return card, err
	}
	card.Open, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (CardConversation, error) {
		var o CardConversation
		return o, r.Scan(&o.ID, &o.Channel, &o.Status, &o.Subject, &o.QueueName, &o.CreatedAt, &o.LastMessageAt)
	})
	if err != nil {
		return card, err
	}
	if card.Open == nil {
		card.Open = []CardConversation{}
	}
	s := &card.Satisfaction
	var avg *float64
	err = t.tx.QueryRow(ctx, `SELECT count(*), round(avg(score), 2)::float8,
	    (SELECT score FROM chn_surveys WHERE customer_id = $1 AND status = 'answered' ORDER BY answered_at DESC LIMIT 1),
	    (SELECT answered_at FROM chn_surveys WHERE customer_id = $1 AND status = 'answered' ORDER BY answered_at DESC LIMIT 1),
	    coalesce((SELECT channel FROM chn_surveys WHERE customer_id = $1 AND status = 'answered' ORDER BY answered_at DESC LIMIT 1), ''),
	    (SELECT surveys_opted_out_at FROM chn_customers WHERE id = $1)
	  FROM chn_surveys WHERE customer_id = $1 AND status = 'answered'`, c.ID).
		Scan(&s.Answers, &avg, &s.LastScore, &s.LastAt, &s.LastChannel, &s.OptedOutAt)
	if err != nil {
		return card, err
	}
	s.Average = avg
	if err := t.tx.QueryRow(ctx, `SELECT
	    (SELECT count(*) FROM chn_conversations WHERE customer_id = $1 AND created_at > now() - interval '90 days'),
	    (WITH nums AS (SELECT DISTINCT n.v FROM chn_customer_identities i
	        CROSS JOIN LATERAL unnest(ARRAY[i.value, ltrim(i.value, '+'), '+' || ltrim(i.value, '+')]) AS n(v)
	        WHERE i.customer_id = $1 AND i.kind = 'phone')
	     SELECT (SELECT count(*) FROM cdrs d WHERE d.caller_id_number IN (SELECT v FROM nums)
	               AND d.start_stamp > now() - interval '90 days')
	          + (SELECT count(*) FROM cdrs d WHERE d.destination_number IN (SELECT v FROM nums)
	               AND NOT coalesce(d.caller_id_number IN (SELECT v FROM nums), false)
	               AND d.start_stamp > now() - interval '90 days')),
	    (SELECT count(*) FROM chn_customer_merges WHERE survivor_id = $1 AND unmerged_at IS NULL)`, c.ID).
		Scan(&card.Counts.Conversations, &card.Counts.Calls, &card.Merges); err != nil {
		return card, err
	}
	if card.Timeline, err = t.Timeline(ctx, c.ID, time.Now().Add(time.Minute), timeline); err != nil {
		return card, err
	}
	if len(card.Timeline) > 0 {
		lc := card.Timeline[0]
		card.LastContact = &lc
	}
	return card, nil
}
