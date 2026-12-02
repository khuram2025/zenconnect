package server

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/events"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/models"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/render"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/secrets"
	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/store"
)

// ---- Phone models ----

func (s *Server) listModels(w http.ResponseWriter, r *http.Request) {
	vendor := r.URL.Query().Get("vendor")
	items := []*models.Model{}
	for _, m := range models.All() {
		if vendor == "" || m.Vendor == vendor {
			items = append(items, m)
		}
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nil})
}

func (s *Server) getModel(w http.ResponseWriter, r *http.Request) {
	m, ok := models.ByID(r.PathValue("id"))
	if !ok {
		writeProblem(w, 404, "not_found", "unknown phone model")
		return
	}
	writeJSON(w, 200, m)
}

// ---- Devices ----

// deviceView adds status fields the UI needs to the stored device.
type deviceView struct {
	store.Device
	Vendor          string `json:"vendor"`
	ConfigPending   bool   `json:"config_pending"` // changed since the phone last fetched it
	FirmwareTarget  string `json:"firmware_target,omitempty"`
	FirmwareCurrent bool   `json:"firmware_current"` // reported firmware equals the target (or no target)
	ResyncDeferred  bool   `json:"resync_deferred"`  // a resync waits for a call to end
}

func (s *Server) view(ctx context.Context, tx *store.Tx, d store.Device) deviceView {
	v := deviceView{Device: d}
	if m, ok := models.ByID(d.ModelID); ok {
		v.Vendor = m.Vendor
	}
	v.ConfigPending = d.State != "disabled" && (d.LastSeenAt == nil || d.ConfigChangedAt.After(*d.LastSeenAt))
	v.FirmwareCurrent = true
	if set, err := settingsFor(ctx, tx, d); err == nil {
		if fw := render.FirmwareFor(set, d.ModelID, d.ID); fw != nil {
			v.FirmwareTarget = fw.Version
			v.FirmwareCurrent = d.LastSeenFirmware == fw.Version
		}
	}
	if s.Resync != nil {
		v.ResyncDeferred = s.Resync.Pending(tx.TenantID, d.ID)
	}
	return v
}

type deviceBody struct {
	MAC            *string        `json:"mac"`
	Model          *string        `json:"model"`
	Label          *string        `json:"label"`
	ProfileID      *string        `json:"profile_id"`
	Lines          *[]models.Line `json:"lines"`
	Keys           *[]models.Key  `json:"keys"`
	Disabled       *bool          `json:"disabled"`
	ZeroTouchHours *int           `json:"zero_touch_hours"`
}

// apply merges a body into d and validates the result.
func (s *Server) apply(ctx context.Context, tx *store.Tx, d *store.Device, b deviceBody, creating bool) error {
	var errs validationError
	if creating {
		if b.MAC == nil || models.NormalizeMAC(*b.MAC) == "" {
			errs = append(errs, models.FieldError{Field: "mac", Message: "must be a MAC address"})
		} else {
			d.MAC = models.NormalizeMAC(*b.MAC)
		}
	} else if b.MAC != nil && models.NormalizeMAC(*b.MAC) != d.MAC {
		errs = append(errs, models.FieldError{Field: "mac", Message: "cannot be changed; add a new phone instead"})
	}
	if b.Model != nil {
		d.ModelID = *b.Model
	}
	if b.Label != nil {
		d.Label = *b.Label
	}
	if b.ProfileID != nil {
		d.ProfileID = *b.ProfileID
	}
	if b.Lines != nil {
		d.Lines = *b.Lines
	}
	if b.Keys != nil {
		d.Keys = *b.Keys
	}
	if d.Keys == nil {
		d.Keys = []models.Key{}
	}
	if b.Disabled != nil {
		switch {
		case *b.Disabled:
			d.State = "disabled"
		case d.State == "disabled" && d.Bundle != nil:
			d.State = "bound"
		case d.State == "disabled":
			d.State = "pending"
		}
	}
	if b.ZeroTouchHours != nil {
		if h := *b.ZeroTouchHours; h < 0 || h > 24*14 {
			errs = append(errs, models.FieldError{Field: "zero_touch_hours", Message: "0-336"})
		} else if h > 0 {
			t := s.now().Add(time.Duration(h) * time.Hour)
			d.AutoBindUntil = &t
		} else {
			d.AutoBindUntil = nil
		}
	}
	if len([]rune(d.Label)) > 64 {
		errs = append(errs, models.FieldError{Field: "label", Message: "at most 64 characters"})
	}
	m, ok := models.ByID(d.ModelID)
	if !ok {
		errs = append(errs, models.FieldError{Field: "model", Message: "unknown phone model; see GET /api/v1/phone-models"})
	} else {
		errs = append(errs, models.ValidateDevice(m, d.Lines, d.Keys)...)
	}
	for i, l := range d.Lines {
		if _, err := tx.Subscriber(ctx, l.Extension); errors.Is(err, store.ErrNotFound) {
			errs = append(errs, models.FieldError{Field: fmt.Sprintf("lines[%d].extension", i), Message: "no such extension in this tenant"})
		} else if err != nil {
			return err
		}
	}
	if d.ProfileID != "" {
		if _, err := tx.Profile(ctx, d.ProfileID); errors.Is(err, store.ErrNotFound) {
			errs = append(errs, models.FieldError{Field: "profile_id", Message: "no such profile"})
		} else if err != nil {
			return err
		}
	}
	if len(errs) > 0 {
		return errs
	}
	return nil
}

