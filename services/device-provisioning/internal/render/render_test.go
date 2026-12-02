package render

import (
	"bufio"
	"bytes"
	"encoding/xml"
	"flag"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/models"
)

var update = flag.Bool("update", false, "rewrite golden files in testdata/golden")

const fakeCA = "-----BEGIN CERTIFICATE-----\nMIIBfakeCA\n-----END CERTIFICATE-----\n"
const fakeCert = "-----BEGIN CERTIFICATE-----\nMIIBfakeDEVICE\n-----END CERTIFICATE-----\n"
const fakeKey = "-----BEGIN RSA PRIVATE KEY-----\nMIIEfakeKEY\n-----END RSA PRIVATE KEY-----\n"

func input(modelID, mac string) Input {
	m, ok := models.ByID(modelID)
	if !ok {
		panic(modelID)
	}
	lldp := true
	keys := []models.Key{
		{Index: 1, Type: models.KeyLine, Value: "1", Label: "Reception"},
		{Index: 2, Type: models.KeyBLF, Value: "1002", Label: "Bob"},
		{Index: 3, Type: models.KeyParkSlot, Value: "7001", Label: "Park 1"},
		{Index: 4, Type: models.KeySpeedDial, Value: "9196", Label: "Echo"},
		{Index: 5, Type: models.KeyVoicemail, Value: "*98", Label: "Voicemail"},
	}
	if m.Supports(models.KeyDND) && m.LineKeys >= 6 {
		keys = append(keys, models.Key{Index: 6, Type: models.KeyDND, Label: "DND"})
	}
	if m.Expansion != nil {
		keys = append(keys, models.Key{Module: 1, Index: 1, Type: models.KeyBLF, Value: "1003", Label: "Carol"})
	}
	lines := []Line{{Extension: "1001", DisplayName: "Front Desk", Label: "Reception", Password: "SIPpw-1001-xyz"}}
	if m.MaxLines > 1 {
		lines = append(lines, Line{Extension: "1023", DisplayName: "Queue", Password: "SIPpw-1023-xyz"})
	}
	return Input{
		Model: m, MAC: mac, DeviceID: "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b10", SIPDomain: "acme.local",
		SIPHost: "192.0.2.10", SIPPort: 5061, Lines: lines, Keys: keys,
		Settings: Settings{Timezone: "Asia/Dubai", NTPServer: "pool.ntp.org", Codecs: []string{"g722", "pcmu", "pcma"},
			VoiceVLAN: &VLAN{ID: 20, Priority: 5}, LLDP: &lldp, Dot1X: &Dot1X{Enabled: true},
			Firmware: map[string]Firmware{modelID: {Version: "1.2.3", File: "fw-" + modelID + ".bin", RolloutPercent: 100}}},
		ProvURL: "https://192.0.2.10:8096/p/DEVTOKEN/", ProvUser: mac, ProvPassword: "PROVpw-abc", AdminPassword: "ADMINpw-def",
		CABundlePEM: fakeCA, DeviceCertPEM: fakeCert, DeviceKeyPEM: fakeKey,
		Now: time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC),
	}
}

func golden(t *testing.T, name string, body []byte) {
	t.Helper()
	p := filepath.Join("..", "..", "testdata", "golden", name)
	if *update {
		os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, body, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("%v (run go test ./internal/render -update)", err)
	}
	if !bytes.Equal(want, body) {
		t.Errorf("%s differs from golden file; run with -update and review the diff", name)
	}
}

var yealinkLine = regexp.MustCompile(`^[a-z0-9_.]+ = [^\r\n]*$`)

func yealinkParse(t *testing.T, body []byte) map[string]string {
	t.Helper()
	out := map[string]string{}
	sc := bufio.NewScanner(bytes.NewReader(body))
	n := 0
	for sc.Scan() {
		n++
		l := sc.Text()
		if n == 1 {
			if l != "#!version:1.0.0.1" {
				t.Fatalf("first line %q", l)
			}
			continue
		}
		if l == "" || strings.HasPrefix(l, "##") {
			continue
		}
		if !yealinkLine.MatchString(l) {
			t.Fatalf("line %d is not key = value: %q", n, l)
		}
		k, v, _ := strings.Cut(l, " = ")
		if _, dup := out[k]; dup {
			t.Fatalf("duplicate key %s", k)
		}
		out[k] = v
	}
	return out
}

