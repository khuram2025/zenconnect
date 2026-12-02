// Package bundle builds and verifies signed ZenConnect release bundles (*.zcb).
//
// A bundle is a gzip-compressed tar with, in this order:
//
//	manifest.json   what the release is and the SHA-256 of every other file
//	manifest.sig    Ed25519 signature over the exact bytes of manifest.json
//	<files...>      stack/ (compose project), images/ (docker save), bin/ (zenctl)
//
// Extract trusts nothing in the archive until the signature checks out, then hashes every
// file as it is written and rejects unknown, missing, duplicate or altered files, links,
// and paths that would escape the destination. A bundle that fails any check leaves nothing
// behind.
package bundle

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/sign"
	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/version"
)

const (
	Format       = "zenconnect-bundle/v1"
	ManifestName = "manifest.json"
	SigName      = "manifest.sig"
	maxManifest  = 4 << 20
)

type File struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
	Mode   uint32 `json:"mode"`
}

type Manifest struct {
	Format  string `json:"format"`
	Product string `json:"product"`
	Version string `json:"version"`
	// MinFromVersion, if set, is the oldest installed version this bundle can update.
	MinFromVersion string    `json:"min_from_version,omitempty"`
	Created        time.Time `json:"created"`
	GitCommit      string    `json:"git_commit,omitempty"`
	Files          []File    `json:"files"`
}

type Meta struct {
	Product, Version, MinFromVersion, GitCommit string
}

// Create packs every regular file under stage into a signed bundle at out.
func Create(stage string, meta Meta, priv ed25519.PrivateKey, out string) (*Manifest, error) {
	if _, err := version.Parse(meta.Version); err != nil {
		return nil, err
	}
	if meta.MinFromVersion != "" {
		if _, err := version.Parse(meta.MinFromVersion); err != nil {
			return nil, err
		}
	}
	m := &Manifest{Format: Format, Product: meta.Product, Version: meta.Version, MinFromVersion: meta.MinFromVersion,
		Created: time.Now().UTC().Truncate(time.Second), GitCommit: meta.GitCommit}
	err := filepath.WalkDir(stage, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(stage, p)
		rel = filepath.ToSlash(rel)
		switch {
		case d.IsDir():
			return nil
		case d.Type()&fs.ModeSymlink != 0:
			return fmt.Errorf("%s: symlinks are not allowed in a bundle", rel)
		case !d.Type().IsRegular():
			return fmt.Errorf("%s: not a regular file", rel)
		case rel == ManifestName || rel == SigName:
			return fmt.Errorf("%s: reserved name", rel)
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		sum, n, err := hashFile(p)
		if err != nil {
			return err
		}
		mode := uint32(0o644)
		if info.Mode().Perm()&0o111 != 0 {
			mode = 0o755
		}
		m.Files = append(m.Files, File{Path: rel, SHA256: sum, Size: n, Mode: mode})
		return nil
	})
	if err != nil {
		return nil, err
	}
	if len(m.Files) == 0 {
		return nil, errors.New("stage directory is empty")
	}
	sort.Slice(m.Files, func(i, j int) bool { return m.Files[i].Path < m.Files[j].Path })
	mj, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return nil, err
	}
	sig, err := sign.Sign(priv, mj)
	if err != nil {
		return nil, err
	}

	tmp := out + ".partial"
	f, err := os.Create(tmp)
	if err != nil {
		return nil, err
	}
	defer os.Remove(tmp)
	gz, _ := gzip.NewWriterLevel(f, gzip.BestSpeed)
	tw := tar.NewWriter(gz)
	add := func(name string, mode int64, size int64, r io.Reader) error {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: mode, Size: size, ModTime: m.Created, Typeflag: tar.TypeReg, Format: tar.FormatPAX}); err != nil {
			return err
		}
		_, err := io.Copy(tw, r)
		return err
	}
	if err := add(ManifestName, 0o644, int64(len(mj)), bytes.NewReader(mj)); err != nil {
		return nil, err
	}
	if err := add(SigName, 0o644, int64(len(sig)), bytes.NewReader(sig)); err != nil {
		return nil, err
	}
	for _, file := range m.Files {
		src, err := os.Open(filepath.Join(stage, filepath.FromSlash(file.Path)))
		if err != nil {
			return nil, err
		}
		err = add(file.Path, int64(file.Mode), file.Size, src)
		src.Close()
		if err != nil {
			return nil, err
		}
	}
	if err := tw.Close(); err != nil {
		return nil, err
	}
	if err := gz.Close(); err != nil {
		return nil, err
	}
	if err := f.Sync(); err != nil {
		return nil, err
	}
	if err := f.Close(); err != nil {
		return nil, err
	}
	return m, os.Rename(tmp, out)
}

