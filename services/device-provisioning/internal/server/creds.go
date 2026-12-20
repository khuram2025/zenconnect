package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/models"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/render"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/secrets"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/store"
)

// Bundle is a phone's own credentials, sealed in prov_devices.bundle_*.
type Bundle struct {
	ProvPassword  string `json:"prov_password"`  // HTTP Basic password for later config fetches
	URLToken      string `json:"url_token"`      // the phone's own provisioning URL token
	AdminPassword string `json:"admin_password"` // phone web UI admin password
	CertKeyPEM    string `json:"cert_key_pem,omitempty"`
}

func newBundle() (Bundle, error) {
	var b Bundle
	var err error
	if b.ProvPassword, err = secrets.Password(24); err != nil {
		return b, err
	}
	if b.URLToken, err = secrets.Token(); err != nil {
		return b, err
	}
	b.AdminPassword, err = secrets.Password(16)
	return b, err
}

func (s *Server) sealBundle(tenantID, deviceID string, b Bundle) (store.SealedSecret, error) {
	raw, _ := json.Marshal(b)
	sealed, err := s.Sealer.Seal(raw, secrets.DeviceBundleAAD(tenantID, deviceID))
	return store.SealedSecret{Ciphertext: sealed.Ciphertext, Nonce: sealed.Nonce, KeyID: sealed.KeyID}, err
}

func (s *Server) openBundle(tenantID string, d store.Device) (*Bundle, error) {
	if d.Bundle == nil {
		return nil, nil
	}
	raw, err := s.Sealer.Open(secrets.Sealed{Ciphertext: d.Bundle.Ciphertext, Nonce: d.Bundle.Nonce, KeyID: d.Bundle.KeyID},
		secrets.DeviceBundleAAD(tenantID, d.ID))
	if err != nil {
		return nil, err
	}
	var b Bundle
	return &b, json.Unmarshal(raw, &b)
}

// rotateSIPSecret sets a new random password for an extension: new HA1/HA1b
// in sip_subscribers and the sealed copy in sip_device_secrets, in the
// caller's transaction. It returns the password so it can be shown once.
func (s *Server) rotateSIPSecret(ctx context.Context, tx *store.Tx, ext string) (string, error) {
	sub, err := tx.Subscriber(ctx, ext)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return "", apiError{http.StatusNotFound, "extension_not_found", "extension " + ext + " does not exist in this tenant"}
		}
		return "", err
	}
	pw, err := secrets.Password(20)
	if err != nil {
		return "", err
	}
	sealed, err := s.Sealer.Seal([]byte(pw), secrets.SIPSecretAAD(tx.TenantID, sub.ID))
	if err != nil {
		return "", err
	}
	ha1, ha1b := secrets.HA1(sub.Username, sub.Domain, pw)
	err = tx.SetSIPSecret(ctx, sub.ID, ha1, ha1b, store.SealedSecret{Ciphertext: sealed.Ciphertext, Nonce: sealed.Nonce, KeyID: sealed.KeyID})
	return pw, err
}

// ensureSecrets checks that every line's extension exists and has a sealed
// password; extensions without one get a new password now. It returns those.
func (s *Server) ensureSecrets(ctx context.Context, tx *store.Tx, lines []models.Line) ([]string, error) {
	var rotated []string
	var errs validationError
	for i, l := range lines {
		sub, err := tx.Subscriber(ctx, l.Extension)
		if errors.Is(err, store.ErrNotFound) {
			errs = append(errs, models.FieldError{Field: fmt.Sprintf("lines[%d].extension", i), Message: "no such extension in this tenant"})
			continue
		} else if err != nil {
			return nil, err
		}
		if _, err := tx.SIPSecret(ctx, sub.ID); errors.Is(err, store.ErrNotFound) {
			if _, err := s.rotateSIPSecret(ctx, tx, l.Extension); err != nil {
				return nil, err
			}
			rotated = append(rotated, l.Extension)
		} else if err != nil {
			return nil, err
		}
	}
	if len(errs) > 0 {
		return nil, errs
	}
	return rotated, nil
}

// settingsFor returns the device's profile settings (or the tenant default).
func settingsFor(ctx context.Context, tx *store.Tx, d store.Device) (render.Settings, error) {
	if d.ProfileID != "" {
		p, err := tx.Profile(ctx, d.ProfileID)
		if err == nil {
			return p.Settings, nil
		}
		if !errors.Is(err, store.ErrNotFound) {
			return render.Settings{}, err
		}
	}
	p, err := tx.DefaultProfile(ctx)
	return p.Settings, err
}

