// Package sign holds the Ed25519 keys that sign ZenConnect release bundles.
//
// Private key file (never committed; mode 0600):
//
//	zenconnect-signing-key-v1
//	<base64 32-byte seed>
//
// Public key file (*.pub, safe to publish and to embed in zenctl):
//
//	zc-ed25519 <base64 32-byte public key> <comment>
//
// A key's ID is the first 8 bytes of SHA-256(public key), in hex.
package sign

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const (
	privHeader = "zenconnect-signing-key-v1"
	pubPrefix  = "zc-ed25519"
	Alg        = "ed25519"
)

type PublicKey struct {
	Key     ed25519.PublicKey
	Comment string
}

func (p PublicKey) ID() string { return KeyID(p.Key) }

func KeyID(k ed25519.PublicKey) string {
	h := sha256.Sum256(k)
	return hex.EncodeToString(h[:8])
}

// Generate creates a key pair and writes <base> (private, 0600) and <base>.pub.
// It refuses to overwrite an existing private key.
func Generate(base, comment string) (PublicKey, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return PublicKey{}, err
	}
	f, err := os.OpenFile(base, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return PublicKey{}, err
	}
	_, err = fmt.Fprintf(f, "%s\n%s\n", privHeader, base64.StdEncoding.EncodeToString(priv.Seed()))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return PublicKey{}, err
	}
	p := PublicKey{Key: pub, Comment: comment}
	return p, os.WriteFile(base+".pub", []byte(FormatPublic(p)), 0o644)
}

func FormatPublic(p PublicKey) string {
	c := strings.Join(strings.Fields(p.Comment), "_")
	return strings.TrimSpace(fmt.Sprintf("%s %s %s", pubPrefix, base64.StdEncoding.EncodeToString(p.Key), c)) + "\n"
}

func LoadPrivate(path string) (ed25519.PrivateKey, error) {
	st, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if st.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("%s: private key must not be readable by group or others (chmod 600)", path)
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	lines := strings.Fields(string(b))
	if len(lines) != 2 || lines[0] != privHeader {
		return nil, fmt.Errorf("%s: not a zenconnect signing key", path)
	}
	seed, err := base64.StdEncoding.DecodeString(lines[1])
	if err != nil || len(seed) != ed25519.SeedSize {
		return nil, fmt.Errorf("%s: bad key data", path)
	}
	return ed25519.NewKeyFromSeed(seed), nil
}

func ParsePublic(text string) (PublicKey, error) {
	f := strings.Fields(text)
	if len(f) < 2 || f[0] != pubPrefix {
		return PublicKey{}, errors.New("not a zc-ed25519 public key")
	}
	k, err := base64.StdEncoding.DecodeString(f[1])
	if err != nil || len(k) != ed25519.PublicKeySize {
		return PublicKey{}, errors.New("bad public key data")
	}
	p := PublicKey{Key: ed25519.PublicKey(k)}
	if len(f) > 2 {
		p.Comment = f[2]
	}
	return p, nil
}

// Keyring is the set of public keys a bundle may be signed with.
type Keyring map[string]PublicKey

func (k Keyring) Add(p PublicKey) { k[p.ID()] = p }

func (k Keyring) IDs() []string {
	ids := make([]string, 0, len(k))
	for id := range k {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// LoadDir adds every *.pub file in dir. A missing dir is not an error.
func (k Keyring) LoadDir(dir string) error {
	matches, err := filepath.Glob(filepath.Join(dir, "*.pub"))
	if err != nil {
		return err
	}
	for _, m := range matches {
		b, err := os.ReadFile(m)
		if err != nil {
			return err
		}
		p, err := ParsePublic(string(b))
		if err != nil {
			return fmt.Errorf("%s: %w", m, err)
		}
		k.Add(p)
	}
	return nil
}

// Signature is the content of a bundle's manifest.sig.
type Signature struct {
	Alg   string `json:"alg"`
	KeyID string `json:"key_id"`
	Sig   string `json:"sig"`
}

func Sign(priv ed25519.PrivateKey, msg []byte) ([]byte, error) {
	s := Signature{Alg: Alg, KeyID: KeyID(priv.Public().(ed25519.PublicKey)), Sig: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, msg))}
	return json.MarshalIndent(s, "", "  ")
}

// Verify checks sigJSON over msg against the keyring and returns the signing key's ID.
func (k Keyring) Verify(msg, sigJSON []byte) (string, error) {
	var s Signature
	dec := json.NewDecoder(bytes.NewReader(sigJSON))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&s); err != nil {
		return "", fmt.Errorf("signature: %w", err)
	}
	if s.Alg != Alg {
		return "", fmt.Errorf("signature: unsupported algorithm %q", s.Alg)
	}
	p, ok := k[s.KeyID]
	if !ok {
		return "", fmt.Errorf("signature: key %s is not trusted (trusted: %s)", s.KeyID, strings.Join(k.IDs(), ", "))
	}
	raw, err := base64.StdEncoding.DecodeString(s.Sig)
	if err != nil || !ed25519.Verify(p.Key, msg, raw) {
		return "", errors.New("signature: does not match (bundle altered or signed with another key)")
	}
	return s.KeyID, nil
}
