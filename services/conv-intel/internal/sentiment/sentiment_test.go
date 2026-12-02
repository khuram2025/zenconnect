package sentiment

import "testing"

func TestScores(t *testing.T) {
	cases := []struct {
		text string
		want string
	}{
		{"This is the second time, honestly I'm really frustrated and I want to cancel", "negative"},
		{"Thank you so much, that's great, really helpful", "positive"},
		{"I want to check my balance", "neutral"},
		{"It's not bad", "positive"},
		{"والله تعبت من هالمشكلة، الخدمة سيئة جدا", "negative"},
		{"شكرا جزيلا، ممتاز", "positive"},
		{"الله يعطيك العافية", "positive"},
	}
	for _, c := range cases {
		s, _ := Text(c.text)
		if got := Label(s); got != c.want {
			t.Errorf("%q: score %.2f label %s, want %s", c.text, s, got, c.want)
		}
	}
}

func TestOnlyCustomer(t *testing.T) {
	if _, _, err := Score("agent", "I'm so angry"); err != ErrNotCustomer {
		t.Fatal("agent text must never be scored")
	}
	if _, ok, err := Score("customer", "angry"); err != nil || !ok {
		t.Fatal(err)
	}
}

func TestTracker(t *testing.T) {
	var tr Tracker
	tr.Add(0.2)
	tr.Add(-0.5)
	v, trend := tr.Add(-0.8)
	if v >= -0.3 || trend != "falling" {
		t.Fatalf("v=%.2f trend=%s", v, trend)
	}
}
