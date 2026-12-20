package engine

import "testing"

func TestSurgeSignal(t *testing.T) {
	cases := []struct {
		count int
		base  float64
		want  string
	}{
		{40, 4, "new_spike"}, {12, 0, "new_spike"}, {12, 0.5, "new_spike"}, {9, 0, ""},
		{10, 4, "rising"}, {8, 4, "rising"}, {7, 3, ""}, {20, 15, ""}, {30, 10, "new_spike"},
	}
	for _, c := range cases {
		if got := SurgeSignal(c.count, c.base); got != c.want {
			t.Errorf("SurgeSignal(%d, %.1f) = %q, want %q", c.count, c.base, got, c.want)
		}
	}
}