type deviceResponse struct {
	deviceView
	// RotatedExtensions had no stored password, so a new one was set:
	// softphones on these extensions must be given the new password.
	RotatedExtensions []string `json:"rotated_extensions,omitempty"`
}

func (s *Server) createDevice(w http.ResponseWriter, r *http.Request) {
	var b deviceBody
	if err := decode(r, &b); err != nil {
		s.storeError(w, err)
		return
	}
	var out deviceResponse
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		d := store.Device{State: "pending"}
		if err := s.apply(r.Context(), tx, &d, b, true); err != nil {
			return err
		}
		rotated, err := s.ensureSecrets(r.Context(), tx, d.Lines)
		if err != nil {
			return err
		}
		created, err := tx.CreateDevice(r.Context(), d)
		if err != nil {
			if errors.Is(err, store.ErrConflict) {
				return apiError{409, "mac_in_use", "this MAC address is already assigned on this system"}
			}
			return err
		}
		out = deviceResponse{deviceView: s.view(r.Context(), tx, created), RotatedExtensions: rotated}
		return nil
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	s.publishDevice(r, "device.created", out.Device)
	writeJSON(w, 201, out)
}

func (s *Server) publishDevice(r *http.Request, event string, d store.Device) {
	exts := make([]string, 0, len(d.Lines))
	for _, l := range d.Lines {
		exts = append(exts, l.Extension)
	}
	s.Pub.Publish(r.Context(), r.PathValue("tid"), event, corr(r), "device/"+d.ID,
		map[string]any{"device_id": d.ID, "mac": d.MAC, "model": d.ModelID, "state": d.State, "extensions": exts})
}

func (s *Server) getDevice(w http.ResponseWriter, r *http.Request) {
	var out deviceView
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		d, err := tx.Device(r.Context(), r.PathValue("id"))
		out = s.view(r.Context(), tx, d)
		return err
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	writeJSON(w, 200, out)
}

func (s *Server) listDevices(w http.ResponseWriter, r *http.Request) {
	limit := 50
	if l, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && l > 0 {
		limit = min(l, 200)
	}
	after, afterID := time.Time{}, ""
	if c := r.URL.Query().Get("cursor"); c != "" {
		raw, err := base64.RawURLEncoding.DecodeString(c)
		ts, id, ok := strings.Cut(string(raw), "|")
		t, perr := time.Parse(time.RFC3339Nano, ts)
		if err != nil || !ok || perr != nil {
			writeProblem(w, 400, "bad_cursor", "invalid cursor")
			return
		}
		after, afterID = t, id
	}
	items := []deviceView{}
	var next *string
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		ds, err := tx.ListDevices(r.Context(), limit+1, after, afterID, r.URL.Query().Get("q"))
		if err != nil {
			return err
		}
		if len(ds) > limit {
			last := ds[limit-1]
			c := base64.RawURLEncoding.EncodeToString([]byte(last.CreatedAt.Format(time.RFC3339Nano) + "|" + last.ID))
			next, ds = &c, ds[:limit]
		}
		for _, d := range ds {
			items = append(items, s.view(r.Context(), tx, d))
		}
		return nil
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": next})
}

