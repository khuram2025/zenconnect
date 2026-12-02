// Package schedule produces report files: on request ("export this report")
// and on a timetable (daily, weekly, monthly), delivering them by e-mail when
// SMTP is configured and always keeping them for download for 30 days.
package schedule

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/export"
	"github.com/khuram2025/zenconnect/services/reporting/internal/report"
	"github.com/khuram2025/zenconnect/services/reporting/internal/semantic"
	"github.com/khuram2025/zenconnect/services/reporting/internal/store"
)

// ReportRef names what a schedule or export runs.
type ReportRef struct {
	Standard string              `json:"standard,omitempty"`
	SavedID  string              `json:"saved_id,omitempty"`
	Filters  map[string][]string `json:"filters,omitempty"`
	Grain    string              `json:"grain,omitempty"`
}

// Validate checks the reference shape (not that a saved report exists).
func (r ReportRef) Validate() error {
	if (r.Standard == "") == (r.SavedID == "") {
		return errors.New("give either standard (a standard report key) or saved_id")
	}
	if r.Standard != "" {
		if _, ok := report.StandardByKey(r.Standard); !ok {
			return fmt.Errorf("unknown standard report %q", r.Standard)
		}
	}
	return nil
}

// Publisher announces finished runs (zc.<tid>.report.run_completed).
type Publisher interface {
	Publish(ctx context.Context, tenantID, event, subject string, data map[string]any) error
}

// Runner builds files.
type Runner struct {
	Engine *report.Engine
	Store  *store.Store
	Mailer Mailer // nil = no e-mail
	Pub    Publisher
	Log    *slog.Logger
	// LinkBase, when set, is put in e-mails as <LinkBase>/<run id> for download.
	LinkBase string
	Now      func() time.Time
}

// File is a generated report.
type File struct {
	Title, Filename, ContentType string
	Content                      []byte
	Rows                         int
	From, To                     *time.Time
}

// Build runs a report and renders it. period is a preset or explicit period.
func (r *Runner) Build(ctx context.Context, tid, user string, ref ReportRef, per semantic.Period, tz, format string) (*File, error) {
	if _, ok := export.Formats[format]; !ok {
		return nil, fmt.Errorf("format must be csv or xlsx")
	}
	title, table, rng, err := r.table(ctx, tid, user, ref, per, tz)
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	if err := export.Write(&buf, format, table); err != nil {
		return nil, err
	}
	now := time.Now()
	if r.Now != nil {
		now = r.Now()
	}
	f := &File{Title: title, Filename: export.Filename(title, format, now), ContentType: export.Formats[format],
		Content: buf.Bytes(), Rows: len(table.Rows)}
	if rng != nil {
		f.From, f.To = &rng.From, &rng.To
	}
	return f, nil
}

func (r *Runner) table(ctx context.Context, tid, user string, ref ReportRef, per semantic.Period, tz string) (string, export.Table, *semantic.Range, error) {
	if ref.Standard != "" {
		std, ok := report.StandardByKey(ref.Standard)
		if !ok {
			return "", export.Table{}, nil, fmt.Errorf("unknown standard report %q", ref.Standard)
		}
		if std.List {
			lr, err := r.Engine.List(ctx, tid, report.ListRequest{Key: std.Key, Period: per, TimeZone: tz, Filters: ref.Filters, Export: true})
			if err != nil {
				return "", export.Table{}, nil, err
			}
			return std.Title, TableFromList(std.Title, lr), &lr.Period, nil
		}
		spec, err := std.SpecFor(report.Params{Period: per, TimeZone: tz, Grain: ref.Grain, Filters: ref.Filters})
		if err != nil {
			return "", export.Table{}, nil, err
		}
		res, err := r.Engine.Run(ctx, tid, spec, report.RunOptions{Export: true, Wait: time.Minute})
		if err != nil {
			return "", export.Table{}, nil, err
		}
		return std.Title, TableFromResult(std.Title, res), &res.Period, nil
	}
	saved, err := r.Store.GetSaved(ctx, tid, user, ref.SavedID)
	if err != nil {
		return "", export.Table{}, nil, err
	}
	spec, err := semantic.ParseSpec(saved.Spec)
	if err != nil {
		return "", export.Table{}, nil, err
	}
	if per.Preset != "" || per.From != "" {
		spec.Period = per
	}
	if tz != "" {
		spec.TimeZone = tz
	}
	spec.Limit = 0
	res, err := r.Engine.Run(ctx, tid, spec, report.RunOptions{Export: true, Wait: time.Minute})
	if err != nil {
		return "", export.Table{}, nil, err
	}
	return saved.Name, TableFromResult(saved.Name, res), &res.Period, nil
}

