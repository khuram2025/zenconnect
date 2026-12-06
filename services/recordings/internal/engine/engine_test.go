package engine

import "testing"

func TestSafeRel(t *testing.T) {
	good := []string{"acme.local/20261205/abc.wav", "a/b"}
	bad := []string{"", "/etc/passwd", "../x/y.wav", "acme/../x.wav", "acme//x.wav", "x.wav", "acme/x y.wav", "acme/./x.wav"}
	for _, g := range good {
		if !SafeRel(g) {
			t.Errorf("%q refused", g)
		}
	}
	for _, b := range bad {
		if SafeRel(b) {
			t.Errorf("%q accepted", b)
		}
	}
}

func TestValidRoles(t *testing.T) {
	if r := validRoles([]string{"customer", "agent"}); len(r) != 2 {
		t.Fatal(r)
	}
	if r := validRoles([]string{"customer", "boss"}); r != nil {
		t.Fatal(r)
	}
}
