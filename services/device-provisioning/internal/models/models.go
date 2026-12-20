// Package models holds the phone model catalog, the vendor-neutral key and
// device types, request identification (User-Agent and file name) and the
// validation the key designer relies on.
package models

import (
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"unicode"
)

// Vendor families this service renders configs for.
const (
	Yealink = "yealink"
	Poly    = "poly"
	Cisco   = "cisco"
)

// Key types (vendor-neutral). Each vendor supports a subset; see Model.KeyTypes.
const (
	KeyNone        = "none"
	KeyLine        = "line"         // value: line number on this device (1-based)
	KeyBLF         = "blf"          // value: extension to watch; press = call, or pick up when ringing
	KeySpeedDial   = "speed_dial"   // value: number to dial
	KeyParkSlot    = "park_slot"    // value: park slot (e.g. 7001), lights when occupied, press retrieves
	KeyPark        = "park"         // value: park code (e.g. *70), press during a call parks it
	KeyVoicemail   = "voicemail"    // value: voicemail access code (e.g. *98)
	KeyDND         = "dnd"          // no value
	KeyPickup      = "pickup"       // value: extension; press = directed pickup (**<ext>)
	KeyIntercom    = "intercom"     // value: extension
	KeyFeatureCode = "feature_code" // value: code to dial (queue login/logout, agent status)
	KeyXMLApp      = "xml_app"      // value: https URL of an XML browser app
)

// Panel describes the key area for the visual key designer. Sizes are
// approximate and for drawing only.
type Panel struct {
	Columns     []int  `json:"columns"`      // keys per column on one page, e.g. [5,5]
	Pages       int    `json:"pages"`        // pages of line keys
	ScreenColor bool   `json:"screen_color"` // colour display
	Touch       bool   `json:"touch"`
	WidthMM     int    `json:"width_mm,omitempty"`
	HeightMM    int    `json:"height_mm,omitempty"`
	Note        string `json:"note,omitempty"`
}

// Expansion describes the sidecar module a model accepts.
type Expansion struct {
	Name       string `json:"name"`
	MaxModules int    `json:"max_modules"`
	Keys       int    `json:"keys"` // programmable keys per module (all pages)
}

// Model is one phone model.
type Model struct {
	ID         string     `json:"id"` // stable id used in the API, e.g. "yealink-t54w"
	Vendor     string     `json:"vendor"`
	Name       string     `json:"name"`
	MaxLines   int        `json:"max_lines"` // SIP accounts
	LineKeys   int        `json:"line_keys"` // programmable keys on the phone (all pages)
	Panel      Panel      `json:"panel"`
	Expansion  *Expansion `json:"expansion,omitempty"`
	KeyTypes   []string   `json:"key_types"`
	DeviceCert bool       `json:"device_cert"` // can receive a ZenConnect device certificate in its config
	// Verified is false until the template has been checked on a real phone
	// of this model. Key counts come from vendor datasheets.
	Verified bool `json:"verified"`
	// uaNames are the model tokens seen in User-Agent strings (lower case).
	uaNames []string
}

var (
	yealinkKeys = []string{KeyNone, KeyLine, KeyBLF, KeySpeedDial, KeyParkSlot, KeyPark, KeyVoicemail, KeyDND, KeyPickup, KeyIntercom, KeyFeatureCode, KeyXMLApp}
	polyKeys    = []string{KeyNone, KeyLine, KeyBLF, KeySpeedDial, KeyParkSlot, KeyVoicemail, KeyPickup, KeyFeatureCode}
	ciscoKeys   = []string{KeyNone, KeyLine, KeyBLF, KeySpeedDial, KeyParkSlot, KeyVoicemail, KeyDND, KeyPickup, KeyFeatureCode}
)