func TestYealink(t *testing.T) {
	in := input("yealink-t54w", "805ec0aabbcc")
	files, err := Render(in)
	if err != nil {
		t.Fatal(err)
	}
	f := files[0]
	if f.Name != "805ec0aabbcc.cfg" {
		t.Fatal(f.Name)
	}
	kv := yealinkParse(t, f.Body)
	want := map[string]string{
		"account.1.enable": "1", "account.1.user_name": "1001", "account.1.auth_name": "1001", "account.1.password": "SIPpw-1001-xyz",
		"account.1.sip_server.1.address": "acme.local", "account.1.sip_server.1.transport_type": "2",
		"account.1.outbound_proxy.1.address": "192.0.2.10", "account.1.outbound_proxy.1.port": "5061",
		"account.1.srtp_encryption": "2", "account.2.user_name": "1023", "account.3.enable": "0", "account.16.enable": "0",
		"linekey.1.type": "15", "linekey.2.type": "16", "linekey.2.value": "1002", "linekey.2.extension": "**",
		"linekey.3.type": "16", "linekey.3.value": "7001", "linekey.4.type": "13", "linekey.6.type": "5",
		"linekey.27.type": "0", "expansion_module.1.key.1.type": "16", "expansion_module.1.key.1.value": "1003",
		"static.auto_provision.server.url": in.ProvURL, "static.auto_provision.server.password": "PROVpw-abc",
		"static.auto_provision.dhcp_option.enable": "0", "static.security.user_password": "admin:ADMINpw-def",
		"static.trusted_certificates.url": in.ProvURL + "ca.pem", "static.security.trust_certificates": "1",
		"static.server_certificates.url":        in.ProvURL + "certs/805ec0aabbcc.pem",
		"static.network.vlan.internet_port_vid": "20", "static.network.802_1x.mode": "2",
		"local_time.time_zone": "+4", "local_time.summer_time": "0",
		"static.firmware.url":           in.ProvURL + "firmware/fw-yealink-t54w.bin",
		"account.1.codec.g722.priority": "1", "account.1.codec.opus.enable": "0",
	}
	for k, v := range want {
		if kv[k] != v {
			t.Errorf("%s = %q, want %q", k, kv[k], v)
		}
	}
	if _, ok := kv["linekey.28.type"]; ok {
		t.Error("T54W has 27 keys")
	}
	golden(t, "yealink-t54w.cfg", f.Body)
}

func xmlOK(t *testing.T, name string, b []byte) {
	t.Helper()
	d := xml.NewDecoder(bytes.NewReader(b))
	for {
		_, err := d.Token()
		if err != nil {
			if err.Error() == "EOF" {
				return
			}
			t.Fatalf("%s is not well-formed XML: %v", name, err)
		}
	}
}

func polyAttrs(t *testing.T, b []byte) map[string]string {
	t.Helper()
	var doc struct {
		Elems []struct {
			Attrs []xml.Attr `xml:",any,attr"`
		} `xml:",any"`
	}
	if err := xml.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, e := range doc.Elems {
		for _, a := range e.Attrs {
			out[a.Name.Local] = a.Value
		}
	}
	return out
}

