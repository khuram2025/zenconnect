// Package auth verifies the EdDSA (Ed25519) service JWTs minted by web-admin
// (ADR 0003 section 5).
package auth

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Claims are the token claims the gateway uses.
type Claims struct {
	Issuer   string    `json:"iss"`
	Subject  string    `json:"sub"`
	Audience audience  `json:"aud"`
	TenantID string    `json:"tid,omitempty"`
	Roles    []string  `json:"roles,omitempty"`
	Expiry   int64     `json:"exp"`
	IssuedAt int64     `json:"iat"`
	JTI      string    `json:"jti,omitempty"`
	parsedAt time.Time `json:"-"`
}

type audience []string

func (a *audience) UnmarshalJSON(b []byte) error {
	var s string
	if json.Unmarshal(b, &s) == nil {
		*a = []string{s}
		return nil
	}
	var arr []string
	if err := json.Unmarshal(b, &arr); err != nil {
		return err
	}
	*a = arr
	return nil
}

// HasRole reports whether the token carries role.
func (c *Claims) HasRole(role string) bool {
	for _, r := range c.Roles {
		if r == role {
			return true
		}
	}
	return false
}

// IsService reports whether the caller is another ZenConnect service.
func (c *Claims) IsService() bool { return strings.HasPrefix(c.Subject, "service:") }

// KeySource returns the current Ed25519 public keys by kid.
type KeySource interface {
	Keys(ctx context.Context) (map[string]ed25519.PublicKey, error)
}

// Verifier checks tokens.
type Verifier struct {
	Keys     KeySource
	Issuer   string // "zenconnect"
	Audience string // "ai-gateway"
	MaxTTL   time.Duration
	Leeway   time.Duration
	Now      func() time.Time
}

var (
	ErrMissing = errors.New("missing bearer token")
	ErrInvalid = errors.New("invalid token")
)

// Verify parses and validates a compact JWS.
func (v *Verifier) Verify(ctx context.Context, token string) (*Claims, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, fmt.Errorf("%w: malformed", ErrInvalid)
	}
	hb, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, fmt.Errorf("%w: header", ErrInvalid)
	}
	var hdr struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
		Typ string `json:"typ"`
	}
	if err := json.Unmarshal(hb, &hdr); err != nil {
		return nil, fmt.Errorf("%w: header", ErrInvalid)
	}
	if hdr.Alg != "EdDSA" {
		return nil, fmt.Errorf("%w: alg %q not allowed", ErrInvalid, hdr.Alg)
	}
	keys, err := v.Keys.Keys(ctx)
	if err != nil {
		return nil, fmt.Errorf("%w: keys unavailable: %v", ErrInvalid, err)
	}
	var key ed25519.PublicKey
	kid := hdr.Kid
	if kid != "" {
		key = keys[kid]
	} else if len(keys) == 1 {
		for id, k := range keys {
			kid, key = id, k
		}
	}
	if key == nil {
		return nil, fmt.Errorf("%w: unknown key id", ErrInvalid)
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || !ed25519.Verify(key, []byte(parts[0]+"."+parts[1]), sig) {
		return nil, fmt.Errorf("%w: bad signature", ErrInvalid)
	}
	pb, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, fmt.Errorf("%w: payload", ErrInvalid)
	}
	var c Claims
	if err := json.Unmarshal(pb, &c); err != nil {
		return nil, fmt.Errorf("%w: payload", ErrInvalid)
	}
	now := time.Now()
	if v.Now != nil {
		now = v.Now()
	}
	leeway := v.Leeway
	if leeway == 0 {
		leeway = 30 * time.Second
	}
	maxTTL := v.MaxTTL
	if maxTTL == 0 {
		maxTTL = 5 * time.Minute
	}
	switch {
	case c.Issuer != v.Issuer:
		return nil, fmt.Errorf("%w: issuer", ErrInvalid)
	case !contains(c.Audience, v.Audience):
		return nil, fmt.Errorf("%w: audience", ErrInvalid)
	case c.Expiry == 0 || now.After(time.Unix(c.Expiry, 0).Add(leeway)):
		return nil, fmt.Errorf("%w: expired", ErrInvalid)
	case c.IssuedAt == 0 || time.Unix(c.IssuedAt, 0).After(now.Add(leeway)):
		return nil, fmt.Errorf("%w: issued in the future", ErrInvalid)
	case time.Unix(c.Expiry, 0).Sub(time.Unix(c.IssuedAt, 0)) > maxTTL:
		return nil, fmt.Errorf("%w: lifetime longer than %s", ErrInvalid, maxTTL)
	case c.Subject == "":
		return nil, fmt.Errorf("%w: no subject", ErrInvalid)
	}
	if b, ok := v.Keys.(Binder); ok {
		if want, bound := b.BoundSubject(ctx, kid); bound && c.Subject != want {
			return nil, fmt.Errorf("%w: key %q may only sign for %s", ErrInvalid, kid, want)
		}
	}
	c.parsedAt = now
	return &c, nil
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// JWKS is a JSON Web Key Set with OKP/Ed25519 keys.
type JWKS struct {
	Keys []struct {
		Kty string `json:"kty"`
		Crv string `json:"crv"`
		X   string `json:"x"`
		Kid string `json:"kid"`
		Use string `json:"use,omitempty"`
	} `json:"keys"`
}

