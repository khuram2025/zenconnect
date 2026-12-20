package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// --- saved reports (report builder) ----------------------------------------------

// SavedReport is a report someone built and saved.
type SavedReport struct {
	ID          string          `json:"id"`
	Name        string          `json:"name"`
	Description *string         `json:"description"`
	Spec        json.RawMessage `json:"query"`
	Chart       json.RawMessage `json:"chart,omitempty"`
	Visibility  string          `json:"visibility"`
	OwnerID     string          `json:"owner_id"`
	CreatedAt   time.Time       `json:"created_at"`
	UpdatedAt   time.Time       `json:"updated_at"`
}

const savedCols = `id::text, name, description, spec, chart, visibility, owner_id, created_at, updated_at`

func scanSaved(r pgx.Row) (SavedReport, error) {
	var s SavedReport
	err := r.Scan(&s.ID, &s.Name, &s.Description, &s.Spec, &s.Chart, &s.Visibility, &s.OwnerID, &s.CreatedAt, &s.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return s, ErrNotFound
	}
	return s, err
}

// ListSaved lists saved reports visible to user (tenant-wide ones and their own).
func (s *Store) ListSaved(ctx context.Context, tid, user string, limit int, after string) ([]SavedReport, error) {
	var out []SavedReport
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+savedCols+` FROM rpt_saved_reports
		    WHERE (visibility = 'tenant' OR owner_id = $1) AND name > $2 ORDER BY name LIMIT $3`, user, after, limit)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (SavedReport, error) { return scanSaved(r) })
		return err
	})
	return out, err
}

// GetSaved reads one saved report visible to user.
func (s *Store) GetSaved(ctx context.Context, tid, user, id string) (SavedReport, error) {
	var out SavedReport
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		out, err = scanSaved(tx.QueryRow(ctx, `SELECT `+savedCols+` FROM rpt_saved_reports
		    WHERE id::text = $1 AND (visibility = 'tenant' OR owner_id = $2)`, id, user))
		return err
	})
	return out, err
}

// CreateSaved inserts a saved report.
func (s *Store) CreateSaved(ctx context.Context, tid string, r SavedReport) (SavedReport, error) {
	var out SavedReport
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		out, err = scanSaved(tx.QueryRow(ctx, `INSERT INTO rpt_saved_reports (tenant_id, name, description, spec, chart, visibility, owner_id)
		    VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING `+savedCols, tid, r.Name, r.Description, r.Spec, nullJSON(r.Chart), r.Visibility, r.OwnerID))
		return err
	})
	if isUnique(err) {
		return out, ErrConflict
	}
	return out, err
}

// UpdateSaved replaces a saved report's fields. Only the owner or an admin may (checked by caller via canEdit).
func (s *Store) UpdateSaved(ctx context.Context, tid string, r SavedReport, user string, admin bool) (SavedReport, error) {
	var out SavedReport
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		out, err = scanSaved(tx.QueryRow(ctx, `UPDATE rpt_saved_reports SET name = $2, description = $3, spec = $4, chart = $5,
		    visibility = $6, updated_at = now() WHERE id::text = $1 AND (owner_id = $7 OR $8) RETURNING `+savedCols,
			r.ID, r.Name, r.Description, r.Spec, nullJSON(r.Chart), r.Visibility, user, admin))
		return err
	})
	if isUnique(err) {
		return out, ErrConflict
	}
	return out, err
}

// DeleteSaved deletes a saved report owned by user (or any, for admins).
func (s *Store) DeleteSaved(ctx context.Context, tid, id, user string, admin bool) error {
	return s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `DELETE FROM rpt_saved_reports WHERE id::text = $1 AND (owner_id = $2 OR $3)`, id, user, admin)
		if err == nil && ct.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	})
}

// --- custom dashboards --------------------------------------------------------------

// CustomDashboard is a dashboard someone built.
type CustomDashboard struct {
	ID          string          `json:"id"`
	Name        string          `json:"name"`
	Description *string         `json:"description"`
	Widgets     json.RawMessage `json:"widgets"`
	Visibility  string          `json:"visibility"`
	OwnerID     string          `json:"owner_id"`
	CreatedAt   time.Time       `json:"created_at"`
	UpdatedAt   time.Time       `json:"updated_at"`
}

const dashCols = `id::text, name, description, widgets, visibility, owner_id, created_at, updated_at`

