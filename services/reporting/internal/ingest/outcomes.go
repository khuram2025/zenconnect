package ingest

import (
	"context"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
)

// OutcomeStore keeps rpt_call_outcomes (migration 109) filled: for every finished call it stores who answered,
// when and the talk time (rpt_call_outcome), with the call-record values they were worked out from, so long
// report periods read stored rows instead of working out every call again. Reports use a stored row only while
// those values still match (semantic callQueue), and the migration's triggers remove rows whose facts change,
// so this only makes reports faster, never different.
type OutcomeStore struct {
	DB     *store.Store
	Log    *slog.Logger
	Batch  int           // calls per company per round (default 20000)
	Settle time.Duration // how long after the call ended (default 2 minutes: late call events)
}

// outcomeFillSQL picks the newest finished calls with no stored outcome, or one worked out from other values,
// one row per call id (the report source can repeat an id; the newest record wins every round, so a repeated id
// cannot flip between two outcomes), and stores their outcome.
var outcomeFillSQL = `WITH calls AS (
    SELECT DISTINCT ON (c.call_uuid) c.tenant_id, c.call_uuid, c.destination_number, c.caller_extension,
           c.answer_stamp, c.end_stamp, c.billsec, c.start_stamp
      FROM ` + semantic.AggregateCalls + `
     WHERE c.tenant_id = $1 AND c.end_stamp IS NOT NULL AND c.end_stamp < now() - make_interval(secs => $3)
     ORDER BY c.call_uuid, c.start_stamp DESC
  ), todo AS (
    SELECT k.* FROM calls k
      LEFT JOIN rpt_call_outcomes oc ON oc.tenant_id = k.tenant_id AND oc.call_uuid = k.call_uuid
     WHERE oc.call_uuid IS NULL
        OR oc.in_raw IS DISTINCT FROM k.destination_number OR oc.in_caller IS DISTINCT FROM k.caller_extension
        OR oc.in_answer IS DISTINCT FROM k.answer_stamp OR oc.in_end IS DISTINCT FROM k.end_stamp
        OR oc.in_bill IS DISTINCT FROM k.billsec
     ORDER BY k.start_stamp DESC
     LIMIT $2
  )
  INSERT INTO rpt_call_outcomes (tenant_id, call_uuid, in_raw, in_caller, in_answer, in_end, in_bill,
                                 destination, extension, queue_id, answered, answered_at, talk_seconds, computed_at)
  SELECT t.tenant_id, t.call_uuid, t.destination_number, t.caller_extension, t.answer_stamp, t.end_stamp, t.billsec,
         o.destination, o.extension, o.queue_id, o.answered, o.answered_at, o.talk_seconds, now()
    FROM todo t
    CROSS JOIN LATERAL rpt_call_outcome(t.tenant_id, t.call_uuid::text, t.destination_number, t.caller_extension,
                                        t.answer_stamp, t.end_stamp, t.billsec) o
  ON CONFLICT (tenant_id, call_uuid) DO UPDATE SET
    in_raw = EXCLUDED.in_raw, in_caller = EXCLUDED.in_caller, in_answer = EXCLUDED.in_answer, in_end = EXCLUDED.in_end,
    in_bill = EXCLUDED.in_bill, destination = EXCLUDED.destination, extension = EXCLUDED.extension,
    queue_id = EXCLUDED.queue_id, answered = EXCLUDED.answered, answered_at = EXCLUDED.answered_at,
    talk_seconds = EXCLUDED.talk_seconds, computed_at = EXCLUDED.computed_at`

// FillTenant stores one batch of outcomes in one company and returns how many it stored.
func (o *OutcomeStore) FillTenant(ctx context.Context, tid string) (int, error) {
	batch, settle := o.Batch, o.Settle
	if batch <= 0 {
		batch = 20000
	}
	if settle <= 0 {
		settle = 2 * time.Minute
	}
	n := 0
	err := o.DB.InTenant(ctx, tid, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, outcomeFillSQL, tid, batch, settle.Seconds())
		n = int(tag.RowsAffected())
		return err
	})
	return n, err
}

// RunOnce fills one batch per company and reports how many outcomes it stored.
func (o *OutcomeStore) RunOnce(ctx context.Context) (int, error) {
	tenants, err := o.DB.AllTenants(ctx)
	if err != nil {
		return 0, err
	}
	total := 0
	for _, tid := range tenants {
		n, err := o.FillTenant(ctx, tid)
		if err != nil {
			return total, err
		}
		if n > 0 {
			o.Log.Info("call outcomes stored", "tenant", tid, "calls", n)
		}
		total += n
	}
	return total, nil
}

// Loop runs RunOnce at once and then every interval; a round that stored something runs again after a second.
func (o *OutcomeStore) Loop(ctx context.Context, every time.Duration) {
	for {
		n, err := o.RunOnce(ctx)
		if err != nil && ctx.Err() == nil {
			o.Log.Warn("storing call outcomes failed", "err", err)
		}
		wait := every
		if err == nil && n > 0 {
			wait = time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}
