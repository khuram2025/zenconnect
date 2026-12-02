// Package keys embeds the release public keys that zenctl trusts by default.
package keys

import (
	"embed"
	"io/fs"
	"strings"

	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/sign"
)

//go:embed *
var files embed.FS

// Embedded returns the compiled-in trusted keys.
func Embedded() (sign.Keyring, error) {
	kr := sign.Keyring{}
	entries, err := fs.ReadDir(files, ".")
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".pub") {
			continue
		}
		b, err := files.ReadFile(e.Name())
		if err != nil {
			return nil, err
		}
		p, err := sign.ParsePublic(string(b))
		if err != nil {
			return nil, err
		}
		kr.Add(p)
	}
	return kr, nil
}
