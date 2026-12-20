package store

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

// Reminders (build plan P4-06, migration 105): the schedule_reminder action writes chn_reminders, which
// channels owns and sends; a booking change cancels the booking's reminders. The quiet-hours rule is the SQL
// function chn_reminder_due, shared with channels.

// Reminder is what the action schedules.
type Reminder struct {
	ID             string     `json:"reminder_id"`
	Channel        string     `json:"channel"`
	To             string     `json:"-"`
	CustomerName   string     `json:"-"`
	Subject        string     `json:"-"`
	Text           string     `json:"-"`
	SendAt         time.Time  `json:"send_at"`
	DueAt          time.Time  `json:"due_at"`
	NotAfter       *time.Time `json:"not_after,omitempty"`
	RefObject      string     `json:"ref_object,omitempty"`
	RefID          string     `json:"ref_id,omitempty"`
	Status         string     `json:"status"`
	CreatedBy      string     `json:"-"`
	IdempotencyKey string     `json:"-"`
}

// Reminders is the part of the store the reminder actions use.
type Reminders interface {
	// ReminderDue applies the company's quiet hours to at.
	ReminderDue(ctx context.Context, tenantID string, at time.Time) (time.Time, error)
	// ScheduleReminder stores a reminder (source ai); an idempotency key already used returns the first one.
	ScheduleReminder(ctx context.Context, tenantID string, r Reminder) (Reminder, bool, error)
	// CancelRemindersFor cancels the scheduled reminders of a business record and returns how many.
	CancelRemindersFor(ctx context.Context, tenantID, refObject, refID, reason string) (int, error)
}

func (p *Postgres) ReminderDue(ctx context.Context, tenantID string, at time.Time) (time.Time, error) {
	var due time.Time
	err := p.inTenant(ctx, tenantID, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT chn_reminder_due($1)`, at).Scan(&due)
	})
	return due, err
}

func (p *Postgres) ScheduleReminder(ctx context.Context, tenantID string, r Reminder) (Reminder, bool, error) {
	created := false
	err := p.inTenant(ctx, tenantID, func(tx pgx.Tx) error {
		cols := `id::text, channel, send_at, due_at, not_after, coalesce(ref_object, ''), coalesce(ref_id, ''), status`
		scan := func(row pgx.Row) error {
			return row.Scan(&r.ID, &r.Channel, &r.SendAt, &r.DueAt, &r.NotAfter, &r.RefObject, &r.RefID, &r.Status)
		}
		err := scan(tx.QueryRow(ctx, `INSERT INTO chn_reminders (tenant_id, channel, to_address, customer_name, subject, text,
		    send_at, due_at, not_after, ref_object, ref_id, source, created_by, idempotency_key)
		  VALUES ($1, $2, $3, nullif($4, ''), nullif($5, ''), $6, $7, chn_reminder_due($7), $8, nullif($9, ''), nullif($10, ''),
		    'ai', nullif($11, ''), nullif($12, ''))
		  ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING `+cols,
			tenantID, r.Channel, r.To, r.CustomerName, r.Subject, r.Text, r.SendAt, r.NotAfter, r.RefObject, r.RefID, r.CreatedBy, r.IdempotencyKey))
		if errors.Is(err, pgx.ErrNoRows) && r.IdempotencyKey != "" {
			return scan(tx.QueryRow(ctx, `SELECT `+cols+` FROM chn_reminders WHERE idempotency_key = $1`, r.IdempotencyKey))
		}
		created = err == nil
		return err
	})
	return r, created, err
}

func (p *Postgres) CancelRemindersFor(ctx context.Context, tenantID, refObject, refID, reason string) (int, error) {
	var n int64
	err := p.inTenant(ctx, tenantID, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE chn_reminders SET status = 'cancelled', reason = left($3, 300), updated_at = now()
		  WHERE status = 'scheduled' AND ref_object = $1 AND ref_id = $2`, refObject, refID, reason)
		n = tag.RowsAffected()
		return err
	})
	return int(n), err
}

// memReminders keeps reminders in memory (tests). No quiet hours.
type memReminders struct {
	mu   sync.Mutex
	rows []memReminder
	n    int
}

type memReminder struct {
	tid string
	r   Reminder
}

func (m *Memory) remindersState() *memReminders {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.rem == nil {
		m.rem = &memReminders{}
	}
	return m.rem
}

func (m *Memory) ReminderDue(_ context.Context, _ string, at time.Time) (time.Time, error) {
	return at, nil
}

func (m *Memory) ScheduleReminder(_ context.Context, tenantID string, r Reminder) (Reminder, bool, error) {
	s := m.remindersState()
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, x := range s.rows {
		if x.tid == tenantID && r.IdempotencyKey != "" && x.r.IdempotencyKey == r.IdempotencyKey {
			return x.r, false, nil
		}
	}
	s.n++
	r.ID = fmt.Sprintf("00000000-0000-4000-8000-%012d", s.n)
	r.DueAt, r.Status = r.SendAt, "scheduled"
	s.rows = append(s.rows, memReminder{tid: tenantID, r: r})
	return r, true, nil
}

func (m *Memory) CancelRemindersFor(_ context.Context, tenantID, refObject, refID, _ string) (int, error) {
	s := m.remindersState()
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for i, x := range s.rows {
		if x.tid == tenantID && x.r.Status == "scheduled" && x.r.RefObject == refObject && x.r.RefID == refID {
			s.rows[i].r.Status = "cancelled"
			n++
		}
	}
	return n, nil
}

// MemReminders returns a company's reminders in memory (tests).
func (m *Memory) MemReminders(tenantID string) []Reminder {
	s := m.remindersState()
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Reminder
	for _, x := range s.rows {
		if x.tid == tenantID {
			out = append(out, x.r)
		}
	}
	return out
}
