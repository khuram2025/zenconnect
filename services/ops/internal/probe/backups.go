package probe

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
)

// RunFile is the status file zenctl writes for each scheduled backup and restore drill
// (<status dir>/runs/<id>.json; deploy/appliance/zenctl, format zenconnect-backup-run/v1).
type RunFile struct {
	Format     string         `json:"format"`
	ID         string         `json:"id"`
	Kind       string         `json:"kind"`
	StartedAt  time.Time      `json:"started_at"`
	FinishedAt *time.Time     `json:"finished_at"`
	OK         bool           `json:"ok"`
	Error      string         `json:"error"`
	File       string         `json:"file"`
	SizeBytes  int64          `json:"size_bytes"`
	SHA256     string         `json:"sha256"`
	Encrypted  *bool          `json:"encrypted"`
	DurationMS int64          `json:"duration_ms"`
	Report     map[string]any `json:"report"`
}

const RunFormat = "zenconnect-backup-run/v1"

// What zenctl reports: a backup, the monthly drill in a scratch database, a restore of the whole server.
var runKinds = map[string]bool{"backup": true, "restore_test": true, "restore": true}

var sha256RE = regexp.MustCompile(`^[0-9a-f]{64}$`)

// BackupSource reads zenctl's status files into ops_backup_runs and summarises the runs.
type BackupSource struct {
	DB  *store.DB
	Dir string // the status directory, mounted read-only ("" = backups are not set up here)
}

// Ingest stores runs not seen yet. A file that is not a run is skipped and reported.
func (b *BackupSource) Ingest(ctx context.Context) error {
	if b.Dir == "" {
		return nil
	}
	files, err := filepath.Glob(filepath.Join(b.Dir, "runs", "*.json"))
	if err != nil {
		return err
	}
	var bad []string
	err = b.DB.Tx(ctx, store.Scope{Site: true}, func(tx pgx.Tx) error {
		for _, f := range files {
			raw, err := os.ReadFile(f)
			if err != nil || len(raw) > 64<<10 {
				bad = append(bad, filepath.Base(f))
				continue
			}
			var r RunFile
			if json.Unmarshal(raw, &r) != nil || r.Format != RunFormat || !store.IsUUID(r.ID) || !runKinds[r.Kind] || r.StartedAt.IsZero() {
				bad = append(bad, filepath.Base(f))
				continue
			}
			if r.SHA256 != "" && !sha256RE.MatchString(r.SHA256) {
				r.SHA256 = ""
			}
			rep, _ := json.Marshal(r.Report)
			if len(rep) > 20000 || r.Report == nil {
				rep = []byte("{}")
			}
			_, err = tx.Exec(ctx, `INSERT INTO ops_backup_runs (id, kind, started_at, finished_at, ok, error, file_name, size_bytes, sha256, encrypted, duration_ms, report)
				VALUES ($1, $2, $3, $4, $5, nullif($6, ''), nullif($7, ''), $8, nullif($9, ''), $10, $11, $12) ON CONFLICT (id) DO NOTHING`,
				r.ID, r.Kind, r.StartedAt, r.FinishedAt, r.OK, clipS(r.Error, 1000), clipS(filepath.Base(r.File), 300), max(r.SizeBytes, 0), r.SHA256, r.Encrypted, max(r.DurationMS, 0), rep)
			if err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if err := b.ingestTakeover(ctx); err != nil {
		return err
	}
	if len(bad) > 0 {
		sort.Strings(bad)
		return fmt.Errorf("unreadable status files: %v", bad)
	}
	return nil
}

// ingestTakeover keeps the last change of the server at work, with the time nobody could call.
func (b *BackupSource) ingestTakeover(ctx context.Context) error {
	p, err := ReadPair(b.Dir)
	if err != nil || p == nil || p.Last == nil || p.Last.Reason == "start" || p.Last.At.IsZero() {
		return nil // an unreadable file is reported by the check of the pair
	}
	t := p.Last
	// The same change always gets the same id, from whichever server it is read.
	h := sha256.Sum256(fmt.Appendf(nil, "takeover %s %d %s", t.To, t.Epoch, t.At.UTC().Format(time.RFC3339Nano)))
	h[6], h[8] = h[6]&0x0f|0x80, h[8]&0x3f|0x80 // version 8: made by a rule of our own
	id := fmt.Sprintf("%x-%x-%x-%x-%x", h[0:4], h[4:6], h[6:8], h[8:10], h[10:16])
	ms := int64(max(t.Seconds, 0) * 1000)
	rep, _ := json.Marshal(map[string]any{"from": t.From, "to": t.To, "reason": t.Reason})
	return b.DB.Tx(ctx, store.Scope{Site: true}, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO ops_backup_runs (id, kind, started_at, finished_at, ok, duration_ms, report)
			VALUES ($1, 'takeover', $2, $3, true, $4, $5) ON CONFLICT (id) DO NOTHING`,
			id, t.At.Add(-time.Duration(ms)*time.Millisecond), t.At, ms, rep)
		return err
	})
}

func clipS(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

const runCols = "id::text, kind, started_at, finished_at, ok, coalesce(error, ''), coalesce(file_name, ''), coalesce(size_bytes, 0), coalesce(sha256, ''), encrypted, coalesce(duration_ms, 0), report"

func scanRun(r pgx.Row) (BackupRun, error) {
	var x BackupRun
	err := r.Scan(&x.ID, &x.Kind, &x.StartedAt, &x.FinishedAt, &x.OK, &x.Error, &x.FileName, &x.SizeBytes, &x.SHA256, &x.Encrypted, &x.DurationMS, &x.Report)
	return x, err
}

// Summary ingests and then reports the latest runs.
func (b *BackupSource) Summary(ctx context.Context) (Backups, error) {
	ingestErr := b.Ingest(ctx)
	var out Backups
	err := b.DB.Tx(ctx, store.Scope{Site: true}, func(tx pgx.Tx) error {
		latest := func(kind string, okOnly bool) (*BackupRun, error) {
			q := "SELECT " + runCols + " FROM ops_backup_runs WHERE kind = $1 AND ($2 = false OR ok) ORDER BY started_at DESC LIMIT 1"
			r, err := scanRun(tx.QueryRow(ctx, q, kind, okOnly))
			if err == pgx.ErrNoRows {
				return nil, nil
			}
			return &r, err
		}
		var err error
		if out.LastBackup, err = latest("backup", false); err != nil {
			return err
		}
		ok, err := latest("backup", true)
		if err != nil {
			return err
		}
		if ok != nil {
			t := ok.StartedAt
			if ok.FinishedAt != nil {
				t = *ok.FinishedAt
			}
			out.LastSuccess = &t
		}
		if out.LastRestoreTest, err = latest("restore_test", false); err != nil {
			return err
		}
		rok, err := latest("restore_test", true)
		if err != nil {
			return err
		}
		if rok != nil {
			t := rok.StartedAt
			out.LastRestoreOK = &t
		}
		if out.LastRecovery, err = latest("restore", true); err != nil {
			return err
		}
		out.Configured = out.LastBackup != nil
		return nil
	})
	if err != nil {
		return out, err
	}
	return out, ingestErr
}

// Runs lists recent runs, newest first.
func (b *BackupSource) Runs(ctx context.Context, limit int) ([]BackupRun, error) {
	var out []BackupRun
	err := b.DB.Tx(ctx, store.Scope{Site: true}, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, "SELECT "+runCols+" FROM ops_backup_runs ORDER BY started_at DESC LIMIT $1", limit)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (BackupRun, error) { return scanRun(r) })
		return err
	})
	return out, err
}
