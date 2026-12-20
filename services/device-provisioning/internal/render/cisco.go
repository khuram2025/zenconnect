package render

import (
	"fmt"
	"strings"

	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/models"
)

// Cisco IP Phone 7800/8800 Multiplatform firmware: a <flat-profile> XML with
// one element per parameter, numbered per extension as Name_N_. Parameter
// names follow the Cisco MPP administration guide.

type flat struct{ b strings.Builder }

func (f *flat) set(name string, v any) {
	fmt.Fprintf(&f.b, "  <%s ua=\"na\">%s</%s>\n", name, attrEscape(fmt.Sprint(v)), name)
}

func (f *flat) comment(s string) { fmt.Fprintf(&f.b, "  <!-- %s -->\n", s) }

var ciscoTransport = map[string]string{"udp": "UDP", "tcp": "TCP", "tls": "TLS"}
var ciscoCodec = map[string]string{"opus": "OPUS", "g722": "G722", "pcmu": "G711u", "pcma": "G711a", "g729": "G729a"}

func ciscoTZ(off int) string {
	sign := "+"
	if off < 0 {
		sign, off = "-", -off
	}
	return fmt.Sprintf("GMT%s%02d:%02d", sign, off/3600, (off%3600)/60)
}

func renderCisco(in Input) ([]File, error) {
	s := in.Settings
	tr := transport(s)
	f := &flat{}
	f.b.WriteString("<flat-profile>\n")
	f.comment(fmt.Sprintf("ZenConnect config for %s %s. Generated; edits on the phone are overwritten.", in.Model.Name, in.MAC))

	f.comment("Provisioning")
	f.set("Provision_Enable", "Yes")
	f.set("Profile_Rule", fmt.Sprintf("[--uid %s --pwd %s]%s$MA.xml", in.ProvUser, in.ProvPassword, in.ProvURL))
	f.set("Profile_Rule_B", "")
	resync := s.ResyncHours
	if resync == 0 {
		resync = 24
	}
	f.set("Resync_On_Reset", "Yes")
	f.set("Resync_Periodic", resync*3600)
	f.set("Resync_From_SIP", "Yes")
	f.set("Resync_After_Upgrade_Attempt", "Yes")
	f.set("Custom_CA_Rule", in.ProvURL+"ca.pem")
	f.set("Admin_Password", in.AdminPassword)

	cs := codecs(s)
	for i := 1; i <= in.Model.MaxLines; i++ {
		n := fmt.Sprintf("_%d_", i)
		if i > len(in.Lines) {
			f.set("Line_Enable"+n, "No")
			continue
		}
		l := in.Lines[i-1]
		f.comment(fmt.Sprintf("Line %d: %s", i, l.Extension))
		f.set("Line_Enable"+n, "Yes")
		f.set("Display_Name"+n, l.DisplayName)
		f.set("User_ID"+n, l.Extension)
		f.set("Password"+n, l.Password)
		f.set("Auth_ID"+n, l.Extension)
		f.set("Use_Auth_ID"+n, "Yes")
		f.set("Proxy"+n, in.SIPDomain)
		f.set("Outbound_Proxy"+n, fmt.Sprintf("%s:%d", in.SIPHost, in.SIPPort))
		f.set("Use_Outbound_Proxy"+n, "Yes")
		f.set("SIP_Transport"+n, ciscoTransport[tr])
		f.set("Register"+n, "Yes")
		f.set("Make_Call_Without_Reg"+n, "No")
		f.set("Ans_Call_Without_Reg"+n, "No")
		switch srtp(s) {
		case "required":
			f.set("Secure_Call_Option"+n, "Required")
		case "optional":
			f.set("Secure_Call_Option"+n, "Optional")
		default:
			f.set("Secure_Call_Option"+n, "Disabled")
		}
		names := []string{"Preferred_Codec", "Second_Preferred_Codec", "Third_Preferred_Codec"}
		for j, name := range names {
			v := "Unspecified"
			if j < len(cs) {
				v = ciscoCodec[cs[j]]
			}
			f.set(name+n, v)
		}
		f.set("Use_Pref_Codec_Only"+n, "Yes")
	}
	vm := in.voicemailCode()
	f.set("Voice_Mail_Number", vm)

	f.comment("Keys")
	keys := in.Keys
	if len(keys) == 0 {
		for i := range in.Lines {
			if i < in.Model.LineKeys {
				keys = append(keys, models.Key{Index: i + 1, Type: models.KeyLine, Value: fmt.Sprint(i + 1)})
			}
		}
	}
	byPos := map[[2]int]models.Key{}
	for _, k := range keys {
		byPos[[2]int{k.Module, k.Index}] = k
	}
	for i := 1; i <= in.Model.LineKeys; i++ {
		n := fmt.Sprintf("_%d_", i)
		k := byPos[[2]int{0, i}]
		if k.Type == models.KeyLine {
			f.set("Extension"+n, k.Value)
			f.set("Short_Name"+n, k.Label)
			f.set("Extended_Function"+n, "")
			continue
		}
		f.set("Extension"+n, "Disabled")
		f.set("Short_Name"+n, k.Label)
		f.set("Extended_Function"+n, ciscoFnc(k, in))
	}
	if in.Model.Expansion != nil {
		for m := 1; m <= in.Model.Expansion.MaxModules; m++ {
			for i := 1; i <= in.Model.Expansion.Keys; i++ {
				if k, ok := byPos[[2]int{m, i}]; ok {
					f.set(fmt.Sprintf("Unit_%d_Key_%d_", m, i), ciscoFnc(k, in))
				}
			}
		}
	}

	f.comment("Network")
	f.set("Enable_CDP", yesNo(boolOr(s.CDP, false)))
	f.set("Enable_LLDP-MED", yesNo(boolOr(s.LLDP, true)))
	if v := s.VoiceVLAN; v != nil {
		f.set("Enable_VLAN", "Yes")
		f.set("VLAN_ID", v.ID)
	} else {
		f.set("Enable_VLAN", "No")
	}
	// 802.1X on MPP uses the factory (MIC) certificate for EAP-TLS.
	f.set("Enable_802.1X_Authentication", yesNo(s.Dot1X != nil && s.Dot1X.Enabled))

	f.comment("Regional")
	f.set("Language_Selection", "English-US")
	if s.Timezone != "" {
		off, dst, err := UTCOffset(s.Timezone, in.Now)
		if err != nil {
			return nil, err
		}
		f.set("Time_Zone", ciscoTZ(off))
		f.set("Daylight_Saving_Time_Enable", yesNo(dst))
	}
	if s.NTPServer != "" {
		f.set("Primary_NTP_Server", s.NTPServer)
	}
	if fw := FirmwareFor(s, in.Model.ID, in.DeviceID); fw != nil {
		f.comment("Firmware " + fw.Version)
		f.set("Upgrade_Enable", "Yes")
		f.set("Upgrade_Rule", in.ProvURL+"firmware/"+fw.File)
	}
	if ov := overrides(s, models.Cisco); len(ov) > 0 {
		f.comment("Vendor overrides from the profile")
		for _, p := range ov {
			f.set(p[0], p[1])
		}
	}
	f.b.WriteString("</flat-profile>\n")
	return []File{{Name: in.MAC + ".xml", ContentType: "application/xml", Body: []byte(f.b.String())}}, nil
}