func (s *Server) patchDevice(w http.ResponseWriter, r *http.Request) {
	var b deviceBody
	if err := decode(r, &b); err != nil {
		s.storeError(w, err)
		return
	}
	var out deviceResponse
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		d, err := tx.DeviceForUpdate(r.Context(), r.PathValue("id"))
		if err != nil {
			return err
		}
		if b.Model != nil && *b.Model != d.ModelID && d.State == "bound" {
			return apiError{409, "model_change_needs_reset", "this phone is activated; re-activate it (POST .../activation with reset) to change its model"}
		}
		if err := s.apply(r.Context(), tx, &d, b, false); err != nil {
			return err
		}
		rotated, err := s.ensureSecrets(r.Context(), tx, d.Lines)
		if err != nil {
			return err
		}
		upd, err := tx.UpdateDevice(r.Context(), d)
		if err != nil {
			return err
		}
		out = deviceResponse{deviceView: s.view(r.Context(), tx, upd), RotatedExtensions: rotated}
		return nil
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	s.publishDevice(r, "device.updated", out.Device)
	if out.State == "bound" {
		s.requestResync(r, out.Device)
		out.ResyncDeferred = s.Resync != nil && s.Resync.Pending(r.PathValue("tid"), out.ID)
	}
	writeJSON(w, 200, out)
}

func (s *Server) deleteDevice(w http.ResponseWriter, r *http.Request) {
	var d store.Device
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		var err error
		if d, err = tx.Device(r.Context(), r.PathValue("id")); err != nil {
			return err
		}
		return tx.DeleteDevice(r.Context(), d.ID)
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	s.publishDevice(r, "device.deleted", d)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) requestResync(r *http.Request, d store.Device) bool {
	if s.Resync == nil || len(d.Lines) == 0 {
		return false
	}
	m, _ := models.ByID(d.ModelID)
	vendor := ""
	if m != nil {
		vendor = m.Vendor
	}
	var domain string
	_ = s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		var err error
		domain, err = tx.SIPDomain(r.Context())
		return err
	})
	exts := make([]string, 0, len(d.Lines))
	for _, l := range d.Lines {
		exts = append(exts, l.Extension)
	}
	return s.Resync.Request(r.Context(), r.PathValue("tid"), corr(r), events.CheckSync{
		DeviceID: d.ID, MAC: d.MAC, Vendor: vendor, Extension: exts[0], SIPDomain: domain,
		Event: events.NotifyEvent(vendor), Extensions: exts,
	})
}

func (s *Server) resync(w http.ResponseWriter, r *http.Request) {
	var d store.Device
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		var err error
		d, err = tx.Device(r.Context(), r.PathValue("id"))
		return err
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	if d.State != "bound" {
		writeProblem(w, 409, "not_active", "the phone has not been activated yet")
		return
	}
	sent := s.requestResync(r, d)
	writeJSON(w, 202, map[string]bool{"sent": sent, "deferred": !sent})
}

type activationBody struct {
	Reset        bool `json:"reset"`
	ExpiresHours int  `json:"expires_hours"`
}

// activate returns a one-time provisioning URL for one phone. With reset, a
// bound phone loses its credentials and certificate first (replaced phone,
// factory reset).
func (s *Server) activate(w http.ResponseWriter, r *http.Request) {
	var b activationBody
	if r.ContentLength != 0 {
		if err := decode(r, &b); err != nil {
			s.storeError(w, err)
			return
		}
	}
	ttl := s.Cfg.ActivationTTL
	if b.ExpiresHours > 0 {
		ttl = time.Duration(min(b.ExpiresHours, 24*14)) * time.Hour
	}
	if ttl == 0 {
		ttl = 72 * time.Hour
	}
	tok, err := secrets.Token()
	if err != nil {
		s.storeError(w, err)
		return
	}
	exp := s.now().Add(ttl)
	var d store.Device
	err = s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		var err error
		if d, err = tx.DeviceForUpdate(r.Context(), r.PathValue("id")); err != nil {
			return err
		}
		if d.State == "bound" && !b.Reset {
			return apiError{409, "already_active", "the phone is already activated; pass reset: true to re-activate it"}
		}
		if d.State == "disabled" {
			return apiError{409, "disabled", "the phone is disabled"}
		}
		if b.Reset {
			if err := tx.Reset(r.Context(), d.ID, nil); err != nil {
				return err
			}
		} else if err := tx.RevokeDeviceTokens(r.Context(), d.ID, "activation"); err != nil {
			return err
		}
		_, err = tx.InsertToken(r.Context(), secrets.HashToken(tok), "activation", d.ID, "activation", &exp)
		return err
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	s.Pub.Publish(r.Context(), r.PathValue("tid"), "device.activation_issued", corr(r), "device/"+d.ID,
		map[string]any{"device_id": d.ID, "mac": d.MAC, "reset": b.Reset, "expires_at": exp})
	writeJSON(w, 201, map[string]any{
		"device_id":  d.ID,
		"https_url":  s.httpsBase(tok),
		"http_url":   s.httpBase(tok),
		"expires_at": exp,
		"note":       "Shown once. Enter the https_url as the phone's provisioning server (or the http_url if the phone does not yet trust the appliance CA). It works for this phone only, once.",
	})
}

