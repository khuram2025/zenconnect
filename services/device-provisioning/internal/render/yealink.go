package render

import (
	"fmt"
	"path"
	"strings"

	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/models"
)

// Yealink files are "key = value" lines under a "#!version:1.0.0.1" header.
// Parameter names follow the Yealink SIP-T5x/T4xU administrator guides.

// kv collects lines; setting a key twice replaces the earlier value, so a
// profile override changes a managed default instead of duplicating it.
type kv struct {
	lines []string
	at    map[string]int
}

func (w *kv) raw(s string) { w.lines = append(w.lines, s) }

func (w *kv) set(k string, v any) {
	s := strings.NewReplacer("\r", "", "\n", "").Replace(fmt.Sprint(v))
	line := k + " = " + s
	if w.at == nil {
		w.at = map[string]int{}
	}
	if i, ok := w.at[k]; ok {
		w.lines[i] = line
		return
	}
	w.at[k] = len(w.lines)
	w.lines = append(w.lines, line)
}

func (w *kv) comment(s string) { w.raw(""); w.raw("## " + s) }

func (w *kv) String() string { return strings.Join(w.lines, "\n") + "\n" }

var yealinkTransport = map[string]int{"udp": 0, "tcp": 1, "tls": 2}
var yealinkSRTP = map[string]int{"off": 0, "optional": 1, "required": 2}

// yealinkKeyType maps vendor-neutral key types to Yealink DSS key type codes.
var yealinkKeyType = map[string]int{
	models.KeyNone:        0,
	models.KeyDND:         5,
	models.KeyPark:        10,
	models.KeySpeedDial:   13,
	models.KeyVoicemail:   13, // speed dial to the voicemail code
	models.KeyPickup:      13, // speed dial to <pickup prefix><ext>
	models.KeyFeatureCode: 13,
	models.KeyIntercom:    14,
	models.KeyLine:        15,
	models.KeyBLF:         16,
	models.KeyParkSlot:    16, // BLF on the slot; press retrieves
	models.KeyXMLApp:      27,
}

func yealinkTZ(off int) string {
	sign := "+"
	if off < 0 {
		sign, off = "-", -off
	}
	h, m := off/3600, (off%3600)/60
	if m == 0 {
		return fmt.Sprintf("%s%d", sign, h)
	}
	return fmt.Sprintf("%s%d:%02d", sign, h, m)
}

