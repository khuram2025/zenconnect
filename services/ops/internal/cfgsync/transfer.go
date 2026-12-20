package cfgsync

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
)

// ExportFormat names the configuration file format.
const ExportFormat = "zenconnect-config/v1"

// ExportTable is one table in an export.
type ExportTable struct {
	Table    string           `json:"table"`
	Label    string           `json:"label"`
	Area     string           `json:"area"`
	Redacted []string         `json:"redacted"`
	Rows     []map[string]any `json:"rows"`
}

// Export is a company's configuration.
type Export struct {
	Format     string         `json:"format"`
	ExportedAt time.Time      `json:"exported_at"`
	Source     map[string]any `json:"source"`
	Tables     []ExportTable  `json:"tables"`
	SHA256     string         `json:"sha256"` // of the tables, so a damaged or edited file is noticed
}

// tablesHash is the SHA-256 of the tables with numbers in one form, so a file that went through a
// JSON parser that rewrites numbers (80.50 -> 80.5) still matches.
func tablesHash(ts []ExportTable) string {
	b, _ := json.Marshal(normNumbers(ts))
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func normNumbers(ts []ExportTable) []ExportTable {
	out := make([]ExportTable, len(ts))
	for i, t := range ts {
		out[i] = t
		out[i].Rows = make([]map[string]any, len(t.Rows))
		for j, r := range t.Rows {
			out[i].Rows[j], _ = normValue(r).(map[string]any)
		}
	}
	return out
}

func normValue(v any) any {
	switch x := v.(type) {
	case json.Number:
		if f, err := x.Float64(); err == nil {
			return f
		}
		return string(x)
	case map[string]any:
		m := make(map[string]any, len(x))
		for k, e := range x {
			m[k] = normValue(e)
		}
		return m
	case []any:
		a := make([]any, len(x))
		for i, e := range x {
			a[i] = normValue(e)
		}
		return a
	}
	return v
}

// Export reads every exportable settings table of a company. Secret columns are left out (a target
// keeps its own secrets; new rows need them entered again), tenant_id is dropped, generated columns too.
func (s *Service) Export(ctx context.Context, tenant string, source map[string]any) (*Export, error) {
	ex := &Export{Format: ExportFormat, ExportedAt: time.Now().UTC().Truncate(time.Second), Source: source}
	err := s.DB.Tx(ctx, store.Scope{Tenant: tenant}, func(tx pgx.Tx) error {
		cat, err := Catalog(ctx, tx)
		if err != nil {
			return err
		}
		var mig string
		if tx.QueryRow(ctx, "SELECT coalesce(max(v), '') FROM ops_schema_versions() v").Scan(&mig) == nil && mig != "" {
			ex.Source["schema"] = mig
		}
		for _, t := range cat {
			if !t.Export {
				continue
			}
			order := make([]string, len(t.Keys))
			for i, k := range t.Keys {
				order[i] = "x." + q(k)
			}
			rows, err := tx.Query(ctx, fmt.Sprintf("SELECT to_jsonb(x) FROM %s x ORDER BY %s", q(t.Name), joinComma(order)))
			if err != nil {
				return fmt.Errorf("%s: %w", t.Name, err)
			}
			raws, err := pgx.CollectRows(rows, pgx.RowTo[[]byte])
			if err != nil {
				return fmt.Errorf("%s: %w", t.Name, err)
			}
			et := ExportTable{Table: t.Name, Label: t.Label, Area: t.Area, Redacted: append([]string{}, t.Redact...), Rows: []map[string]any{}}
			for _, raw := range raws {
				var m map[string]any
				if err := unmarshal(raw, &m); err != nil {
					return err
				}
				delete(m, "tenant_id")
				for _, c := range t.Redact {
					delete(m, c)
				}
				for _, c := range t.Cols {
					if c.Generated {
						delete(m, c.Name)
					}
				}
				et.Rows = append(et.Rows, m)
			}
			ex.Tables = append(ex.Tables, et)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	ex.SHA256 = tablesHash(ex.Tables)
	return ex, nil
}

func joinComma(s []string) string {
	out := ""
	for i, x := range s {
		if i > 0 {
			out += ", "
		}
		out += x
	}
	return out
}

// RowError is a row that could not be imported.
type RowError struct {
	Key   map[string]any `json:"key"`
	Error string         `json:"error"`
}

// TableResult is what an import did to one table.
type TableResult struct {
	Table     string     `json:"table,omitempty"` // empty in totals
	Label     string     `json:"label,omitempty"`
	Inserted  int        `json:"inserted"`
	Updated   int        `json:"updated"`
	Unchanged int        `json:"unchanged"`
	Failed    int        `json:"failed"`
	Errors    []RowError `json:"errors,omitempty"`
	Skipped   string     `json:"skipped,omitempty"` // the whole table was not imported, and why
}

// ImportResult is the outcome of an import (or a dry run).
type ImportResult struct {
	ID       string        `json:"id"`
	DryRun   bool          `json:"dry_run"`
	Applied  bool          `json:"applied"`
	Tables   []TableResult `json:"tables"`
	Totals   TableResult   `json:"totals"`
	Warnings []string      `json:"warnings"`
}

// ErrBadExport is returned for a file that is not a usable export.
var ErrBadExport = errors.New("not a ZenConnect configuration export")

// Import applies an export to a company: rows are added or updated by their key, nothing is deleted.
// Each row is tried on its own (a savepoint), so one row that refers to a person or line that is not on
// this appliance is reported without stopping the rest. A dry run does the same work and rolls it all
// back. With strict, any failed row rolls the whole import back.
func (s *Service) Import(ctx context.Context, tenant, actor string, ex *Export, dryRun, strict bool) (*ImportResult, error) {
	if ex == nil || ex.Format != ExportFormat {
		return nil, ErrBadExport
	}
	if ex.SHA256 != "" && ex.SHA256 != tablesHash(ex.Tables) {
		return nil, fmt.Errorf("%w: the file was changed after it was exported (checksum does not match)", ErrBadExport)
	}
	var importID string
	if err := s.DB.Pool.QueryRow(ctx, "SELECT gen_random_uuid()::text").Scan(&importID); err != nil {
		return nil, err
	}
	res := &ImportResult{ID: importID, DryRun: dryRun, Warnings: []string{}}
	rollback := errors.New("rollback")
	err := s.DB.Tx(ctx, store.Scope{Tenant: tenant, Actor: actor, Extra: map[string]string{"app.cfg_import_id": importID}}, func(tx pgx.Tx) error {
		cat, err := Catalog(ctx, tx)
		if err != nil {
			return err
		}
		var mig string
		if tx.QueryRow(ctx, "SELECT coalesce(max(v), '') FROM ops_schema_versions() v").Scan(&mig) == nil && mig != "" {
			if src, _ := ex.Source["schema"].(string); src != "" && src > mig {
				res.Warnings = append(res.Warnings, fmt.Sprintf("The export comes from a newer version (%s, this system has %s); columns this system does not know are not imported.", src, mig))
			}
		}
		byName := map[string]ExportTable{}
		for _, et := range ex.Tables {
			byName[et.Table] = et
		}
		known := map[string]bool{}
		for _, t := range cat {
			known[t.Name] = true
		}
		var unknown []string
		for n := range byName {
			if !known[n] {
				unknown = append(unknown, n)
			}
		}
		sort.Strings(unknown)
		for _, n := range unknown {
			res.Tables = append(res.Tables, TableResult{Table: n, Label: n, Skipped: "this system has no such settings table"})
		}
		failed := false
		for _, t := range cat {
			et, ok := byName[t.Name]
			if !ok {
				continue
			}
			tr := TableResult{Table: t.Name, Label: t.Label}
			if !t.Export {
				tr.Skipped = "this table is not imported"
				res.Tables = append(res.Tables, tr)
				continue
			}
			var extra []string
			for _, r := range et.Rows {
				for k := range r {
					if t.col(k) == nil && !in(extra, k) {
						extra = append(extra, k)
					}
				}
			}
			if len(extra) > 0 {
				sort.Strings(extra)
				res.Warnings = append(res.Warnings, fmt.Sprintf("%s: columns %v are not on this system and were left out.", t.Label, extra))
			}
			for i, r := range et.Rows {
				row := map[string]any{}
				for k, v := range r {
					if t.col(k) != nil {
						row[k] = v
					}
				}
				key := map[string]any{}
				for _, k := range t.Keys {
					if k != "tenant_id" {
						key[k] = row[k]
					}
				}
				sp := fmt.Sprintf("cfg_row_%d", i)
				if _, err := tx.Exec(ctx, "SAVEPOINT "+sp); err != nil {
					return err
				}
				what, err := insertRow(ctx, tx, t, row, tenant, true)
				if err != nil {
					if _, rerr := tx.Exec(ctx, "ROLLBACK TO SAVEPOINT "+sp); rerr != nil {
						return rerr
					}
					tr.Failed++
					failed = true
					if len(tr.Errors) < 20 {
						tr.Errors = append(tr.Errors, RowError{Key: key, Error: friendly(err)})
					}
					continue
				}
				if _, err := tx.Exec(ctx, "RELEASE SAVEPOINT "+sp); err != nil {
					return err
				}
				switch what {
				case "inserted":
					tr.Inserted++
				case "updated":
					tr.Updated++
				default:
					tr.Unchanged++
				}
			}
			if len(t.Redact) > 0 && tr.Inserted > 0 {
				res.Warnings = append(res.Warnings, fmt.Sprintf("%s: secrets (%s) are never exported; enter them on this system for the %d new items that use one.", t.Label, strings.Join(t.Redact, ", "), tr.Inserted))
			}
			res.Tables = append(res.Tables, tr)
		}
		// References checked at commit (a flow and its published version) are checked now, so a dangling one is
		// reported instead of failing the commit.
		if _, err := tx.Exec(ctx, "SAVEPOINT cfg_deferred"); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "SET CONSTRAINTS ALL IMMEDIATE"); err != nil {
			if _, rerr := tx.Exec(ctx, "ROLLBACK TO SAVEPOINT cfg_deferred"); rerr != nil {
				return rerr
			}
			res.Warnings = append(res.Warnings, "Nothing was imported: "+friendly(err)+".")
			failed, strict = true, true
		}
		for _, tr := range res.Tables {
			res.Totals.Inserted += tr.Inserted
			res.Totals.Updated += tr.Updated
			res.Totals.Unchanged += tr.Unchanged
			res.Totals.Failed += tr.Failed
		}
		if dryRun || (strict && failed) {
			return rollback
		}
		res.Applied = true
		return nil
	})
	if err != nil && !errors.Is(err, rollback) {
		return nil, err
	}
	// The record of the import (dry runs too) is kept even when the import itself was rolled back.
	srcInfo := map[string]any{}
	for _, k := range []string{"company", "appliance", "schema", "version"} {
		if v, ok := ex.Source[k]; ok {
			srcInfo[k] = v
		}
	}
	srcInfo["exported_at"] = ex.ExportedAt
	sb, _ := json.Marshal(srcInfo)
	sum, _ := json.Marshal(res)
	if len(sum) > 60000 {
		sum, _ = json.Marshal(map[string]any{"totals": res.Totals, "applied": res.Applied, "truncated": true})
	}
	_ = s.DB.Tx(ctx, store.Scope{Tenant: tenant}, func(tx pgx.Tx) error {
		var by any
		if store.IsUUID(actor) {
			by = actor
		}
		_, err := tx.Exec(ctx, "INSERT INTO cfg_imports (id, tenant_id, actor, dry_run, source, summary) VALUES ($1, $2, $3, $4, $5, $6)",
			importID, tenant, by, dryRun, sb, sum)
		return err
	})
	return res, nil
}