// TableFromResult turns an aggregate result into an export table (with a totals row).
func TableFromResult(title string, res *semantic.Result) export.Table {
	t := export.Table{Title: title}
	for _, c := range res.Columns {
		label := c.Label
		if c.Unit == semantic.UnitSeconds {
			label += " (s)"
		}
		t.Columns = append(t.Columns, export.Column{Key: c.Key, Label: label})
	}
	t.Rows = append(t.Rows, res.Rows...)
	if len(res.Spec.Dimensions) > 0 && len(res.Rows) > 1 {
		tot := map[string]any{}
		for k, v := range res.Totals {
			tot[k] = v
		}
		tot[res.Columns[0].Key] = "Total"
		t.Rows = append(t.Rows, tot)
	}
	return t
}

// TableFromList turns a list page into an export table.
func TableFromList(title string, lr *report.ListResult) export.Table {
	t := export.Table{Title: title}
	for _, c := range lr.Columns {
		label := c.Label
		if c.Unit == semantic.UnitSeconds {
			label += " (s)"
		}
		t.Columns = append(t.Columns, export.Column{Key: c.Key, Label: label})
	}
	t.Rows = lr.Items
	return t
}

// --- timetable ---------------------------------------------------------------------

// Timetable is when a schedule runs.
type Timetable struct {
	Frequency string // daily, weekly, monthly
	AtTime    string // HH:MM local
	Weekday   *int   // 0 = Sunday (weekly)
	MonthDay  *int   // 1-28 (monthly)
	TimeZone  string
}

// Validate checks a timetable.
func (t Timetable) Validate() error {
	if _, err := time.Parse("15:04", t.AtTime); err != nil {
		return errors.New("at_time must be HH:MM")
	}
	if _, err := time.LoadLocation(t.TimeZone); err != nil || t.TimeZone == "" || t.TimeZone == "Local" {
		return errors.New("unknown time_zone")
	}
	switch t.Frequency {
	case "daily":
	case "weekly":
		if t.Weekday == nil || *t.Weekday < 0 || *t.Weekday > 6 {
			return errors.New("weekly schedules need weekday 0-6 (0 = Sunday)")
		}
	case "monthly":
		if t.MonthDay == nil || *t.MonthDay < 1 || *t.MonthDay > 28 {
			return errors.New("monthly schedules need month_day 1-28")
		}
	default:
		return errors.New("frequency must be daily, weekly or monthly")
	}
	return nil
}

// Next returns the first run time strictly after `after`.
func (t Timetable) Next(after time.Time) (time.Time, error) {
	if err := t.Validate(); err != nil {
		return time.Time{}, err
	}
	loc, _ := time.LoadLocation(t.TimeZone)
	hm, _ := time.Parse("15:04", t.AtTime)
	a := after.In(loc)
	for i := 0; i < 400; i++ {
		d := time.Date(a.Year(), a.Month(), a.Day()+i, hm.Hour(), hm.Minute(), 0, 0, loc)
		if !d.After(after) {
			continue
		}
		switch t.Frequency {
		case "weekly":
			if int(d.Weekday()) != *t.Weekday {
				continue
			}
		case "monthly":
			if d.Day() != *t.MonthDay {
				continue
			}
		}
		return d, nil
	}
	return time.Time{}, errors.New("no next run within 400 days")
}

// SchedulePresets are the periods a schedule may report on.
var SchedulePresets = []string{"yesterday", "last_week", "last_month", "last_7_days", "last_30_days", "today", "this_week", "this_month"}

// --- running due schedules ---------------------------------------------------------

// RunDue runs every due schedule once. It is called by the scheduler loop.
func (r *Runner) RunDue(ctx context.Context) (int, error) {
	due, err := r.Store.DueSchedules(ctx, 50)
	if err != nil {
		return 0, err
	}
	n := 0
	for _, d := range due {
		if ctx.Err() != nil {
			break
		}
		if err := r.runSchedule(ctx, d.TenantID, d.ScheduleID); err != nil && !errors.Is(err, store.ErrNotFound) {
			r.Log.Error("scheduled report failed", "tenant", d.TenantID, "schedule", d.ScheduleID, "err", err)
		}
		n++
	}
	return n, nil
}

func (r *Runner) runSchedule(ctx context.Context, tid, id string) error {
	now := time.Now()
	if r.Now != nil {
		now = r.Now()
	}
	sc, runID, err := r.Store.ClaimSchedule(ctx, tid, id, func(sc store.Schedule) (*time.Time, error) {
		n, err := Timetable{Frequency: sc.Frequency, AtTime: sc.AtTime, Weekday: sc.Weekday, MonthDay: sc.MonthDay, TimeZone: sc.TimeZone}.Next(now)
		return &n, err
	}, "")
	if err != nil {
		return err
	}
	return r.complete(ctx, tid, runID, sc)
}