var catalog = []*Model{
	// Yealink T3x/T4x/T5x (SIP firmware). Page keys are not counted.
	{ID: "yealink-t33g", Vendor: Yealink, Name: "Yealink T33G", MaxLines: 4, LineKeys: 4,
		Panel: Panel{Columns: []int{4}, Pages: 1, ScreenColor: true}, KeyTypes: yealinkKeys, DeviceCert: true, uaNames: []string{"t33g"}},
	{ID: "yealink-t46u", Vendor: Yealink, Name: "Yealink T46U", MaxLines: 16, LineKeys: 27,
		Panel:     Panel{Columns: []int{5, 5}, Pages: 3, ScreenColor: true, Note: "last key of pages 1-2 turns the page when more than 10 keys are used"},
		Expansion: &Expansion{Name: "EXP43/EXP50", MaxModules: 3, Keys: 60}, KeyTypes: yealinkKeys, DeviceCert: true, uaNames: []string{"t46u"}},
	{ID: "yealink-t48u", Vendor: Yealink, Name: "Yealink T48U", MaxLines: 16, LineKeys: 29,
		Panel:     Panel{Columns: []int{29}, Pages: 1, ScreenColor: true, Touch: true, Note: "keys are on the touch screen"},
		Expansion: &Expansion{Name: "EXP43/EXP50", MaxModules: 3, Keys: 60}, KeyTypes: yealinkKeys, DeviceCert: true, uaNames: []string{"t48u"}},
	{ID: "yealink-t54w", Vendor: Yealink, Name: "Yealink T54W", MaxLines: 16, LineKeys: 27,
		Panel:     Panel{Columns: []int{5, 5}, Pages: 3, ScreenColor: true},
		Expansion: &Expansion{Name: "EXP50", MaxModules: 3, Keys: 60}, KeyTypes: yealinkKeys, DeviceCert: true, uaNames: []string{"t54w"}},
	{ID: "yealink-t57w", Vendor: Yealink, Name: "Yealink T57W", MaxLines: 16, LineKeys: 29,
		Panel:     Panel{Columns: []int{29}, Pages: 1, ScreenColor: true, Touch: true, Note: "keys are on the touch screen"},
		Expansion: &Expansion{Name: "EXP50", MaxModules: 3, Keys: 60}, KeyTypes: yealinkKeys, DeviceCert: true, uaNames: []string{"t57w"}},

	// Poly VVX and Edge E (UC Software / PVOS).
	{ID: "poly-vvx250", Vendor: Poly, Name: "Poly VVX 250", MaxLines: 4, LineKeys: 4,
		Panel: Panel{Columns: []int{4}, Pages: 1, ScreenColor: true}, KeyTypes: polyKeys, DeviceCert: true, uaNames: []string{"vvx_250"}},
	{ID: "poly-vvx350", Vendor: Poly, Name: "Poly VVX 350", MaxLines: 6, LineKeys: 6,
		Panel: Panel{Columns: []int{6}, Pages: 1, ScreenColor: true}, KeyTypes: polyKeys, DeviceCert: true, uaNames: []string{"vvx_350"}},
	{ID: "poly-vvx450", Vendor: Poly, Name: "Poly VVX 450", MaxLines: 12, LineKeys: 12,
		Panel:     Panel{Columns: []int{6, 6}, Pages: 1, ScreenColor: true},
		Expansion: &Expansion{Name: "VVX Color EM", MaxModules: 3, Keys: 28}, KeyTypes: polyKeys, DeviceCert: true, uaNames: []string{"vvx_450"}},
	{ID: "poly-edge-e350", Vendor: Poly, Name: "Poly Edge E350", MaxLines: 8, LineKeys: 8,
		Panel: Panel{Columns: []int{4, 4}, Pages: 1, ScreenColor: true}, KeyTypes: polyKeys, DeviceCert: true, uaNames: []string{"edge_e350"}},
	{ID: "poly-edge-e450", Vendor: Poly, Name: "Poly Edge E450", MaxLines: 12, LineKeys: 12,
		Panel: Panel{Columns: []int{6, 6}, Pages: 1, ScreenColor: true}, KeyTypes: polyKeys, DeviceCert: true, uaNames: []string{"edge_e450"}},

	// Cisco IP Phone 7800/8800 with Multiplatform (3PCC) firmware.
	{ID: "cisco-7821", Vendor: Cisco, Name: "Cisco 7821 MPP", MaxLines: 2, LineKeys: 2,
		Panel: Panel{Columns: []int{2}, Pages: 1}, KeyTypes: ciscoKeys, uaNames: []string{"7821"}},
	{ID: "cisco-7841", Vendor: Cisco, Name: "Cisco 7841 MPP", MaxLines: 4, LineKeys: 4,
		Panel: Panel{Columns: []int{2, 2}, Pages: 1}, KeyTypes: ciscoKeys, uaNames: []string{"7841"}},
	{ID: "cisco-7861", Vendor: Cisco, Name: "Cisco 7861 MPP", MaxLines: 16, LineKeys: 16,
		Panel: Panel{Columns: []int{8, 8}, Pages: 1}, KeyTypes: ciscoKeys, uaNames: []string{"7861"}},
	{ID: "cisco-8841", Vendor: Cisco, Name: "Cisco 8841 MPP", MaxLines: 10, LineKeys: 5,
		Panel: Panel{Columns: []int{5}, Pages: 1, ScreenColor: true}, KeyTypes: ciscoKeys, uaNames: []string{"8841"}},
	{ID: "cisco-8845", Vendor: Cisco, Name: "Cisco 8845 MPP", MaxLines: 10, LineKeys: 5,
		Panel: Panel{Columns: []int{5}, Pages: 1, ScreenColor: true}, KeyTypes: ciscoKeys, uaNames: []string{"8845"}},
	{ID: "cisco-8851", Vendor: Cisco, Name: "Cisco 8851 MPP", MaxLines: 10, LineKeys: 5,
		Panel:     Panel{Columns: []int{5}, Pages: 1, ScreenColor: true},
		Expansion: &Expansion{Name: "8800 Key Expansion Module", MaxModules: 2, Keys: 28}, KeyTypes: ciscoKeys, uaNames: []string{"8851"}},
	{ID: "cisco-8861", Vendor: Cisco, Name: "Cisco 8861 MPP", MaxLines: 10, LineKeys: 5,
		Panel:     Panel{Columns: []int{5}, Pages: 1, ScreenColor: true},
		Expansion: &Expansion{Name: "8800 Key Expansion Module", MaxModules: 3, Keys: 28}, KeyTypes: ciscoKeys, uaNames: []string{"8861"}},
	{ID: "cisco-8865", Vendor: Cisco, Name: "Cisco 8865 MPP", MaxLines: 10, LineKeys: 5,
		Panel:     Panel{Columns: []int{5}, Pages: 1, ScreenColor: true},
		Expansion: &Expansion{Name: "8800 Key Expansion Module", MaxModules: 3, Keys: 28}, KeyTypes: ciscoKeys, uaNames: []string{"8865"}},
}

