package auth

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"
)

// ServiceTokenTTL is how long a service token lives (ADR 0025): each call gets
// a fresh one, so a leaked token is useless within a minute.
const ServiceTokenTTL = 60 * time.Second

// ServiceSigner returns a function that mints a short-lived token for one
// tenant, signed with this service's own Ed25519 key (hex seed from
// service-keys.sh): sub=service:<service>, aud=<audience>. The gateway accepts
// the key only for that subject.
func ServiceSigner(hexSeed, kid, service, audience string) (func(ctx context.Context, tenantID string) (string, error), error) {
	seed, err := hex.DecodeString(strings.TrimSpace(hexSeed))
	if err != nil || len(seed) != ed25519.SeedSize {
		return nil, errors.New("signing key: want a hex Ed25519 seed (64 hex characters)")
	}
	if kid == "" || service == "" || audience == "" {
		return nil, errors.New("signing key: kid, service and audience are required")
	}
	priv := ed25519.NewKeyFromSeed(seed)
	return func(_ context.Context, tenantID string) (string, error) {
		now := time.Now()
		var jti [12]byte
		_, _ = rand.Read(jti[:])
		return Mint(priv, kid, map[string]any{
			"iss": "zenconnect", "sub": "service:" + service, "aud": audience, "tid": tenantID,
			"iat": now.Unix(), "exp": now.Add(ServiceTokenTTL).Unix(), "jti": fmt.Sprintf("%x", jti),
		})
	}, nil
}