func scanDash(r pgx.Row) (CustomDashboard, error) {
	var d CustomDashboard
	err := r.Scan(&d.ID, &d.Name, &d.Description, &d.Widgets, &d.Visibility, &d.OwnerID, &d.CreatedAt, &d.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return d, ErrNotFound
	}
	return d, err
}

// ListDashboards lists custom dashboards visible to user.
func (s *Store) ListDashboards(ctx context.Context, tid, user string) ([]CustomDashboard, error) {
	var out []CustomDashboard
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+dashCols+` FROM rpt_dashboards WHERE visibility = 'tenant' OR owner_id = $1 ORDER BY name LIMIT 200`, user)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (CustomDashboard, error) { return scanDash(r) })
		return err
	})
	return out, err
}

// GetDashboard reads one custom dashboard.
func (s *Store) GetDashboard(ctx context.Context, tid, user, id string) (CustomDashboard, error) {
	var out CustomDashboard
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		out, err = scanDash(tx.QueryRow(ctx, `SELECT `+dashCols+` FROM rpt_dashboards WHERE id::text = $1 AND (visibility = 'tenant' OR owner_id = $2)`, id, user))
		return err
	})
	return out, err
}

// SaveDashboard inserts (empty ID) or updates a custom dashboard.
func (s *Store) SaveDashboard(ctx context.Context, tid string, d CustomDashboard, user string, admin bool) (CustomDashboard, error) {
	var out CustomDashboard
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		if d.ID == "" {
			out, err = scanDash(tx.QueryRow(ctx, `INSERT INTO rpt_dashboards (tenant_id, name, description, widgets, visibility, owner_id)
			    VALUES ($1, $2, $3, $4, $5, $6) RETURNING `+dashCols, tid, d.Name, d.Description, d.Widgets, d.Visibility, user))
			return err
		}
		out, err = scanDash(tx.QueryRow(ctx, `UPDATE rpt_dashboards SET name = $2, description = $3, widgets = $4, visibility = $5,
		    updated_at = now() WHERE id::text = $1 AND (owner_id = $6 OR $7) RETURNING `+dashCols,
			d.ID, d.Name, d.Description, d.Widgets, d.Visibility, user, admin))
		return err
	})
	if isUnique(err) {
		return out, ErrConflict
	}
	return out, err
}

// DeleteDashboard deletes a custom dashboard.
func (s *Store) DeleteDashboard(ctx context.Context, tid, id, user string, admin bool) error {
	return s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `DELETE FROM rpt_dashboards WHERE id::text = $1 AND (owner_id = $2 OR $3)`, id, user, admin)
		if err == nil && ct.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	})
}

// --- schedules -------------------------------------------------------------------------

// Schedule delivers a report on a timetable.
type Schedule struct {
	ID         string          `json:"id"`
	Name       string          `json:"name"`
	Report     json.RawMessage `json:"report"`
	Period     string          `json:"period"`
	Format     string          `json:"format"`
	Frequency  string          `json:"frequency"`
	AtTime     string          `json:"at_time"`
	Weekday    *int            `json:"weekday"`
	MonthDay   *int            `json:"month_day"`
	TimeZone   string          `json:"time_zone"`
	Recipients []string        `json:"recipients"`
	Enabled    bool            `json:"enabled"`
	NextRunAt  *time.Time      `json:"next_run_at"`
	LastRunAt  *time.Time      `json:"last_run_at"`
	LastStatus *string         `json:"last_status"`
	OwnerID    string          `json:"owner_id"`
	CreatedAt  time.Time       `json:"created_at"`
	UpdatedAt  time.Time       `json:"updated_at"`
}

const schedCols = `id::text, name, report, period, format, frequency, to_char(at_time, 'HH24:MI'), weekday, month_day, time_zone,
  recipients, enabled, next_run_at, last_run_at, last_status, owner_id, created_at, updated_at`

func scanSched(r pgx.Row) (Schedule, error) {
	var s Schedule
	var wd, md *int16
	err := r.Scan(&s.ID, &s.Name, &s.Report, &s.Period, &s.Format, &s.Frequency, &s.AtTime, &wd, &md, &s.TimeZone,
		&s.Recipients, &s.Enabled, &s.NextRunAt, &s.LastRunAt, &s.LastStatus, &s.OwnerID, &s.CreatedAt, &s.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return s, ErrNotFound
	}
	if wd != nil {
		v := int(*wd)
		s.Weekday = &v
	}
	if md != nil {
		v := int(*md)
		s.MonthDay = &v
	}
	if s.Recipients == nil {
		s.Recipients = []string{}
	}
	return s, err
}

