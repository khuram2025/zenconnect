// Package secrets seals values at rest with AES-256-GCM and generates the
// passwords and tokens the provisioning service hands to phones.
//
// Ciphertext layout (agreed with the telephony build so provision.py can write
// the same bytes): 12-byte random nonce stored separately, AES-256-GCM over the
// plaintext, additional data = a context string that binds the ciphertext to
// its row, e.g. "zc-sip-secret/v1|<tenant_id>|<subscriber_id>|<key_id>".
package secrets

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/md5"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"strings"
)

// Sealer encrypts with the current key and decrypts with any known key id.
type Sealer struct {
	current string
	keys    map[string]cipher.AEAD
}

// NewSealer takes the current key (base64 of 32 bytes) and id, plus optional
// older keys as "id:base64,id:base64" so rotated keys still decrypt old rows.
func NewSealer(currentID, currentB64, old string) (*Sealer, error) {
	if currentID == "" {
		currentID = "k1"
	}
	s := &Sealer{current: currentID, keys: map[string]cipher.AEAD{}}
	if err := s.add(currentID, currentB64); err != nil {
		return nil, fmt.Errorf("PROVISION_SECRET_KEY: %w", err)
	}
	for _, part := range strings.Split(old, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		id, k, ok := strings.Cut(part, ":")
		if !ok {
			return nil, errors.New("PROVISION_SECRET_KEYS_OLD: want id:base64")
		}
		if err := s.add(id, k); err != nil {
			return nil, fmt.Errorf("PROVISION_SECRET_KEYS_OLD %s: %w", id, err)
		}
	}
	return s, nil
}

func (s *Sealer) add(id, b64 string) error {
	key, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
	if err != nil {
		return errors.New("not base64")
	}
	if len(key) != 32 {
		return fmt.Errorf("want 32 bytes, got %d", len(key))
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return err
	}
	s.keys[id] = aead
	return nil
}

// KeyID is the id new ciphertexts are written with.
func (s *Sealer) KeyID() string { return s.current }

// Sealed is one encrypted value.
type Sealed struct {
	Ciphertext []byte
	Nonce      []byte
	KeyID      string
}

// Seal encrypts plaintext; aad must be rebuilt identically to open it. The
// aad must include the key id (callers pass a func so the current id is used).
func (s *Sealer) Seal(plaintext []byte, aad func(keyID string) string) (Sealed, error) {
	aead := s.keys[s.current]
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return Sealed{}, err
	}
	ct := aead.Seal(nil, nonce, plaintext, []byte(aad(s.current)))
	return Sealed{Ciphertext: ct, Nonce: nonce, KeyID: s.current}, nil
}

// ErrUnknownKey means the row was sealed with a key this process does not have.
var ErrUnknownKey = errors.New("secret sealed with an unknown key id")

// Open decrypts a value sealed by Seal (or by provision.py with the same layout).
func (s *Sealer) Open(v Sealed, aad func(keyID string) string) ([]byte, error) {
	aead, ok := s.keys[v.KeyID]
	if !ok {
		return nil, ErrUnknownKey
	}
	if len(v.Nonce) != aead.NonceSize() {
		return nil, errors.New("bad nonce length")
	}
	pt, err := aead.Open(nil, v.Nonce, v.Ciphertext, []byte(aad(v.KeyID)))
	if err != nil {
		return nil, errors.New("secret failed authentication (wrong key or row)")
	}
	return pt, nil
}

// SIPSecretAAD is the additional data for a row of sip_device_secrets.
func SIPSecretAAD(tenantID string, subscriberID int64) func(string) string {
	return func(keyID string) string {
		return fmt.Sprintf("zc-sip-secret/v1|%s|%d|%s", tenantID, subscriberID, keyID)
	}
}

// DeviceBundleAAD is the additional data for a device's credential bundle.
func DeviceBundleAAD(tenantID, deviceID string) func(string) string {
	return func(keyID string) string {
		return fmt.Sprintf("zc-device-bundle/v1|%s|%s|%s", tenantID, deviceID, keyID)
	}
}

// CAKeyAAD is the additional data for the appliance CA private key.
func CAKeyAAD() func(string) string {
	return func(keyID string) string { return "zc-prov-ca/v1|" + keyID }
}

// Password returns a random password of n characters drawn from an alphabet
// every phone keypad and config format accepts (no quotes, '&', '<', '#', ':').
func Password(n int) (string, error) {
	const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
	return randomFrom(alphabet, n)
}

// Digits returns n random decimal digits (phone admin PINs).
func Digits(n int) (string, error) { return randomFrom("0123456789", n) }

func randomFrom(alphabet string, n int) (string, error) {
	out := make([]byte, n)
	max := big.NewInt(int64(len(alphabet)))
	for i := range out {
		r, err := rand.Int(rand.Reader, max)
		if err != nil {
			return "", err
		}
		out[i] = alphabet[r.Int64()]
	}
	return string(out), nil
}

// Token returns a 256-bit URL-safe random token.
func Token() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// HashToken is how tokens are stored and looked up.
func HashToken(tok string) []byte {
	h := sha256.Sum256([]byte("zc-prov-token/v1|" + tok))
	return h[:]
}

// HA1 values exactly as Kamailio auth_db expects them (migration 002):
// ha1 = MD5(user:domain:password), ha1b = MD5(user@domain:domain:password).
func HA1(user, domain, password string) (ha1, ha1b string) {
	a := md5.Sum([]byte(user + ":" + domain + ":" + password))
	b := md5.Sum([]byte(user + "@" + domain + ":" + domain + ":" + password))
	return hex.EncodeToString(a[:]), hex.EncodeToString(b[:])
}

// Equal compares secrets in constant time.
func Equal(a, b string) bool { return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1 }
