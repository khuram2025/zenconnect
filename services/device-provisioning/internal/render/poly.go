package render

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"strings"

	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/models"
)

// Poly UC Software / PVOS: a master file (<mac>.cfg) names the firmware and
// the configuration files; the configuration is XML attributes under
// <polycomConfig>. Parameter names follow the Poly UC Software admin guide.

type xattrs struct {
	tag   string
	attrs [][2]string
}

func (x *xattrs) set(k string, v any) { x.attrs = append(x.attrs, [2]string{k, fmt.Sprint(v)}) }

// setDev sets a device.* parameter; Poly only applies it with its .set flag.
func (x *xattrs) setDev(k string, v any) {
	x.set(k+".set", 1)
	x.set(k, v)
}

func attrEscape(s string) string {
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(s)) // escapes & < > " ' and newlines (&#xA;)
	return b.String()
}

func writeElems(b *strings.Builder, elems []*xattrs) {
	for _, e := range elems {
		if len(e.attrs) == 0 {
			continue
		}
		fmt.Fprintf(b, "  <%s", e.tag)
		for _, a := range e.attrs {
			fmt.Fprintf(b, "\n    %s=\"%s\"", a[0], attrEscape(a[1]))
		}
		b.WriteString("/>\n")
	}
}

var polyTransport = map[string]string{"udp": "UDPOnly", "tcp": "TCPOnly", "tls": "TLS"}
var polyCodec = map[string]string{"opus": "OPUS", "g722": "G722", "pcmu": "G711_Mu", "pcma": "G711_A", "g729": "G729_AB"}

func polyMaster(configFile, appFile string) []byte {
	return []byte(fmt.Sprintf(`<?xml version="1.0" standalone="yes"?>
<!-- ZenConnect master file. Generated; no credentials. -->
<APPLICATION APP_FILE_PATH="%s" CONFIG_FILES="%s" MISC_FILES="" LOG_FILE_DIRECTORY="" OVERRIDES_DIRECTORY="" CONTACTS_DIRECTORY="" LICENSE_DIRECTORY="" USER_PROFILES_DIRECTORY="" CALL_LISTS_DIRECTORY="" COREFILE_DIRECTORY="">
</APPLICATION>
`, attrEscape(appFile), attrEscape(configFile)))
}

// PolyMasterDefault is 000000000000.cfg, used by Poly phones that find no
// <mac>.cfg. It holds no secrets.
func PolyMasterDefault() File {
	return File{Name: "000000000000.cfg", ContentType: "application/xml",
		Body: polyMaster("[PHONE_MAC_ADDRESS]-zc.cfg", "")}
}

// PolyMasterMAC is <mac>.cfg for a known phone: it pins firmware.
func PolyMasterMAC(in Input) File {
	app := ""
	if fw := FirmwareFor(in.Settings, in.Model.ID, in.DeviceID); fw != nil {
		app = "firmware/" + fw.File
	}
	return File{Name: in.MAC + ".cfg", ContentType: "application/xml", Body: polyMaster(in.MAC+"-zc.cfg", app)}
}