type zeroTouchBody struct {
	Hours int `json:"hours"`
}

// zeroTouch opens (or closes, with hours 0) the window in which this phone
// may claim its config from a site URL without an activation code.
func (s *Server) zeroTouch(w http.ResponseWriter, r *http.Request) {
	var b zeroTouchBody
	if err := decode(r, &b); err != nil {
		s.storeError(w, err)
		return
	}
	var out deviceView
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		d, err := tx.DeviceForUpdate(r.Context(), r.PathValue("id"))
		if err != nil {
			return err
		}
		if d.State != "pending" {
			return apiError{409, "not_pending", "only phones waiting for activation have a zero-touch window"}
		}
		if err := s.apply(r.Context(), tx, &d, deviceBody{ZeroTouchHours: &b.Hours}, false); err != nil {
			return err
		}
		upd, err := tx.UpdateDevice(r.Context(), d)
		out = s.view(r.Context(), tx, upd)
		return err
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	writeJSON(w, 200, out)
}

type previewFile struct {
	Name        string `json:"name"`
	ContentType string `json:"content_type"`
	Body        string `json:"body"`
}

// preview renders the phone's files with every secret masked.
func (s *Server) preview(w http.ResponseWriter, r *http.Request) {
	var files []previewFile
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		d, err := tx.Device(r.Context(), r.PathValue("id"))
		if err != nil {
			return err
		}
		b, err := s.openBundle(tx.TenantID, d)
		if err != nil {
			return err
		}
		in, mask, err := s.buildInput(r.Context(), tx, d, b)
		if errors.Is(err, errNoSecret) {
			return apiError{409, "sip_secret_missing", err.Error()}
		}
		if err != nil {
			return err
		}
		out, err := render.Render(in)
		if err != nil {
			return err
		}
		for _, f := range out {
			files = append(files, previewFile{Name: f.Name, ContentType: f.ContentType, Body: string(render.Mask(f.Body, mask...))})
		}
		return nil
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"files": files})
}

func (s *Server) revealAdmin(w http.ResponseWriter, r *http.Request) {
	var pw string
	var d store.Device
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		var err error
		if d, err = tx.Device(r.Context(), r.PathValue("id")); err != nil {
			return err
		}
		b, err := s.openBundle(tx.TenantID, d)
		if err != nil {
			return err
		}
		if b == nil {
			return apiError{409, "not_active", "the phone has not been activated yet"}
		}
		pw = b.AdminPassword
		return nil
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	s.Pub.Publish(r.Context(), r.PathValue("tid"), "device.admin_password_revealed", corr(r), "device/"+d.ID,
		map[string]string{"device_id": d.ID, "mac": d.MAC, "by": claimsOf(r).Subject})
	writeJSON(w, 200, map[string]string{"admin_user": "admin", "admin_password": pw})
}

func (s *Server) listDiscovered(w http.ResponseWriter, r *http.Request) {
	var items []store.Discovered
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		var err error
		items, err = tx.ListDiscovered(r.Context())
		return err
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nil})
}

// ---- Profiles ----

type profileBody struct {
	Name      *string          `json:"name"`
	IsDefault *bool            `json:"is_default"`
	Settings  *render.Settings `json:"settings"`
}

func applyProfile(p *store.Profile, b profileBody) error {
	if b.Name != nil {
		p.Name = strings.TrimSpace(*b.Name)
	}
	if b.IsDefault != nil {
		p.IsDefault = *b.IsDefault
	}
	if b.Settings != nil {
		p.Settings = *b.Settings
	}
	var errs validationError
	if p.Name == "" || len([]rune(p.Name)) > 64 {
		errs = append(errs, models.FieldError{Field: "name", Message: "1-64 characters"})
	}
	for _, e := range render.ValidateSettings(p.Settings) {
		e.Field = "settings." + e.Field
		errs = append(errs, e)
	}
	if len(errs) > 0 {
		return errs
	}
	return nil
}

func (s *Server) listProfiles(w http.ResponseWriter, r *http.Request) {
	var items []store.Profile
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		var err error
		items, err = tx.ListProfiles(r.Context())
		return err
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	if items == nil {
		items = []store.Profile{}
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nil})
}

func (s *Server) createProfile(w http.ResponseWriter, r *http.Request) {
	var b profileBody
	if err := decode(r, &b); err != nil {
		s.storeError(w, err)
		return
	}
	var out store.Profile
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		p := store.Profile{}
		if err := applyProfile(&p, b); err != nil {
			return err
		}
		var err error
		out, err = tx.CreateProfile(r.Context(), p)
		if errors.Is(err, store.ErrConflict) {
			return apiError{409, "profile_exists", "a profile with this name exists"}
		}
		return err
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	writeJSON(w, 201, out)
}

