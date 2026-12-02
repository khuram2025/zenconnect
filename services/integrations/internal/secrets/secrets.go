// Package secrets encrypts connection secrets (client secrets, tokens,
// private keys) before they reach the database. AES-256-GCM, with the
// tenant and connection ids as associated data, so a ciphertext copied to
// another row or tenant does not decrypt.
//
// Keys come from INTEGRATIONS_SECRET_KEYS="k2:<base64 32 bytes>,k1:<...>".
// The first key encrypts; all keys decrypt, which allows rotation: add a new
// key first, re-save connections, then drop the old key.
package secrets

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// ErrNoKey means no encryption key is configured.
var ErrNoKey = errors.New("no INTEGRATIONS_SECRET_KEYS configured")

// Box encrypts and decrypts secret maps.
type Box struct {
	active string
	keys   map[string]cipher.AEAD
}

// Parse reads the key list. An empty string gives a Box that refuses to
// encrypt (the service still runs; connections cannot hold secrets).
func Parse(spec string) (*Box, error) {
	b := &Box{keys: map[string]cipher.AEAD{}}
	for i, part := range strings.Split(spec, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		id, k, ok := strings.Cut(part, ":")
		if !ok || id == "" {
			return nil, fmt.Errorf("INTEGRATIONS_SECRET_KEYS entry %d: want id:base64key", i+1)
		}
		raw, err := base64.StdEncoding.DecodeString(k)
		if err != nil || len(raw) != 32 {
			return nil, fmt.Errorf("INTEGRATIONS_SECRET_KEYS key %q: want 32 bytes, base64", id)
		}
		blk, _ := aes.NewCipher(raw)
		aead, _ := cipher.NewGCM(blk)
		if _, dup := b.keys[id]; dup {
			return nil, fmt.Errorf("INTEGRATIONS_SECRET_KEYS: duplicate key id %q", id)
		}
		b.keys[id] = aead
		if b.active == "" {
			b.active = id
		}
	}
	return b, nil
}

// Enabled reports whether a key is configured.
func (b *Box) Enabled() bool { return b != nil && b.active != "" }

func aad(tenantID, connectionID string) []byte {
	return []byte("zc-integrations/v1|" + tenantID + "|" + connectionID)
}

// Seal encrypts m. It returns the key id used and nonce||ciphertext.
func (b *Box) Seal(tenantID, connectionID string, m map[string]string) (string, []byte, error) {
	if !b.Enabled() {
		return "", nil, ErrNoKey
	}
	pt, err := json.Marshal(m)
	if err != nil {
		return "", nil, err
	}
	aead := b.keys[b.active]
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", nil, err
	}
	return b.active, aead.Seal(nonce, nonce, pt, aad(tenantID, connectionID)), nil
}

// Open decrypts a value produced by Seal.
func (b *Box) Open(tenantID, connectionID, keyID string, ct []byte) (map[string]string, error) {
	if len(ct) == 0 {
		return map[string]string{}, nil
	}
	if b == nil {
		return nil, ErrNoKey
	}
	aead, ok := b.keys[keyID]
	if !ok {
		return nil, fmt.Errorf("secret key %q is not configured", keyID)
	}
	if len(ct) < aead.NonceSize() {
		return nil, errors.New("secret ciphertext too short")
	}
	pt, err := aead.Open(nil, ct[:aead.NonceSize()], ct[aead.NonceSize():], aad(tenantID, connectionID))
	if err != nil {
		return nil, errors.New("secret ciphertext does not decrypt (wrong key or tampered)")
	}
	m := map[string]string{}
	if err := json.Unmarshal(pt, &m); err != nil {
		return nil, err
	}
	return m, nil
}