// ListSchedules lists the tenant's schedules.
func (s *Store) ListSchedules(ctx context.Context, tid string) ([]Schedule, error) {
	var out []Schedule
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+schedCols+` FROM rpt_schedules ORDER BY name LIMIT 500`)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Schedule, error) { return scanSched(r) })
		return err
	})
	return out, err
}

// GetSchedule reads one schedule.
func (s *Store) GetSchedule(ctx context.Context, tid, id string) (Schedule, error) {
	var out Schedule
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		out, err = scanSched(tx.QueryRow(ctx, `SELECT `+schedCols+` FROM rpt_schedules WHERE id::text = $1`, id))
		return err
	})
	return out, err
}

// SaveSchedule inserts (empty ID) or updates a schedule.
func (s *Store) SaveSchedule(ctx context.Context, tid string, sc Schedule) (Schedule, error) {
	var out Schedule
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		if sc.ID == "" {
			out, err = scanSched(tx.QueryRow(ctx, `INSERT INTO rpt_schedules (tenant_id, name, report, period, format, frequency, at_time,
			    weekday, month_day, time_zone, recipients, enabled, next_run_at, owner_id)
			    VALUES ($1, $2, $3, $4, $5, $6, $7::time, $8, $9, $10, $11, $12, $13, $14) RETURNING `+schedCols,
				tid, sc.Name, sc.Report, sc.Period, sc.Format, sc.Frequency, sc.AtTime, sc.Weekday, sc.MonthDay, sc.TimeZone,
				sc.Recipients, sc.Enabled, sc.NextRunAt, sc.OwnerID))
			return err
		}
		out, err = scanSched(tx.QueryRow(ctx, `UPDATE rpt_schedules SET name = $2, report = $3, period = $4, format = $5, frequency = $6,
		    at_time = $7::time, weekday = $8, month_day = $9, time_zone = $10, recipients = $11, enabled = $12, next_run_at = $13,
		    updated_at = now() WHERE id::text = $1 RETURNING `+schedCols,
			sc.ID, sc.Name, sc.Report, sc.Period, sc.Format, sc.Frequency, sc.AtTime, sc.Weekday, sc.MonthDay, sc.TimeZone,
			sc.Recipients, sc.Enabled, sc.NextRunAt))
		return err
	})
	if isUnique(err) {
		return out, ErrConflict
	}
	return out, err
}

// DeleteSchedule deletes a schedule.
func (s *Store) DeleteSchedule(ctx context.Context, tid, id string) error {
	return s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		ct, err := tx.Exec(ctx, `DELETE FROM rpt_schedules WHERE id::text = $1`, id)
		if err == nil && ct.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	})
}

// ClaimSchedule locks a due schedule, moves its next run forward and records a
// running run, all in one transaction (two instances never run it twice).
// It returns ErrNotFound when the schedule is no longer due or is locked.
func (s *Store) ClaimSchedule(ctx context.Context, tid, id string, next func(Schedule) (*time.Time, error), title string) (Schedule, string, error) {
	var sc Schedule
	var runID string
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		sc, err = scanSched(tx.QueryRow(ctx, `SELECT `+schedCols+` FROM rpt_schedules
		    WHERE id::text = $1 AND enabled AND next_run_at <= now() FOR UPDATE SKIP LOCKED`, id))
		if err != nil {
			return err
		}
		n, err := next(sc)
		if err != nil {
			// A schedule that can no longer be computed is switched off.
			_, err2 := tx.Exec(ctx, `UPDATE rpt_schedules SET enabled = false, last_status = $2 WHERE id::text = $1`, id, "disabled: "+err.Error())
			if err2 != nil {
				return err2
			}
			return ErrNotFound
		}
		if _, err := tx.Exec(ctx, `UPDATE rpt_schedules SET next_run_at = $2, last_run_at = now(), last_status = 'running' WHERE id::text = $1`, id, n); err != nil {
			return err
		}
		if title == "" {
			title = sc.Name
		}
		return tx.QueryRow(ctx, `INSERT INTO rpt_runs (tenant_id, schedule_id, title, report, format, status, requested_by)
		    VALUES ($1, $2::uuid, $3, $4, $5, 'running', 'schedule') RETURNING id::text`, tid, id, title, sc.Report, sc.Format).Scan(&runID)
	})
	return sc, runID, err
}

