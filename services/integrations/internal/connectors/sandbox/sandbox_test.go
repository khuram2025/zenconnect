package sandbox

import (
	"context"
	"errors"
	"testing"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

func open(t *testing.T, id string, seed bool) *conn {
	t.Helper()
	c, err := New(connector.Config{ConnectionID: id, Values: map[string]any{"seed": seed}}, connector.Deps{})
	if err != nil {
		t.Fatal(err)
	}
	return c.(*conn)
}

func TestSeedSearchAndReadOnlyOrders(t *testing.T) {
	ctx := context.Background()
	c := open(t, "t-seed", true)
	if _, err := c.GetRecord(ctx, "order", "ORD-1001"); err != nil {
		t.Fatalf("seeded order: %v", err)
	}
	open_, err := c.SearchRecords(ctx, "case", connector.RecordQuery{Where: map[string]string{"status": "open"}, Limit: 2})
	if err != nil || len(open_) != 2 {
		t.Fatalf("search: %v %d", err, len(open_))
	}
	if _, err := c.CreateRecord(ctx, "order", map[string]any{"total": 1}, ""); err == nil {
		t.Fatal("orders must be read-only")
	}
	if _, err := c.CreateRecord(ctx, "booking", map[string]any{"colour": "red"}, ""); err == nil {
		t.Fatal("unknown field accepted")
	}
	if _, err := c.GetRecord(ctx, "order", "ORD-0"); !errors.Is(err, connector.ErrRecordNotFound) {
		t.Fatalf("missing record: %v", err)
	}
	// Records survive a rebuilt instance of the same connection; an unseeded connection starts empty.
	if _, err := open(t, "t-seed", true).GetRecord(ctx, "order", "ORD-1001"); err != nil {
		t.Fatal(err)
	}
	if rs, _ := open(t, "t-empty", false).SearchRecords(ctx, "order", connector.RecordQuery{}); len(rs) != 0 {
		t.Fatalf("unseeded connection has %d orders", len(rs))
	}
}

func TestIdempotentCreateAndVersionGuard(t *testing.T) {
	ctx := context.Background()
	c := open(t, "t-write", true)
	f := map[string]any{"customer_phone": "+15550109", "service": "checkup", "start": "2027-01-04T10:00:00Z"}
	a, err := c.CreateRecord(ctx, "booking", f, "k1")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := c.CreateRecord(ctx, "booking", f, "k1")
	if a.ID != b.ID {
		t.Fatalf("same key made two bookings: %s %s", a.ID, b.ID)
	}
	before, after, err := c.UpdateRecord(ctx, "booking", a.ID, map[string]any{"status": "cancelled", "notes": nil}, a.Version)
	if err != nil || before.Version == after.Version || after.Fields["status"] != "cancelled" {
		t.Fatalf("update: %v %+v %+v", err, before, after)
	}
	if _, _, err := c.UpdateRecord(ctx, "booking", a.ID, map[string]any{"status": "booked"}, a.Version); !errors.Is(err, connector.ErrVersionConflict) {
		t.Fatalf("stale version: %v", err)
	}
}

func TestLookupProfile(t *testing.T) {
	var lu connector.ContactLookuper = open(t, "lookup-profile", true)
	p, err := connector.ParsePhone("+15550100", "")
	if err != nil {
		t.Fatal(err)
	}
	got, err := lu.LookupContacts(context.Background(), p)
	if err != nil || len(got) != 1 {
		t.Fatalf("%v %v", got, err)
	}
	ct := got[0]
	if ct.DisplayName != "Layla Haddad" || ct.Type != "customer" || ct.Profile == nil {
		t.Fatalf("contact %+v", ct)
	}
	pr := ct.Profile
	// Orders 1001 (shipped, USD 40.00) and 1005 (shipped, USD 108.52): 148.52, Silver.
	if pr.Segment != "Silver" || pr.LifetimeValue == nil || pr.LifetimeValue.Amount != 148.52 || pr.LifetimeValue.Currency != "USD" {
		t.Errorf("value %+v %+v", pr.Segment, pr.LifetimeValue)
	}
	if len(pr.RecentOrders) != 2 || pr.RecentOrders[0].ID != "ORD-1005" || pr.RecentOrders[0].At == nil {
		t.Errorf("orders %+v", pr.RecentOrders)
	}
	if len(pr.OpenCases) != 1 || pr.OpenCases[0].Title != "Router keeps dropping" {
		t.Errorf("cases %+v", pr.OpenCases)
	}
	// A cancelled order is listed but not counted; an unknown number is no match.
	p3, _ := connector.ParsePhone("+15550103", "")
	got, _ = lu.LookupContacts(context.Background(), p3)
	if len(got) != 1 || got[0].Profile.LifetimeValue.Amount != 0 || got[0].Profile.Segment != "Standard" || len(got[0].Profile.OpenCases) != 0 {
		t.Errorf("cancelled-only customer %+v", got)
	}
	none, _ := connector.ParsePhone("+15559999", "")
	if got, err := lu.LookupContacts(context.Background(), none); err != nil || len(got) != 0 {
		t.Errorf("unknown %v %v", got, err)
	}
	// Turned off: no matches.
	off, _ := New(connector.Config{ConnectionID: "lookup-profile", Values: map[string]any{"screen_pop": false}}, connector.Deps{})
	if got, _ := off.(connector.ContactLookuper).LookupContacts(context.Background(), p); len(got) != 0 {
		t.Errorf("screen_pop off: %v", got)
	}
}

func TestAudiences(t *testing.T) {
	ctx := context.Background()
	c, err := New(connector.Config{ConnectionID: "t-aud", Values: map[string]any{"seed": true, "audience_size": 120}}, connector.Deps{})
	if err != nil {
		t.Fatal(err)
	}
	src := c.(connector.AudienceSource)
	if !Manifest.Has(connector.CapAudiences) {
		t.Fatal("manifest lacks audiences")
	}
	list, err := src.Audiences(ctx)
	if err != nil || len(list) != 4 || list[0].ID != "overdue_invoices" || *list[0].Size != 120 {
		t.Fatalf("audiences %+v %v", list, err)
	}
	ms, total, noPhone, err := src.AudienceMembers(ctx, "overdue_invoices", 50)
	if err != nil || total != 120 || noPhone != 0 || len(ms) != 50 {
		t.Fatalf("members %d of %d (%d without phone) %v", len(ms), total, noPhone, err)
	}
	all, _, _, _ := src.AudienceMembers(ctx, "overdue_invoices", connector.MaxAudience)
	seen := map[string]bool{}
	for _, m := range all {
		if seen[m.Phone] || m.Name == "" || m.Fields["Days overdue"] == "" {
			t.Fatalf("member %+v", m)
		}
		seen[m.Phone] = true
	}
	// The same list twice gives the same people.
	again, _, _, _ := src.AudienceMembers(ctx, "overdue_invoices", 50)
	if again[7].Phone != ms[7].Phone || again[7].Name != ms[7].Name {
		t.Fatal("not deterministic")
	}
	for _, a := range list[1:] {
		rs, n, _, err := src.AudienceMembers(ctx, a.ID, 1000)
		if err != nil || n != *a.Size || len(rs) != n {
			t.Fatalf("%s: %d of %d %v", a.ID, len(rs), n, err)
		}
	}
	if _, _, _, err := src.AudienceMembers(ctx, "nope", 10); !errors.Is(err, connector.ErrRecordNotFound) {
		t.Fatalf("unknown list: %v", err)
	}
	// The size is clamped to the sandbox's limit.
	big, _ := New(connector.Config{ConnectionID: "t-aud2", Values: map[string]any{"audience_size": 999999}}, connector.Deps{})
	if l, _ := big.(connector.AudienceSource).Audiences(ctx); *l[0].Size > maxSynthetic {
		t.Fatalf("size %d", *l[0].Size)
	}
}
