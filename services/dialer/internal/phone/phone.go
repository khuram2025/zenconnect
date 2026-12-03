// Package phone normalises dialled numbers to E.164 and finds the country and
// candidate time zones of a number, so calling-hour rules can be checked in
// the callee's local time.
package phone

import (
	"errors"
	"sort"
	"strings"
)

// Country is what the dialer knows about a calling code.
type Country struct {
	ISO   string   // ISO 3166-1 alpha-2, e.g. "AE"
	Code  string   // calling code without '+', e.g. "971"
	Zones []string // IANA zones in the country; more than one means "unknown zone"
}

// ErrInvalid is returned for numbers that cannot be made into E.164.
var ErrInvalid = errors.New("invalid phone number")

// Normalize turns user input into E.164 ("+9715...") using defaultISO for
// national numbers ("050 123 4567" with defaultISO "AE"). It accepts '+',
// '00' and national trunk prefix '0' forms and strips spaces, dashes, dots
// and brackets.
func Normalize(raw, defaultISO string) (string, error) {
	s := strings.Map(func(r rune) rune {
		switch {
		case r >= '0' && r <= '9', r == '+':
			return r
		case r == ' ', r == '-', r == '.', r == '(', r == ')', r == '/', r == ' ':
			return -1
		}
		return 'x'
	}, strings.TrimSpace(raw))
	if s == "" || strings.ContainsRune(s, 'x') || strings.LastIndex(s, "+") > 0 {
		return "", ErrInvalid
	}
	switch {
	case strings.HasPrefix(s, "+"):
		s = s[1:]
	case strings.HasPrefix(s, "00"):
		s = s[2:]
	default:
		c, ok := byISO[strings.ToUpper(defaultISO)]
		if !ok {
			return "", ErrInvalid
		}
		if c.Code == "1" {
			if len(s) == 11 && s[0] == '1' {
				s = s[1:]
			}
		} else {
			s = strings.TrimPrefix(s, "0")
		}
		s = c.Code + s
	}
	if len(s) < 8 || len(s) > 15 || s[0] == '0' {
		return "", ErrInvalid
	}
	if _, ok := Lookup("+" + s); !ok {
		return "", ErrInvalid
	}
	return "+" + s, nil
}

// Lookup finds the country of an E.164 number by longest calling-code prefix.
// For +1 (NANP) it separates Canada and some Caribbean area codes from the US.
func Lookup(e164 string) (Country, bool) {
	d := strings.TrimPrefix(e164, "+")
	if isLab(d) {
		return byISO[LabISO], true
	}
	if strings.HasPrefix(d, "1") && len(d) >= 4 {
		if iso, ok := nanpArea[d[1:4]]; ok {
			return byISO[iso], true
		}
		return byISO["US"], true
	}
	for l := 3; l >= 1; l-- {
		if len(d) >= l {
			if c, ok := byCode[d[:l]]; ok {
				return c, true
			}
		}
	}
	return Country{}, false
}

// ByISO returns a country by ISO code.
func ByISO(iso string) (Country, bool) {
	c, ok := byISO[strings.ToUpper(iso)]
	return c, ok
}

// Countries lists the known countries, sorted by ISO code.
func Countries() []Country {
	out := make([]Country, 0, len(byISO))
	for _, c := range byISO {
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ISO < out[j].ISO })
	return out
}

var byISO = map[string]Country{}
var byCode = map[string]Country{}

func init() {
	for _, c := range countries {
		byISO[c.ISO] = c
		if c.Code != "1" {
			byCode[c.Code] = c
		}
	}
}