func renderYealink(in Input) ([]File, error) {
	s := in.Settings
	w := &kv{}
	w.raw("#!version:1.0.0.1")
	w.raw(fmt.Sprintf("## ZenConnect config for %s %s. Generated; edits on the phone are overwritten.", in.Model.Name, in.MAC))

	w.comment("Provisioning: later checks use HTTPS with this phone's own credentials")
	w.set("static.auto_provision.server.url", in.ProvURL)
	w.set("static.auto_provision.server.username", in.ProvUser)
	w.set("static.auto_provision.server.password", in.ProvPassword)
	w.set("static.auto_provision.power_on", 1)
	resync := s.ResyncHours
	if resync == 0 {
		resync = 24
	}
	w.set("static.auto_provision.repeat.enable", 1)
	w.set("static.auto_provision.repeat.minutes", resync*60)
	// Once the phone is ours, a rogue DHCP server or PnP responder must not be
	// able to point it at another provisioning server.
	w.set("static.auto_provision.pnp_enable", 0)
	w.set("static.auto_provision.dhcp_option.enable", 0)
	w.set("static.security.user_password", "admin:"+in.AdminPassword)

	w.comment("Trust: only our CA bundle, with host name checks")
	w.set("static.trusted_certificates.url", in.ProvURL+"ca.pem")
	w.set("static.security.trust_certificates", 1)
	w.set("static.security.cn_validation", 1)
	if in.Model.DeviceCert && in.DeviceCertPEM != "" {
		w.set("static.server_certificates.url", in.ProvURL+"certs/"+in.MAC+".pem")
		w.set("static.security.dev_cert", 1)
	}

	tr := transport(s)
	w.comment("SIP accounts")
	for i := 1; i <= in.Model.MaxLines; i++ {
		p := fmt.Sprintf("account.%d.", i)
		if i > len(in.Lines) {
			w.set(p+"enable", 0)
			continue
		}
		l := in.Lines[i-1]
		label := l.Label
		if label == "" {
			label = l.Extension
		}
		w.set(p+"enable", 1)
		w.set(p+"label", label)
		w.set(p+"display_name", l.DisplayName)
		w.set(p+"auth_name", l.Extension)
		w.set(p+"user_name", l.Extension)
		w.set(p+"password", l.Password)
		w.set(p+"sip_server.1.address", in.SIPDomain)
		w.set(p+"sip_server.1.port", in.SIPPort)
		w.set(p+"sip_server.1.transport_type", yealinkTransport[tr])
		w.set(p+"outbound_proxy_enable", 1)
		w.set(p+"outbound_proxy.1.address", in.SIPHost)
		w.set(p+"outbound_proxy.1.port", in.SIPPort)
		w.set(p+"srtp_encryption", yealinkSRTP[srtp(s)])
		w.set(p+"subscribe_mwi_to_vm", 1)
		for prio, c := range codecs(s) {
			w.set(p+"codec."+c+".enable", 1)
			w.set(p+"codec."+c+".priority", prio+1)
		}
		for _, c := range []string{"opus", "g722", "pcmu", "pcma", "g729"} {
			if !contains(codecs(s), c) {
				w.set(p+"codec."+c+".enable", 0)
			}
		}
	}
	vm := in.voicemailCode()
	w.set("voice_mail.number.1", vm)
	w.set("features.pickup.direct_pickup_enable", b2i(in.pickupPrefix() != ""))
	w.set("features.pickup.direct_pickup_code", in.pickupPrefix())
	if in.Codes != nil {
		w.set("features.pickup.group_pickup_enable", b2i(in.Codes["pickup_group"] != ""))
		w.set("features.pickup.group_pickup_code", in.Codes["pickup_group"])
	}
	w.set("features.call_park.enable", b2i(in.parkCode() != ""))
	w.set("features.call_park.park_code", in.parkCode())

	w.comment("Keys")
	keys := in.Keys
	if len(keys) == 0 {
		for i := range in.Lines {
			keys = append(keys, models.Key{Index: i + 1, Type: models.KeyLine, Value: fmt.Sprint(i + 1)})
		}
	}
	byPos := map[[2]int]models.Key{}
	for _, k := range keys {
		byPos[[2]int{k.Module, k.Index}] = k
	}
	// Every key on the phone is written, so keys removed in the designer are
	// cleared on the phone too.
	for i := 1; i <= in.Model.LineKeys; i++ {
		yealinkKey(w, fmt.Sprintf("linekey.%d.", i), byPos[[2]int{0, i}], in)
	}
	if in.Model.Expansion != nil {
		for m := 1; m <= in.Model.Expansion.MaxModules; m++ {
			for i := 1; i <= in.Model.Expansion.Keys; i++ {
				k, ok := byPos[[2]int{m, i}]
				if !ok {
					continue
				}
				yealinkKey(w, fmt.Sprintf("expansion_module.%d.key.%d.", m, i), k, in)
			}
		}
	}

	w.comment("Network")
	w.set("static.network.lldp.enable", b2i(boolOr(s.LLDP, true)))
	w.set("static.network.cdp.enable", b2i(boolOr(s.CDP, false)))
	if v := s.VoiceVLAN; v != nil {
		w.set("static.network.vlan.internet_port_enable", 1)
		w.set("static.network.vlan.internet_port_vid", v.ID)
		w.set("static.network.vlan.internet_port_priority", v.Priority)
	} else {
		w.set("static.network.vlan.internet_port_enable", 0)
	}
	if s.Dot1X != nil && s.Dot1X.Enabled && in.DeviceCertPEM != "" {
		w.set("static.network.802_1x.mode", 2) // EAP-TLS
		w.set("static.network.802_1x.identity", in.MAC)
		w.set("static.network.802_1x.root_cert_url", in.ProvURL+"ca.pem")
		w.set("static.network.802_1x.client_cert_url", in.ProvURL+"certs/"+in.MAC+".pem")
	} else {
		w.set("static.network.802_1x.mode", 0)
	}

	w.comment("Regional")
	w.set("lang.gui", "English")
	w.set("lang.wui", "English")
	if s.Timezone != "" {
		off, dst, err := UTCOffset(s.Timezone, in.Now)
		if err != nil {
			return nil, err
		}
		w.set("local_time.time_zone", yealinkTZ(off))
		if dst {
			w.set("local_time.summer_time", 2) // automatic
		} else {
			w.set("local_time.summer_time", 0)
		}
	}
	if s.NTPServer != "" {
		w.set("local_time.ntp_server1", s.NTPServer)
	}
	if s.WallpaperURL != "" {
		w.set("wallpaper_upload.url", s.WallpaperURL)
		w.set("phone_setting.backgrounds", "Config:"+path.Base(s.WallpaperURL))
	}
	if fw := FirmwareFor(s, in.Model.ID, in.DeviceID); fw != nil {
		w.comment("Firmware " + fw.Version)
		w.set("static.firmware.url", in.ProvURL+"firmware/"+fw.File)
	}
	if ov := overrides(s, models.Yealink); len(ov) > 0 {
		w.comment("Vendor overrides from the profile")
		for _, p := range ov {
			w.set(p[0], p[1])
		}
	}
	return []File{{Name: in.MAC + ".cfg", ContentType: "text/plain; charset=utf-8", Body: []byte(w.String())}}, nil
}

