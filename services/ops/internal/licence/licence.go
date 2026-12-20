// Package licence reads, signs and checks offline ZenConnect licence files (build plan P6-09).
//
// A licence file is JSON:
//
//	{
//	  "format": "zenconnect-licence/v1",
//	  "licence": { "id": "...", "customer": "...", "issued_at": "...", "not_before": "...", "expires_at": "...",
//	               "appliance_id": "" (any) | "<id>", "limits": {"agents": 50, "ai_agents": 5, "channels": 4},
//	               "features": ["..."] },
//	  "key_id": "...",
//	  "signature": "<base64 Ed25519 signature of the licence object's canonical JSON>"
//	}
//
// The canonical JSON is the licence object re-encoded by this package (fixed field order, UTC times, no
// spaces), so a file reformatted by hand still verifies and any change to a value does not. Keys are
// Ed25519; public keys are built in (none for production yet, like zenctl's release keys) or read from a
// trust directory on test systems. Nothing calls home.
package licence

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

const Format = "zenconnect-licence/v1"

// Resources a licence can limit.
var Resources = []string{"agents", "ai_agents", "channels"}

// Licence is the signed part.
type Licence struct {
	ID          string         `json:"id"`
	Customer    string         `json:"customer"`
	IssuedAt    time.Time      `json:"issued_at"`
	NotBefore   time.Time      `json:"not_before"`
	ExpiresAt   time.Time      `json:"expires_at"`
	ApplianceID string         `json:"appliance_id"`
	Limits      map[string]int `json:"limits"`
	Features    []string       `json:"features"`
}

// File is a licence file.
type File struct {
	Format    string  `json:"format"`
	Licence   Licence `json:"licence"`
	KeyID     string  `json:"key_id"`
	Signature string  `json:"signature"`
}

var idRE = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)
var applianceRE = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

// Canonical returns the bytes that are signed.
func Canonical(l Licence) ([]byte, error) {
	c := l
	c.IssuedAt, c.NotBefore, c.ExpiresAt = l.IssuedAt.UTC().Truncate(time.Second), l.NotBefore.UTC().Truncate(time.Second), l.ExpiresAt.UTC().Truncate(time.Second)
	if c.Limits == nil {
		c.Limits = map[string]int{}
	}
	feats := append([]string{}, l.Features...)
	sort.Strings(feats)
	if feats == nil {
		feats = []string{}
	}
	c.Features = feats
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(c); err != nil { // map keys are sorted by encoding/json
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

// Validate checks the licence's own fields (not the signature).
func (l Licence) Validate() error {
	switch {
	case !idRE.MatchString(l.ID):
		return errors.New("licence id must be 1-64 letters, digits, dots, dashes or underscores")
	case strings.TrimSpace(l.Customer) == "" || len(l.Customer) > 200:
		return errors.New("customer name is required (at most 200 characters)")
	case l.NotBefore.IsZero() || l.ExpiresAt.IsZero() || !l.ExpiresAt.After(l.NotBefore):
		return errors.New("the licence needs a start and an expiry date after it")
	case l.ApplianceID != "" && !applianceRE.MatchString(l.ApplianceID):
		return errors.New("appliance id has characters that are not allowed")
	case len(l.Features) > 50:
		return errors.New("too many features")
	}
	for k, v := range l.Limits {
		if !known(k) {
			return fmt.Errorf("unknown limit %q (agents, ai_agents, channels)", k)
		}
		if v < 0 || v > 1_000_000 {
			return fmt.Errorf("limit %s out of range", k)
		}
	}
	return nil
}

func known(r string) bool {
	for _, x := range Resources {
		if x == r {
			return true
		}
	}
	return false
}

// Keyring maps key ids to public keys.
type Keyring map[string]ed25519.PublicKey

// Sign signs a licence with priv under keyID.
func Sign(l Licence, keyID string, priv ed25519.PrivateKey) (*File, error) {
	if err := l.Validate(); err != nil {
		return nil, err
	}
	if !idRE.MatchString(keyID) {
		return nil, errors.New("bad key id")
	}
	b, err := Canonical(l)
	if err != nil {
		return nil, err
	}
	return &File{Format: Format, Licence: l, KeyID: keyID, Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, b))}, nil
}