// countries is deliberately limited to the markets the plan names first
// (Gulf, South Asia, Europe, North America) plus large markets. A number from
// a country that is not listed is rejected at import rather than called with
// unknown calling-hour rules.
var countries = []Country{
	{"US", "1", []string{"America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles", "America/Anchorage", "Pacific/Honolulu"}},
	{"CA", "1", []string{"America/St_Johns", "America/Halifax", "America/Toronto", "America/Winnipeg", "America/Regina", "America/Edmonton", "America/Vancouver"}},
	{"PR", "1", []string{"America/Puerto_Rico"}},
	{"JM", "1", []string{"America/Jamaica"}},
	{"TT", "1", []string{"America/Port_of_Spain"}},
	{"BS", "1", []string{"America/Nassau"}},
	{"BB", "1", []string{"America/Barbados"}},
	{"DO", "1", []string{"America/Santo_Domingo"}},
	{"AE", "971", []string{"Asia/Dubai"}},
	{"SA", "966", []string{"Asia/Riyadh"}},
	{"QA", "974", []string{"Asia/Qatar"}},
	{"KW", "965", []string{"Asia/Kuwait"}},
	{"BH", "973", []string{"Asia/Bahrain"}},
	{"OM", "968", []string{"Asia/Muscat"}},
	{"JO", "962", []string{"Asia/Amman"}},
	{"LB", "961", []string{"Asia/Beirut"}},
	{"IQ", "964", []string{"Asia/Baghdad"}},
	{"EG", "20", []string{"Africa/Cairo"}},
	{"MA", "212", []string{"Africa/Casablanca"}},
	{"TR", "90", []string{"Europe/Istanbul"}},
	{"PK", "92", []string{"Asia/Karachi"}},
	{"IN", "91", []string{"Asia/Kolkata"}},
	{"BD", "880", []string{"Asia/Dhaka"}},
	{"LK", "94", []string{"Asia/Colombo"}},
	{"NP", "977", []string{"Asia/Kathmandu"}},
	{"PH", "63", []string{"Asia/Manila"}},
	{"SG", "65", []string{"Asia/Singapore"}},
	{"MY", "60", []string{"Asia/Kuala_Lumpur"}},
	{"ID", "62", []string{"Asia/Jakarta", "Asia/Makassar", "Asia/Jayapura"}},
	{"CN", "86", []string{"Asia/Shanghai"}},
	{"JP", "81", []string{"Asia/Tokyo"}},
	{"KR", "82", []string{"Asia/Seoul"}},
	{"AU", "61", []string{"Australia/Perth", "Australia/Darwin", "Australia/Adelaide", "Australia/Brisbane", "Australia/Sydney"}},
	{"NZ", "64", []string{"Pacific/Auckland"}},
	{"GB", "44", []string{"Europe/London"}},
	{"IE", "353", []string{"Europe/Dublin"}},
	{"FR", "33", []string{"Europe/Paris"}},
	{"DE", "49", []string{"Europe/Berlin"}},
	{"NL", "31", []string{"Europe/Amsterdam"}},
	{"BE", "32", []string{"Europe/Brussels"}},
	{"ES", "34", []string{"Europe/Madrid"}},
	{"IT", "39", []string{"Europe/Rome"}},
	{"PT", "351", []string{"Europe/Lisbon"}},
	{"CH", "41", []string{"Europe/Zurich"}},
	{"AT", "43", []string{"Europe/Vienna"}},
	{"SE", "46", []string{"Europe/Stockholm"}},
	{"NO", "47", []string{"Europe/Oslo"}},
	{"DK", "45", []string{"Europe/Copenhagen"}},
	{"FI", "358", []string{"Europe/Helsinki"}},
	{"PL", "48", []string{"Europe/Warsaw"}},
	{"GR", "30", []string{"Europe/Athens"}},
	{"ZA", "27", []string{"Africa/Johannesburg"}},
	{"NG", "234", []string{"Africa/Lagos"}},
	{"KE", "254", []string{"Africa/Nairobi"}},
	{"MX", "52", []string{"America/Mexico_City", "America/Cancun", "America/Chihuahua", "America/Tijuana"}},
	{"BR", "55", []string{"America/Sao_Paulo", "America/Manaus", "America/Rio_Branco"}},
	{"AR", "54", []string{"America/Argentina/Buenos_Aires"}},
	{"CL", "56", []string{"America/Santiago"}},
	{"CO", "57", []string{"America/Bogota"}},
}

// nanpArea maps NANP area codes outside the US. Everything else under +1 is
// treated as the US, whose zones span six hours, so without a record time zone
// the calling window is the overlap of all US zones.
var nanpArea = map[string]string{
	// Canada
	"204": "CA", "226": "CA", "236": "CA", "249": "CA", "250": "CA", "263": "CA", "289": "CA", "306": "CA",
	"343": "CA", "354": "CA", "365": "CA", "367": "CA", "368": "CA", "382": "CA", "403": "CA", "416": "CA",
	"418": "CA", "428": "CA", "431": "CA", "437": "CA", "438": "CA", "450": "CA", "468": "CA", "474": "CA",
	"506": "CA", "514": "CA", "519": "CA", "548": "CA", "579": "CA", "581": "CA", "584": "CA", "587": "CA",
	"604": "CA", "613": "CA", "639": "CA", "647": "CA", "672": "CA", "683": "CA", "705": "CA", "709": "CA",
	"742": "CA", "753": "CA", "778": "CA", "780": "CA", "782": "CA", "807": "CA", "819": "CA", "825": "CA",
	"867": "CA", "873": "CA", "879": "CA", "902": "CA", "905": "CA",
	// Caribbean members of NANP that have their own rules
	"787": "PR", "939": "PR", "876": "JM", "658": "JM", "868": "TT", "242": "BS", "246": "BB",
	"809": "DO", "829": "DO", "849": "DO",
}
