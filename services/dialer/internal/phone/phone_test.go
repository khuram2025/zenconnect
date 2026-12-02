package phone

import "testing"

func TestNormalize(t *testing.T) {
	cases := []struct{ in, iso, want string }{
		{"+971 50 123 4567", "", "+971501234567"},
		{"00971501234567", "US", "+971501234567"},
		{"050-123-4567", "AE", "+971501234567"},
		{"(212) 555-0100", "US", "+12125550100"},
		{"1 212 555 0100", "US", "+12125550100"},
		{"07700 900123", "GB", "+447700900123"},
		{"0300 1234567", "PK", "+923001234567"},
	}
	for _, c := range cases {
		got, err := Normalize(c.in, c.iso)
		if err != nil || got != c.want {
			t.Errorf("Normalize(%q,%q) = %q, %v; want %q", c.in, c.iso, got, err, c.want)
		}
	}
	for _, bad := range []string{"", "abc", "12+34", "+0123456789", "+999123456789", "123", "050 123 4567"} {
		if got, err := Normalize(bad, ""); err == nil {
			t.Errorf("Normalize(%q) = %q, want error", bad, got)
		}
	}
}

func TestLookup(t *testing.T) {
	cases := map[string]string{
		"+971501234567": "AE", "+966512345678": "SA", "+12125550100": "US", "+14165550100": "CA",
		"+17875550100": "PR", "+447700900123": "GB", "+923001234567": "PK", "+8801712345678": "BD",
		"+97455123456": "QA", "+201001234567": "EG",
	}
	for n, iso := range cases {
		c, ok := Lookup(n)
		if !ok || c.ISO != iso {
			t.Errorf("Lookup(%s) = %v %v; want %s", n, c.ISO, ok, iso)
		}
	}
}