// StartScheduleRun records a "run now" of a schedule without moving its timetable.
func (s *Store) StartScheduleRun(ctx context.Context, tid, id, user string) (Schedule, string, error) {
	var sc Schedule
	var runID string
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		if sc, err = scanSched(tx.QueryRow(ctx, `SELECT `+schedCols+` FROM rpt_schedules WHERE id::text = $1`, id)); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE rpt_schedules SET last_run_at = now(), last_status = 'running' WHERE id::text = $1`, id); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `INSERT INTO rpt_runs (tenant_id, schedule_id, title, report, format, status, requested_by)
		    VALUES ($1, $2::uuid, $3, $4, $5, 'running', $6) RETURNING id::text`, tid, id, sc.Name, sc.Report, sc.Format, user).Scan(&runID)
	})
	return sc, runID, err
}

// UnknownRecipients returns the addresses that are neither an active user of
// the tenant nor in one of the allowed domains (reports never go to arbitrary
// outside addresses).
func (s *Store) UnknownRecipients(ctx context.Context, tid string, emails, allowedDomains []string) ([]string, error) {
	var known map[string]bool
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT email FROM web_users WHERE tenant_id = app_current_tenant() AND NOT disabled AND email = ANY($1)`, emails)
		if err != nil {
			return err
		}
		list, err := pgx.CollectRows(rows, pgx.RowTo[string])
		known = make(map[string]bool, len(list))
		for _, e := range list {
			known[e] = true
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range emails {
		if known[e] {
			continue
		}
		ok := false
		if at := strings.LastIndexByte(e, '@'); at >= 0 {
			dom := e[at+1:]
			for _, d := range allowedDomains {
				if strings.EqualFold(dom, d) {
					ok = true
				}
			}
		}
		if !ok {
			out = append(out, e)
		}
	}
	return out, nil
}

// --- runs (generated files) ------------------------------------------------------------

// Run is a generated report file.
type Run struct {
	ID            string          `json:"id"`
	ScheduleID    *string         `json:"schedule_id"`
	Title         string          `json:"title"`
	Report        json.RawMessage `json:"report"`
	Format        string          `json:"format"`
	Status        string          `json:"status"`
	PeriodFrom    *time.Time      `json:"period_from"`
	PeriodTo      *time.Time      `json:"period_to"`
	RowCount      *int            `json:"row_count"`
	Filename      *string         `json:"filename"`
	ContentType   *string         `json:"content_type"`
	SizeBytes     *int            `json:"size_bytes"`
	Error         *string         `json:"error"`
	DeliveredTo   []string        `json:"delivered_to"`
	DeliveryError *string         `json:"delivery_error"`
	RequestedBy   string          `json:"requested_by"`
	StartedAt     time.Time       `json:"started_at"`
	FinishedAt    *time.Time      `json:"finished_at"`
}

const runCols = `id::text, schedule_id::text, title, report, format, status, period_from, period_to, row_count, filename,
  content_type, size_bytes, error, delivered_to, delivery_error, requested_by, started_at, finished_at`

func scanRun(r pgx.Row) (Run, error) {
	var x Run
	err := r.Scan(&x.ID, &x.ScheduleID, &x.Title, &x.Report, &x.Format, &x.Status, &x.PeriodFrom, &x.PeriodTo, &x.RowCount,
		&x.Filename, &x.ContentType, &x.SizeBytes, &x.Error, &x.DeliveredTo, &x.DeliveryError, &x.RequestedBy, &x.StartedAt, &x.FinishedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return x, ErrNotFound
	}
	return x, err
}

// CreateRun records an on-request run.
func (s *Store) CreateRun(ctx context.Context, tid, title string, report json.RawMessage, format, user string) (string, error) {
	var id string
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `INSERT INTO rpt_runs (tenant_id, title, report, format, status, requested_by)
		    VALUES ($1, $2, $3, $4, 'running', $5) RETURNING id::text`, tid, title, report, format, user).Scan(&id)
	})
	return id, err
}

