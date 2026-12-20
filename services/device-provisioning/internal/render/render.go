// Package render turns a resolved device (lines with credentials, keys and
// profile settings) into the files each vendor's phones download.
//
// Nothing here talks to the database or the network: the renderers are pure
// functions of Input, so they can be tested against golden files.
package render

import (
	"fmt"
	"hash/fnv"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/models"
)

// Settings is a provisioning profile: site-wide phone settings a tenant admin
// edits. Every field is optional; zero values mean "vendor default".
type Settings struct {
	Language     string                       `json:"language,omitempty"`         // "en" (only English is mapped today)
	Timezone     string                       `json:"timezone,omitempty"`         // IANA, e.g. "Asia/Dubai"
	NTPServer    string                       `json:"ntp_server,omitempty"`       // host name or IP
	Codecs       []string                     `json:"codecs,omitempty"`           // preference order: opus, g722, pcmu, pcma, g729
	VoiceVLAN    *VLAN                        `json:"voice_vlan,omitempty"`       // static voice VLAN; LLDP-MED can supply it instead
	LLDP         *bool                        `json:"lldp,omitempty"`             // default on
	CDP          *bool                        `json:"cdp,omitempty"`              // default off
	Dot1X        *Dot1X                       `json:"dot1x,omitempty"`            // 802.1X with EAP-TLS and the device certificate
	WallpaperURL string                       `json:"wallpaper_url,omitempty"`    // https URL of an image
	Transport    string                       `json:"sip_transport,omitempty"`    // tls (default), tcp, udp
	SRTP         string                       `json:"srtp,omitempty"`             // required (default), optional, off
	Firmware     map[string]Firmware          `json:"firmware,omitempty"`         // by model id
	ResyncHours  int                          `json:"resync_hours,omitempty"`     // periodic config check, default 24
	Overrides    map[string]map[string]string `json:"vendor_overrides,omitempty"` // vendor -> raw param -> value
}

// VLAN is a voice VLAN.
type VLAN struct {
	ID       int `json:"id"`
	Priority int `json:"priority"`
}

// Dot1X turns on port authentication with EAP-TLS. Passwords (EAP-MD5/PEAP)
// are deliberately not supported: they would have to be stored and pushed.
type Dot1X struct {
	Enabled bool `json:"enabled"`
}

// Firmware pins a model to one firmware file, rolled out to a share of phones.
type Firmware struct {
	Version        string `json:"version"`
	File           string `json:"file"`            // name under the firmware directory
	RolloutPercent int    `json:"rollout_percent"` // 0-100; phones are bucketed by device id
}

// Line is a SIP account with its secret, ready to render.
type Line struct {
	Extension   string
	DisplayName string
	Label       string
	Password    string
}

// Input is everything a renderer needs for one phone.
type Input struct {
	Model     *models.Model
	MAC       string
	DeviceID  string
	Label     string
	SIPDomain string
	SIPHost   string // address phones send SIP to (outbound proxy)
	SIPPort   int    // port for the chosen transport
	Lines     []Line
	Keys      []models.Key
	Settings  Settings

	// ProvURL is the base URL (ending in "/") the phone uses for later checks,
	// with ProvUser/ProvPassword as HTTP Basic credentials.
	ProvURL       string
	ProvUser      string
	ProvPassword  string
	AdminPassword string // phone web UI admin password

	CABundlePEM   string // CAs the phone must trust (SIP edge + provisioning)
	DeviceCertPEM string // device certificate + key (PEM), only for models with DeviceCert
	DeviceKeyPEM  string

	Codes         map[string]string // nil only for standalone renders without a tenant
	ParkCode      string            // dial code that parks the current call (default *70)
	PickupPrefix  string            // directed pickup prefix (default **)
	VoicemailCode string            // (default *98)
	Now           time.Time
}

// File is one rendered file.
type File struct {
	Name        string
	ContentType string
	Body        []byte
}

// Bootstrap is the minimal, secret-free file served over plain HTTP: it only
// tells the phone to trust our CA and move to the HTTPS provisioning URL.
type Bootstrap struct {
	Model       *models.Model
	Vendor      string
	MAC         string
	HTTPSURL    string // base URL ending in "/"
	HTTPURL     string // plain-HTTP base URL (CA bundle is fetched from here)
	CABundlePEM string
}

func transport(s Settings) string {
	switch strings.ToLower(s.Transport) {
	case "udp", "tcp":
		return strings.ToLower(s.Transport)
	}
	return "tls"
}

// srtp returns required, optional or off. SDES keys travel inside SIP, so
// over UDP/TCP they would be readable on the wire: SRTP is only used with TLS.
func srtp(s Settings) string {
	if transport(s) != "tls" {
		return "off"
	}
	switch v := strings.ToLower(s.SRTP); v {
	case "optional", "off":
		return v
	}
	return "required"
}