func renderPoly(in Input) ([]File, error) {
	s := in.Settings
	tr := transport(s)
	dev := &xattrs{tag: "device"}
	dev.set("device.set", 1)
	dev.setDev("device.prov.serverType", "HTTPS")
	dev.setDev("device.prov.serverName", in.ProvURL)
	dev.setDev("device.prov.user", in.ProvUser)
	dev.setDev("device.prov.password", in.ProvPassword)
	dev.setDev("device.auth.localAdminPassword", in.AdminPassword)
	dev.setDev("device.sec.TLS.customCaCert1", in.CABundlePEM)
	if in.Model.DeviceCert && in.DeviceCertPEM != "" {
		dev.setDev("device.sec.TLS.customDeviceCert1.publicCert", in.DeviceCertPEM)
		dev.setDev("device.sec.TLS.customDeviceCert1.privateKey", in.DeviceKeyPEM)
	}
	dev.setDev("device.net.lldpEnabled", b2i(boolOr(s.LLDP, true)))
	dev.setDev("device.net.cdpEnabled", b2i(boolOr(s.CDP, false)))
	if v := s.VoiceVLAN; v != nil {
		dev.setDev("device.net.vlanId", v.ID)
	} else {
		dev.setDev("device.net.vlanId", "")
	}
	if s.Dot1X != nil && s.Dot1X.Enabled && in.DeviceCertPEM != "" {
		dev.setDev("device.net.dot1x.enabled", 1)
		dev.setDev("device.net.dot1x.method", "EAP-TLS")
		dev.setDev("device.net.dot1x.identity", in.MAC)
	} else {
		dev.setDev("device.net.dot1x.enabled", 0)
	}

	reg := &xattrs{tag: "reg"}
	msg := &xattrs{tag: "msg"}
	for i := 1; i <= in.Model.MaxLines; i++ {
		p := fmt.Sprintf("reg.%d.", i)
		if i > len(in.Lines) {
			reg.set(p+"address", "")
			continue
		}
		l := in.Lines[i-1]
		label := l.Label
		if label == "" {
			label = l.Extension
		}
		reg.set(p+"address", l.Extension)
		reg.set(p+"label", label)
		reg.set(p+"displayName", l.DisplayName)
		reg.set(p+"auth.userId", l.Extension)
		reg.set(p+"auth.password", l.Password)
		reg.set(p+"server.1.address", in.SIPDomain)
		reg.set(p+"server.1.port", in.SIPPort)
		reg.set(p+"server.1.transport", polyTransport[tr])
		reg.set(p+"outboundProxy.address", in.SIPHost)
		reg.set(p+"outboundProxy.port", in.SIPPort)
		reg.set(p+"outboundProxy.transport", polyTransport[tr])
		reg.set(p+"lineKeys", 1)
		vm := in.voicemailCode()
		msg.set(fmt.Sprintf("msg.mwi.%d.subscribe", i), l.Extension)
		mode := "contact"
		if vm == "" {
			mode = "disabled"
		}
		msg.set(fmt.Sprintf("msg.mwi.%d.callBackMode", i), mode)
		msg.set(fmt.Sprintf("msg.mwi.%d.callBack", i), vm)
	}

	sec := &xattrs{tag: "sec"}
	switch srtp(s) {
	case "required":
		sec.set("sec.srtp.enable", 1)
		sec.set("sec.srtp.offer", 1)
		sec.set("sec.srtp.require", 1)
	case "optional":
		sec.set("sec.srtp.enable", 1)
		sec.set("sec.srtp.offer", 1)
		sec.set("sec.srtp.require", 0)
	default:
		sec.set("sec.srtp.enable", 0)
		sec.set("sec.srtp.offer", 0)
		sec.set("sec.srtp.require", 0)
	}

	voice := &xattrs{tag: "voice"}
	cs := codecs(s)
	for _, c := range []string{"opus", "g722", "pcmu", "pcma", "g729"} {
		pref := ""
		for i, x := range cs {
			if x == c {
				pref = fmt.Sprint(i + 1)
			}
		}
		voice.set("voice.codecPref."+polyCodec[c], pref)
	}

	// Keys: BLF and park slots become attendant resources; speed dials come
	// from the phone's contact directory (<mac>-directory.xml, sd index).
	keys := in.Keys
	if len(keys) == 0 {
		for i := range in.Lines {
			keys = append(keys, models.Key{Index: i + 1, Type: models.KeyLine, Value: fmt.Sprint(i + 1)})
		}
	}
	att := &xattrs{tag: "attendant"}
	lk := &xattrs{tag: "lineKey"}
	lk.set("lineKey.reassignment.enabled", 1)
	var dir []polyContact
	nRes := 0
	total := in.Model.LineKeys
	if in.Model.Expansion != nil {
		total += in.Model.Expansion.MaxModules * in.Model.Expansion.Keys
	}
	byPos := map[int]models.Key{}
	for _, k := range keys {
		byPos[polyIndex(in.Model, k)] = k
	}
	for idx := 1; idx <= total; idx++ {
		k, ok := byPos[idx]
		p := fmt.Sprintf("lineKey.%d.", idx)
		if !ok || k.Type == models.KeyNone {
			lk.set(p+"category", "Unassigned")
			lk.set(p+"index", 0)
			continue
		}
		switch k.Type {
		case models.KeyLine:
			lk.set(p+"category", "Line")
			lk.set(p+"index", k.Value)
		case models.KeyBLF, models.KeyParkSlot:
			nRes++
			ap := fmt.Sprintf("attendant.resourceList.%d.", nRes)
			att.set(ap+"address", k.Value+"@"+in.SIPDomain)
			att.set(ap+"label", k.Label)
			if k.Type == models.KeyParkSlot {
				att.set(ap+"type", "automata")
			} else {
				att.set(ap+"type", "normal")
			}
			lk.set(p+"category", "BLF")
			lk.set(p+"index", nRes)
		default: // speed dial, voicemail, pickup, feature code
			num := k.Value
			if k.Type == models.KeyPickup {
				num = in.pickupPrefix() + k.Value
			}
			dir = append(dir, polyContact{Name: k.Label, Number: num, SD: len(dir) + 1})
			lk.set(p+"category", "SpeedDial")
			lk.set(p+"index", len(dir))
		}
	}
	att.set("attendant.reg", 1)

	lcl := &xattrs{tag: "lcl"}
	lcl.set("lcl.ml.lang", "English_United_States")
	tcp := &xattrs{tag: "tcpIpApp"}
	if s.Timezone != "" {
		off, dst, err := UTCOffset(s.Timezone, in.Now)
		if err != nil {
			return nil, err
		}
		tcp.set("tcpIpApp.sntp.gmtOffset", off)
		tcp.set("tcpIpApp.sntp.daylightSavings.enable", b2i(dst))
	}
	if s.NTPServer != "" {
		tcp.set("tcpIpApp.sntp.address", s.NTPServer)
	}
	prov := &xattrs{tag: "prov"}
	resync := s.ResyncHours
	if resync == 0 {
		resync = 24
	}
	prov.set("prov.polling.enabled", 1)
	prov.set("prov.polling.mode", "rel")
	prov.set("prov.polling.period", resync*3600)
	sip := &xattrs{tag: "voIpProt"}
	sip.set("voIpProt.SIP.specialEvent.checkSync.alwaysReboot", 0)
	ov := &xattrs{tag: "zc_overrides"}
	for _, p := range overrides(s, models.Poly) {
		ov.set(p[0], p[1])
	}

	var b strings.Builder
	b.WriteString("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n")
	fmt.Fprintf(&b, "<!-- ZenConnect config for %s %s. Generated; edits on the phone are overwritten. -->\n", in.Model.Name, in.MAC)
	b.WriteString("<polycomConfig>\n")
	writeElems(&b, []*xattrs{dev, reg, msg, sec, voice, att, lk, lcl, tcp, prov, sip, ov})
	b.WriteString("</polycomConfig>\n")
	files := []File{
		{Name: in.MAC + "-zc.cfg", ContentType: "application/xml", Body: []byte(b.String())},
		polyDirectory(in.MAC, dir),
		PolyMasterMAC(in),
	}
	return files, nil
}