// errNoSecret means a line's extension has no sealed password (it was
// recreated after the phone was assigned). Configs are not served without it.
var errNoSecret = errors.New("an extension on this phone has no stored SIP password; rotate it")

// buildInput resolves everything a renderer needs. b may be nil for a phone
// that is not bound yet (previews), in which case placeholders are used.
func (s *Server) buildInput(ctx context.Context, tx *store.Tx, d store.Device, b *Bundle) (render.Input, []string, error) {
	m, ok := models.ByID(d.ModelID)
	if !ok {
		return render.Input{}, nil, fmt.Errorf("unknown model %q", d.ModelID)
	}
	domain, err := tx.SIPDomain(ctx)
	if err != nil {
		return render.Input{}, nil, err
	}
	set, err := settingsFor(ctx, tx, d)
	if err != nil {
		return render.Input{}, nil, err
	}
	in := render.Input{
		Model: m, MAC: d.MAC, DeviceID: d.ID, Label: d.Label, SIPDomain: domain,
		SIPHost: s.Cfg.SIPHost, Keys: d.Keys, Settings: set, CABundlePEM: s.caBundle(), Now: s.now(),
	}
	in.Codes, err = tx.PhoneCodes(ctx)
	if err != nil {
		return in, nil, err
	}
	in.SIPPort = s.Cfg.SIPPort
	if set.Transport == "" || set.Transport == "tls" {
		in.SIPPort = s.Cfg.SIPPortTLS
	}
	var mask []string
	for _, l := range d.Lines {
		sub, err := tx.Subscriber(ctx, l.Extension)
		if err != nil {
			return in, nil, fmt.Errorf("line %s: %w", l.Extension, err)
		}
		sealed, err := tx.SIPSecret(ctx, sub.ID)
		if errors.Is(err, store.ErrNotFound) {
			return in, nil, errNoSecret
		} else if err != nil {
			return in, nil, err
		}
		pw, err := s.Sealer.Open(secrets.Sealed{Ciphertext: sealed.Ciphertext, Nonce: sealed.Nonce, KeyID: sealed.KeyID},
			secrets.SIPSecretAAD(tx.TenantID, sub.ID))
		if err != nil {
			return in, nil, fmt.Errorf("line %s: %w", l.Extension, err)
		}
		dn := sub.DisplayName
		if dn == "" {
			dn = l.Label
		}
		in.Lines = append(in.Lines, render.Line{Extension: l.Extension, Label: l.Label, DisplayName: dn, Password: string(pw)})
		mask = append(mask, string(pw))
	}
	if b == nil {
		b = &Bundle{ProvPassword: "set-at-activation", URLToken: "set-at-activation", AdminPassword: "set-at-activation"}
	}
	in.ProvURL = s.httpsBase(b.URLToken)
	in.ProvUser = d.MAC
	in.ProvPassword = b.ProvPassword
	in.AdminPassword = b.AdminPassword
	if m.DeviceCert && d.CertPEM != "" {
		in.DeviceCertPEM, in.DeviceKeyPEM = d.CertPEM, b.CertKeyPEM
	}
	mask = append(mask, b.ProvPassword, b.URLToken, b.AdminPassword)
	return in, mask, nil
}

// bind issues a phone its credentials and certificate and marks it bound.
// It returns false if another request bound it first.
func (s *Server) bind(ctx context.Context, tx *store.Tx, d store.Device, method string) (bool, error) {
	b, err := newBundle()
	if err != nil {
		return false, err
	}
	var serial, certPEM string
	var notAfter *time.Time
	if m, ok := models.ByID(d.ModelID); ok && m.DeviceCert {
		issued, err := s.CA.DeviceCert(tx.TenantID, d.MAC, d.ModelID)
		if err != nil {
			return false, err
		}
		b.CertKeyPEM, serial, certPEM, notAfter = issued.KeyPEM, issued.Serial, issued.CertPEM, &issued.NotAfter
	}
	sealed, err := s.sealBundle(tx.TenantID, d.ID, b)
	if err != nil {
		return false, err
	}
	ok, err := tx.Bind(ctx, d.ID, method, sealed, serial, certPEM, notAfter)
	if err != nil || !ok {
		return false, err
	}
	// Older device URLs stop working; the activation token stays (used) so
	// the rest of this provisioning cycle can finish within the grace period.
	if err := tx.RevokeDeviceTokens(ctx, d.ID, "device"); err != nil {
		return false, err
	}
	_, err = tx.InsertToken(ctx, secrets.HashToken(b.URLToken), "device", d.ID, "device URL", nil)
	return err == nil, err
}
