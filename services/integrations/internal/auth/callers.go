package auth

// Copied from services/ai-gateway/internal/auth (ADR 0025) until a shared Go module exists.

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

// Binder is a key source that ties some key ids to one token subject: a token
// signed with such a key is valid only for that subject (ADR 0025). Keys a
// source does not bind (web-admin's, which signs for people) sign any subject.
type Binder interface {
	BoundSubject(ctx context.Context, kid string) (string, bool)
}

// Bound ties key ids of an inner source to subjects, e.g. the voice agent's key
// in the shared service JWKS (AUTH_BOUND_KEYS=voice-agent=service:voice-agent).
type Bound struct {
	KeySource
	Subjects map[string]string
}

func (b Bound) BoundSubject(_ context.Context, kid string) (string, bool) {
	s, ok := b.Subjects[kid]
	return s, ok
}

// ParseBoundKeys reads "kid=subject,kid=subject".
func ParseBoundKeys(s string) (map[string]string, error) {
	out := map[string]string{}
	for _, part := range strings.Split(s, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		kid, sub, ok := strings.Cut(part, "=")
		kid, sub = strings.TrimSpace(kid), strings.TrimSpace(sub)
		if !ok || kid == "" || !strings.HasPrefix(sub, "service:") {
			return nil, fmt.Errorf("bound key %q: want kid=service:<name>", part)
		}
		out[kid] = sub
	}
	return out, nil
}

var callerName = regexp.MustCompile(`^[a-z][a-z0-9-]{1,40}$`)

// CallerDir holds the public keys of services that sign their own tokens: one
// JWKS file per service, named <service>.json. Every key in <service>.json may
// only sign tokens for subject service:<service>, so one service's key cannot
// act as another. The files are read again when they change (checked at most
// once per Interval), so a rotated key works, and a retired one stops working,
// without restarting the gateway. A reload that fails keeps the last good set.
type CallerDir struct {
	Dir string
	// Only, when set, names the services whose <service>.json is read; other files are ignored
	// (integrations trusts only the copilot's key from the AI gateway's caller directory).
	Only     []string
	Interval time.Duration // default 10 s
	OnError  func(error)
	Now      func() time.Time

	mu      sync.Mutex
	keys    map[string]ed25519.PublicKey
	subject map[string]string
	stamp   string
	checked time.Time
}

// Load reads the directory now; a startup error is fatal for the caller.
func (d *CallerDir) Load() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.reload(true)
}

func (d *CallerDir) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}

func (d *CallerDir) refresh() {
	iv := d.Interval
	if iv <= 0 {
		iv = 10 * time.Second
	}
	if d.keys != nil && d.now().Sub(d.checked) < iv {
		return
	}
	if err := d.reload(false); err != nil && d.OnError != nil {
		d.OnError(err)
	}
}

// reload re-reads the files when their names, sizes or times changed.
func (d *CallerDir) reload(force bool) error {
	d.checked = d.now()
	files, err := filepath.Glob(filepath.Join(d.Dir, "*.json"))
	if err != nil {
		return err
	}
	sort.Strings(files)
	h := sha256.New()
	for _, f := range files {
		st, err := os.Stat(f)
		if err != nil {
			return err
		}
		fmt.Fprintf(h, "%s|%d|%d\n", f, st.Size(), st.ModTime().UnixNano())
	}
	stamp := fmt.Sprintf("%x", h.Sum(nil))
	if !force && stamp == d.stamp {
		return nil
	}
	keys := map[string]ed25519.PublicKey{}
	subject := map[string]string{}
	for _, f := range files {
		name := strings.TrimSuffix(filepath.Base(f), ".json")
		if len(d.Only) > 0 && !slices.Contains(d.Only, name) {
			continue
		}
		if !callerName.MatchString(name) {
			return fmt.Errorf("%s: file name must be <service>.json (lower case letters, digits, -)", f)
		}
		b, err := os.ReadFile(f)
		if err != nil {
			return err
		}
		k, err := ParseJWKS(b)
		if err != nil {
			return fmt.Errorf("%s: %w", f, err)
		}
		for kid, pub := range k {
			if _, dup := keys[kid]; dup {
				return fmt.Errorf("%s: key id %q is already used by another key", f, kid)
			}
			keys[kid], subject[kid] = pub, "service:"+name
		}
	}
	d.keys, d.subject, d.stamp = keys, subject, stamp
	return nil
}

func (d *CallerDir) Keys(context.Context) (map[string]ed25519.PublicKey, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.refresh()
	if d.keys == nil {
		return nil, fmt.Errorf("caller keys in %s not loaded", d.Dir)
	}
	return d.keys, nil
}

func (d *CallerDir) BoundSubject(_ context.Context, kid string) (string, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	s, ok := d.subject[kid]
	return s, ok
}

// BoundSubject finds the source that supplies kid (the first one, as Keys
// does) and returns its binding, if it has one.
func (m Merged) BoundSubject(ctx context.Context, kid string) (string, bool) {
	for _, s := range m {
		k, err := s.Keys(ctx)
		if err != nil || k[kid] == nil {
			continue
		}
		if b, ok := s.(Binder); ok {
			return b.BoundSubject(ctx, kid)
		}
		return "", false
	}
	return "", false
}

// Overlap returns the key ids that two sources both supply.
func Overlap(ctx context.Context, a, b KeySource) ([]string, error) {
	ka, err := a.Keys(ctx)
	if err != nil {
		return nil, err
	}
	kb, err := b.Keys(ctx)
	if err != nil {
		return nil, err
	}
	var out []string
	for kid := range ka {
		if kb[kid] != nil {
			out = append(out, kid)
		}
	}
	sort.Strings(out)
	return out, nil
}

// Merged combines key sources (e.g. the shared service JWKS and caller keys).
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
