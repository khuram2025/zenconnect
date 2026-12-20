// Package sandbox is a built-in record system with synthetic data: orders,
// bookings and cases that AI actions can read and change without any outside
// account (build plan P3-02). It is for tests, demos and agent test calls; it
// talks to nothing outside the process.
//
// Records live in memory per connection and survive the engine rebuilding the
// connection's instance, but not a restart of the service: each start (or a
// connection created with seed on) begins from the same synthetic records.
package sandbox

import (
	"context"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

var Manifest = connector.Manifest{
	ID:       "sandbox",
	Name:     "Sandbox (synthetic records)",
	Category: "test",
	Description: "Made-up orders, bookings and support cases for trying AI actions: look up an order, book an appointment, " +
		"update a case, undo it, log campaign call results. Nothing leaves ZenConnect.",
	Capabilities: []connector.Capability{connector.CapRecordRead, connector.CapRecordWrite, connector.CapContactLookup, connector.CapAudiences},
	Fields: []connector.Field{
		{Name: "seed", Label: "Start with sample records", Type: connector.FieldBool, Default: true},
		{Name: "screen_pop", Label: "Show its customers on the customer card", Type: connector.FieldBool, Default: true,
			Help: "When a customer with sample orders, bookings or cases calls, the card shows their segment, value, open cases and recent orders."},
		{Name: "audience_size", Label: "Customers in the overdue invoices list", Type: connector.FieldInt, Default: 250,
			Help: "Size of the made-up \"Invoices overdue 30 days\" list offered to campaigns (0 to 3,000). Its numbers are fictional (555-01xx)."},
		{Name: "simulate_outage", Label: "Simulate an outage", Type: connector.FieldBool, Default: false,
			Help: "Answer every call as if the system could not be reached (for trying retries, the circuit breaker and the write queue). Records are kept."},
	},
	Egress: []string{},
	Docs:   "Records are kept in memory and start again from the sample set when the integrations service restarts.",
}

func Register(r *connector.Registry) { r.Register(Manifest, New) }

// writable lists the fields each object accepts; orders are read-only.
var writable = map[string]map[string]bool{
	"booking": {"customer_phone": true, "customer_name": true, "service": true, "start": true, "duration_min": true, "status": true, "notes": true},
	"case":    {"customer_phone": true, "subject": true, "status": true, "priority": true, "notes": true},
	"order":   {},
	// activity: a call logged against a customer (the dialer's campaign results, P4-14).
	"activity": {"customer_phone": true, "customer_ref": true, "customer_name": true, "campaign": true, "attempt_id": true,
		"attempt_no": true, "outcome": true, "handled_by": true, "ai_agent": true, "ai_outcome": true, "disposition": true,
		"agent_extension": true, "summary": true, "ended_at": true, "talk_seconds": true, "type": true},
}

type rec struct {
	fields  map[string]any
	version int
}

type db struct {
	mu      sync.Mutex
	objects map[string]map[string]*rec // object -> id -> record
	next    map[string]int
	keys    map[string]string // object/idempotency key -> id
}

var (
	dbsMu sync.Mutex
	dbs   = map[string]*db{}
)

// forConnection returns the connection's records, creating (and seeding) them once.
func forConnection(id string, seed bool) *db {
	dbsMu.Lock()
	defer dbsMu.Unlock()
	if d, ok := dbs[id]; ok {
		return d
	}
	d := &db{objects: map[string]map[string]*rec{"order": {}, "booking": {}, "case": {}, "activity": {}},
		next: map[string]int{"order": 1001, "booking": 5001, "case": 7001, "activity": 90001}, keys: map[string]string{}}
	if seed {
		d.seed()
	}
	dbs[id] = d
	return d
}

func (d *db) seed() {
	day := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	phones := []string{"+15550100", "+15550101", "+15550102", "+15550103"}
	names := []string{"Layla Haddad", "Omar Farouk", "Grace Chen", "Daniel Okafor"}
	statuses := []string{"shipped", "processing", "delivered", "cancelled"}
	for i := 0; i < 8; i++ {
		d.put("order", map[string]any{"customer_phone": phones[i%4], "customer_name": names[i%4], "status": statuses[i%4],
			"total": fmt.Sprintf("USD %d.%02d", 40+i*17, (i*13)%100), "delivery_date": day.AddDate(0, 0, i-3).Format("2006-01-02")})
	}
	for i := 0; i < 4; i++ {
		d.put("booking", map[string]any{"customer_phone": phones[i], "customer_name": names[i], "service": "installation visit",
			"start": day.Add(time.Duration(9+i) * time.Hour).Format(time.RFC3339), "duration_min": 60, "status": "confirmed"})
	}
	subjects := []string{"Router keeps dropping", "Refund not received", "Wrong item delivered"}
	for i := 0; i < 3; i++ {
		d.put("case", map[string]any{"customer_phone": phones[i], "subject": subjects[i], "status": "open", "priority": "normal"})
	}
}

func (d *db) put(object string, fields map[string]any) (string, *rec) {
	prefix := map[string]string{"order": "ORD-", "booking": "BK-", "case": "CS-", "activity": "ACT-"}[object]
	id := prefix + strconv.Itoa(d.next[object])
	d.next[object]++
	r := &rec{fields: fields, version: 1}
	d.objects[object][id] = r
	return id, r
}

func view(object, id string, r *rec) connector.Record {
	f := make(map[string]any, len(r.fields))
	for k, v := range r.fields {
		f[k] = v
	}
	return connector.Record{Object: object, ID: id, Fields: f, Version: strconv.Itoa(r.version)}
}

type conn struct {
	d            *db
	down         bool
	screenPop    bool
	audienceSize int
}

func (c *conn) outage() error {
	if c.down {
		return connector.Errf(connector.KindUnreachable, "sandbox outage simulated: connection refused")
	}
	return nil
}

func New(cfg connector.Config, _ connector.Deps) (connector.Connector, error) {
	seed := true
	if v, ok := cfg.Values["seed"].(bool); ok {
		seed = v
	}
	pop := true
	if v, ok := cfg.Values["screen_pop"].(bool); ok {
		pop = v
	}
	size := 250
	if _, ok := cfg.Values["audience_size"]; ok {
		size = min(max(cfg.Int("audience_size"), 0), maxSynthetic)
	}
	return &conn{d: forConnection(cfg.ConnectionID, seed), down: cfg.Bool("simulate_outage"), screenPop: pop, audienceSize: size}, nil
}

func (c *conn) Check(context.Context) (string, error) {
	if err := c.outage(); err != nil {
		return "", err
	}
	c.d.mu.Lock()
	defer c.d.mu.Unlock()
	return fmt.Sprintf("sandbox: %d orders, %d bookings, %d cases, %d call activities", len(c.d.objects["order"]),
		len(c.d.objects["booking"]), len(c.d.objects["case"]), len(c.d.objects["activity"])), nil
}

func (c *conn) Objects() []string { return []string{"activity", "booking", "case", "order"} }

func (c *conn) GetRecord(_ context.Context, object, id string) (connector.Record, error) {
	if err := c.outage(); err != nil {
		return connector.Record{}, err
	}
	c.d.mu.Lock()
	defer c.d.mu.Unlock()
	r, ok := c.d.objects[object][id]
	if !ok {
		return connector.Record{}, connector.ErrRecordNotFound
	}
	return view(object, id, r), nil
}

func (c *conn) SearchRecords(_ context.Context, object string, q connector.RecordQuery) ([]connector.Record, error) {
	if err := c.outage(); err != nil {
		return nil, err
	}
	c.d.mu.Lock()
	defer c.d.mu.Unlock()
	m, ok := c.d.objects[object]
	if !ok {
		return nil, connector.ErrRecordNotFound
	}
	ids := make([]string, 0, len(m))
	for id := range m {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	out := []connector.Record{}
	for _, id := range ids {
		r := m[id]
		match := true
		for k, v := range q.Where {
			if fmt.Sprint(r.fields[k]) != v {
				match = false
				break
			}
		}
		if match {
			out = append(out, view(object, id, r))
			if q.Limit > 0 && len(out) >= q.Limit {
				break
			}
		}
	}
	return out, nil
}

func checkFields(object string, fields map[string]any) error {
	allowed, ok := writable[object]
	if !ok {
		return connector.ErrRecordNotFound
	}
	if len(allowed) == 0 {
		return connector.Errf(connector.KindInvalid, "%s records are read-only", object)
	}
	for k := range fields {
		if !allowed[k] {
			return connector.Errf(connector.KindInvalid, "%s has no field %q", object, k)
		}
	}
	return nil
}

func (c *conn) CreateRecord(_ context.Context, object string, fields map[string]any, key string) (connector.Record, error) {
	if err := c.outage(); err != nil {
		return connector.Record{}, err
	}
	if err := checkFields(object, fields); err != nil {
		return connector.Record{}, err
	}
	c.d.mu.Lock()
	defer c.d.mu.Unlock()
	if key != "" {
		if id, ok := c.d.keys[object+"/"+key]; ok {
			if r, ok := c.d.objects[object][id]; ok {
				return view(object, id, r), nil
			}
		}
	}
	f := make(map[string]any, len(fields))
	for k, v := range fields {
		f[k] = v
	}
	id, r := c.d.put(object, f)
	if key != "" {
		c.d.keys[object+"/"+key] = id
	}
	return view(object, id, r), nil
}

func (c *conn) UpdateRecord(_ context.Context, object, id string, fields map[string]any, ifVersion string) (connector.Record, connector.Record, error) {
	if err := c.outage(); err != nil {
		return connector.Record{}, connector.Record{}, err
	}
	if err := checkFields(object, fields); err != nil {
		return connector.Record{}, connector.Record{}, err
	}
	c.d.mu.Lock()
	defer c.d.mu.Unlock()
	r, ok := c.d.objects[object][id]
	if !ok {
		return connector.Record{}, connector.Record{}, connector.ErrRecordNotFound
	}
	if ifVersion != "" && ifVersion != strconv.Itoa(r.version) {
		return connector.Record{}, connector.Record{}, connector.ErrVersionConflict
	}
	before := view(object, id, r)
	for k, v := range fields {
		if v == nil {
			delete(r.fields, k)
		} else {
			r.fields[k] = v
		}
	}
	r.version++
	return before, view(object, id, r), nil
}

// LookupContacts finds the sandbox customer with this phone number (orders, bookings and cases carry
// customer_phone) and returns them with their profile for the Customer 360 card (P3-12). The sandbox has no
// customer object, so the customer is the phone number. Segment and value are worked out from the orders
// that were not cancelled: Gold from 300, Silver from 100, otherwise Standard. Synthetic, like the records.
func (c *conn) LookupContacts(_ context.Context, p connector.Phone) ([]connector.Contact, error) {
	if err := c.outage(); err != nil {
		return nil, err
	}
	if !c.screenPop {
		return []connector.Contact{}, nil
	}
	c.d.mu.Lock()
	defer c.d.mu.Unlock()
	want := map[string]bool{}
	for _, v := range p.Variants() {
		want[strings.TrimPrefix(v, "+")] = true
	}
	mine := func(r *rec) bool {
		ph, _ := r.fields["customer_phone"].(string)
		return ph != "" && want[strings.TrimPrefix(ph, "+")]
	}
	name, found := "", false
	prof := &connector.Profile{OpenCases: []connector.ProfileItem{}, RecentOrders: []connector.ProfileItem{}}
	var value float64
	currency := ""
	for _, object := range []string{"order", "case", "booking"} {
		ids := make([]string, 0)
		for id, r := range c.d.objects[object] {
			if mine(r) {
				ids = append(ids, id)
			}
		}
		// Newest first: ids grow with each record.
		sort.Slice(ids, func(i, j int) bool { return idNum(ids[i]) > idNum(ids[j]) })
		for _, id := range ids {
			r := c.d.objects[object][id]
			found = true
			if n, _ := r.fields["customer_name"].(string); n != "" && name == "" {
				name = n
			}
			status, _ := r.fields["status"].(string)
			switch object {
			case "order":
				amt, cur := money(r.fields["total"])
				if status != "cancelled" && amt != nil {
					value += amt.Amount
					currency = cur
				}
				if len(prof.RecentOrders) < connector.ProfileItems {
					it := connector.ProfileItem{ID: id, Status: status, Amount: amt}
					if d, err := time.Parse("2006-01-02", fmt.Sprint(r.fields["delivery_date"])); err == nil {
						it.At, it.Title = &d, "Delivery "+d.Format("2 Jan")
					}
					prof.RecentOrders = append(prof.RecentOrders, it)
				}
			case "case":
				if status != "closed" && status != "resolved" && len(prof.OpenCases) < connector.ProfileItems {
					t, _ := r.fields["subject"].(string)
					prof.OpenCases = append(prof.OpenCases, connector.ProfileItem{ID: id, Title: t, Status: status})
				}
			}
		}
	}
	if !found {
		return []connector.Contact{}, nil
	}
	if value > 0 || len(prof.RecentOrders) > 0 {
		prof.LifetimeValue = &connector.Money{Amount: float64(int(value*100+0.5)) / 100, Currency: currency}
		switch {
		case value >= 300:
			prof.Segment = "Gold"
		case value >= 100:
			prof.Segment = "Silver"
		default:
			prof.Segment = "Standard"
		}
	}
	if name == "" {
		name = p.E164
	}
	return []connector.Contact{{ExternalID: p.E164, Type: "customer", DisplayName: name, Phone: p.E164, Profile: prof}}, nil
}

func idNum(id string) int {
	n, _ := strconv.Atoi(id[strings.LastIndexByte(id, '-')+1:])
	return n
}

// money reads "USD 40.00" (the sandbox's order totals).
func money(v any) (*connector.Money, string) {
	s, _ := v.(string)
	cur, num, ok := strings.Cut(strings.TrimSpace(s), " ")
	if !ok {
		num, cur = s, ""
	}
	f, err := strconv.ParseFloat(num, 64)
	if err != nil {
		return nil, ""
	}
	return &connector.Money{Amount: f, Currency: cur}, cur
}
