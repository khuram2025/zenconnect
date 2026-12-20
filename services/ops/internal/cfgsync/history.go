package cfgsync

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
)

// Change is one recorded settings change.
type Change struct {
	ID         int64          `json:"id"`
	At         time.Time      `json:"at"`
	Table      string         `json:"table"`
	Area       string         `json:"area"`
	Label      string         `json:"label"`
	Op         string         `json:"op"`
	Key        map[string]any `json:"key"`
	Old        map[string]any `json:"old,omitempty"`
	New        map[string]any `json:"new,omitempty"`
	Changed    []string       `json:"changed"`
	ActorID    string         `json:"actor_id,omitempty"`
	ActorName  string         `json:"actor_name,omitempty"`
	ActorApp   string         `json:"actor_app,omitempty"`
	RevertOf   *int64         `json:"revert_of,omitempty"`
	RevertedBy *int64         `json:"reverted_by,omitempty"`
	ImportID   string         `json:"import_id,omitempty"`
	Name       string         `json:"name,omitempty"` // the row's name, when it has one
}

// Filter narrows the history list.
type Filter struct {
	Table  string
	Area   string
	Actor  string
	Text   string
	Before int64
	Since  time.Time
	Limit  int
}

// Service reads and changes settings through the database as zen_app.
type Service struct {
	DB *store.DB
}

const changeCols = `c.id, c.at, c.table_name, coalesce(t.area, ''), coalesce(t.label, c.table_name), c.op, c.row_key, c.old_row, c.new_row, c.changed,
	coalesce(c.actor_user::text, ''), coalesce(u.display_name, ''), coalesce(c.actor_app, ''), c.revert_of,
	(SELECT max(r.id) FROM cfg_changes r WHERE r.revert_of = c.id), coalesce(c.import_id::text, '')`

const changeFrom = ` FROM cfg_changes c LEFT JOIN cfg_tracked_tables t ON t.table_name = c.table_name
	LEFT JOIN web_users u ON u.id = c.actor_user`

func scanChange(r pgx.Row) (Change, error) {
	var c Change
	var key, old, nw []byte
	err := r.Scan(&c.ID, &c.At, &c.Table, &c.Area, &c.Label, &c.Op, &key, &old, &nw, &c.Changed, &c.ActorID, &c.ActorName, &c.ActorApp, &c.RevertOf, &c.RevertedBy, &c.ImportID)
	if err != nil {
		return c, err
	}
	_ = unmarshal(key, &c.Key)
	if old != nil {
		_ = unmarshal(old, &c.Old)
	}
	if nw != nil {
		_ = unmarshal(nw, &c.New)
	}
	for _, row := range []map[string]any{c.New, c.Old} {
		for _, k := range []string{"display_name", "name", "e164", "room", "key", "number"} {
			if v, ok := row[k].(string); ok && v != "" && c.Name == "" {
				c.Name = v
			}
		}
	}
	if c.Changed == nil {
		c.Changed = []string{}
	}
	return c, nil
}

// List returns changes newest first.
func (s *Service) List(ctx context.Context, tenant string, f Filter) ([]Change, error) {
	if f.Limit <= 0 || f.Limit > 200 {
		f.Limit = 50
	}
	var out []Change
	err := s.DB.Tx(ctx, store.Scope{Tenant: tenant}, func(tx pgx.Tx) error {
		q := "SELECT " + changeCols + changeFrom + ` WHERE c.tenant_id = $1
			AND ($2 = '' OR c.table_name = $2) AND ($3 = '' OR t.area = $3) AND ($4 = '' OR c.actor_user::text = $4)
			AND ($5 = '' OR c.row_key::text ILIKE '%' || $5 || '%' OR c.new_row::text ILIKE '%' || $5 || '%' OR c.old_row::text ILIKE '%' || $5 || '%')
			AND ($6 = 0 OR c.id < $6) AND ($7::timestamptz IS NULL OR c.at >= $7)
			ORDER BY c.id DESC LIMIT $8`
		var since any
		if !f.Since.IsZero() {
			since = f.Since
		}
		rows, err := tx.Query(ctx, q, tenant, f.Table, f.Area, f.Actor, f.Text, f.Before, since, f.Limit)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Change, error) { return scanChange(r) })
		return err
	})
	return out, err
}

// Get returns one change.
func (s *Service) Get(ctx context.Context, tenant string, id int64) (*Change, error) {
	var c *Change
	err := s.DB.Tx(ctx, store.Scope{Tenant: tenant}, func(tx pgx.Tx) error {
		x, err := scanChange(tx.QueryRow(ctx, "SELECT "+changeCols+changeFrom+" WHERE c.id = $1", id))
		if err == pgx.ErrNoRows {
			return nil
		}
		c = &x
		return err
	})
	return c, err
}