func TestPoly(t *testing.T) {
	in := input("poly-vvx450", "0004f2aabbcc")
	files, err := Render(in)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 3 || files[0].Name != "0004f2aabbcc-zc.cfg" || files[1].Name != "0004f2aabbcc-directory.xml" || files[2].Name != "0004f2aabbcc.cfg" {
		t.Fatalf("files %v", files)
	}
	for _, f := range files {
		xmlOK(t, f.Name, f.Body)
	}
	a := polyAttrs(t, files[0].Body)
	want := map[string]string{
		"reg.1.address": "1001", "reg.1.auth.password": "SIPpw-1001-xyz", "reg.1.server.1.address": "acme.local",
		"reg.1.outboundProxy.address": "192.0.2.10", "reg.1.outboundProxy.transport": "TLS", "reg.3.address": "",
		"device.prov.serverName": in.ProvURL, "device.prov.serverName.set": "1", "device.prov.password": "PROVpw-abc",
		"device.sec.TLS.customCaCert1": fakeCA, "device.sec.TLS.customDeviceCert1.privateKey": fakeKey,
		"sec.srtp.require": "1", "attendant.resourceList.1.address": "1002@acme.local", "attendant.resourceList.2.type": "automata",
		"lineKey.1.category": "Line", "lineKey.2.category": "BLF", "lineKey.4.category": "SpeedDial", "lineKey.4.index": "1",
		"lineKey.13.category": "BLF", "lineKey.12.category": "Unassigned", "voice.codecPref.G722": "1", "voice.codecPref.OPUS": "",
		"tcpIpApp.sntp.gmtOffset": "14400", "device.net.vlanId": "20", "device.net.dot1x.method": "EAP-TLS",
	}
	for k, v := range want {
		if a[k] != v {
			t.Errorf("%s = %q, want %q", k, a[k], v)
		}
	}
	if !strings.Contains(string(files[1].Body), "<ct>9196</ct><sd>1</sd>") || !strings.Contains(string(files[1].Body), "<ct>*98</ct><sd>2</sd>") {
		t.Errorf("directory: %s", files[1].Body)
	}
	if !strings.Contains(string(files[2].Body), `APP_FILE_PATH="firmware/fw-poly-vvx450.bin"`) || strings.Contains(string(files[2].Body), "pw") {
		t.Errorf("master: %s", files[2].Body)
	}
	golden(t, "poly-vvx450-zc.cfg", files[0].Body)
	golden(t, "poly-vvx450-directory.xml", files[1].Body)
	golden(t, "poly-vvx450-master.cfg", files[2].Body)
}

func TestCisco(t *testing.T) {
	in := input("cisco-8851", "00562b043615")
	files, err := Render(in)
	if err != nil {
		t.Fatal(err)
	}
	f := files[0]
	xmlOK(t, f.Name, f.Body)
	var doc struct {
		Elems []struct {
			XMLName xml.Name
			Value   string `xml:",chardata"`
		} `xml:",any"`
	}
	if err := xml.Unmarshal(f.Body, &doc); err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, e := range doc.Elems {
		got[e.XMLName.Local] = e.Value
	}
	want := map[string]string{
		"Profile_Rule": "[--uid 00562b043615 --pwd PROVpw-abc]" + in.ProvURL + "$MA.xml",
		"User_ID_1_":   "1001", "Password_1_": "SIPpw-1001-xyz", "Proxy_1_": "acme.local", "Outbound_Proxy_1_": "192.0.2.10:5061",
		"SIP_Transport_1_": "TLS", "Secure_Call_Option_1_": "Required", "Line_Enable_3_": "No", "Line_Enable_10_": "No",
		"Extension_1_": "1", "Extension_2_": "Disabled",
		"Extended_Function_2_": "fnc=blf+sd+cp;sub=1002@acme.local;nme=Bob;vid=1",
		"Extended_Function_3_": "fnc=blf+sd;sub=7001@acme.local;nme=Park 1;vid=1",
		"Extended_Function_4_": "fnc=sd;ext=9196@$PROXY;nme=Echo;vid=1",
		"Unit_1_Key_1_":        "fnc=blf+sd+cp;sub=1003@acme.local;nme=Carol;vid=1",
		"Time_Zone":            "GMT+04:00", "Enable_VLAN": "Yes", "VLAN_ID": "20", "Admin_Password": "ADMINpw-def",
		"Preferred_Codec_1_": "G722", "Second_Preferred_Codec_1_": "G711u",
		"Upgrade_Rule": in.ProvURL + "firmware/fw-cisco-8851.bin", "Custom_CA_Rule": in.ProvURL + "ca.pem",
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %q, want %q", k, got[k], v)
		}
	}
	golden(t, "cisco-8851.xml", f.Body)
}

