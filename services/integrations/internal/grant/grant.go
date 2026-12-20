// Package grant checks action grants from the AI gateway (ADR 0023). A grant
// says the gateway's policy allowed one exact tool call; integrations runs a
// write action only with a valid grant for that tool, tenant and arguments,
// and only once.
package grant

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

const (
	Issuer   = "zenconnect/ai-gateway"
	Type     = "zc-action-grant+jwt"
	Audience = "integrations"
	// MaxTTL is the longest grant lifetime accepted (the gateway issues 60 s).
	MaxTTL = 120 * time.Second
)

var (
	// ErrInvalid: the grant does not authorise this call. Nothing runs.
	ErrInvalid = errors.New("invalid action grant")
	// ErrUsed: the grant was already used.
	ErrUsed = errors.New("action grant already used")
)

// Approval is a person who agreed to the call.
type Approval struct {
	Role string `json:"role"`
	By   string `json:"by"`
}

// Claims are the grant's payload.
type Claims struct {
	Issuer          string     `json:"iss"`
	Audience        string     `json:"aud"`
	Subject         string     `json:"sub"`
	TenantID        string     `json:"tid"`
	ID              string     `json:"jti"`
	IssuedAt        int64      `json:"iat"`
	Expiry          int64      `json:"exp"`
	Tool            string     `json:"tool"`
	ArgsSHA256      string     `json:"args_sha256"`
	ConversationID  string     `json:"conversation_id,omitempty"`
	ToolCallID      string     `json:"tool_call_id,omitempty"`
	Effect          string     `json:"effect"`
	CallerConfirmed bool       `json:"caller_confirmed"`
	Approvals       []Approval `json:"approvals"`
	Source          string     `json:"source,omitempty"`
	// OnBehalfOf is the user who started a copilot action (P2-11), for the audit trail.
	OnBehalfOf string `json:"on_behalf_of,omitempty"`
}

// Canonical must produce the same bytes as the AI gateway's grant.Canonical:
// parse with numbers as float64, re-encode with sorted keys and no HTML
// escaping.
func Canonical(raw []byte) ([]byte, error) {
	var v any
	if len(bytes.TrimSpace(raw)) == 0 {
		v = map[string]any{}
	} else if err := json.Unmarshal(raw, &v); err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

// ArgsHash is the hex SHA-256 of Canonical(raw).
func ArgsHash(raw []byte) (string, error) {
	c, err := Canonical(raw)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(c)
	return hex.EncodeToString(sum[:]), nil
}

// Verifier checks grants and remembers used grant ids until they expire.
// One integrations instance per appliance, so memory is enough; the HA task
// moves used ids to Postgres.
type Verifier struct {
	// Keys are the AI gateway's grant keys by kid (secrets/action-grant-jwks.json).
	Keys map[string]ed25519.PublicKey
	Now  func() time.Time

	mu   sync.Mutex
	used map[string]time.Time // jti -> expiry
}

func fail(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalid, fmt.Sprintf(format, a...))
}

// Consume checks token for one call of tool in tenant tid with args, and
// marks it used. It returns the claims for the audit row.
func (v *Verifier) Consume(token, tid, tool string, args []byte) (*Claims, error) {
	if v == nil || len(v.Keys) == 0 {
		return nil, fail("no grant keys configured")
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, fail("malformed")
	}
	hb, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, fail("header")
	}
	var hdr struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
		Typ string `json:"typ"`
	}
	if json.Unmarshal(hb, &hdr) != nil || hdr.Alg != "EdDSA" || hdr.Typ != Type {
		return nil, fail("not an action grant")
	}
	key := v.Keys[hdr.Kid]
	if key == nil {
		return nil, fail("unknown key id")
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || !ed25519.Verify(key, []byte(parts[0]+"."+parts[1]), sig) {
		return nil, fail("bad signature")
	}
	pb, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, fail("payload")
	}
	var c Claims
	if err := json.Unmarshal(pb, &c); err != nil {
		return nil, fail("payload")
	}
	now := time.Now()
	if v.Now != nil {
		now = v.Now()
	}
	const leeway = 5 * time.Second
	want, err := ArgsHash(args)
	if err != nil {
		return nil, fail("arguments are not JSON")
	}
	switch {
	case c.Issuer != Issuer || c.Audience != Audience:
		return nil, fail("issuer or audience")
	case c.ID == "":
		return nil, fail("no grant id")
	case c.Expiry == 0 || now.After(time.Unix(c.Expiry, 0).Add(leeway)):
		return nil, fail("expired")
	case c.IssuedAt == 0 || time.Unix(c.IssuedAt, 0).After(now.Add(leeway)):
		return nil, fail("issued in the future")
	case time.Unix(c.Expiry, 0).Sub(time.Unix(c.IssuedAt, 0)) > MaxTTL:
		return nil, fail("lifetime longer than %s", MaxTTL)
	case c.TenantID != tid:
		return nil, fail("for another tenant")
	case c.Tool != tool:
		return nil, fail("for another action")
	case c.ArgsSHA256 != want:
		return nil, fail("for other arguments")
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.used == nil {
		v.used = map[string]time.Time{}
	}
	for id, exp := range v.used {
		if now.After(exp.Add(leeway)) {
			delete(v.used, id)
		}
	}
	if _, seen := v.used[c.ID]; seen {
		return &c, ErrUsed
	}
	v.used[c.ID] = time.Unix(c.Expiry, 0)
	return &c, nil
}