// Tables lists the settings tables (for filters and the export screen).
func (s *Service) Tables(ctx context.Context, tenant string) ([]Table, error) {
	var out []Table
	err := s.DB.Tx(ctx, store.Scope{Tenant: tenant}, func(tx pgx.Tx) error {
		var err error
		out, err = Catalog(ctx, tx)
		return err
	})
	return out, err
}

// Conflict is returned when a revert or import cannot be applied as asked.
type Conflict struct{ Msg string }

func (c *Conflict) Error() string { return c.Msg }

func q(id string) string { return pgx.Identifier{id}.Sanitize() }

// keyWhere renders "(k1, k2) = (SELECT k1, k2 FROM jsonb_populate_record(NULL::t, $n))".
func keyWhere(t Table, alias string, param int) string {
	ks := make([]string, len(t.Keys))
	qs := make([]string, len(t.Keys))
	for i, k := range t.Keys {
		ks[i] = alias + "." + q(k)
		qs[i] = q(k)
	}
	return fmt.Sprintf("(%s) = (SELECT %s FROM jsonb_populate_record(NULL::%s, $%d))", strings.Join(ks, ", "), strings.Join(qs, ", "), q(t.Name), param)
}

func currentRow(ctx context.Context, tx pgx.Tx, t Table, key map[string]any) (map[string]any, error) {
	kb, _ := json.Marshal(key)
	var raw []byte
	err := tx.QueryRow(ctx, fmt.Sprintf("SELECT to_jsonb(x) FROM %s x WHERE %s FOR UPDATE", q(t.Name), keyWhere(t, "x", 1)), kb).Scan(&raw)
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var m map[string]any
	return m, unmarshal(raw, &m)
}

// same compares the settings columns of two rows (runtime and secret columns left out).
func same(t Table, a, b map[string]any, cols []string) bool {
	if cols == nil {
		for k := range b {
			cols = append(cols, k)
		}
	}
	for _, c := range cols {
		if in(t.Ignore, c) || in(t.Redact, c) {
			continue
		}
		if !reflect.DeepEqual(a[c], b[c]) {
			return false
		}
	}
	return true
}

func friendly(err error) string {
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		switch pe.Code {
		case "23503":
			return "it refers to something that is not on this system (" + pe.ConstraintName + ")"
		case "23505":
			return "another item already uses the same unique value (" + pe.ConstraintName + ")"
		case "23502":
			return "a required value is missing (" + pe.ColumnName + "); secrets are never exported, so enter it again after the import"
		case "23514":
			return "a value is not allowed here (" + pe.ConstraintName + ")"
		case "42501":
			if strings.Contains(pe.Message, "row-level security") {
				return "an item with the same id belongs to another company on this appliance (exports copy settings between appliances, not between companies)"
			}
			return "the console is not allowed to change this table"
		}
		return pe.Message
	}
	return err.Error()
}

// Revert undoes one change, if the row still looks as that change left it. It returns the id of the
// change the revert itself recorded.
func (s *Service) Revert(ctx context.Context, tenant, actor string, id int64) (int64, error) {
	var newID int64
	err := s.DB.Tx(ctx, store.Scope{Tenant: tenant, Actor: actor, Extra: map[string]string{"app.cfg_revert_of": strconv.FormatInt(id, 10)}}, func(tx pgx.Tx) error {
		c, err := scanChange(tx.QueryRow(ctx, "SELECT "+changeCols+changeFrom+" WHERE c.id = $1", id))
		if err == pgx.ErrNoRows {
			return &Conflict{"No such change."}
		}
		if err != nil {
			return err
		}
		if c.RevertedBy != nil {
			return &Conflict{fmt.Sprintf("This change was already reverted (change %d).", *c.RevertedBy)}
		}
		cat, err := Catalog(ctx, tx)
		if err != nil {
			return err
		}
		var t *Table
		for i := range cat {
			if cat[i].Name == c.Table {
				t = &cat[i]
			}
		}
		if t == nil {
			return &Conflict{"That settings table is no longer on this system."}
		}
		cur, err := currentRow(ctx, tx, *t, c.Key)
		if err != nil {
			return err
		}
		switch c.Op {
		case "update":
			var cols []string
			for _, k := range c.Changed {
				if !in(t.Redact, k) && !in(t.Ignore, k) && t.col(k) != nil && !t.col(k).Generated {
					cols = append(cols, k)
				}
			}
			if len(cols) == 0 {
				return &Conflict{"Only a secret changed here. Secrets are never kept in the history, so enter the old value again instead."}
			}
			if cur == nil {
				return &Conflict{"The item was deleted after this change. Revert the deletion first."}
			}
			if !same(*t, cur, c.New, cols) {
				return &Conflict{"The item was changed again after this change. Revert the newer change first."}
			}
			qc := make([]string, len(cols))
			for i, k := range cols {
				qc[i] = q(k)
			}
			ob, _ := json.Marshal(c.Old)
			kb, _ := json.Marshal(c.Key)
			sql := fmt.Sprintf("UPDATE %s AS x SET (%s) = (SELECT %s FROM jsonb_populate_record(NULL::%s, $1)) WHERE %s",
				q(t.Name), strings.Join(qc, ", "), strings.Join(qc, ", "), q(t.Name), keyWhere(*t, "x", 2))
			if len(cols) == 1 {
				sql = fmt.Sprintf("UPDATE %s AS x SET %s = (SELECT %s FROM jsonb_populate_record(NULL::%s, $1)) WHERE %s",
					q(t.Name), qc[0], qc[0], q(t.Name), keyWhere(*t, "x", 2))
			}
			if _, err := tx.Exec(ctx, sql, ob, kb); err != nil {
				return &Conflict{"Could not revert: " + friendly(err)}
			}
		case "insert":
			if cur == nil {
				return &Conflict{"The item was already deleted."}
			}
			if !same(*t, cur, c.New, nil) {
				return &Conflict{"The item was changed after it was added. Revert the newer changes first."}
			}
			kb, _ := json.Marshal(c.Key)
			if _, err := tx.Exec(ctx, fmt.Sprintf("DELETE FROM %s AS x WHERE %s", q(t.Name), keyWhere(*t, "x", 1)), kb); err != nil {
				return &Conflict{"Could not remove it: " + friendly(err)}
			}
		case "delete":
			if cur != nil {
				return &Conflict{"An item with the same key exists again."}
			}
			if _, err := insertRow(ctx, tx, *t, c.Old, tenant, false); err != nil {
				return &Conflict{"Could not restore it: " + friendly(err)}
			}
		}
		return tx.QueryRow(ctx, "SELECT coalesce(max(id), 0) FROM cfg_changes WHERE revert_of = $1", id).Scan(&newID)
	})
	return newID, err
}

