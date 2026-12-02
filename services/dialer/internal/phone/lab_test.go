package phone

import "testing"

func TestLabNumbers(t *testing.T) {
	defer DisableLab()
	if _, err := Normalize("+999001000001", "GB"); err == nil {
		t.Fatal("lab number accepted while lab is off")
	}
	for _, bad := range []string{"+44", "+99", "+99900x", "+999001234567", ""} {
		if EnableLab(bad) == nil {
			t.Errorf("EnableLab(%q) accepted", bad)
		}
	}
	if LabEnabled() {
		t.Fatal("lab enabled by a rejected prefix")
	}
	if err := EnableLab("+99900"); err != nil {
		t.Fatal(err)
	}
	n, err := Normalize("+999 00 1000001", "GB")
	if err != nil || n != "+999001000001" {
		t.Fatalf("Normalize = %q, %v", n, err)
	}
	c, ok := Lookup(n)
	if !ok || c.ISO != LabISO || len(c.Zones) != 1 || c.Zones[0] != "UTC" {
		t.Fatalf("Lookup = %+v, %v", c, ok)
	}
	if _, err := Normalize("+999011000001", "GB"); err == nil {
		t.Error("number outside the lab prefix accepted")
	}
	if c, _ := Lookup("+447700900123"); c.ISO != "GB" {
		t.Errorf("real numbers changed: %+v", c)
	}
}
