// Package secrets encrypts provider API keys before they are stored.
//
// AES-256-GCM with a master key that lives only in the gateway's environment
// (AI_GATEWAY_SECRETS_KEYS), never in the database. The associated data binds
// a ciphertext to its row (credential id and owner), so a ciphertext copied to
// another row or tenant does not decrypt. Several master keys can be loaded so
// keys can be rotated: the first one encrypts, any of them decrypts.
package secrets

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// ErrNoKey is returned when no master key is configured.
var ErrNoKey = errors.New("no secrets master key is configured (AI_GATEWAY_SECRETS_KEYS)")

// ErrDecrypt is returned when a ciphertext does not open with the named key.
var ErrDecrypt = errors.New("stored key could not be decrypted")

var idRe = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,32}$`)

// Keyring holds the master keys.
type Keyring struct {
	current string
	keys    map[string]cipher.AEAD
}

// Parse reads "id:base64key[,id:base64key...]". Each key is 32 bytes
// (standard or URL base64). The first entry encrypts new values.
func Parse(spec string) (*Keyring, error) {
	k := &Keyring{keys: map[string]cipher.AEAD{}}
	for _, part := range strings.Split(spec, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		id, b64, ok := strings.Cut(part, ":")
		if !ok || !idRe.MatchString(id) {
			return nil, fmt.Errorf("secrets: each key must be written id:base64 (id of letters, digits, _ . -)")
		}
		raw, err := decode(b64)
		if err != nil || len(raw) != 32 {
			return nil, fmt.Errorf("secrets: key %s must be 32 bytes in base64 (openssl rand -base64 32)", id)
		}
		if _, dup := k.keys[id]; dup {
			return nil, fmt.Errorf("secrets: key id %s appears twice", id)
		}
		block, _ := aes.NewCipher(raw)
		aead, _ := cipher.NewGCM(block)
		k.keys[id] = aead
		if k.current == "" {
			k.current = id
		}
	}
	if k.current == "" {
		return nil, ErrNoKey
	}
	return k, nil
}

func decode(s string) ([]byte, error) {
	s = strings.TrimSpace(s)
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		if b, err := enc.DecodeString(s); err == nil {
			return b, nil
		}
	}
	return nil, errors.New("not base64")
}

// Ready reports whether values can be encrypted.
func (k *Keyring) Ready() bool { return k != nil && k.current != "" }

// Seal encrypts plaintext for the row described by aad. It returns the key id
// and nonce||ciphertext.
func (k *Keyring) Seal(plaintext, aad string) (keyID string, sealed []byte, err error) {
	if !k.Ready() {
		return "", nil, ErrNoKey
	}
	aead := k.keys[k.current]
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", nil, err
	}
	return k.current, aead.Seal(nonce, nonce, []byte(plaintext), []byte(aad)), nil
}

// Open decrypts a value sealed with Seal.
func (k *Keyring) Open(keyID string, sealed []byte, aad string) (string, error) {
	if !k.Ready() {
		return "", ErrNoKey
	}
	aead, ok := k.keys[keyID]
	if !ok {
		return "", fmt.Errorf("%w: master key %q is not loaded", ErrDecrypt, keyID)
	}
	n := aead.NonceSize()
	if len(sealed) < n+aead.Overhead() {
		return "", ErrDecrypt
	}
	pt, err := aead.Open(nil, sealed[:n], sealed[n:], []byte(aad))
	if err != nil {
		return "", ErrDecrypt
	}
	return string(pt), nil
}

// Hint is what may be shown of a key after it is saved: its last four
// characters, and only for keys long enough that this reveals nothing useful.
func Hint(key string) string {
	if len(key) < 16 {
		return ""
	}
	return key[len(key)-4:]
}

var tokenLike = regexp.MustCompile(`(?i)\b(sk|pk|rk|key|api|xai|gsk|AIza)[-_A-Za-z0-9]{12,}`)

// Scrub removes a key, and anything that looks like a key, from a provider's
// error text before it is logged, stored or shown.
func Scrub(s, key string) string {
	if key != "" {
		s = strings.ReplaceAll(s, key, "[key]")
		if len(key) >= 12 {
			// Providers often echo a prefix or suffix of a wrong key.
			s = strings.ReplaceAll(s, key[:8], "[key]")
			s = strings.ReplaceAll(s, key[len(key)-6:], "[key]")
		}
	}
	s = tokenLike.ReplaceAllString(s, "[redacted]")
	if len(s) > 400 {
		s = s[:400] + "..."
	}
	return s
}
