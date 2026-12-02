package store_test

import (
	"context"
	"errors"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
	"github.com/khuram2025/zenconnect/services/integrations/internal/testpg"
)

const (
	tA = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"
	tB = "7a2d1c9f-3e4b-4c6d-9eaf-1b2c3d4e5f60"
)

func seed(t *testing.T, adminURL string) {
	ctx := context.Background()
	c, err := pgx.Connect(ctx, adminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(ctx)
	_, err = c.Exec(ctx, `
		INSERT INTO tenants (id, slug, name, sip_domain) VALUES
		  ('`+tA+`', 'acme', 'Acme', 'acme.local'), ('`+tB+`', 'globex', 'Globex', 'globex.local');
		INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b) VALUES
		  ('`+tA+`', '1001', 'acme.local', repeat('a', 32), repeat('b', 32));
		INSERT INTO web_users (id, tenant_id, email, display_name, password_hash, roles, sip_subscriber_id)
		  SELECT '0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b10', '`+tA+`', 'agent@acme.example', 'Agent', '$argon2id$x', '{agent}', id
		  FROM sip_subscribers WHERE username = '1001';`)
	if err != nil {
		t.Fatal(err)
	}
}

func TestPostgresStoreUnderRLS(t *testing.T) {
	db := testpg.Start(t)
	seed(t, db.AdminURL)
	ctx := context.Background()
	st, err := store.OpenPostgres(ctx, db.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	a, err := st.CreateConnection(ctx, store.Connection{TenantID: tA, Connector: "salesforce", Name: "SF", Enabled: true,
		Config: map[string]any{"instance_url": "https://acme.my.salesforce.com"}, SecretKeyID: "k1", SecretCipher: []byte{1, 2, 3},
		SecretFields: []string{"client_secret"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateConnection(ctx, store.Connection{TenantID: tA, Connector: "hubspot", Name: "SF", Enabled: true}); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("duplicate name: %v", err)
	}
	b, err := st.CreateConnection(ctx, store.Connection{TenantID: tB, Connector: "hubspot", Name: "HS", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	// Writing a row for another tenant than the session's is refused by RLS
	// WITH CHECK, and reading across tenants returns nothing.
	if _, err := st.GetConnection(ctx, tB, a.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("cross-tenant read: %v", err)
	}
	if err := st.DeleteConnection(ctx, tB, a.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("cross-tenant delete: %v", err)
	}
	if _, err := st.GetConnection(ctx, tA, "not-a-uuid"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("bad uuid: %v", err)
	}
	list, next, err := st.ListConnections(ctx, tA, "", 50)
	if err != nil || len(list) != 1 || next != "" || list[0].Config["instance_url"] != "https://acme.my.salesforce.com" ||
		string(list[0].SecretCipher) != "\x01\x02\x03" {
		t.Fatalf("list: %+v %q %v", list, next, err)
	}
	// Paging.
	for i := 0; i < 3; i++ {
		if _, err := st.CreateConnection(ctx, store.Connection{TenantID: tA, Connector: "webhook", Name: "W" + strconv.Itoa(i)}); err != nil {
			t.Fatal(err)
		}
	}
	p1, next, _ := st.ListConnections(ctx, tA, "", 2)
	p2, next2, _ := st.ListConnections(ctx, tA, next, 2)
	if len(p1) != 2 || len(p2) != 2 || next2 != "" || p1[1].ID == p2[0].ID {
		t.Fatalf("paging %d %d %q", len(p1), len(p2), next2)
	}

	a.Name, a.Config = "Salesforce", map[string]any{"api_version": "v62.0"}
	upd, err := st.UpdateConnection(ctx, a)
	if err != nil || upd.Name != "Salesforce" || !upd.UpdatedAt.After(a.UpdatedAt) || upd.Status != "unchecked" {
		t.Fatalf("update %+v %v", upd, err)
	}
	if err := st.SetConnectionStatus(ctx, tA, a.ID, "unreachable", "dial tcp: timeout", time.Now()); err != nil {
		t.Fatal(err)
	}

	// web_users -> extension, under RLS.
	if ext, err := st.ExtensionOfWebUser(ctx, tA, "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b10"); err != nil || ext != "1001" {
		t.Fatalf("own extension %q %v", ext, err)
	}
	if ext, _ := st.ExtensionOfWebUser(ctx, tB, "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b10"); ext != "" {
		t.Fatal("extension visible to another tenant")
	}

	links, err := st.ReplaceUserLinks(ctx, tA, a.ID, []store.UserLink{{Extension: "1001", ExternalUserID: "005000000000001AAA",
		WebUserID: "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b10"}})
	if err != nil || len(links) != 1 || links[0].WebUserID == "" {
		t.Fatalf("links %+v %v", links, err)
	}
	if _, err := st.ReplaceUserLinks(ctx, tB, a.ID, nil); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("cross-tenant links: %v", err)
	}

	// Outbox: enqueue is idempotent; the cross-tenant scan sees both
	// tenants' due jobs (ids only); claim leases; finish; retry.
	created, err := st.EnqueueCallLog(ctx, tA, a.ID, "call-1", []byte(`{"call_id":"call-1"}`))
	if err != nil || !created {
		t.Fatalf("enqueue %v %v", created, err)
	}
	if again, _ := st.EnqueueCallLog(ctx, tA, a.ID, "call-1", []byte(`{}`)); again {
		t.Fatal("enqueue not idempotent")
	}
	if _, err := st.EnqueueCallLog(ctx, tB, a.ID, "call-x", []byte(`{}`)); err == nil {
		t.Fatal("enqueued into another tenant's connection")
	}
	if _, err := st.EnqueueCallLog(ctx, tB, b.ID, "call-2", []byte(`{}`)); err != nil {
		t.Fatal(err)
	}
	due, err := st.DueCallLogs(ctx, 10)
	if err != nil || len(due) != 2 {
		t.Fatalf("due %+v %v", due, err)
	}
	var idA int64
	for _, d := range due {
		if d.TenantID == tA {
			idA, _ = strconv.ParseInt(d.ID, 10, 64)
		}
	}
	if _, ok, _ := st.ClaimCallLog(ctx, tB, idA, time.Minute); ok {
		t.Fatal("claimed another tenant's job")
	}
	job, ok, err := st.ClaimCallLog(ctx, tA, idA, time.Minute)
	if err != nil || !ok || job.Attempts != 1 || job.Status != "in_flight" {
		t.Fatalf("claim %+v %v %v", job, ok, err)
	}
	if _, ok, _ := st.ClaimCallLog(ctx, tA, idA, time.Minute); ok {
		t.Fatal("double claim")
	}
	if err := st.FinishCallLog(ctx, tA, idA, "failed", "", "INVALID_FIELD", time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RetryCallLog(ctx, tA, idA); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RetryCallLog(ctx, tA, idA); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("retry of pending: %v", err)
	}
	job, ok, _ = st.ClaimCallLog(ctx, tA, idA, time.Minute)
	if !ok || job.Attempts != 1 {
		t.Fatalf("reclaim after retry %+v", job)
	}
	if err := st.FinishCallLog(ctx, tA, idA, "done", "00T1", "", time.Now()); err != nil {
		t.Fatal(err)
	}
	logs, _, err := st.ListCallLogs(ctx, tA, store.LogFilter{Status: "done"}, "", 10)
	if err != nil || len(logs) != 1 || logs[0].ExternalID != "00T1" {
		t.Fatalf("list logs %+v %v", logs, err)
	}
	if refs, err := st.ActiveConnections(ctx); err != nil || len(refs) != 2 { // the three paging fixtures are disabled
		t.Fatalf("active %d %v", len(refs), err)
	}
	if n, err := st.PurgeCallLogs(ctx, 24*time.Hour); err != nil || n != 0 {
		t.Fatalf("purge kept recent rows? %d %v", n, err)
	}
	// Deleting a connection cascades to its links and outbox.
	if err := st.DeleteConnection(ctx, tA, a.ID); err != nil {
		t.Fatal(err)
	}
	if logs, _, _ := st.ListCallLogs(ctx, tA, store.LogFilter{}, "", 10); len(logs) != 0 {
		t.Fatal("outbox rows survived connection delete")
	}
}

// The app role must not be able to bypass RLS by forgetting the tenant.
func TestNoTenantSeesNothing(t *testing.T) {
	db := testpg.Start(t)
	seed(t, db.AdminURL)
	ctx := context.Background()
	st, _ := store.OpenPostgres(ctx, db.AppURL)
	defer st.Close()
	if _, err := st.CreateConnection(ctx, store.Connection{TenantID: tA, Connector: "webhook", Name: "W"}); err != nil {
		t.Fatal(err)
	}
	c, err := pgx.Connect(ctx, db.AppURL)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(ctx)
	var n int
	if err := c.QueryRow(ctx, `SELECT count(*) FROM integration_connections`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("rows visible without a tenant: %d %v", n, err)
	}
	if _, err := c.Exec(ctx, `SELECT integrations_purge_call_logs(interval '0')`); err != nil {
		t.Fatalf("app role cannot run purge: %v", err)
	}
	if _, err := c.Exec(ctx, `DELETE FROM integration_call_logs`); err != nil {
		t.Fatalf("delete: %v", err)
	}
}
