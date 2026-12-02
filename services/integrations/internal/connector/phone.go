package connector

import (
	"errors"
	"strings"
)

// Phone is a number in the forms CRMs commonly store. There is no full
// libphonenumber here: the country code is split with the ITU prefix rule
// (codes are prefix-free), which is enough to build search variants.
type Phone struct {
	// E164 is "+966501234567".
	E164 string `json:"e164"`
	// CountryCode is "966".
	CountryCode string `json:"country_code"`
	// National is the significant national number, "501234567".
	National string `json:"national"`
}

// Digits returns the E.164 number without "+".
func (p Phone) Digits() string { return strings.TrimPrefix(p.E164, "+") }

// Variants returns distinct search strings: E.164, digits, national with a
// trunk "0", and the bare national number.
func (p Phone) Variants() []string {
	vs := []string{p.E164, p.Digits()}
	if p.National != "" {
		vs = append(vs, "0"+p.National, p.National)
	}
	seen := map[string]bool{}
	out := vs[:0]
	for _, v := range vs {
		if v != "" && !seen[v] {
			seen[v] = true
			out = append(out, v)
		}
	}
	return out
}

// ErrBadPhone is returned for input that cannot be a phone number.
var ErrBadPhone = errors.New("not a phone number")

// ParsePhone normalises raw input to E.164. Numbers without an international
// prefix use defaultCC ("966"); a leading trunk "0" is dropped. Short numbers
// (internal extensions) are rejected: they never match CRM records.
func ParsePhone(raw, defaultCC string) (Phone, error) {
	s := strings.TrimSpace(raw)
	if i := strings.IndexAny(s, ";@"); i >= 0 { // sip:+1555...@host;user=phone
		s = s[:i]
	}
	s = strings.TrimPrefix(strings.TrimPrefix(s, "sip:"), "tel:")
	intl := strings.HasPrefix(s, "+")
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= '0' && r <= '9':
			b.WriteRune(r)
		case r == '+' || r == ' ' || r == '-' || r == '.' || r == '(' || r == ')':
		default:
			return Phone{}, ErrBadPhone
		}
	}
	d := b.String()
	switch {
	case intl:
	case strings.HasPrefix(d, "00"):
		d = d[2:]
	case strings.HasPrefix(d, "0") && defaultCC != "":
		d = defaultCC + d[1:]
	case defaultCC != "" && len(d) <= 10:
		// A national number without trunk prefix (e.g. US 10-digit).
		d = defaultCC + d
	}
	if len(d) < 8 || len(d) > 15 || d[0] == '0' {
		return Phone{}, ErrBadPhone
	}
	cc := countryCode(d)
	return Phone{E164: "+" + d, CountryCode: cc, National: d[len(cc):]}, nil
}

// countryCode splits the ITU-T E.164 country code off a digit string.
// Single-digit zones 1 and 7; the listed two-digit codes; everything else is
// three digits.
func countryCode(d string) string {
	if d[0] == '1' || d[0] == '7' {
		return d[:1]
	}
	if len(d) >= 2 && twoDigitCC[d[:2]] {
		return d[:2]
	}
	if len(d) >= 3 {
		return d[:3]
	}
	return d
}

var twoDigitCC = func() map[string]bool {
	m := map[string]bool{}
	for _, c := range strings.Fields(`20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49
		51 52 53 54 55 56 57 58 60 61 62 63 64 65 66 81 82 84 86 90 91 92 93 94 95 98`) {
		m[c] = true
	}
	return m
}()