func yealinkKey(w *kv, p string, k models.Key, in Input) {
	if k.Type == "" {
		k.Type = models.KeyNone
	}
	w.set(p+"type", yealinkKeyType[k.Type])
	value := k.Value
	ext := ""
	switch k.Type {
	case models.KeyPickup:
		value = in.pickupPrefix() + k.Value
	case models.KeyBLF:
		ext = in.pickupPrefix() // press while ringing picks up
	case models.KeyNone, models.KeyDND:
		value = ""
	}
	w.set(p+"value", value)
	w.set(p+"label", k.Label)
	w.set(p+"line", keyLine(k))
	w.set(p+"extension", ext)
}

// YealinkCommon is the model-wide file (y0000000000NN.cfg). It is identical
// for every phone and holds no secrets: all settings are in the MAC file.
func YealinkCommon() File {
	return File{Name: "common.cfg", ContentType: "text/plain; charset=utf-8",
		Body: []byte("#!version:1.0.0.1\n## ZenConnect: all settings are in the per-phone <mac>.cfg file.\n")}
}

func yealinkBootstrap(b Bootstrap) File {
	w := &kv{}
	w.raw("#!version:1.0.0.1")
	w.raw("## ZenConnect bootstrap: no credentials. Trust the ZenConnect CA and continue over HTTPS.")
	w.set("static.trusted_certificates.url", b.HTTPURL+"ca.pem")
	w.set("static.security.trust_certificates", 1)
	w.set("static.auto_provision.server.url", b.HTTPSURL)
	w.set("static.auto_provision.power_on", 1)
	w.set("static.auto_provision.repeat.enable", 1)
	w.set("static.auto_provision.repeat.minutes", 5)
	return File{Name: b.MAC + ".cfg", ContentType: "text/plain; charset=utf-8", Body: []byte(w.String())}
}

func b2i(b bool) int {
	if b {
		return 1
	}
	return 0
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}