// Errors a caller can show as they are.
var (
	ErrFormat    = errors.New("this is not a ZenConnect licence file")
	ErrSignature = errors.New("the licence signature is not valid (the file was changed or not issued for ZenConnect)")
	ErrUnknown   = errors.New("the licence was signed with a key this appliance does not trust")
)

// Parse reads and verifies a licence file.
func Parse(b []byte, keys Keyring) (*File, error) {
	var f File
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if len(b) > 64<<10 || dec.Decode(&f) != nil || f.Format != Format {
		return nil, ErrFormat
	}
	if err := f.Licence.Validate(); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrFormat, err)
	}
	pub := keys[f.KeyID]
	if pub == nil {
		return nil, ErrUnknown
	}
	sig, err := base64.StdEncoding.DecodeString(f.Signature)
	if err != nil {
		return nil, ErrSignature
	}
	c, err := Canonical(f.Licence)
	if err != nil || !ed25519.Verify(pub, c, sig) {
		return nil, ErrSignature
	}
	return &f, nil
}

// GenerateKey makes a new key pair. The public key file is one line: "zenconnect-licence-key v1 <id> <base64>".
func GenerateKey(id string) (pubLine string, priv ed25519.PrivateKey, err error) {
	if !idRE.MatchString(id) {
		return "", nil, errors.New("bad key id")
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return "", nil, err
	}
	return fmt.Sprintf("zenconnect-licence-key v1 %s %s\n", id, base64.StdEncoding.EncodeToString(pub)), priv, nil
}

// ParsePublic reads one public key line.
func ParsePublic(line string) (string, ed25519.PublicKey, error) {
	f := strings.Fields(line)
	if len(f) != 4 || f[0] != "zenconnect-licence-key" || f[1] != "v1" || !idRE.MatchString(f[2]) {
		return "", nil, errors.New("not a licence public key")
	}
	b, err := base64.StdEncoding.DecodeString(f[3])
	if err != nil || len(b) != ed25519.PublicKeySize {
		return "", nil, errors.New("bad public key")
	}
	return f[2], ed25519.PublicKey(b), nil
}

// EncodePrivate / DecodePrivate store a private key seed as base64 with a header line.
func EncodePrivate(id string, priv ed25519.PrivateKey) []byte {
	return []byte(fmt.Sprintf("zenconnect-licence-private v1 %s %s\n", id, base64.StdEncoding.EncodeToString(priv.Seed())))
}

func DecodePrivate(b []byte) (string, ed25519.PrivateKey, error) {
	f := strings.Fields(string(b))
	if len(f) != 4 || f[0] != "zenconnect-licence-private" || f[1] != "v1" {
		return "", nil, errors.New("not a licence private key")
	}
	seed, err := base64.StdEncoding.DecodeString(f[3])
	if err != nil || len(seed) != ed25519.SeedSize {
		return "", nil, errors.New("bad private key")
	}
	return f[2], ed25519.NewKeyFromSeed(seed), nil
}

// LoadTrustDir adds every *.pub key line in dir to the keyring (missing dir = nothing added).
func LoadTrustDir(dir string, into Keyring) error {
	if dir == "" {
		return nil
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*.pub"))
	for _, p := range files {
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		id, pub, err := ParsePublic(string(b))
		if err != nil {
			return fmt.Errorf("%s: %w", filepath.Base(p), err)
		}
		into[id] = pub
	}
	return nil
}

// BuiltIn returns the production licence keys compiled into this build. There is no production key yet:
// the issuing key is made on an offline machine and only its public line is added here.
func BuiltIn() Keyring { return Keyring{} }
