package phone

import (
	"fmt"
	"strings"
)

// LabISO is the pseudo-country of lab test numbers. "ZZ" is a user-assigned
// ISO 3166 code, so it never names a real country.
const LabISO = "ZZ"

// labDigits is the enabled lab prefix without '+', or "" when lab numbers are
// off (the default). It is set once at start, before any goroutine reads it.
var labDigits string

// EnableLab makes numbers that start with prefix (for example "+99900") valid
// and maps them to the pseudo-country LabISO in UTC, for the telephony lab
// loopback trunk. The prefix must start with +999, a calling code that ITU
// has not assigned to any country, so a real number can never match it.
// Call it only when DIALER_LAB_PREFIX is set, never on a real install.
func EnableLab(prefix string) error {
	d := strings.TrimPrefix(strings.TrimSpace(prefix), "+")
	if len(d) < 3 || len(d) > 8 || !strings.HasPrefix(d, "999") || strings.Trim(d, "0123456789") != "" {
		return fmt.Errorf("lab prefix %q: want +999 followed by up to 5 digits", prefix)
	}
	labDigits = d
	byISO[LabISO] = Country{ISO: LabISO, Code: d, Zones: []string{"UTC"}}
	return nil
}

// LabEnabled reports whether lab numbers are on.
func LabEnabled() bool { return labDigits != "" }

// DisableLab turns lab numbers off again (tests).
func DisableLab() {
	labDigits = ""
	delete(byISO, LabISO)
}

// IsLab reports whether an E.164 number is a lab number (always false when lab numbers are off).
func IsLab(e164 string) bool { return isLab(strings.TrimPrefix(e164, "+")) }

func isLab(digits string) bool {
	return labDigits != "" && strings.HasPrefix(digits, labDigits)
}