func TestBootstrapHasNoSecrets(t *testing.T) {
	for _, v := range []string{models.Yealink, models.Poly, models.Cisco} {
		f, err := RenderBootstrap(Bootstrap{Vendor: v, MAC: "805ec0aabbcc", HTTPSURL: "https://h:8096/p/T/", HTTPURL: "http://h:8097/p/T/", CABundlePEM: fakeCA})
		if err != nil {
			t.Fatal(err)
		}
		s := strings.ToLower(string(f.Body))
		if !strings.Contains(s, "https://h:8096/p/t/") || strings.Contains(s, "password") || strings.Contains(s, "pwd") {
			t.Errorf("%s bootstrap: %s", v, f.Body)
		}
		if v != models.Yealink {
			xmlOK(t, f.Name, f.Body)
		}
	}
}

func TestNoInjectionAndMask(t *testing.T) {
	in := input("yealink-t54w", "805ec0aabbcc")
	in.Lines[0].DisplayName = "Evil\naccount.1.password = x"
	in.Settings.Overrides = map[string]map[string]string{models.Yealink: {"account.1.password": "x", "lang.gui": "English", "features.dnd.enable": "1"}}
	files, err := Render(in)
	if err != nil {
		t.Fatal(err)
	}
	kv := yealinkParse(t, files[0].Body)
	if kv["account.1.password"] != "SIPpw-1001-xyz" || kv["features.dnd.enable"] != "1" {
		t.Fatalf("injection or override handling broken: %q %q", kv["account.1.password"], kv["features.dnd.enable"])
	}
	errs := ValidateSettings(in.Settings)
	if len(errs) != 1 || errs[0].Field != "vendor_overrides.yealink.account.1.password" {
		t.Fatalf("protected override not rejected: %+v", errs)
	}
	p, _ := Render(input("poly-vvx450", "0004f2aabbcc"))
	masked := string(Mask(p[0].Body, "SIPpw-1001-xyz", "SIPpw-1023-xyz", "PROVpw-abc", "ADMINpw-def", "DEVTOKEN"))
	for _, secret := range []string{"SIPpw-1001-xyz", "PROVpw-abc", "ADMINpw-def", "DEVTOKEN", "MIIEfakeKEY"} {
		if strings.Contains(masked, secret) {
			t.Errorf("mask left %s", secret)
		}
	}
	xmlOK(t, "masked", []byte(masked))
}

func TestSettingsValidation(t *testing.T) {
	bad := Settings{Language: "fr", Timezone: "Mars/Base", Codecs: []string{"g722", "g722", "speex"}, VoiceVLAN: &VLAN{ID: 5000},
		Transport: "udp", SRTP: "required", WallpaperURL: "http://x/a.png", ResyncHours: -1,
		Firmware: map[string]Firmware{"nope": {File: "../x", RolloutPercent: 101}}}
	fields := map[string]bool{}
	for _, e := range ValidateSettings(bad) {
		fields[e.Field] = true
	}
	for _, f := range []string{"language", "timezone", "codecs[1]", "codecs[2]", "voice_vlan", "srtp", "wallpaper_url", "resync_hours", "firmware.nope", "firmware.nope.file", "firmware.nope.rollout_percent"} {
		if !fields[f] {
			t.Errorf("no error for %s (got %v)", f, fields)
		}
	}
	if errs := ValidateSettings(Settings{Timezone: "Europe/London", Codecs: []string{"opus", "g722"}}); len(errs) != 0 {
		t.Fatal(errs)
	}
	off, dst, _ := UTCOffset("Europe/London", time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC))
	if off != 0 || !dst {
		t.Fatal("London: offset 0 with DST")
	}
	// SRTP is never used without TLS.
	if srtp(Settings{Transport: "udp", SRTP: "optional"}) != "off" || srtp(Settings{}) != "required" {
		t.Fatal("srtp policy")
	}
}

func TestStagedRollout(t *testing.T) {
	s := Settings{Firmware: map[string]Firmware{"yealink-t54w": {Version: "2", File: "f.rom", RolloutPercent: 25}}}
	n := 0
	for i := 0; i < 1000; i++ {
		if FirmwareFor(s, "yealink-t54w", strings.Repeat("x", i%7)+string(rune('a'+i%26))+strings.Repeat("y", i)) != nil {
			n++
		}
	}
	if n < 150 || n > 350 {
		t.Fatalf("25%% rollout selected %d of 1000", n)
	}
	if FirmwareFor(s, "yealink-t46u", "d") != nil {
		t.Fatal("other model")
	}
}
