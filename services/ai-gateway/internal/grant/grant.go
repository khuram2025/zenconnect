// Package grant issues action grants (ADR 0023): short-lived, single-use
// signed statements that the policy engine allowed one exact tool call. The
// service that runs the action (integrations) checks the grant, so the
// gateway's decision binds where the action happens, not only in the runtime.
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
	"os"
	"strings"
	"time"
)

const (
	// Issuer and Type keep grants apart from bearer tokens: integrations'
	// bearer verifier wants iss "zenconnect", and its grant verifier wants
	// these, so neither can stand in for the other.
	Issuer   = "zenconnect/ai-gateway"
	Type     = "zc-action-grant+jwt"
	Audience = "integrations"
	// DefaultTTL is how long a grant can be used after it is issued.
	DefaultTTL = 60 * time.Second
)

// Approval mirrors policy.Approval (kept separate so this package has no
// dependency on the engine).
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

// Signer issues grants with the gateway's own key.
type Signer struct {
	Key ed25519.PrivateKey
	Kid string
	TTL time.Duration
	Now func() time.Time
}

// LoadSigner reads a hex Ed25519 seed (32 bytes, the format service-keys.sh
// writes) from path.
func LoadSigner(path, kid string) (*Signer, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	s, err := SignerFromHex(string(b), kid)
	if err != nil {
		return nil, fmt.Errorf("grant key %s: %w", path, err)
	}
	return s, nil
}

// SignerFromHex builds a signer from a hex Ed25519 seed (AI_GATEWAY_GRANT_KEY
// in secrets/ai-gateway.env).
func SignerFromHex(seedHex, kid string) (*Signer, error) {
	seed, err := hex.DecodeString(strings.TrimSpace(seedHex))
	if err != nil || len(seed) != ed25519.SeedSize {
		return nil, errors.New("want a 64-character hex Ed25519 seed")
	}
	if kid == "" {
		kid = "ai-gateway"
	}
	return &Signer{Key: ed25519.NewKeyFromSeed(seed), Kid: kid}, nil
}

// Canonical returns the canonical JSON of a JSON value: parsed with numbers
// as float64, re-encoded by encoding/json (object keys sorted, no white
// space) without HTML escaping. integrations computes the same bytes from
// what it receives, whatever spacing, key order or escapes the runtime used.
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

// Issue signs a grant for one call. c.ArgsSHA256 is computed from args;
// timing fields, issuer, audience and subject are filled in.
func (s *Signer) Issue(c Claims, args []byte) (string, Claims, error) {
	if s == nil || len(s.Key) == 0 {
		return "", c, errors.New("no grant key")
	}
	h, err := ArgsHash(args)
	if err != nil {
		return "", c, fmt.Errorf("arguments: %w", err)
	}
	now := time.Now()
	if s.Now != nil {
		now = s.Now()
	}
	ttl := s.TTL
	if ttl <= 0 {
		ttl = DefaultTTL
	}
	c.Issuer, c.Audience, c.Subject = Issuer, Audience, "service:ai-gateway"
	c.IssuedAt, c.Expiry = now.Unix(), now.Add(ttl).Unix()
	c.ArgsSHA256 = h
	if c.Approvals == nil {
		c.Approvals = []Approval{}
	}
	hdr, _ := json.Marshal(map[string]string{"alg": "EdDSA", "typ": Type, "kid": s.Kid})
	payload, err := json.Marshal(c)
	if err != nil {
		return "", c, err
	}
	signing := base64.RawURLEncoding.EncodeToString(hdr) + "." + base64.RawURLEncoding.EncodeToString(payload)
	sig := ed25519.Sign(s.Key, []byte(signing))
	return signing + "." + base64.RawURLEncoding.EncodeToString(sig), c, nil
}

// PublicJWKS renders the signer's public key as a JWKS document.
func (s *Signer) PublicJWKS() []byte {
	pub := s.Key.Public().(ed25519.PublicKey)
	b, _ := json.Marshal(map[string]any{"keys": []map[string]string{{
		"kty": "OKP", "crv": "Ed25519", "kid": s.Kid, "use": "sig", "alg": "EdDSA",
		"x": base64.RawURLEncoding.EncodeToString(pub),
	}}})
	return b
}
