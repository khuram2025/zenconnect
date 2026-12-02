package models

import (
	"strings"
	"testing"
)

func TestParseUA(t *testing.T) {
	cases := []struct {
		ua, vendor, model, fw, mac string
	}{
		{"Yealink SIP-T54W 96.86.0.100 80:5e:c0:aa:bb:cc", Yealink, "yealink-t54w", "96.86.0.100", "805ec0aabbcc"},
		{"Yealink SIP-T46U 108.86.0.45", Yealink, "yealink-t46u", "108.86.0.45", ""},
		{"FileTransport PolycomVVX-VVX_450-UA/6.4.6.2175 Type/Application", Poly, "poly-vvx450", "6.4.6.2175", ""},
		{"FileTransport PolyEdge-Edge_E450-UA/8.1.0.1234 Type/Application", Poly, "poly-edge-e450", "8.1.0.1234", ""},
		{"Cisco-CP-8845-3PCC/11.3.7 (00562b043615)", Cisco, "cisco-8845", "11.3.7", "00562b043615"},
		{"Cisco-CP-7841-3PCC/12.0.1MPP (00562B043616)", Cisco, "cisco-7841", "12.0.1MPP", "00562b043616"},
		{"Yealink SIP-T99X 1.0", Yealink, "", "1.0", ""},
	}
	for _, c := range cases {
		u, ok := ParseUA(c.ua)
		if !ok || u.Vendor != c.vendor || u.Firmware != c.fw || u.MAC != c.mac {
			t.Errorf("%q: %+v ok=%v", c.ua, u, ok)
			continue
		}
		got := ""
		if u.Model != nil {
			got = u.Model.ID
		}
		if got != c.model {
			t.Errorf("%q: model %q want %q", c.ua, got, c.model)
		}
	}
	for _, bad := range []string{"", "curl/8.0", "Mozilla/5.0", "Grandstream GXP2170"} {
		if _, ok := ParseUA(bad); ok {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestClassify(t *testing.T) {
	y, _ := ParseUA("Yealink SIP-T54W 96.86.0.100")
	p, _ := ParseUA("FileTransport PolycomVVX-VVX_450-UA/6.4.6.2175 Type/Application")
	c, _ := ParseUA("Cisco-CP-8845-3PCC/11.3.7 (00562b043615)")
	cases := []struct {
		path string
		ua   UA
		kind string
		mac  string
	}{
		{"y000000000096.cfg", y, FileYealinkCommon, ""},
		{"805EC0AABBCC.cfg", y, FileDevice, "805ec0aabbcc"},
		{"805ec0aabbcc-contact.xml", y, FileUnknown, ""},
		{"000000000000.cfg", p, FilePolyMasterDef, ""},
		{"0004f2aabbcc.cfg", p, FilePolyMasterMAC, "0004f2aabbcc"},
		{"0004f2aabbcc-zc.cfg", p, FileDevice, "0004f2aabbcc"},
		{"0004f2aabbcc-directory.xml", p, FilePolyDirectory, "0004f2aabbcc"},
		{"0004f2aabbcc-phone.cfg", p, FileUnknown, ""},
		{"CP-8845-3PCC.xml", c, FileDevice, "00562b043615"},
		{"00562b043615.xml", c, FileDevice, "00562b043615"},
		{"00562b049999.xml", c, FileDevice, ""}, // names another phone
		{"ca.pem", c, FileCA, ""},
		{"certs/805ec0aabbcc.pem", y, FileDeviceCert, "805ec0aabbcc"},
		{"firmware/T54W-96.86.0.120.rom", y, FileFirmware, ""},
		{"firmware/../../etc/passwd", y, FileUnknown, ""},
		{"../x.cfg", y, FileUnknown, ""},
	}
	for _, cs := range cases {
		r := Classify(cs.path, cs.ua)
		if r.Kind != cs.kind || r.MAC != cs.mac {
			t.Errorf("%s: %+v, want %s %q", cs.path, r, cs.kind, cs.mac)
		}
	}
}

func TestNormalizeMAC(t *testing.T) {
	for in, want := range map[string]string{
		"80:5E:C0:AA:BB:CC": "805ec0aabbcc", "80-5e-c0-aa-bb-cc": "805ec0aabbcc", "805e.c0aa.bbcc": "805ec0aabbcc",
		"000000000000": "", "ffffffffffff": "", "805ec0aabb": "", "zz5ec0aabbcc": "",
	} {
		if got := NormalizeMAC(in); got != want {
			t.Errorf("%s: %q want %q", in, got, want)
		}
	}
}

func TestValidateDevice(t *testing.T) {
	m, _ := ByID("cisco-8845")
	lines := []Line{{Extension: "1001"}, {Extension: "1001"}}
	keys := []Key{
		{Index: 1, Type: KeyLine, Value: "1"},
		{Index: 1, Type: KeyBLF, Value: "1002"},            // duplicate position
		{Index: 2, Type: KeyIntercom, Value: "1002"},       // not supported on Cisco
		{Index: 3, Type: KeyBLF, Value: "10a2"},            // bad value
		{Index: 6, Type: KeySpeedDial, Value: "123"},       // beyond 5 keys
		{Module: 1, Index: 1, Type: KeyBLF, Value: "1003"}, // 8845 takes no module
		{Index: 4, Type: KeySpeedDial, Value: "1", Label: "Bob\n<x>"},
		{Index: 5, Type: KeyLine, Value: "3"},
	}
	errs := ValidateDevice(m, lines, keys)
	want := []string{"lines[1].extension", "keys[1].index", "keys[2].type", "keys[3].value", "keys[4].index", "keys[5].module", "keys[6].label", "keys[7].value"}
	got := map[string]bool{}
	for _, e := range errs {
		got[e.Field] = true
	}
	for _, w := range want {
		if !got[w] {
			t.Errorf("missing error for %s; got %+v", w, errs)
		}
	}
	y, _ := ByID("yealink-t54w")
	ok := ValidateDevice(y, []Line{{Extension: "1001", Label: "Reception"}}, []Key{
		{Index: 1, Type: KeyLine, Value: "1"}, {Index: 2, Type: KeyBLF, Value: "1002", Label: "Bob"},
		{Index: 3, Type: KeyParkSlot, Value: "7001"}, {Index: 4, Type: KeyPark, Value: "*70"},
		{Module: 3, Index: 60, Type: KeyXMLApp, Value: "https://pbx.example/app"},
	})
	if len(ok) != 0 {
		t.Fatalf("valid layout rejected: %+v", ok)
	}
	if len(ValidateDevice(y, nil, nil)) == 0 {
		t.Fatal("a phone needs a line")
	}
}

func TestCatalog(t *testing.T) {
	seen := map[string]bool{}
	for _, m := range All() {
		if seen[m.ID] || m.MaxLines < 1 || m.LineKeys < 1 || len(m.KeyTypes) == 0 || len(m.uaNames) == 0 {
			t.Errorf("bad model %+v", m)
		}
		seen[m.ID] = true
		if !strings.HasPrefix(m.ID, m.Vendor+"-") {
			t.Errorf("%s: id must start with vendor", m.ID)
		}
	}
}