// polyIndex maps (module, index) to Poly's single line-key numbering, where
// expansion module keys follow the phone's own keys.
func polyIndex(m *models.Model, k models.Key) int {
	if k.Module == 0 || m.Expansion == nil {
		return k.Index
	}
	return m.LineKeys + (k.Module-1)*m.Expansion.Keys + k.Index
}

type polyContact struct {
	Name, Number string
	SD           int
}

func polyDirectory(mac string, items []polyContact) File {
	var b strings.Builder
	b.WriteString("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<directory>\n  <item_list>\n")
	for _, it := range items {
		fmt.Fprintf(&b, "    <item><fn>%s</fn><ct>%s</ct><sd>%d</sd></item>\n", attrEscape(it.Name), attrEscape(it.Number), it.SD)
	}
	b.WriteString("  </item_list>\n</directory>\n")
	return File{Name: mac + "-directory.xml", ContentType: "application/xml", Body: []byte(b.String())}
}

func polyBootstrap(b Bootstrap) File {
	var s strings.Builder
	s.WriteString("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n")
	s.WriteString("<!-- ZenConnect bootstrap: no credentials. Trust the ZenConnect CA and continue over HTTPS. -->\n<polycomConfig>\n")
	dev := &xattrs{tag: "device"}
	dev.set("device.set", 1)
	dev.setDev("device.prov.serverType", "HTTPS")
	dev.setDev("device.prov.serverName", b.HTTPSURL)
	dev.setDev("device.sec.TLS.customCaCert1", b.CABundlePEM)
	writeElems(&s, []*xattrs{dev})
	s.WriteString("</polycomConfig>\n")
	return File{Name: b.MAC + "-zc.cfg", ContentType: "application/xml", Body: []byte(s.String())}
}
