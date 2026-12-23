package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// Scope is what a supervisor limited to their own queues may see (migration 115, ADR 0035 section 8).
type Scope struct {
	Queues map[string]bool // queue ids
	Agents map[string]bool // the agents of those queues, with or without a phone, and the supervisor
}

// SupervisorScope returns nil for somebody who may see the whole company, or who is not one of its people.
func (s *Store) SupervisorScope(ctx context.Context, tid, user string) (*Scope, error) {
	var limited bool
	var queues, agents []string
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT x.scoped, x.queue_ids::text[],
		    ARRAY(SELECT a.id::text FROM acd_agents a LEFT JOIN sip_subscribers u ON u.id = a.sip_subscriber_id
		           WHERE u.username = ANY (x.extensions) OR a.user_id = $1::uuid
		              OR EXISTS (SELECT 1 FROM acd_queue_members m WHERE m.agent_id = a.id AND m.queue_id = ANY (x.queue_ids)))
		  FROM access_supervisor_scope($1::uuid) x`, user).Scan(&limited, &queues, &agents)
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !limited) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	sc := &Scope{Queues: map[string]bool{}, Agents: map[string]bool{}}
	for _, id := range queues {
		sc.Queues[id] = true
	}
	for _, id := range agents {
		sc.Agents[id] = true
	}
	return sc, nil
}