// ParseJWKS extracts Ed25519 keys; other key types are ignored.
func ParseJWKS(b []byte) (map[string]ed25519.PublicKey, error) {
	var set JWKS
	if err := json.Unmarshal(b, &set); err != nil {
		return nil, err
	}
	out := map[string]ed25519.PublicKey{}
	for i, k := range set.Keys {
		if k.Kty != "OKP" || k.Crv != "Ed25519" {
			continue
		}
		x, err := base64.RawURLEncoding.DecodeString(k.X)
		if err != nil || len(x) != ed25519.PublicKeySize {
			return nil, fmt.Errorf("jwks key %d: bad x", i)
		}
		kid := k.Kid
		if kid == "" {
			kid = fmt.Sprintf("key-%d", i)
		}
		out[kid] = ed25519.PublicKey(x)
	}
	if len(out) == 0 {
		return nil, errors.New("jwks has no Ed25519 keys")
	}
	return out, nil
}

// RemoteJWKS fetches a JWKS URL and caches it for TTL (10 minutes per ADR 0003).
// A failed refresh keeps serving the last good keys.
type RemoteJWKS struct {
	URL    string
	TTL    time.Duration
	Client *http.Client
	mu     sync.Mutex
	keys   map[string]ed25519.PublicKey
	until  time.Time
}

func (r *RemoteJWKS) Keys(ctx context.Context) (map[string]ed25519.PublicKey, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.keys != nil && time.Now().Before(r.until) {
		return r.keys, nil
	}
	hc := r.Client
	if hc == nil {
		hc = &http.Client{Timeout: 5 * time.Second}
	}
	ttl := r.TTL
	if ttl == 0 {
		ttl = 10 * time.Minute
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, r.URL, nil)
	if err != nil {
		return nil, err
	}
	resp, err := hc.Do(req)
	if err == nil {
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			err = fmt.Errorf("jwks: status %d", resp.StatusCode)
		}
	}
	var keys map[string]ed25519.PublicKey
	if err == nil {
		var b []byte
		if b, err = io.ReadAll(io.LimitReader(resp.Body, 1<<20)); err == nil {
			keys, err = ParseJWKS(b)
		}
	}
	if err != nil {
		if r.keys != nil {
			r.until = time.Now().Add(30 * time.Second)
			return r.keys, nil
		}
		return nil, err
	}
	r.keys, r.until = keys, time.Now().Add(ttl)
	return keys, nil
}

// StaticKeys serves keys loaded once (from a file, or tests).
type StaticKeys map[string]ed25519.PublicKey

func (s StaticKeys) Keys(context.Context) (map[string]ed25519.PublicKey, error) { return s, nil }

// LoadJWKSFile reads a JWKS file.
func LoadJWKSFile(path string) (StaticKeys, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	k, err := ParseJWKS(b)
	return StaticKeys(k), err
}

// Mint signs claims (dev tool and tests only; web-admin is the real issuer).
func Mint(priv ed25519.PrivateKey, kid string, claims map[string]any) (string, error) {
	h, _ := json.Marshal(map[string]string{"alg": "EdDSA", "typ": "JWT", "kid": kid})
	p, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	signing := base64.RawURLEncoding.EncodeToString(h) + "." + base64.RawURLEncoding.EncodeToString(p)
	sig := ed25519.Sign(priv, []byte(signing))
	return signing + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

// JWKSFor renders a public key as a JWKS document.
func JWKSFor(pub ed25519.PublicKey, kid string) []byte {
	b, _ := json.Marshal(map[string]any{"keys": []map[string]string{{
		"kty": "OKP", "crv": "Ed25519", "kid": kid, "use": "sig", "alg": "EdDSA",
		"x": base64.RawURLEncoding.EncodeToString(pub),
	}}})
	return b
}

// LoadJWKSDir reads every *.json JWKS file in dir: the public keys of internal
// callers that sign their own service tokens (e.g. conv-intel). A kid that
// appears twice, here or in base, is an error.
func LoadJWKSDir(dir string, base StaticKeys) (StaticKeys, error) {
	out := StaticKeys{}
	for k, v := range base {
		out[k] = v
	}
	files, err := filepath.Glob(filepath.Join(dir, "*.json"))
	if err != nil {
		return nil, err
	}
	sort.Strings(files)
	for _, f := range files {
		k, err := LoadJWKSFile(f)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", f, err)
		}
		for kid, pub := range k {
			if _, dup := out[kid]; dup {
				return nil, fmt.Errorf("%s: key id %q is already used by another key", f, kid)
			}
			out[kid] = pub
		}
	}
	return out, nil
}

// Merged combines key sources (e.g. web-admin's JWKS URL and caller keys).
type Merged []KeySource

func (m Merged) Keys(ctx context.Context) (map[string]ed25519.PublicKey, error) {
	out := map[string]ed25519.PublicKey{}
	for _, s := range m {
		k, err := s.Keys(ctx)
		if err != nil {
			return nil, err
		}
		for kid, pub := range k {
			if _, dup := out[kid]; !dup {
				out[kid] = pub
			}
		}
	}
	return out, nil
}
