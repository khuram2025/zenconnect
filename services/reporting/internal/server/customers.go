package server

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

// Customer history (build plan P1-02): a customer's voice conversations with their AI, queue and agent
// segments, newest first. The customer profile and digital timeline live in services/channels; the console
// shows both together. Merged customers' conversations are included.

type convSegment struct {
	Kind      string     `json:"kind"`
	Handler   *string    `json:"handler"`
	StartedAt time.Time  `json:"started_at"`
	EndedAt   *time.Time `json:"ended_at"`
	Outcome   *string    `json:"outcome"`
}

type customerConversation struct {
	ConversationID string        `json:"conversation_id"`
	Channel        string        `json:"channel"`
	Direction      *string       `json:"direction"`
	StartedAt      time.Time     `json:"started_at"`
	EndedAt        *time.Time    `json:"ended_at"`
	HandledBy      *string       `json:"handled_by"`
	ResolvedBy     *string       `json:"resolved_by"`
	Outcome        *string       `json:"outcome"`
	Language       *string       `json:"language"`
	CSAT           *int16        `json:"csat"`
	FirstContact   *bool         `json:"first_contact_resolution"`
	WaitSeconds    *float64      `json:"wait_seconds"`
	TalkSeconds    *float64      `json:"talk_seconds"`
	AISeconds      *float64      `json:"ai_seconds"`
	Segments       []convSegment `json:"segments"`
}

func (s *Server) customerConversations(w http.ResponseWriter, r *http.Request) {
	cid := r.PathValue("customer_id")
	if !uuidRe.MatchString(cid) {
		problem(w, 400, "invalid_parameter", "customer_id must be a UUID", "")
		return
	}
	limit := 30
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 100 {
			problem(w, 400, "invalid_parameter", "limit is 1-100", "")
			return
		}
		limit = n
	}
	before := time.Now().Add(time.Minute)
	if v := r.URL.Query().Get("before"); v != "" {
		t, err := time.Parse(time.RFC3339, v)
		if err != nil {
			problem(w, 400, "invalid_parameter", "before must be an RFC 3339 time", "")
			return
		}
		before = t
	}
	items := []customerConversation{}
	err := s.Store.InTenantReadOnly(r.Context(), r.PathValue("tenant_id"), 10*time.Second, func(tx pgx.Tx) error {
		var err error
		items, err = loadCustomerConversations(r.Context(), tx, cid, before, limit)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items})
}

func loadCustomerConversations(ctx context.Context, tx pgx.Tx, cid string, before time.Time, limit int) ([]customerConversation, error) {
	rows, err := tx.Query(ctx, `SELECT v.conversation_id::text, v.channel, v.direction, v.started_at, v.ended_at, v.handled_by,
	      v.resolved_by, v.outcome, v.language, v.csat, v.first_contact_resolution, v.wait_seconds, v.talk_seconds, v.ai_seconds
	    FROM rpt_conversations v
	    WHERE v.customer_id IN (SELECT c.id FROM customers c WHERE c.id = $1 OR c.merged_into = $1) AND v.started_at < $2
	    ORDER BY v.started_at DESC LIMIT $3`, cid, before, limit)
	if err != nil {
		return nil, err
	}
	items := []customerConversation{}
	index := map[string]int{}
	ids := []string{}
	for rows.Next() {
		var c customerConversation
		if err := rows.Scan(&c.ConversationID, &c.Channel, &c.Direction, &c.StartedAt, &c.EndedAt, &c.HandledBy, &c.ResolvedBy,
			&c.Outcome, &c.Language, &c.CSAT, &c.FirstContact, &c.WaitSeconds, &c.TalkSeconds, &c.AISeconds); err != nil {
			rows.Close()
			return nil, err
		}
		c.Segments = []convSegment{}
		index[c.ConversationID] = len(items)
		ids = append(ids, c.ConversationID)
		items = append(items, c)
	}
	rows.Close()
	if err := rows.Err(); err != nil || len(ids) == 0 {
		return items, err
	}
	srows, err := tx.Query(ctx, `SELECT conversation_id::text, kind, handler, started_at, ended_at, outcome
	    FROM rpt_conversation_segments WHERE conversation_id = ANY($1::uuid[]) ORDER BY conversation_id, seq`, ids)
	if err != nil {
		return nil, err
	}
	defer srows.Close()
	for srows.Next() {
		var id string
		var g convSegment
		if err := srows.Scan(&id, &g.Kind, &g.Handler, &g.StartedAt, &g.EndedAt, &g.Outcome); err != nil {
			return nil, err
		}
		if i, ok := index[id]; ok {
			items[i].Segments = append(items[i].Segments, g)
		}
	}
	return items, srows.Err()
}
