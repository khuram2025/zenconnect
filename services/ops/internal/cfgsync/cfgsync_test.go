package cfgsync

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
	"github.com/khuram2025/zenconnect/services/ops/internal/testpg"
)

const (
	acme   = "11111111-1111-1111-1111-111111111111"
	globex = "22222222-2222-2222-2222-222222222222"
	admin  = "33333333-3333-3333-3333-333333333333"
	queue  = "44444444-4444-4444-4444-444444444444"
	skill  = "55555555-5555-5555-5555-555555555555"
	flow   = "66666666-6666-6666-6666-666666666666"
	dept   = "77777777-7777-7777-7777-777777777777"
)

func open(t *testing.T, db testpg.DB, tenants ...string) *Service {
	t.Helper()
	ctx := context.Background()
	c, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(ctx)
	for i, id := range tenants {
		if _, err := c.Exec(ctx, "INSERT INTO tenants (id, slug, name, sip_domain) VALUES ($1, $2, $2, $3)", id, []string{"acme", "globex"}[i], []string{"acme.local", "globex.local"}[i]); err != nil {
			t.Fatal(err)
		}
	}
	d, err := store.Open(ctx, db.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(d.Close)
	return &Service{DB: d}
}

func exec(t *testing.T, s *Service, tenant, actor string, sqls ...string) {
	t.Helper()
	err := s.DB.Tx(context.Background(), store.Scope{Tenant: tenant, Actor: actor}, func(tx pgx.Tx) error {
		for _, q := range sqls {
			if _, err := tx.Exec(context.Background(), q); err != nil {
				return errors.New(q + ": " + err.Error())
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func seed(t *testing.T, s *Service, tenant string) {
	exec(t, s, tenant, admin,
		`INSERT INTO acd_skills (id, tenant_id, name) VALUES ('`+skill+`', current_setting('app.tenant_id')::uuid, 'billing')`,
		`INSERT INTO acd_queues (id, tenant_id, name, display_name, number, max_wait_seconds, service_level_goal_pct, notify_emails)
		   VALUES ('`+queue+`', current_setting('app.tenant_id')::uuid, 'sales', 'Sales', '8001', 3600, 80.5, '{supervisor@example.test}')`,
		`INSERT INTO acd_queue_skills (tenant_id, queue_id, skill_id, min_level) VALUES (current_setting('app.tenant_id')::uuid, '`+queue+`', '`+skill+`', 2)`,
		`INSERT INTO departments (id, tenant_id, name) VALUES ('`+dept+`', current_setting('app.tenant_id')::uuid, 'Support')`,
		`INSERT INTO ivr_flows (id, tenant_id, name, latest_version, created_by) VALUES ('`+flow+`', current_setting('app.tenant_id')::uuid, 'Main menu', 1, 'test')`,
		`INSERT INTO ivr_flow_versions (tenant_id, flow_id, version, definition, validation_ok, created_by)
		   VALUES (current_setting('app.tenant_id')::uuid, '`+flow+`', 1, '{"start":"hello","nodes":{"hello":{"type":"hangup"}}}', true, 'test')`,
		`UPDATE ivr_flows SET published_version = 1, published_at = now(), published_by = 'test' WHERE id = '`+flow+`'`,
		`INSERT INTO ops_notify_channels (tenant_id, kind, name, target, target_hint) VALUES (current_setting('app.tenant_id')::uuid, 'email', 'NOC mail', 'noc@example.test', 'noc@example.test')`,
		`INSERT INTO ops_notify_channels (tenant_id, kind, name, secret_target, target_hint) VALUES (current_setting('app.tenant_id')::uuid, 'teams', 'NOC Teams', 'https://example.test/webhook/PLANTED-SECRET', 'example.test/…')`,
	)
}

func TestHistoryTraceAndRevert(t *testing.T) {
	db := testpg.Start(t)
	s := open(t, db, acme, globex)
	ctx := context.Background()
	seed(t, s, acme)

	// Every insert is traced to who made it.
	all, err := s.List(ctx, acme, Filter{Limit: 200})
	if err != nil {
		t.Fatal(err)
	}
	if len(all) < 9 {
		t.Fatalf("want the seed traced, have %d changes", len(all))
	}
	for _, c := range all {
		if c.ActorID != admin || (c.Op != "insert" && c.Table != "ivr_flows") {
			t.Errorf("change %d: actor %q op %s", c.ID, c.ActorID, c.Op)
		}
	}
	// The Teams webhook is never kept in the history.
	raw, _ := json.Marshal(all)
	if strings.Contains(string(raw), "PLANTED-SECRET") {
		t.Fatal("secret in history")
	}
	// Other companies see nothing.
	if g, _ := s.List(ctx, globex, Filter{}); len(g) != 0 {
		t.Fatalf("globex sees %d acme changes", len(g))
	}

	// Change a queue setting; it is traced with the changed columns.
	exec(t, s, acme, admin, `UPDATE acd_queues SET display_name = 'Sales line', sla_seconds = 30, updated_at = now() WHERE id = '`+queue+`'`)
	// A change of runtime columns only is not recorded.
	exec(t, s, acme, admin, `UPDATE acd_queues SET updated_at = now() WHERE id = '`+queue+`'`)
	ch, _ := s.List(ctx, acme, Filter{Table: "acd_queues"})
	if len(ch) != 2 || ch[0].Op != "update" {
		t.Fatalf("queue changes: %+v", ch)
	}
	upd := ch[0]
	if !reflect.DeepEqual(upd.Changed, []string{"display_name", "sla_seconds"}) || upd.Old["display_name"] != "Sales" || upd.New["display_name"] != "Sales line" || upd.Name == "" {
		t.Fatalf("update: %+v", upd)
	}
	if f, _ := s.List(ctx, acme, Filter{Text: "sales line"}); len(f) != 1 {
		t.Fatalf("text filter: %d", len(f))
	}

	// Revert it.
	rid, err := s.Revert(ctx, acme, admin, upd.ID)
	if err != nil || rid == 0 {
		t.Fatalf("revert: %v %d", err, rid)
	}
	var name string
	var sla int
	s.DB.Tx(ctx, store.Scope{Tenant: acme}, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, "SELECT display_name, sla_seconds FROM acd_queues WHERE id = $1", queue).Scan(&name, &sla)
	})
	if name != "Sales" || sla != 20 {
		t.Fatalf("after revert: %s %d", name, sla)
	}
	rc, _ := s.Get(ctx, acme, rid)
	if rc == nil || rc.RevertOf == nil || *rc.RevertOf != upd.ID {
		t.Fatalf("revert change: %+v", rc)
	}
	if again, _ := s.Get(ctx, acme, upd.ID); again.RevertedBy == nil || *again.RevertedBy != rid {
		t.Fatalf("reverted_by: %+v", again)
	}
	var conflict *Conflict
	if _, err := s.Revert(ctx, acme, admin, upd.ID); !errors.As(err, &conflict) {
		t.Fatalf("second revert: %v", err)
	}

	// A change that was changed again cannot be reverted until the newer one is.
	exec(t, s, acme, admin, `UPDATE departments SET name = 'Support desk' WHERE id = '`+dept+`'`)
	exec(t, s, acme, admin, `UPDATE departments SET name = 'Helpdesk' WHERE id = '`+dept+`'`)
	dc, _ := s.List(ctx, acme, Filter{Table: "departments"})
	if _, err := s.Revert(ctx, acme, admin, dc[1].ID); !errors.As(err, &conflict) {
		t.Fatalf("stale revert: %v", err)
	}
	if _, err := s.Revert(ctx, acme, admin, dc[0].ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Revert(ctx, acme, admin, dc[1].ID); err != nil {
		t.Fatalf("revert in order: %v", err)
	}

	// Delete and revert the delete; then revert an insert (removes the row).
	exec(t, s, acme, admin, `DELETE FROM acd_queue_skills WHERE queue_id = '`+queue+`'`)
	qs, _ := s.List(ctx, acme, Filter{Table: "acd_queue_skills"})
	if qs[0].Op != "delete" {
		t.Fatalf("delete traced: %+v", qs[0])
	}
	if _, err := s.Revert(ctx, acme, admin, qs[0].ID); err != nil {
		t.Fatalf("revert delete: %v", err)
	}
	var lvl int
	s.DB.Tx(ctx, store.Scope{Tenant: acme}, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, "SELECT min_level FROM acd_queue_skills WHERE queue_id = $1", queue).Scan(&lvl)
	})
	if lvl != 2 {
		t.Fatalf("restored level %d", lvl)
	}
	exec(t, s, acme, admin, `INSERT INTO acd_skills (tenant_id, name) VALUES (current_setting('app.tenant_id')::uuid, 'temp')`)
	sk, _ := s.List(ctx, acme, Filter{Table: "acd_skills"})
	if _, err := s.Revert(ctx, acme, admin, sk[0].ID); err != nil {
		t.Fatalf("revert insert: %v", err)
	}
	var n int
	s.DB.Tx(ctx, store.Scope{Tenant: acme}, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, "SELECT count(*) FROM acd_skills WHERE name = 'temp'").Scan(&n)
	})
	if n != 0 {
		t.Fatal("insert not reverted")
	}

	// Secret-only changes cannot be reverted (the old value is not kept).
	exec(t, s, acme, admin, `UPDATE ops_notify_channels SET secret_target = 'https://example.test/webhook/OTHER' WHERE kind = 'teams'`)
	tc, _ := s.List(ctx, acme, Filter{Table: "ops_notify_channels"})
	if _, err := s.Revert(ctx, acme, admin, tc[0].ID); !errors.As(err, &conflict) {
		t.Fatalf("secret revert: %v", err)
	}

	// The app role cannot write history itself.
	err = s.DB.Tx(ctx, store.Scope{Tenant: acme}, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, "INSERT INTO cfg_changes (tenant_id, table_name, op, row_key) VALUES ($1, 'x', 'insert', '{}')", acme)
		return err
	})
	if err == nil || !strings.Contains(err.Error(), "permission denied") {
		t.Fatalf("forged history: %v", err)
	}
	tables, err := s.Tables(ctx, acme)
	if err != nil || len(tables) < 40 {
		t.Fatalf("tables: %d %v", len(tables), err)
	}
}