// Extract verifies the bundle at src against the keyring and unpacks it into dest, which must
// not exist yet. On any failure dest is removed and an error explains what was wrong.
func Extract(src string, keys sign.Keyring, dest string) (m *Manifest, keyID string, err error) {
	if _, err := os.Lstat(dest); err == nil {
		return nil, "", fmt.Errorf("%s already exists", dest)
	}
	f, err := os.Open(src)
	if err != nil {
		return nil, "", err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil, "", fmt.Errorf("bundle is not a valid archive: %w", err)
	}
	tr := tar.NewReader(gz)

	if err := os.MkdirAll(dest, 0o755); err != nil {
		return nil, "", err
	}
	defer func() {
		if err != nil {
			os.RemoveAll(dest)
		}
	}()

	mj, err := readSmall(tr, ManifestName)
	if err != nil {
		return nil, "", err
	}
	sig, err := readSmall(tr, SigName)
	if err != nil {
		return nil, "", err
	}
	if keyID, err = keys.Verify(mj, sig); err != nil {
		return nil, "", err
	}
	m = &Manifest{}
	dec := json.NewDecoder(bytes.NewReader(mj))
	dec.DisallowUnknownFields()
	if err := dec.Decode(m); err != nil {
		return nil, "", fmt.Errorf("manifest: %w", err)
	}
	if m.Format != Format {
		return nil, "", fmt.Errorf("manifest: unsupported format %q", m.Format)
	}
	if _, err := version.Parse(m.Version); err != nil {
		return nil, "", fmt.Errorf("manifest: %w", err)
	}
	want := map[string]File{}
	for _, file := range m.Files {
		if !safePath(file.Path) {
			return nil, "", fmt.Errorf("manifest: unsafe path %q", file.Path)
		}
		if _, dup := want[file.Path]; dup {
			return nil, "", fmt.Errorf("manifest: duplicate path %q", file.Path)
		}
		want[file.Path] = file
	}

	seen := map[string]bool{}
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, "", fmt.Errorf("bundle archive is damaged: %w", err)
		}
		file, ok := want[h.Name]
		switch {
		case !ok:
			return nil, "", fmt.Errorf("bundle contains %q, which the manifest does not list", h.Name)
		case seen[h.Name]:
			return nil, "", fmt.Errorf("bundle contains %q twice", h.Name)
		case h.Typeflag != tar.TypeReg:
			return nil, "", fmt.Errorf("%s: only regular files are allowed", h.Name)
		case h.Size != file.Size:
			return nil, "", fmt.Errorf("%s: size %d, manifest says %d", h.Name, h.Size, file.Size)
		}
		seen[h.Name] = true
		if err := writeChecked(tr, filepath.Join(dest, filepath.FromSlash(h.Name)), file); err != nil {
			return nil, "", err
		}
	}
	for p := range want {
		if !seen[p] {
			return nil, "", fmt.Errorf("bundle is missing %s", p)
		}
	}
	return m, keyID, nil
}

// ReadManifest returns the verified manifest without unpacking anything else.
func ReadManifest(src string, keys sign.Keyring) (*Manifest, string, error) {
	f, err := os.Open(src)
	if err != nil {
		return nil, "", err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil, "", fmt.Errorf("bundle is not a valid archive: %w", err)
	}
	tr := tar.NewReader(gz)
	mj, err := readSmall(tr, ManifestName)
	if err != nil {
		return nil, "", err
	}
	sig, err := readSmall(tr, SigName)
	if err != nil {
		return nil, "", err
	}
	id, err := keys.Verify(mj, sig)
	if err != nil {
		return nil, "", err
	}
	m := &Manifest{}
	return m, id, json.Unmarshal(mj, m)
}

func readSmall(tr *tar.Reader, name string) ([]byte, error) {
	h, err := tr.Next()
	if err != nil {
		return nil, fmt.Errorf("bundle archive is damaged or empty: %w", err)
	}
	if h.Name != name || h.Typeflag != tar.TypeReg {
		return nil, fmt.Errorf("bundle must start with %s and %s, found %q", ManifestName, SigName, h.Name)
	}
	if h.Size > maxManifest {
		return nil, fmt.Errorf("%s is too large", name)
	}
	return io.ReadAll(io.LimitReader(tr, maxManifest))
}

func writeChecked(r io.Reader, dst string, file File) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, fs.FileMode(file.Mode&0o755))
	if err != nil {
		return err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(out, h), r)
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return fmt.Errorf("%s: %w", file.Path, err)
	}
	if n != file.Size || hex.EncodeToString(h.Sum(nil)) != file.SHA256 {
		return fmt.Errorf("%s: checksum does not match the signed manifest (file corrupted or altered)", file.Path)
	}
	return nil
}

func safePath(p string) bool {
	if p == "" || strings.HasPrefix(p, "/") || strings.Contains(p, "\\") || path.Clean(p) != p {
		return false
	}
	for _, part := range strings.Split(p, "/") {
		if part == ".." || part == "." || part == "" {
			return false
		}
	}
	return p != ManifestName && p != SigName
}

func hashFile(p string) (string, int64, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	return hex.EncodeToString(h.Sum(nil)), n, err
}
