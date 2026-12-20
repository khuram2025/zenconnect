package sandbox

import (
	"context"
	"fmt"
	"sort"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

// Campaign audiences (build plan P4-10). Three lists come from the sandbox's own records (customers with an
// open case, with a booking in the next 7 days, with an order not delivered by its date) and one is a larger
// made-up list, "Invoices overdue 30 days", of audience_size customers with fictional numbers (+1 NPA
// 555-01xx), so a campaign can be tried at a realistic size. Everything is synthetic and deterministic.

const maxSynthetic = 3000

// today is the sandbox's fixed "now" for its records (seeded around 2026-12-20).
var today = time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)

var areaCodes = []string{"201", "202", "212", "213", "305", "312", "404", "415", "512", "617", "646", "702", "713",
	"718", "805", "818", "917", "925", "949", "972", "206", "303", "480", "503", "602", "614", "704", "720", "786", "857"}
var givenNames = []string{"Layla", "Omar", "Grace", "Daniel", "Sara", "Yusuf", "Mei", "Lucas", "Amira", "Noah", "Hana", "Ali",
	"Elena", "Karim", "Zoe", "Tariq", "Ines", "Ravi", "Nadia", "Samir"}
var familyNames = []string{"Haddad", "Farouk", "Chen", "Okafor", "Nasser", "Rahman", "Lopez", "Ibrahim", "Kim", "Mansour",
	"Silva", "Aziz", "Novak", "Saleh", "Park", "Hassan", "Rossi", "Qasim", "Ahmed", "Taylor"}

func (c *conn) Audiences(context.Context) ([]connector.Audience, error) {
	if err := c.outage(); err != nil {
		return nil, err
	}
	size := func(n int) *int { return &n }
	out := []connector.Audience{
		{ID: "overdue_invoices", Name: "Invoices overdue 30 days", Description: "Made-up billing list: customers with an invoice unpaid for more than 30 days.", Size: size(c.audienceSize)},
	}
	for _, id := range []string{"late_orders", "open_cases", "upcoming_bookings"} {
		m, _ := c.recordAudience(id)
		out = append(out, connector.Audience{ID: id, Name: recordAudiences[id].name, Description: recordAudiences[id].desc, Size: size(len(m))})
	}
	return out, nil
}

func (c *conn) AudienceMembers(_ context.Context, id string, limit int) ([]connector.AudienceMember, int, int, error) {
	if err := c.outage(); err != nil {
		return nil, 0, 0, err
	}
	limit = min(max(limit, 0), connector.MaxAudience)
	var all []connector.AudienceMember
	if id == "overdue_invoices" {
		for i := 0; i < c.audienceSize; i++ {
			all = append(all, synthetic(i))
		}
	} else {
		var ok bool
		if all, ok = c.recordAudience(id); !ok {
			return nil, 0, 0, connector.ErrRecordNotFound
		}
	}
	total := len(all)
	if len(all) > limit {
		all = all[:limit]
	}
	return all, total, 0, nil
}

// synthetic is customer i of the made-up overdue invoices list.
func synthetic(i int) connector.AudienceMember {
	phone := fmt.Sprintf("+1%s55501%02d", areaCodes[(i/100)%len(areaCodes)], i%100)
	name := givenNames[i%len(givenNames)] + " " + familyNames[(i*7+i/len(givenNames))%len(familyNames)]
	days := 31 + (i*37)%60
	amount := 45 + (i*53)%900
	return connector.AudienceMember{Phone: phone, Name: name, ExternalRef: fmt.Sprintf("INV-%d", 24000+i),
		Fields: map[string]string{"Invoice": fmt.Sprintf("INV-%d", 24000+i), "Amount due": fmt.Sprintf("USD %d.00", amount),
			"Days overdue": fmt.Sprint(days), "Due date": today.AddDate(0, 0, -days).Format("2006-01-02")}}
}

var recordAudiences = map[string]struct {
	name, desc, object string
	keep               func(f map[string]any) bool
	fields             func(id string, f map[string]any) map[string]string
}{
	"late_orders": {"Orders late for delivery", "Orders not yet delivered whose delivery date has passed.", "order",
		func(f map[string]any) bool {
			st, _ := f["status"].(string)
			d, err := time.Parse("2006-01-02", fmt.Sprint(f["delivery_date"]))
			return (st == "processing" || st == "shipped") && err == nil && d.Before(today)
		},
		func(id string, f map[string]any) map[string]string {
			return map[string]string{"Order": id, "Status": fmt.Sprint(f["status"]), "Delivery date": fmt.Sprint(f["delivery_date"])}
		}},
	"open_cases": {"Customers with an open case", "Support cases that are not closed or resolved.", "case",
		func(f map[string]any) bool { st, _ := f["status"].(string); return st != "closed" && st != "resolved" },
		func(id string, f map[string]any) map[string]string {
			return map[string]string{"Case": id, "Subject": fmt.Sprint(f["subject"]), "Priority": fmt.Sprint(f["priority"])}
		}},
	"upcoming_bookings": {"Bookings in the next 7 days", "Confirmed visits in the coming week, for a reminder call.", "booking",
		func(f map[string]any) bool {
			st, _ := f["status"].(string)
			t, err := time.Parse(time.RFC3339, fmt.Sprint(f["start"]))
			return st == "confirmed" && err == nil && !t.Before(today) && t.Before(today.AddDate(0, 0, 7))
		},
		func(id string, f map[string]any) map[string]string {
			return map[string]string{"Booking": id, "Service": fmt.Sprint(f["service"]), "Starts": fmt.Sprint(f["start"])}
		}},
}

// recordAudience builds a list from the sandbox's records: one member per customer phone (their oldest
// matching record), in record order.
func (c *conn) recordAudience(id string) ([]connector.AudienceMember, bool) {
	def, ok := recordAudiences[id]
	if !ok {
		return nil, false
	}
	c.d.mu.Lock()
	defer c.d.mu.Unlock()
	ids := make([]string, 0)
	for rid, r := range c.d.objects[def.object] {
		if def.keep(r.fields) {
			ids = append(ids, rid)
		}
	}
	sort.Slice(ids, func(i, j int) bool { return idNum(ids[i]) < idNum(ids[j]) })
	seen := map[string]bool{}
	out := []connector.AudienceMember{}
	for _, rid := range ids {
		f := c.d.objects[def.object][rid].fields
		ph, _ := f["customer_phone"].(string)
		if ph == "" || seen[ph] {
			continue
		}
		seen[ph] = true
		name, _ := f["customer_name"].(string)
		out = append(out, connector.AudienceMember{Phone: ph, Name: name, ExternalRef: rid, Fields: def.fields(rid, f)})
	}
	return out, true
}