// An export from one appliance loads cleanly on a second one, and exports again to the same content.
func TestExportImportOnSecondAppliance(t *testing.T) {
	ctx := context.Background()
	a := open(t, testpg.Start(t), acme)
	seed(t, a, acme)
	ex, err := a.Export(ctx, acme, map[string]any{"company": "acme", "appliance": "zc-test-a"})
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(ex)
	if strings.Contains(string(raw), "PLANTED-SECRET") || strings.Contains(string(raw), acme) {
		t.Fatal("export carries a secret or the source company id")
	}
	for _, et := range ex.Tables {
		if et.Table == "acd_agents" || et.Table == "department_members" {
			t.Fatalf("%s is about people and must not be exported", et.Table)
		}
	}
	// Through a file, as the console does.
	var file Export
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	if err := dec.Decode(&file); err != nil {
		t.Fatal(err)
	}

	b := open(t, testpg.Start(t), globex) // the second appliance has another company id
	dry, err := b.Import(ctx, globex, admin, &file, true, false)
	if err != nil {
		t.Fatal(err)
	}
	if dry.Applied || dry.Totals.Failed != 0 || dry.Totals.Inserted != 8 {
		t.Fatalf("dry run: %+v", dry)
	}
	var cnt int
	b.DB.Tx(ctx, store.Scope{Tenant: globex}, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, "SELECT count(*) FROM acd_queues").Scan(&cnt)
	})
	if cnt != 0 {
		t.Fatal("dry run wrote rows")
	}

	res, err := b.Import(ctx, globex, admin, &file, false, true)
	if err != nil {
		t.Fatal(err)
	}
	if !res.Applied || res.Totals.Failed != 0 || res.Totals.Inserted != dry.Totals.Inserted {
		t.Fatalf("import: %+v", res)
	}
	warned := false
	for _, w := range res.Warnings {
		if strings.Contains(w, "Alert channels") && strings.Contains(w, "secret") {
			warned = true
		}
	}
	if !warned {
		t.Errorf("no warning about the Teams webhook: %v", res.Warnings)
	}
	// The import is traced in the history and recorded.
	hist, _ := b.List(ctx, globex, Filter{Limit: 200})
	if len(hist) < 8 || hist[0].ImportID != res.ID || hist[0].ActorID != admin {
		t.Fatalf("import history: %d %+v", len(hist), hist[0])
	}

	// Same content when exported again (ids, numbers and the published flow version included).
	ex2, err := b.Export(ctx, globex, map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	if ex2.SHA256 != ex.SHA256 {
		for i := range ex.Tables {
			x, _ := json.Marshal(ex.Tables[i])
			y, _ := json.Marshal(ex2.Tables[i])
			if string(x) != string(y) && !strings.Contains(string(x), "created_at") {
				t.Errorf("%s differs:\n%s\n%s", ex.Tables[i].Table, x, y)
			}
		}
	}
	// Importing again changes nothing.
	again, err := b.Import(ctx, globex, admin, &file, false, true)
	if err != nil || again.Totals.Inserted != 0 || again.Totals.Updated != 0 || again.Totals.Failed != 0 {
		t.Fatalf("re-import: %+v %v", again, err)
	}

	// A file whose numbers were rewritten by another JSON parser (80.50 -> 80.5) still matches.
	var viaJS Export
	if err := json.Unmarshal(raw, &viaJS); err != nil { // float64 numbers, as a browser would
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "80.50") {
		t.Fatal("expected numeric 80.50 in the export")
	}
	rb, _ := json.Marshal(viaJS)
	var viaJSNum Export
	dec = json.NewDecoder(strings.NewReader(string(rb)))
	dec.UseNumber()
	dec.Decode(&viaJSNum)
	if _, err := b.Import(ctx, globex, admin, &viaJSNum, true, true); err != nil {
		t.Fatalf("re-encoded numbers: %v", err)
	}

	// A changed file is refused.
	file.Tables[0].Rows = append(file.Tables[0].Rows, map[string]any{"id": "x"})
	if _, err := b.Import(ctx, globex, admin, &file, true, false); !errors.Is(err, ErrBadExport) {
		t.Fatalf("tampered export: %v", err)
	}
}