func ciscoFnc(k models.Key, in Input) string {
	vid := fmt.Sprintf(";vid=%d", keyLine(k))
	nme := ""
	if k.Label != "" {
		nme = ";nme=" + k.Label
	}
	switch k.Type {
	case models.KeyBLF:
		if in.pickupPrefix() == "" {
			return "fnc=blf+sd;sub=" + k.Value + "@" + in.SIPDomain + nme + vid
		}
		return "fnc=blf+sd+cp;sub=" + k.Value + "@" + in.SIPDomain + nme + vid
	case models.KeyParkSlot:
		return "fnc=blf+sd;sub=" + k.Value + "@" + in.SIPDomain + nme + vid
	case models.KeySpeedDial, models.KeyVoicemail, models.KeyFeatureCode:
		return "fnc=sd;ext=" + k.Value + "@$PROXY" + nme + vid
	case models.KeyPickup:
		return "fnc=sd;ext=" + in.pickupPrefix() + k.Value + "@$PROXY" + nme + vid
	case models.KeyDND:
		return "fnc=dnd" + nme
	}
	return ""
}

func yesNo(b bool) string {
	if b {
		return "Yes"
	}
	return "No"
}

func ciscoBootstrap(b Bootstrap) File {
	f := &flat{}
	f.b.WriteString("<flat-profile>\n")
	f.comment("ZenConnect bootstrap: no credentials. Trust the ZenConnect CA and continue over HTTPS.")
	f.set("Custom_CA_Rule", b.HTTPURL+"ca.pem")
	f.set("Profile_Rule", b.HTTPSURL+"$MA.xml")
	f.set("Resync_Periodic", 300)
	f.b.WriteString("</flat-profile>\n")
	return File{Name: b.MAC + ".xml", ContentType: "application/xml", Body: []byte(f.b.String())}
}
