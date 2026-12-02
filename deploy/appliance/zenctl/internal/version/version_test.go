package version

import "testing"

func TestCompare(t *testing.T) {
	ordered := []string{"0.1.0-alpha", "0.1.0-alpha.1", "0.1.0-alpha.2", "0.1.0-alpha.10", "0.1.0-beta", "0.1.0-rc.1", "0.1.0", "0.1.1", "0.2.0", "1.0.0", "v1.10.0"}
	for i := 0; i < len(ordered)-1; i++ {
		less, err := Less(ordered[i], ordered[i+1])
		if err != nil || !less {
			t.Errorf("%s < %s: got %v, %v", ordered[i], ordered[i+1], less, err)
		}
		if less, _ := Less(ordered[i+1], ordered[i]); less {
			t.Errorf("%s should not be < %s", ordered[i+1], ordered[i])
		}
	}
}

func TestParseRejects(t *testing.T) {
	for _, s := range []string{"", "1", "1.2", "1.2.x", "01.2.3", "1.2.3-a b", "1.2.3-../x"} {
		if _, err := Parse(s); err == nil {
			t.Errorf("Parse(%q) should fail", s)
		}
	}
}