// FinishRun stores the result of a run.
func (s *Store) FinishRun(ctx context.Context, tid, id string, from, to *time.Time, rows int, filename, ctype string, content []byte, runErr string) error {
	status := "succeeded"
	var errv any
	if runErr != "" {
		status, errv = "failed", runErr
	}
	return s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `UPDATE rpt_runs SET status = $2, period_from = $3, period_to = $4, row_count = $5, filename = $6,
		    content_type = $7, content = $8, size_bytes = $9, error = $10, finished_at = now() WHERE id::text = $1`,
			id, status, from, to, rows, filename, ctype, content, len(content), errv); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE rpt_schedules SET last_status = $2 WHERE id = (SELECT schedule_id FROM rpt_runs WHERE id::text = $1)`, id, status)
		return err
	})
}

// SetDelivery records who a run was sent to.
func (s *Store) SetDelivery(ctx context.Context, tid, id string, to []string, deliveryErr string) error {
	var e any
	if deliveryErr != "" {
		e = deliveryErr
	}
	if to == nil {
		to = []string{}
	}
	return s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE rpt_runs SET delivered_to = $2, delivery_error = $3 WHERE id::text = $1`, id, to, e)
		return err
	})
}

// ListRuns lists runs, newest first; requestedBy (when not empty) keeps only that person's.
func (s *Store) ListRuns(ctx context.Context, tid string, scheduleID string, limit int, before *time.Time, requestedBy string) ([]Run, error) {
	var out []Run
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+runCols+` FROM rpt_runs WHERE ($1 = '' OR schedule_id::text = $1)
		    AND ($2::timestamptz IS NULL OR started_at < $2) AND ($4 = '' OR requested_by = $4)
		    ORDER BY started_at DESC LIMIT $3`, scheduleID, before, limit, requestedBy)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Run, error) { return scanRun(r) })
		return err
	})
	return out, err
}

// GetRun reads one run's metadata.
func (s *Store) GetRun(ctx context.Context, tid, id string) (Run, error) {
	var out Run
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		out, err = scanRun(tx.QueryRow(ctx, `SELECT `+runCols+` FROM rpt_runs WHERE id::text = $1`, id))
		return err
	})
	return out, err
}

// RunContent reads a run's file.
func (s *Store) RunContent(ctx context.Context, tid, id string) (Run, []byte, error) {
	var out Run
	var content []byte
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		var err error
		if out, err = scanRun(tx.QueryRow(ctx, `SELECT `+runCols+` FROM rpt_runs WHERE id::text = $1`, id)); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `SELECT content FROM rpt_runs WHERE id::text = $1`, id).Scan(&content)
	})
	return out, content, err
}

// --- questions -------------------------------------------------------------------------

// Question is one plain-language question and what was done with it.
type Question struct {
	ID              string          `json:"id"`
	UserID          string          `json:"user_id"`
	Question        string          `json:"question"`
	Status          string          `json:"status"`
	Spec            json.RawMessage `json:"query,omitempty"`
	Explanation     *string         `json:"explanation"`
	RowCount        *int            `json:"row_count"`
	Narrative       *string         `json:"narrative"`
	NarrativeSource *string         `json:"narrative_source"`
	Provider        *string         `json:"provider"`
	Model           *string         `json:"model"`
	Error           *string         `json:"error"`
	LatencyMS       *int            `json:"latency_ms"`
	CreatedAt       time.Time       `json:"created_at"`
}

// SaveQuestion records a question.
func (s *Store) SaveQuestion(ctx context.Context, tid string, q Question) (string, error) {
	var id string
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `INSERT INTO rpt_questions (tenant_id, user_id, question, status, spec, explanation, row_count,
		    narrative, narrative_source, provider, model, error, latency_ms)
		    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id::text`,
			tid, q.UserID, q.Question, q.Status, nullJSON(q.Spec), q.Explanation, q.RowCount, q.Narrative, q.NarrativeSource,
			q.Provider, q.Model, q.Error, q.LatencyMS).Scan(&id)
	})
	return id, err
}

