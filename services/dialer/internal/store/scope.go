package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// SupervisorQueues returns the queues of a supervisor limited to their own queues (migration 115, ADR 0035 section 8).
// limited is false for somebody who may see the whole company, or who is not one of its people.
func (s *Store) SupervisorQueues(ctx context.Context, tid, user string) (limited bool, queues []string, err error) {
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT scoped, queue_ids::text[] FROM access_supervisor_scope($1::uuid)`, user).Scan(&limited, &queues)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil, nil
	}
	return limited, queues, err
}

// CampaignQueue returns a campaign's queue, "" when it has none.
func (s *Store) CampaignQueue(ctx context.Context, tid, id string) (string, error) {
	c, err := s.GetCampaign(ctx, tid, id)
	if err != nil {
		return "", err
	}
	return c.QueueID, nil
}
