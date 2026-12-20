package ask

import (
	"encoding/json"
	"os"
	"testing"
	"time"
)

// The Northwind demo company's topics (deploy/demo), largest first.
var northwind = func() []Topic {
	var out []Topic
	for i, k := range []string{"delivery delay", "refund status", "warranty claim", "return request", "installment plan",
		"account access", "change delivery address", "payment method", "where is my order", "product setup", "delivery slot",
		"damaged item", "invoice copy", "promotion", "trade-in", "bulk quote", "product question", "new order",
		"duplicate charge", "missing item", "reschedule visit", "opening hours"} {
		out = append(out, Topic{Key: k, Label: k, Count: 5000 - i*100})
	}
	return out
}()

// Every "why" question of the P2-16 set finds its topic, or none when it asks about calls in general.
func TestBestOnEvalSet(t *testing.T) {
	b, err := os.ReadFile("../../../../tests/ask/questions.json")
	if err != nil {
		t.Skip(err)
	}
	var items []struct {
		Kind     string   `json:"kind"`
		Question string   `json:"question"`
		Topics   []string `json:"topics"`
		Movers   bool     `json:"movers"`
	}
	if err := json.Unmarshal(b, &items); err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, it := range items {
		if it.Kind != "why" {
			continue
		}
		n++
		m, ok := Best(it.Question, northwind)
		switch {
		case it.Movers && ok:
			t.Errorf("%q: want no topic (calls in general), got %q (%.2f)", it.Question, m.Topic.Key, m.Score)
		case !it.Movers && !ok:
			t.Errorf("%q: want %v, found none (best %q %.2f)", it.Question, it.Topics, m.Topic.Key, m.Score)
		case !it.Movers && m.Topic.Key != it.Topics[0]:
			t.Errorf("%q: want %v, got %q", it.Question, it.Topics, m.Topic.Key)
		}
	}
	if n < 30 {
		t.Fatalf("only %d why questions", n)
	}
}

func TestMergedNamesMatchToo(t *testing.T) {
	ts := []Topic{{Key: "shipping", Label: "Shipping", MergedFrom: []string{"delivery delay"}}, {Key: "billing", Label: "Billing"}}
	m, ok := Best("Why are deliveries late?", ts)
	if !ok || m.Topic.Key != "shipping" {
		t.Fatalf("got %+v %v", m, ok)
	}
}

func TestPeriodOf(t *testing.T) {
	loc, _ := time.LoadLocation("Asia/Dubai")
	now := time.Date(2026, 12, 16, 10, 0, 0, 0, loc) // a Wednesday
	for q, want := range map[string]string{
		"why did calls go up last week?":    "2026-12-07..2026-12-14",
		"what drove calls this month":       "2026-12-01..2026-12-16",
		"why are customers calling":         "2026-11-16..2026-12-16",
		"لماذا زادت المكالمات الشهر الماضي": "2026-11-01..2026-12-01",
		"in the last 7 days":                "2026-12-09..2026-12-16",
	} {
		p := PeriodOf(q, now, loc)
		if got := p.From.Format("2006-01-02") + ".." + p.To.Format("2006-01-02"); got != want {
			t.Errorf("%q: %s, want %s", q, got, want)
		}
	}
}

// Arabic questions find their topic whatever the spelling (P5-10).
func TestBestArabicSpellings(t *testing.T) {
	for _, q := range []string{"لماذا يتصل العملاء بخصوص التأخير في التوصيل؟", "ليش في تاخير بالتوصيل", "سبب زيادة تأخيرُ التوصيلِ"} {
		m, ok := Best(q, northwind)
		if !ok || m.Topic.Key != "delivery delay" {
			t.Errorf("%q: got %q %v (%.2f)", q, m.Topic.Key, ok, m.Score)
		}
	}
}
