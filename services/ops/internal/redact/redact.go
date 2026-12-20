// Package redact removes secrets and customer content from log lines and support bundles.
//
// It is deliberately greedy: a support bundle loses some detail rather than carry a password, a token, a
// key, an e-mail address, a phone number or the words a caller said. Every replacement is a fixed marker
// so the shape of the line stays readable ("password=[redacted]", "[phone]").
package redact

import (
	"regexp"
	"strings"
)

type rule struct {
	re   *regexp.Regexp
	repl string
}

// secretRules: credentials and keys. Applied to every log line as it is stored.
var secretRules = []rule{
	// PEM blocks (private keys, certificates) anywhere in the text.
	{regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]+-----.*?-----END [A-Z0-9 ]+-----`), "[pem]"},
	// Authorization headers and bearer tokens.
	{regexp.MustCompile(`(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}`), "$1 [redacted]"},
	// JWTs (three base64url parts).
	{regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}`), "[jwt]"},
	// URLs with credentials: scheme://user:pass@host
	{regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://)[^/\s:@]+:[^/\s@]+@`), "$1[redacted]@"},
	// key=value / "key": "value" pairs whose key names a secret.
	{regexp.MustCompile(`(?i)("?[a-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|apikey|private[_-]?key|passphrase|credential|signature|cookie|session|pin)[a-z0-9_.-]*"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)`), "$1[redacted]"},
	// Well-known key formats.
	{regexp.MustCompile(`\b(sk|pk|rk)[-_](live|test|proj|ant)?[-_]?[A-Za-z0-9]{16,}`), "[key]"},
	{regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`), "[key]"},
	{regexp.MustCompile(`\bwhsec_[A-Za-z0-9+/=]{10,}`), "[key]"},
	{regexp.MustCompile(`\bAGE-SECRET-KEY-1[0-9A-Z]+`), "[key]"},
	// Long opaque strings (base64 secrets that slipped past the rules above).
	{regexp.MustCompile(`\b[A-Za-z0-9+/]{40,}={0,2}`), "[blob]"},
}

// contentRules: personal data and customer content. Applied on top for anything that leaves the
// appliance (the support bundle).
var contentRules = []rule{
	// E-mail addresses.
	{regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`), "[email]"},
	// SIP URIs carry numbers or names.
	{regexp.MustCompile(`(?i)\bsips?:[^\s;>"']+`), "sip:[address]"},
	// Phone numbers: + or 00 followed by 7-15 digits (spaces, dashes, dots and brackets allowed), and
	// bare runs of 8 or more digits.
	{regexp.MustCompile(`(?:\+|\b00)[0-9][0-9 ().-]{6,18}[0-9]`), "[phone]"},
	{regexp.MustCompile(`\b[0-9]{8,}\b`), "[number]"},
}

// What callers say and what customers write: JSON fields that carry conversation content.
var contentKeys = regexp.MustCompile(`(?i)("(?:text|transcript|utterance|message|body|content|summary|subject|caller_name|customer_name|display_name|name|first_name|last_name|address|notes?)"\s*:\s*)"(?:[^"\\]|\\.)*"`)

// Secrets removes credentials and keys from one line (what the central log store keeps).
func Secrets(s string) string {
	for _, r := range secretRules {
		s = r.re.ReplaceAllString(s, r.repl)
	}
	return s
}

// Line removes credentials, keys, personal data and conversation content from one line (what may leave
// the appliance).
func Line(s string) string {
	s = contentKeys.ReplaceAllString(s, `$1"[content]"`)
	s = Secrets(s)
	for _, r := range contentRules {
		s = r.re.ReplaceAllString(s, r.repl)
	}
	return s
}

// Text applies Line to multi-line text (PEM blocks first, across lines).
func Text(s string) string {
	s = secretRules[0].re.ReplaceAllString(s, secretRules[0].repl)
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		lines[i] = Line(l)
	}
	return strings.Join(lines, "\n")
}