var (
	hostRe   = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9.\-:]{0,251}[A-Za-z0-9])?$`)
	fwFileRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._\-]{0,127}$`)
	paramRe  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._\-]{0,127}$`)
)

func codecs(s Settings) []string {
	if len(s.Codecs) == 0 {
		return []string{"g722", "pcmu", "pcma"}
	}
	return s.Codecs
}

func boolOr(p *bool, d bool) bool {
	if p == nil {
		return d
	}
	return *p
}

func (in Input) parkCode() string {
	if in.Codes != nil {
		return in.Codes["park_auto"]
	}
	if in.ParkCode == "" {
		return "*70"
	}
	return in.ParkCode
}

func (in Input) pickupPrefix() string {
	if in.Codes != nil {
		return in.Codes["pickup_directed"]
	}
	if in.PickupPrefix == "" {
		return "**"
	}
	return in.PickupPrefix
}

// UTCOffset returns the zone's current offset in seconds and whether the
// zone observes daylight saving time (checked across the next year).
func UTCOffset(zone string, now time.Time) (int, bool, error) {
	if zone == "" {
		return 0, false, nil
	}
	loc, err := time.LoadLocation(zone)
	if err != nil {
		return 0, false, fmt.Errorf("unknown time zone %q", zone)
	}
	_, off := now.In(loc).Zone()
	dst := false
	for m := 1; m <= 12; m++ {
		if _, o := now.AddDate(0, m, 0).In(loc).Zone(); o != off {
			dst = true
		}
	}
	return off, dst, nil
}

// FirmwareFor returns the firmware this device should run, honouring the
// staged rollout percentage. Devices fall in a stable bucket 0-99.
func FirmwareFor(s Settings, modelID, deviceID string) *Firmware {
	fw, ok := s.Firmware[modelID]
	if !ok || fw.File == "" {
		return nil
	}
	h := fnv.New32a()
	h.Write([]byte(deviceID))
	if int(h.Sum32()%100) >= fw.RolloutPercent {
		return nil
	}
	return &fw
}

// protectedParam reports vendor parameters an override may never set:
// credentials, provisioning server, certificates and security switches.
func protectedParam(name string) bool {
	n := strings.ToLower(name)
	for _, w := range []string{"password", "passwd", "pwd", "auth", "user", "provision", "prov.", "profile_rule", "upgrade_rule", "cert", "security", "sec.", "srtp", "transport", "trust", "admin", "account", "reg.", "proxy", "line_enable", "server", "rule", "url"} {
		if strings.Contains(n, w) {
			return true
		}
	}
	return false
}

// ValidateSettings checks a profile and returns field errors.
func ValidateSettings(s Settings) []models.FieldError {
	var errs []models.FieldError
	add := func(f, msg string) { errs = append(errs, models.FieldError{Field: f, Message: msg}) }
	if s.Language != "" && s.Language != "en" {
		add("language", "only \"en\" is supported today")
	}
	if _, _, err := UTCOffset(s.Timezone, time.Now()); err != nil {
		add("timezone", err.Error())
	}
	if s.NTPServer != "" && !hostRe.MatchString(s.NTPServer) {
		add("ntp_server", "must be a host name or IP address")
	}
	known := map[string]bool{"opus": true, "g722": true, "pcmu": true, "pcma": true, "g729": true}
	seen := map[string]bool{}
	for i, c := range s.Codecs {
		if !known[c] || seen[c] {
			add(fmt.Sprintf("codecs[%d]", i), "must be one of opus, g722, pcmu, pcma, g729, each once")
		}
		seen[c] = true
	}
	if v := s.VoiceVLAN; v != nil && (v.ID < 1 || v.ID > 4094 || v.Priority < 0 || v.Priority > 7) {
		add("voice_vlan", "id 1-4094, priority 0-7")
	}
	if s.WallpaperURL != "" && (!strings.HasPrefix(s.WallpaperURL, "https://") || strings.ContainsAny(s.WallpaperURL, "\"<>\n\r &")) {
		add("wallpaper_url", "must be an https URL without spaces, quotes or &")
	}
	switch strings.ToLower(s.Transport) {
	case "", "tls", "tcp", "udp":
	default:
		add("sip_transport", "tls, tcp or udp")
	}
	switch strings.ToLower(s.SRTP) {
	case "", "required", "optional", "off":
	default:
		add("srtp", "required, optional or off")
	}
	if strings.ToLower(s.SRTP) == "required" && transport(s) != "tls" {
		add("srtp", "required SRTP needs sip_transport tls (keys are exchanged in SIP)")
	}
	for id, fw := range s.Firmware {
		f := "firmware." + id
		if _, ok := models.ByID(id); !ok {
			add(f, "unknown model id")
		}
		if !fwFileRe.MatchString(fw.File) {
			add(f+".file", "file name: letters, digits, . _ -")
		}
		if fw.RolloutPercent < 0 || fw.RolloutPercent > 100 {
			add(f+".rollout_percent", "0-100")
		}
	}
	if s.ResyncHours < 0 || s.ResyncHours > 24*7 {
		add("resync_hours", "0-168")
	}
	for vendor, params := range s.Overrides {
		if vendor != models.Yealink && vendor != models.Poly && vendor != models.Cisco {
			add("vendor_overrides."+vendor, "vendor must be yealink, poly or cisco")
			continue
		}
		keys := make([]string, 0, len(params))
		for k := range params {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			f := "vendor_overrides." + vendor + "." + k
			if !paramRe.MatchString(k) {
				add(f, "parameter names are letters, digits, . _ -")
			} else if protectedParam(k) {
				add(f, "this parameter is managed by ZenConnect and cannot be overridden")
			}
			if strings.ContainsAny(params[k], "\r\n<>\"&") {
				add(f, "value may not contain newlines, quotes, <, > or &")
			}
		}
	}
	return errs
}

func overrides(s Settings, vendor string) [][2]string {
	var out [][2]string
	for k, v := range s.Overrides[vendor] {
		if paramRe.MatchString(k) && !protectedParam(k) && !strings.ContainsAny(v, "\r\n<>\"&") {
			out = append(out, [2]string{k, v})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i][0] < out[j][0] })
	return out
}

// Render produces the per-device files for the model's vendor. The first file
// is the one the phone asked for by MAC.
func Render(in Input) ([]File, error) {
	if in.Model == nil {
		return nil, fmt.Errorf("no model")
	}
	if len(in.Lines) == 0 {
		return nil, fmt.Errorf("device has no lines")
	}
	if errs := models.ValidateDevice(in.Model, toModelLines(in.Lines), in.Keys); len(errs) > 0 {
		return nil, fmt.Errorf("invalid device: %s %s", errs[0].Field, errs[0].Message)
	}
	if in.Codes != nil {
		in.Keys = in.tenantKeys()
	}
	if in.Now.IsZero() {
		in.Now = time.Now()
	}
	switch in.Model.Vendor {
	case models.Yealink:
		return renderYealink(in)
	case models.Poly:
		return renderPoly(in)
	case models.Cisco:
		return renderCisco(in)
	}
	return nil, fmt.Errorf("unsupported vendor %q", in.Model.Vendor)
}

// RenderBootstrap produces the secret-free first-contact file.
func RenderBootstrap(b Bootstrap) (File, error) {
	switch b.Vendor {
	case models.Yealink:
		return yealinkBootstrap(b), nil
	case models.Poly:
		return polyBootstrap(b), nil
	case models.Cisco:
		return ciscoBootstrap(b), nil
	}
	return File{}, fmt.Errorf("unsupported vendor %q", b.Vendor)
}

func toModelLines(ls []Line) []models.Line {
	out := make([]models.Line, len(ls))
	for i, l := range ls {
		out[i] = models.Line{Extension: l.Extension, Label: l.Label}
	}
	return out
}

func keyLine(k models.Key) int {
	if k.Line < 1 {
		return 1
	}
	return k.Line
}

// sortedKeys returns keys ordered by module then index.
func sortedKeys(keys []models.Key) []models.Key {
	out := append([]models.Key(nil), keys...)
	sort.Slice(out, func(i, j int) bool {
		if out[i].Module != out[j].Module {
			return out[i].Module < out[j].Module
		}
		return out[i].Index < out[j].Index
	})
	return out
}

// Mask replaces secrets in a rendered file for previews. Private keys never
// appear in previews.
func Mask(body []byte, secrets ...string) []byte {
	s := string(body)
	for _, sec := range secrets {
		if len(sec) >= 4 {
			s = strings.ReplaceAll(s, sec, "********")
		}
	}
	return []byte(privateKeyRe.ReplaceAllString(s, "********"))
}

var privateKeyRe = regexp.MustCompile(`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----`)

func (in Input) voicemailCode() string {
	if in.Codes != nil {
		return in.Codes["voicemail_access"]
	}
	if in.VoicemailCode == "" {
		return "*98"
	}
	return in.VoicemailCode
}

// tenantKeys rewrites only typed PBX keys. Never reinterpret a legacy 70xx
// orbit as a one-digit slot, or a disabled feature as a normal speed dial.
func (in Input) tenantKeys() []models.Key {
	keys := append([]models.Key(nil), in.Keys...)
	for i := range keys {
		k := &keys[i]
		switch k.Type {
		case models.KeyVoicemail:
			k.Value = in.voicemailCode()
		case models.KeyPickup:
			if in.pickupPrefix() == "" {
				k.Value = ""
			}
		case models.KeyPark:
			if len(k.Value) == 1 && k.Value[0] >= '0' && k.Value[0] <= '9' && in.Codes["park_slot"] != "" {
				k.Value = in.Codes["park_slot"] + k.Value
			} else {
				k.Value = in.parkCode()
			}
		case models.KeyParkSlot:
			if len(k.Value) == 1 && in.Codes["unpark_slot"] != "" {
				k.Type, k.Value = models.KeySpeedDial, in.Codes["unpark_slot"]+k.Value
			} else if in.parkCode() == "" || len(k.Value) == 1 {
				k.Value = ""
			}
		default:
			continue
		}
		if k.Value == "" {
			k.Type, k.Label = models.KeyNone, ""
		}
	}
	return keys
}
