// Command devtoken mints short-lived service JWTs for local testing, standing
// in for web-admin's issuer. It is a dev tool: never deploy its key.
//
//	go run ./cmd/devtoken -init dev-keys          # writes dev-keys/{private.key,jwks.json}
//	go run ./cmd/devtoken -keys dev-keys -tid <uuid> -sub service:pbx-control -roles tenant_admin
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/recordings/internal/auth"
)

func main() {
	initDir := flag.String("init", "", "create a key pair in this directory and exit")
	keys := flag.String("keys", "dev-keys", "directory holding private.key")
	tid := flag.String("tid", "", "tenant UUID claim")
	sub := flag.String("sub", "service:dev", "subject claim")
	roles := flag.String("roles", "", "comma-separated roles")
	aud := flag.String("aud", "recordings", "audience claim")
	ttl := flag.Duration("ttl", 5*time.Minute, "token lifetime (max 5m accepted by services)")
	flag.Parse()

	if *initDir != "" {
		pub, priv, err := ed25519.GenerateKey(rand.Reader)
		check(err)
		check(os.MkdirAll(*initDir, 0o700))
		check(os.WriteFile(filepath.Join(*initDir, "private.key"), []byte(hex.EncodeToString(priv.Seed())), 0o600))
		check(os.WriteFile(filepath.Join(*initDir, "jwks.json"), auth.JWKSFor(pub, "dev"), 0o644))
		fmt.Println("wrote", filepath.Join(*initDir, "private.key"), "and jwks.json")
		return
	}
	b, err := os.ReadFile(filepath.Join(*keys, "private.key"))
	check(err)
	seed, err := hex.DecodeString(strings.TrimSpace(string(b)))
	check(err)
	now := time.Now()
	claims := map[string]any{
		"iss": "zenconnect", "sub": *sub, "aud": *aud,
		"iat": now.Unix(), "exp": now.Add(*ttl).Unix(), "jti": fmt.Sprint(now.UnixNano()),
	}
	if *tid != "" {
		claims["tid"] = *tid
	}
	if *roles != "" {
		claims["roles"] = strings.Split(*roles, ",")
	}
	tok, err := auth.Mint(ed25519.NewKeyFromSeed(seed), "dev", claims)
	check(err)
	fmt.Println(tok)
}

func check(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