// RunNow runs a schedule immediately (its timetable is unchanged) and returns the run id.
func (r *Runner) RunNow(ctx context.Context, tid, id, user string) (string, error) {
	sc, runID, err := r.Store.StartScheduleRun(ctx, tid, id, user)
	if err != nil {
		return "", err
	}
	return runID, r.complete(ctx, tid, runID, sc)
}

func (r *Runner) complete(ctx context.Context, tid, runID string, sc store.Schedule) error {
	var ref ReportRef
	if err := json.Unmarshal(sc.Report, &ref); err != nil {
		_ = r.Store.FinishRun(ctx, tid, runID, nil, nil, 0, "", "", nil, "bad report reference: "+err.Error())
		return err
	}
	f, err := r.Build(ctx, tid, sc.OwnerID, ref, semantic.Period{Preset: sc.Period}, sc.TimeZone, sc.Format)
	if err != nil {
		_ = r.Store.FinishRun(ctx, tid, runID, nil, nil, 0, "", "", nil, err.Error())
		return err
	}
	title := sc.Name
	if err := r.Store.FinishRun(ctx, tid, runID, f.From, f.To, f.Rows, f.Filename, f.ContentType, f.Content, ""); err != nil {
		return err
	}
	r.deliver(ctx, tid, runID, title, sc.Recipients, f)
	return nil
}

// Deliver e-mails a finished file and announces it on NATS.
func (r *Runner) deliver(ctx context.Context, tid, runID, title string, to []string, f *File) {
	var sent []string
	var derr string
	if len(to) > 0 {
		if r.Mailer == nil {
			derr = "e-mail is not configured (SMTP_HOST); the file is available for download"
		} else {
			body := fmt.Sprintf("%s\n\nRows: %d\n", title, f.Rows)
			if f.From != nil && f.To != nil {
				body += fmt.Sprintf("Period: %s to %s (UTC)\n", f.From.UTC().Format(time.RFC3339), f.To.UTC().Format(time.RFC3339))
			}
			if r.LinkBase != "" {
				body += "Download: " + strings.TrimRight(r.LinkBase, "/") + "/" + runID + "\n"
			}
			att := f
			if len(f.Content) > MaxAttachment {
				att = nil
				body += "\nThe file is too large to attach; download it from ZenConnect.\n"
			}
			if err := r.Mailer.Send(ctx, to, "ZenConnect report: "+title, body, att); err != nil {
				derr = err.Error()
			} else {
				sent = to
			}
		}
		if err := r.Store.SetDelivery(ctx, tid, runID, sent, derr); err != nil {
			r.Log.Error("record delivery", "err", err)
		}
	}
	if r.Pub != nil {
		data := map[string]any{"run_id": runID, "title": title, "rows": f.Rows, "filename": f.Filename,
			"size_bytes": len(f.Content), "delivered": len(sent)}
		if err := r.Pub.Publish(ctx, tid, "report.run_completed", "run/"+runID, data); err != nil {
			r.Log.Warn("publish run_completed", "err", err)
		}
	}
}

// Export builds a file on request and stores it as a run (for large exports
// and for the "send me this" button).
func (r *Runner) Export(ctx context.Context, tid, user string, ref ReportRef, per semantic.Period, tz, format string, to []string) (string, error) {
	refJSON, _ := json.Marshal(ref)
	title := ref.Standard
	if title == "" {
		title = "Saved report"
	}
	runID, err := r.Store.CreateRun(ctx, tid, title, refJSON, format, user)
	if err != nil {
		return "", err
	}
	f, err := r.Build(ctx, tid, user, ref, per, tz, format)
	if err != nil {
		_ = r.Store.FinishRun(ctx, tid, runID, nil, nil, 0, "", "", nil, err.Error())
		return runID, err
	}
	if err := r.Store.FinishRun(ctx, tid, runID, f.From, f.To, f.Rows, f.Filename, f.ContentType, f.Content, ""); err != nil {
		return runID, err
	}
	r.deliver(ctx, tid, runID, f.Title, to, f)
	return runID, nil
}

// Loop runs due schedules every interval and purges old data daily until ctx ends.
func (r *Runner) Loop(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	lastPurge := time.Time{}
	for {
		if _, err := r.RunDue(ctx); err != nil && ctx.Err() == nil {
			r.Log.Error("schedule loop", "err", err)
		}
		if time.Since(lastPurge) > 24*time.Hour {
			lastPurge = time.Now()
			r.purge(ctx)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (r *Runner) purge(ctx context.Context) {
	tids, err := r.Store.AllTenants(ctx)
	if err != nil {
		r.Log.Error("purge: list tenants", "err", err)
		return
	}
	for _, tid := range tids {
		if n, err := r.Store.Purge(ctx, tid); err != nil {
			r.Log.Error("purge", "tenant", tid, "err", err)
		} else if n > 0 {
			r.Log.Info("purged old report data", "tenant", tid, "rows", n)
		}
	}
}