var byID = func() map[string]*Model {
	m := map[string]*Model{}
	for _, x := range catalog {
		m[x.ID] = x
	}
	return m
}()

// All returns the catalog sorted by vendor then id.
func All() []*Model {
	out := append([]*Model(nil), catalog...)
	sort.Slice(out, func(i, j int) bool {
		if out[i].Vendor != out[j].Vendor {
			return out[i].Vendor < out[j].Vendor
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// ByID finds a model.
func ByID(id string) (*Model, bool) { m, ok := byID[id]; return m, ok }

// Supports reports whether the model accepts a key type.
func (m *Model) Supports(keyType string) bool {
	for _, k := range m.KeyTypes {
		if k == keyType {
			return true
		}
	}
	return false
}

// ---- MAC addresses ----

var macStrip = regexp.MustCompile(`[:\-.]`)
var macRe = regexp.MustCompile(`^[0-9a-f]{12}$`)

// NormalizeMAC returns 12 lower-case hex digits, or "" if s is not a MAC.
// The all-zero and broadcast addresses are rejected.
func NormalizeMAC(s string) string {
	m := strings.ToLower(macStrip.ReplaceAllString(strings.TrimSpace(s), ""))
	if !macRe.MatchString(m) || m == "000000000000" || m == "ffffffffffff" {
		return ""
	}
	return m
}

// ---- Request identification ----

// UA is what a provisioning request says about the phone.
type UA struct {
	Vendor   string
	ModelTok string // model token from the User-Agent, lower case
	Model    *Model // nil if the model is not in the catalog
	Firmware string
	MAC      string // only Yealink (newer firmware) and Cisco put it in the UA
}

var (
	// Yealink SIP-T54W 96.86.0.100 80:5e:c0:aa:bb:cc
	yealinkUA = regexp.MustCompile(`(?i)^yealink\s+(?:sip[-_])?([a-z0-9]+)\s+([0-9][0-9.]*)(?:\s+([0-9a-f]{2}(?::[0-9a-f]{2}){5}))?`)
	// FileTransport PolycomVVX-VVX_450-UA/6.4.6.2175 Type/Application
	// FileTransport PolyEdge-Edge_E450-UA/8.1.0.1234 Type/Application
	polyUA = regexp.MustCompile(`(?i)filetransport\s+poly(?:com)?[a-z]*-([a-z]+_[a-z0-9]+)-ua/([0-9][0-9.]*)`)
	// Cisco-CP-8845-3PCC/11.3.7 (00562b043615)
	ciscoUA = regexp.MustCompile(`(?i)^cisco-cp-([0-9]{4})-3pcc/([a-z0-9.\-_]+)\s*\(([0-9a-f]{12})\)`)
)

// ParseUA identifies the vendor from a User-Agent. ok is false for anything
// that is not one of the three supported families.
func ParseUA(ua string) (UA, bool) {
	ua = strings.TrimSpace(ua)
	if m := yealinkUA.FindStringSubmatch(ua); m != nil {
		u := UA{Vendor: Yealink, ModelTok: strings.ToLower(m[1]), Firmware: m[2], MAC: NormalizeMAC(m[3])}
		u.Model = findModel(Yealink, u.ModelTok)
		return u, true
	}
	if m := polyUA.FindStringSubmatch(ua); m != nil {
		u := UA{Vendor: Poly, ModelTok: strings.ToLower(m[1]), Firmware: m[2]}
		u.Model = findModel(Poly, u.ModelTok)
		return u, true
	}
	if m := ciscoUA.FindStringSubmatch(ua); m != nil {
		u := UA{Vendor: Cisco, ModelTok: m[1], Firmware: m[2], MAC: NormalizeMAC(m[3])}
		u.Model = findModel(Cisco, u.ModelTok)
		return u, true
	}
	return UA{}, false
}

func findModel(vendor, tok string) *Model {
	for _, m := range catalog {
		if m.Vendor != vendor {
			continue
		}
		for _, n := range m.uaNames {
			if n == tok {
				return m
			}
		}
	}
	return nil
}

// File kinds a phone asks for.
const (
	FileUnknown       = ""
	FileYealinkCommon = "yealink_common" // y0000000000NN.cfg, no secrets
	FileDevice        = "device"         // the per-MAC config (secrets over HTTPS)
	FilePolyMasterDef = "poly_master_default"
	FilePolyMasterMAC = "poly_master_mac" // <mac>.cfg for Poly: master file, no secrets
	FilePolyDirectory = "poly_directory"  // <mac>-directory.xml (speed dials)
	FileCA            = "ca"              // ca.pem: CA bundle to trust
	FileDeviceCert    = "device_cert"     // certs/<mac>.pem: device certificate and key
	FileFirmware      = "firmware"        // firmware/<name>
)

// Request is a classified phone request.
type Request struct {
	Kind string
	MAC  string // MAC named by the path (or the UA for Cisco profile files)
	Name string // firmware file name
}

var (
	yealinkCommonRe = regexp.MustCompile(`^y0{6}[0-9]{6}\.cfg$`)
	cfgMACRe        = regexp.MustCompile(`^([0-9a-fA-F]{12})\.cfg$`)
	polyParamsRe    = regexp.MustCompile(`^([0-9a-fA-F]{12})-zc\.cfg$`)
	polyDirRe       = regexp.MustCompile(`^([0-9a-fA-F]{12})-directory\.xml$`)
	certRe          = regexp.MustCompile(`^certs/([0-9a-fA-F]{12})\.pem$`)
	firmwareRe      = regexp.MustCompile(`^firmware/([A-Za-z0-9][A-Za-z0-9._\-]{0,127})$`)
	ciscoXMLRe      = regexp.MustCompile(`^(?:[A-Za-z0-9._\-]{1,64})\.xml$`)
	xmlMACRe        = regexp.MustCompile(`^([0-9a-fA-F]{12})\.xml$`)
)

// Classify maps a path (relative to the token) and UA to a request kind.
func Classify(path string, ua UA) Request {
	switch {
	case path == "ca.pem":
		return Request{Kind: FileCA}
	case firmwareRe.MatchString(path):
		return Request{Kind: FileFirmware, Name: firmwareRe.FindStringSubmatch(path)[1]}
	case certRe.MatchString(path):
		return Request{Kind: FileDeviceCert, MAC: NormalizeMAC(certRe.FindStringSubmatch(path)[1])}
	}
	switch ua.Vendor {
	case Yealink:
		if yealinkCommonRe.MatchString(path) {
			return Request{Kind: FileYealinkCommon}
		}
		if m := cfgMACRe.FindStringSubmatch(path); m != nil {
			return Request{Kind: FileDevice, MAC: NormalizeMAC(m[1])}
		}
	case Poly:
		if path == "000000000000.cfg" {
			return Request{Kind: FilePolyMasterDef}
		}
		if m := cfgMACRe.FindStringSubmatch(path); m != nil {
			return Request{Kind: FilePolyMasterMAC, MAC: NormalizeMAC(m[1])}
		}
		if m := polyParamsRe.FindStringSubmatch(path); m != nil {
			return Request{Kind: FileDevice, MAC: NormalizeMAC(m[1])}
		}
		if m := polyDirRe.FindStringSubmatch(path); m != nil {
			return Request{Kind: FilePolyDirectory, MAC: NormalizeMAC(m[1])}
		}
	case Cisco:
		// Cisco asks for $PSN.xml on first boot and $MA.xml after our profile
		// rule; either way the MAC comes from the User-Agent.
		if ciscoXMLRe.MatchString(path) && ua.MAC != "" {
			req := Request{Kind: FileDevice, MAC: ua.MAC}
			if m := xmlMACRe.FindStringSubmatch(path); m != nil && NormalizeMAC(m[1]) != ua.MAC {
				req.MAC = "" // path names another phone: refuse
			}
			return req
		}
	}
	return Request{Kind: FileUnknown}
}

// ---- Device keys and lines ----

// Line is one SIP account on a phone, referring to an existing extension.
type Line struct {
	Extension string `json:"extension"`
	Label     string `json:"label,omitempty"`
}

// Key is one programmable key. Module 0 is the phone, 1..n are expansion modules.
type Key struct {
	Module int    `json:"module,omitempty"`
	Index  int    `json:"index"` // 1-based position on the phone or module (all pages)
	Type   string `json:"type"`
	Value  string `json:"value,omitempty"`
	Label  string `json:"label,omitempty"`
	Line   int    `json:"line,omitempty"` // which line the key uses; default 1
}

// FieldError is one validation failure, rendered into problem+json errors[].
type FieldError struct {
	Field   string `json:"field"`
	Message string `json:"message"`
}

var (
	extRe  = regexp.MustCompile(`^[0-9]{2,15}$`)
	dialRe = regexp.MustCompile(`^[0-9*#+]{1,32}$`)
)

// CleanLabel reports whether a label is safe to put in any vendor config.
func CleanLabel(s string) bool {
	if len([]rune(s)) > 32 {
		return false
	}
	for _, r := range s {
		if unicode.IsControl(r) || strings.ContainsRune(`<>&"=;\`+"`", r) {
			return false
		}
	}
	return true
}

// ValidateDevice checks lines and keys against the model. It returns all
// problems, with field paths such as keys[3].value.
func ValidateDevice(m *Model, lines []Line, keys []Key) []FieldError {
	var errs []FieldError
	add := func(f, format string, a ...any) { errs = append(errs, FieldError{f, fmt.Sprintf(format, a...)}) }
	if len(lines) == 0 {
		add("lines", "a phone needs at least one line")
	}
	if len(lines) > m.MaxLines {
		add("lines", "%s supports at most %d lines", m.Name, m.MaxLines)
	}
	seenExt := map[string]bool{}
	for i, l := range lines {
		f := fmt.Sprintf("lines[%d]", i)
		if !extRe.MatchString(l.Extension) {
			add(f+".extension", "must be an extension number")
		} else if seenExt[l.Extension] {
			add(f+".extension", "extension %s is already on this phone", l.Extension)
		}
		seenExt[l.Extension] = true
		if !CleanLabel(l.Label) {
			add(f+".label", "at most 32 characters, no control characters or <>&\"=;\\`")
		}
	}
	seenPos := map[[2]int]int{}
	for i, k := range keys {
		f := fmt.Sprintf("keys[%d]", i)
		max := m.LineKeys
		if k.Module < 0 {
			add(f+".module", "must be 0 (phone) or an expansion module number")
			continue
		}
		if k.Module > 0 {
			if m.Expansion == nil {
				add(f+".module", "%s takes no expansion module", m.Name)
				continue
			}
			if k.Module > m.Expansion.MaxModules {
				add(f+".module", "%s takes at most %d expansion modules", m.Name, m.Expansion.MaxModules)
				continue
			}
			max = m.Expansion.Keys
		}
		if k.Index < 1 || k.Index > max {
			add(f+".index", "must be between 1 and %d", max)
		}
		pos := [2]int{k.Module, k.Index}
		if j, dup := seenPos[pos]; dup {
			add(f+".index", "same key as keys[%d]", j)
		}
		seenPos[pos] = i
		if !m.Supports(k.Type) {
			add(f+".type", "%s keys are not supported on %s (supported: %s)", k.Type, m.Name, strings.Join(m.KeyTypes, ", "))
			continue
		}
		if !CleanLabel(k.Label) {
			add(f+".label", "at most 32 characters, no control characters or <>&\"=;\\`")
		}
		if k.Line < 0 || k.Line > len(lines) {
			add(f+".line", "must refer to one of this phone's %d lines", len(lines))
		}
		switch k.Type {
		case KeyNone, KeyDND:
			if k.Value != "" {
				add(f+".value", "must be empty for %s keys", k.Type)
			}
		case KeyLine:
			n := 0
			fmt.Sscanf(k.Value, "%d", &n)
			if n < 1 || n > len(lines) || fmt.Sprint(n) != k.Value {
				add(f+".value", "must be a line number between 1 and %d", len(lines))
			}
		case KeyParkSlot:
			if !extRe.MatchString(k.Value) && !(len(k.Value) == 1 && k.Value[0] >= '0' && k.Value[0] <= '9') {
				add(f+".value", "must be a one-digit slot or a park orbit")
			}
		case KeyBLF, KeyPickup, KeyIntercom:
			if !extRe.MatchString(k.Value) {
				add(f+".value", "must be an extension or park slot number")
			}
		case KeySpeedDial, KeyPark, KeyVoicemail, KeyFeatureCode:
			if !dialRe.MatchString(k.Value) {
				add(f+".value", "must be digits, *, # or + (at most 32)")
			}
		case KeyXMLApp:
			u, err := url.Parse(k.Value)
			if err != nil || u.Scheme != "https" || u.Host == "" || strings.ContainsAny(k.Value, "\"<>\n\r ") {
				add(f+".value", "must be an https URL")
			}
		}
	}
	return errs
}