// ListQuestions lists recent questions (a user's own, or everyone's for admins).
func (s *Store) ListQuestions(ctx context.Context, tid, user string, all bool, limit int) ([]Question, error) {
	var out []Question
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id::text, user_id, question, status, spec, explanation, row_count, narrative,
		    narrative_source, provider, model, error, latency_ms, created_at FROM rpt_questions
		    WHERE $1 OR user_id = $2 ORDER BY created_at DESC LIMIT $3`, all, user, limit)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Question, error) {
			var q Question
			err := r.Scan(&q.ID, &q.UserID, &q.Question, &q.Status, &q.Spec, &q.Explanation, &q.RowCount, &q.Narrative,
				&q.NarrativeSource, &q.Provider, &q.Model, &q.Error, &q.LatencyMS, &q.CreatedAt)
			return q, err
		})
		return err
	})
	return out, err
}

// --- reference data for the AI prompt and the UI's filter pickers ---------------------------

// Entity is a queue or agent the tenant has.
type Entity struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Label string `json:"label"`
	Extra string `json:"extra,omitempty"`
}

// Entities lists the tenant's queues and agents (at most 500 each).
func (s *Store) Entities(ctx context.Context, tid string) (queues, agents []Entity, err error) {
	err = s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id::text, name, display_name, number FROM acd_queues ORDER BY name LIMIT 500`)
		if err != nil {
			return err
		}
		queues, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Entity, error) {
			var e Entity
			return e, r.Scan(&e.ID, &e.Name, &e.Label, &e.Extra)
		})
		if err != nil {
			return err
		}
		rows, err = tx.Query(ctx, `SELECT a.id::text, coalesce(s.username, ''), a.display_name, ''
		    FROM acd_agents a LEFT JOIN sip_subscribers s ON s.id = a.sip_subscriber_id ORDER BY a.display_name LIMIT 500`)
		if err != nil {
			return err
		}
		agents, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Entity, error) {
			var e Entity
			return e, r.Scan(&e.ID, &e.Name, &e.Label, &e.Extra)
		})
		return err
	})
	return
}

// Purge deletes report facts, runs and questions older than the tenant's retention.
func (s *Store) Purge(ctx context.Context, tid string) (int64, error) {
	var n int64
	err := s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		st, err := GetSettings(ctx, tx)
		if err != nil {
			return err
		}
		cut := time.Now().AddDate(0, 0, -st.RetentionDays)
		for _, q := range []string{
			`DELETE FROM rpt_queue_legs WHERE tenant_id = $1 AND leg_started_at < $2`,
			`DELETE FROM rpt_offers WHERE tenant_id = $1 AND offered_at < $2`,
			`DELETE FROM rpt_agent_states WHERE tenant_id = $1 AND ended_at < $2`,
			`DELETE FROM rpt_calls WHERE tenant_id = $1 AND started_at < $2`,
			`DELETE FROM rpt_ai_sessions WHERE tenant_id = $1 AND started_at < $2`,
			`DELETE FROM rpt_qa_evaluations WHERE tenant_id = $1 AND evaluated_at < $2`,
			`DELETE FROM rpt_questions WHERE tenant_id = $1 AND created_at < $2`,
		} {
			ct, err := tx.Exec(ctx, q, tid, cut)
			if err != nil {
				return err
			}
			n += ct.RowsAffected()
		}
		// Generated files are kept 30 days.
		ct, err := tx.Exec(ctx, `DELETE FROM rpt_runs WHERE tenant_id = $1 AND started_at < now() - interval '30 days'`, tid)
		n += ct.RowsAffected()
		return err
	})
	return n, err
}

func nullJSON(b json.RawMessage) any {
	if len(b) == 0 || string(b) == "null" {
		return nil
	}
	return []byte(b)
}

// SupervisorScope is what a supervisor may see when the company limits supervisors to their own queues
// (migration 115, access_supervisor_scope): ok is false for the whole company. Agents are the acd agent ids
// of the extensions.
func (s *Store) SupervisorScope(ctx context.Context, tid, user string) (ok bool, queues, extensions, agents []string, err error) {
	err = s.InTenant(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT x.scoped, x.queue_ids::text[], x.extensions,
		    coalesce((SELECT array_agg(a.id::text ORDER BY a.id) FROM acd_agents a JOIN sip_subscribers u ON u.id = a.sip_subscriber_id
		               WHERE u.username = ANY (x.extensions)), '{}')
		  FROM access_supervisor_scope($1::uuid) x`, user).Scan(&ok, &queues, &extensions, &agents)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		// Not a person of this company (a service's or a test's token): the company rule does not apply.
		return false, nil, nil, nil, nil
	}
	return
}