func (s *Server) getProfile(w http.ResponseWriter, r *http.Request) {
	var out store.Profile
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		var err error
		out, err = tx.Profile(r.Context(), r.PathValue("id"))
		return err
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	writeJSON(w, 200, out)
}

func (s *Server) patchProfile(w http.ResponseWriter, r *http.Request) {
	var b profileBody
	if err := decode(r, &b); err != nil {
		s.storeError(w, err)
		return
	}
	var out store.Profile
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		p, err := tx.Profile(r.Context(), r.PathValue("id"))
		if err != nil {
			return err
		}
		if err := applyProfile(&p, b); err != nil {
			return err
		}
		out, err = tx.UpdateProfile(r.Context(), p)
		if errors.Is(err, store.ErrConflict) {
			return apiError{409, "profile_exists", "a profile with this name exists"}
		}
		return err
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	writeJSON(w, 200, out)
}

func (s *Server) deleteProfile(w http.ResponseWriter, r *http.Request) {
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		return tx.DeleteProfile(r.Context(), r.PathValue("id"))
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// ---- Sites (zero-touch URLs) ----

type siteBody struct {
	Label        string `json:"label"`
	ExpiresHours int    `json:"expires_hours"` // 0 = no expiry
}

func (s *Server) createSite(w http.ResponseWriter, r *http.Request) {
	var b siteBody
	if err := decode(r, &b); err != nil {
		s.storeError(w, err)
		return
	}
	if len([]rune(b.Label)) > 64 || b.ExpiresHours < 0 {
		writeProblem(w, 422, "validation_failed", "invalid fields",
			models.FieldError{Field: "label", Message: "at most 64 characters"},
			models.FieldError{Field: "expires_hours", Message: "0 (no expiry) or more"})
		return
	}
	tok, err := secrets.Token()
	if err != nil {
		s.storeError(w, err)
		return
	}
	var exp *time.Time
	if b.ExpiresHours > 0 {
		t := s.now().Add(time.Duration(b.ExpiresHours) * time.Hour)
		exp = &t
	}
	var t store.Token
	err = s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		var err error
		t, err = tx.InsertToken(r.Context(), secrets.HashToken(tok), "site", "", b.Label, exp)
		return err
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	writeJSON(w, 201, map[string]any{
		"site":      t,
		"https_url": s.httpsBase(tok),
		"http_url":  s.httpBase(tok),
		"note": "Shown once. Put http_url in DHCP option 66 (or https_url in a vendor redirect service such as Yealink RPS). " +
			"Phones that ask this URL appear under discovered-phones; assigned phones bind only inside their zero-touch window, with a factory certificate, or with an activation URL.",
	})
}

func (s *Server) listSites(w http.ResponseWriter, r *http.Request) {
	var items []store.Token
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		var err error
		items, err = tx.ListTokens(r.Context(), "site", "")
		return err
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	if items == nil {
		items = []store.Token{}
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nil})
}

func (s *Server) revokeSite(w http.ResponseWriter, r *http.Request) {
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		return tx.RevokeToken(r.Context(), r.PathValue("id"), "site")
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// ---- SIP secret rotation ----

func (s *Server) rotateSecret(w http.ResponseWriter, r *http.Request) {
	ext := r.PathValue("ext")
	var pw string
	var touched []string
	err := s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
		var err error
		if pw, err = s.rotateSIPSecret(r.Context(), tx, ext); err != nil {
			return err
		}
		touched, err = tx.TouchDevicesForExtension(r.Context(), ext)
		return err
	})
	if err != nil {
		s.storeError(w, err)
		return
	}
	s.Pub.Publish(r.Context(), r.PathValue("tid"), "extension.secret_rotated", corr(r), "extension/"+ext,
		map[string]any{"extension": ext, "devices": touched})
	// Phones carrying the extension get the new password on their next check.
	resynced := 0
	for _, id := range touched {
		var d store.Device
		if s.Store.InTenant(r.Context(), r.PathValue("tid"), func(tx *store.Tx) error {
			var err error
			d, err = tx.Device(r.Context(), id)
			return err
		}) == nil && d.State == "bound" {
			s.requestResync(r, d)
			resynced++
		}
	}
	writeJSON(w, 200, map[string]any{
		"extension":        ext,
		"password":         pw,
		"devices":          touched,
		"resync_requested": resynced,
		"note":             "Shown once. Provisioned phones receive it automatically; give it to softphone users on this extension.",
	})
}
