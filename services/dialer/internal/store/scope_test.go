package store

import (
	"context"
	"testing"

	"github.com/jackc/pgx/v5"
)

// Which campaigns a supervisor limited to their own queues sees (migration 115).
func TestSupervisorQueues(t *testing.T) {
	s, a := open(t)
	ctx := context.Background()
	tid := tenant(t, a)
	id := func(sql string, args ...any) string {
		t.Helper()
		var v string
		if err := a.QueryRow(ctx, sql, args...).Scan(&v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	id(`INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name)
	  SELECT id, '1003', sip_domain, repeat('0', 32), repeat('0', 32), 'Boss' FROM tenants WHERE id = $1 RETURNING id::text`, tid)
	boss := id(`INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id)
	  SELECT tenant_id, 'boss@' || domain, 'Boss', '$argon2id$dummy', ARRAY['supervisor'], id FROM sip_subscribers
	   WHERE tenant_id = $1 AND username = '1003' RETURNING id::text`, tid)
	sales := id(`INSERT INTO acd_queues (tenant_id, name, display_name, number, supervisor_extensions)
	  VALUES ($1, 'sales', 'Sales', '8000', '{1003}') RETURNING id::text`, tid)
	support := id(`INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1, 'support', 'Support', '8001') RETURNING id::text`, tid)
	for name, q := range map[string]string{"ours": sales, "theirs": support} {
		c := newCampaign(name, "progressive")
		c.QueueID = q
		if err := s.CreateCampaign(ctx, tid, c); err != nil {
			t.Fatal(err)
		}
		if got, err := s.CampaignQueue(ctx, tid, c.ID); err != nil || got != q {
			t.Fatalf("queue of %s: %q %v", name, got, err)
		}
	}

	if limited, _, err := s.SupervisorQueues(ctx, tid, boss); err != nil || limited {
		t.Fatalf("rule company: %v %v", limited, err)
	}
	if limited, _, err := s.SupervisorQueues(ctx, tid, sales); err != nil || limited { // nobody of this company
		t.Fatalf("unknown person: %v %v", limited, err)
	}
	if err := pgx.BeginFunc(ctx, a, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO access_policy (tenant_id, supervisors_see) VALUES ($1, 'own_queues')`, tid)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	limited, queues, err := s.SupervisorQueues(ctx, tid, boss)
	if err != nil || !limited || len(queues) != 1 || queues[0] != sales {
		t.Fatalf("rule own_queues: %v %v %v", limited, queues, err)
	}
	for _, x := range []struct {
		queues []string
		want   int
	}{{nil, 2}, {queues, 1}, {[]string{}, 0}} {
		cs, _, err := s.ListCampaigns(ctx, tid, x.queues, "", 10, "")
		if err != nil || len(cs) != x.want {
			t.Fatalf("campaigns for %v: %d %v, want %d", x.queues, len(cs), err, x.want)
		}
	}
}
