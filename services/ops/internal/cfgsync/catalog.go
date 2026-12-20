// Package cfgsync serves the settings change history (migration 094), reverts a change, and exports
// and imports a company's configuration between appliances (build plan P6-13).
package cfgsync

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"sort"

	"github.com/jackc/pgx/v5"
)

// Column of a settings table.
type Column struct {
	Name      string
	Type      string
	Generated bool
	Identity  bool
	NotNull   bool
	Default   bool
	Updatable bool // the app role may UPDATE it (some history tables are insert-only)
}

// Table is a tracked settings table with what the export and import need to know.
type Table struct {
	Name   string   `json:"table"`
	Area   string   `json:"area"`
	Label  string   `json:"label"`
	Keys   []string `json:"key_columns"`
	Redact []string `json:"redacted_columns"`
	Ignore []string `json:"runtime_columns"`
	Export bool     `json:"exportable"`
	Cols   []Column `json:"-"`
	Deps   []string `json:"-"` // tracked tables this one references (deferrable references are checked at commit and do not order)
}

func (t Table) col(name string) *Column {
	for i := range t.Cols {
		if t.Cols[i].Name == name {
			return &t.Cols[i]
		}
	}
	return nil
}

func in(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// Catalog lists the tracked tables in dependency order (a table after the tables it references).
func Catalog(ctx context.Context, tx pgx.Tx) ([]Table, error) {
	rows, err := tx.Query(ctx, `SELECT table_name, area, label, key_cols, redact_cols, ignore_cols, exportable
		FROM cfg_tracked_tables WHERE to_regclass('public.' || table_name) IS NOT NULL ORDER BY table_name`)
	if err != nil {
		return nil, err
	}
	ts, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Table, error) {
		var t Table
		err := r.Scan(&t.Name, &t.Area, &t.Label, &t.Keys, &t.Redact, &t.Ignore, &t.Export)
		return t, err
	})
	if err != nil {
		return nil, err
	}
	byName := map[string]*Table{}
	for i := range ts {
		byName[ts[i].Name] = &ts[i]
	}
	for i := range ts {
		t := &ts[i]
		rows, err := tx.Query(ctx, `SELECT attname, format_type(atttypid, atttypmod), attgenerated <> '', attidentity <> '', attnotnull, atthasdef,
			has_column_privilege(attrelid, attnum, 'UPDATE')
			FROM pg_attribute WHERE attrelid = ('public.' || $1)::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`, t.Name)
		if err != nil {
			return nil, err
		}
		t.Cols, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Column, error) {
			var c Column
			err := r.Scan(&c.Name, &c.Type, &c.Generated, &c.Identity, &c.NotNull, &c.Default, &c.Updatable)
			return c, err
		})
		if err != nil {
			return nil, err
		}
		rows, err = tx.Query(ctx, `SELECT DISTINCT confrelid::regclass::text FROM pg_constraint
			WHERE conrelid = ('public.' || $1)::regclass AND contype = 'f' AND confrelid <> conrelid AND NOT condeferrable`, t.Name)
		if err != nil {
			return nil, err
		}
		deps, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return nil, err
		}
		for _, d := range deps {
			if _, ok := byName[d]; ok {
				t.Deps = append(t.Deps, d)
			}
		}
	}
	// Topological order; ties alphabetical, so exports are stable.
	var out []Table
	done := map[string]bool{}
	visiting := map[string]bool{}
	var visit func(n string) error
	visit = func(n string) error {
		if done[n] {
			return nil
		}
		if visiting[n] {
			return fmt.Errorf("settings tables reference each other in a loop at %s", n)
		}
		visiting[n] = true
		t := byName[n]
		deps := append([]string(nil), t.Deps...)
		sort.Strings(deps)
		for _, d := range deps {
			if err := visit(d); err != nil {
				return err
			}
		}
		visiting[n] = false
		done[n] = true
		out = append(out, *t)
		return nil
	}
	for _, t := range ts {
		if err := visit(t.Name); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// unmarshal decodes JSON keeping numbers exact (bigint ids, numeric settings).
func unmarshal(b []byte, v any) error {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	return dec.Decode(v)
}