// insertRow inserts (or with upsert, updates) one row from its JSON form. Redacted and generated
// columns are left to the table's defaults; tenant_id is the target company.
// It reports "inserted", "updated" or "unchanged".
func insertRow(ctx context.Context, tx pgx.Tx, t Table, row map[string]any, tenant string, upsert bool) (string, error) {
	r := map[string]any{}
	for k, v := range row {
		r[k] = v
	}
	r["tenant_id"] = tenant
	var cols []string
	identity := false
	for _, c := range t.Cols {
		if _, ok := r[c.Name]; !ok || c.Generated || in(t.Redact, c.Name) {
			continue
		}
		cols = append(cols, c.Name)
		identity = identity || c.Identity
	}
	qc := make([]string, len(cols))
	for i, k := range cols {
		qc[i] = q(k)
	}
	b, _ := json.Marshal(r)
	over := ""
	if identity {
		over = " OVERRIDING SYSTEM VALUE"
	}
	sql := fmt.Sprintf("INSERT INTO %s (%s)%s SELECT %s FROM jsonb_populate_record(NULL::%s, $1)",
		q(t.Name), strings.Join(qc, ", "), over, strings.Join(qc, ", "), q(t.Name))
	if !upsert {
		_, err := tx.Exec(ctx, sql, b)
		return "inserted", err
	}
	var set, cmpL, cmpR []string
	for _, k := range cols {
		if in(t.Keys, k) || !t.col(k).Updatable {
			continue
		}
		set = append(set, q(k))
		if !in(t.Ignore, k) {
			cmpL = append(cmpL, q(t.Name)+"."+q(k))
			cmpR = append(cmpR, "EXCLUDED."+q(k))
		}
	}
	kq := make([]string, len(t.Keys))
	for i, k := range t.Keys {
		kq[i] = q(k)
	}
	if len(set) == 0 {
		sql += fmt.Sprintf(" ON CONFLICT (%s) DO NOTHING RETURNING (xmax = 0)", strings.Join(kq, ", "))
	} else {
		ex := make([]string, len(set))
		for i, k := range set {
			ex[i] = "EXCLUDED." + k
		}
		cond := "true"
		if len(cmpL) > 0 {
			cond = fmt.Sprintf("ROW(%s) IS DISTINCT FROM ROW(%s)", strings.Join(cmpL, ", "), strings.Join(cmpR, ", "))
		}
		if len(set) == 1 {
			sql += fmt.Sprintf(" ON CONFLICT (%s) DO UPDATE SET %s = %s WHERE %s RETURNING (xmax = 0)", strings.Join(kq, ", "), set[0], ex[0], cond)
		} else {
			sql += fmt.Sprintf(" ON CONFLICT (%s) DO UPDATE SET (%s) = ROW(%s) WHERE %s RETURNING (xmax = 0)",
				strings.Join(kq, ", "), strings.Join(set, ", "), strings.Join(ex, ", "), cond)
		}
	}
	var inserted bool
	err := tx.QueryRow(ctx, sql, b).Scan(&inserted)
	if err == pgx.ErrNoRows {
		return "unchanged", nil
	}
	if err != nil {
		return "", err
	}
	if inserted {
		return "inserted", nil
	}
	return "updated", nil
}
