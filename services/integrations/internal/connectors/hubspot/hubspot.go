// Package hubspot connects to HubSpot CRM: contact search by phone for
// screen-pop, and call logging as Call engagements associated with the
// matched contact. Click-to-dial uses HubSpot's Calling Extensions SDK in a
// web-admin panel that calls our click_to_dial API.
//
// Auth: a private app access token (single portal, simplest on-site), or
// OAuth with a refresh token (public app).
package hubspot

import (
	"context"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

const id = "hubspot"

// Manifest describes the connector.
var Manifest = connector.Manifest{
	ID:          id,
	Name:        "HubSpot",
	Category:    "crm",
	Description: "Screen-pop of HubSpot contacts by caller number, and every call logged as a Call engagement on the contact.",
	Capabilities: []connector.Capability{
		connector.CapContactLookup, connector.CapCallLogging, connector.CapClickToDial,
	},
	Fields: []connector.Field{
		{Name: "auth_mode", Label: "Authentication", Type: connector.FieldEnum, Enum: []string{"private_app", "oauth"}, Default: "private_app"},
		{Name: "access_token", Label: "Private app access token", Type: connector.FieldString, Secret: true,
			RequiredWhen: map[string]string{"auth_mode": "private_app"}},
		{Name: "client_id", Label: "OAuth client id", Type: connector.FieldString, RequiredWhen: map[string]string{"auth_mode": "oauth"}},
		{Name: "client_secret", Label: "OAuth client secret", Type: connector.FieldString, Secret: true,
			RequiredWhen: map[string]string{"auth_mode": "oauth"}},
		{Name: "refresh_token", Label: "OAuth refresh token", Type: connector.FieldString, Secret: true,
			RequiredWhen: map[string]string{"auth_mode": "oauth"}},
		{Name: "portal_id", Label: "Portal (Hub) id", Type: connector.FieldString,
			Help: "Used for record links; read from the account when empty"},
		{Name: "api_base", Label: "API base URL", Type: connector.FieldURL, HTTPSOnly: true, Default: "https://api.hubapi.com"},
		{Name: "app_base", Label: "App URL for record links", Type: connector.FieldURL, HTTPSOnly: true, Default: "https://app.hubspot.com",
			Help: "https://app-eu1.hubspot.com for EU-hosted accounts"},
		{Name: "log_calls", Label: "Log calls", Type: connector.FieldBool, Default: true},
		{Name: "log_internal_calls", Label: "Also log internal calls", Type: connector.FieldBool, Default: false},
	},
	UserLinks: "HubSpot owner id; becomes the call's owner",
	Egress:    []string{"api.hubapi.com:443"},
	Docs: "Create a private app with scopes crm.objects.contacts.read, crm.objects.contacts.write (call associations) " +
		"and crm.objects.owners.read, then paste its access token.",
}

// Register adds the connector to r.
func Register(r *connector.Registry) { r.Register(Manifest, New) }

// Conn is one HubSpot connection.
type Conn struct {
	cfg    connector.Config
	deps   connector.Deps
	tokens *connector.TokenCache
	mu     sync.Mutex
	portal string
}

// New builds a connector from config.
func New(cfg connector.Config, deps connector.Deps) (connector.Connector, error) {
	c := &Conn{cfg: cfg, deps: deps, portal: cfg.String("portal_id")}
	for _, f := range []string{"api_base", "app_base"} {
		if _, err := connector.CheckURL(c.base(f), true); err != nil {
			return nil, connector.Errf(connector.KindConfig, "%s %v", f, err)
		}
	}
	if c.portal != "" && !digits.MatchString(c.portal) {
		return nil, connector.Errf(connector.KindConfig, "portal_id must be digits")
	}
	c.tokens = &connector.TokenCache{Fetch: c.fetchToken, Now: deps.Now}
	return c, nil
}

var digits = regexp.MustCompile(`^[0-9]{1,20}$`)

func (c *Conn) base(field string) string {
	if v := c.cfg.String(field); v != "" {
		return strings.TrimRight(v, "/")
	}
	if field == "app_base" {
		return "https://app.hubspot.com"
	}
	return "https://api.hubapi.com"
}

func (c *Conn) now() time.Time {
	if c.deps.Now != nil {
		return c.deps.Now()
	}
	return time.Now()
}

func (c *Conn) fetchToken(ctx context.Context) (connector.Token, error) {
	if c.cfg.String("auth_mode") != "oauth" {
		// Private app tokens do not expire.
		return connector.Token{Value: c.cfg.Secrets["access_token"], Expires: c.now().Add(24 * time.Hour)}, nil
	}
	form := url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {c.cfg.String("client_id")},
		"client_secret": {c.cfg.Secrets["client_secret"]},
		"refresh_token": {c.cfg.Secrets["refresh_token"]},
	}
	var tr struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	_, err := connector.Do(ctx, c.deps.HTTP, connector.Request{Method: "POST", URL: c.base("api_base") + "/oauth/v1/token", Form: form, Out: &tr})
	if e, ok := err.(*connector.Error); ok && e.Status == 400 {
		e.Kind = connector.KindAuth
	}
	if err != nil {
		return connector.Token{}, err
	}
	if tr.ExpiresIn <= 0 {
		tr.ExpiresIn = 1800
	}
	return connector.Token{Value: tr.AccessToken, Expires: c.now().Add(time.Duration(tr.ExpiresIn) * time.Second)}, nil
}

func (c *Conn) api(ctx context.Context, method, path string, body, out any) error {
	return connector.WithToken(ctx, c.tokens, func(tok connector.Token) error {
		_, err := connector.Do(ctx, c.deps.HTTP, connector.Request{
			Method: method, URL: c.base("api_base") + path, Header: connector.Bearer(tok.Value), JSON: body, Out: out})
		return err
	})
}

// Check reads the account details (also learns the portal id).
func (c *Conn) Check(ctx context.Context) (string, error) {
	p, err := c.portalID(ctx, true)
	if err != nil {
		return "", err
	}
	return "connected to portal " + p, nil
}

func (c *Conn) portalID(ctx context.Context, force bool) (string, error) {
	c.mu.Lock()
	p := c.portal
	c.mu.Unlock()
	if p != "" && !force {
		return p, nil
	}
	var acct struct {
		PortalID int64 `json:"portalId"`
	}
	if err := c.api(ctx, "GET", "/account-info/v3/details", nil, &acct); err != nil {
		return "", err
	}
	p = strconv.FormatInt(acct.PortalID, 10)
	c.mu.Lock()
	c.portal = p
	c.mu.Unlock()
	return p, nil
}

type filter struct {
	PropertyName string `json:"propertyName"`
	Operator     string `json:"operator"`
	Value        string `json:"value"`
}

type filterGroup struct {
	Filters []filter `json:"filters"`
}

// searchBody matches the stored phone either exactly (E.164) or on
// HubSpot's calculated, punctuation-free phone properties, which hold the
// number without its country code.
func searchBody(p connector.Phone) map[string]any {
	groups := []filterGroup{
		{Filters: []filter{{"phone", "EQ", p.E164}}},
		{Filters: []filter{{"mobilephone", "EQ", p.E164}}},
	}
	if p.National != "" {
		groups = append(groups,
			filterGroup{Filters: []filter{{"hs_searchable_calculated_phone_number", "EQ", p.National}}},
			filterGroup{Filters: []filter{{"hs_searchable_calculated_mobile_number", "EQ", p.National}}},
		)
	}
	return map[string]any{
		"filterGroups": groups,
		"properties":   []string{"firstname", "lastname", "email", "phone", "mobilephone", "company", "hubspot_owner_id"},
		"limit":        10,
	}
}

type object struct {
	ID         string            `json:"id"`
	Properties map[string]string `json:"properties"`
}

// LookupContacts searches contacts by phone.
func (c *Conn) LookupContacts(ctx context.Context, p connector.Phone) ([]connector.Contact, error) {
	var res struct {
		Results []object `json:"results"`
	}
	if err := c.api(ctx, "POST", "/crm/v3/objects/contacts/search", searchBody(p), &res); err != nil {
		return nil, err
	}
	portal, _ := c.portalID(ctx, false)
	out := make([]connector.Contact, 0, len(res.Results))
	for _, o := range res.Results {
		if !digits.MatchString(o.ID) {
			continue
		}
		pr := o.Properties
		name := strings.TrimSpace(pr["firstname"] + " " + pr["lastname"])
		if name == "" {
			name = pr["email"]
		}
		ct := connector.Contact{
			Connector: id, ConnectionID: c.cfg.ConnectionID, ExternalID: o.ID, Type: "contact",
			DisplayName: name, Company: pr["company"], Email: pr["email"],
			Phone: firstNonEmpty(pr["phone"], pr["mobilephone"]), OwnerID: pr["hubspot_owner_id"],
		}
		if portal != "" {
			ct.URL = c.base("app_base") + "/contacts/" + portal + "/record/0-1/" + o.ID
		}
		out = append(out, ct)
	}
	return out, nil
}

func firstNonEmpty(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}

// assocCallToContact is HubSpot's default association type id for call -> contact.
const assocCallToContact = 194

// LogCall creates a Call engagement. hs_call_external_id carries our call
// id; a search on it first makes retries idempotent.
func (c *Conn) LogCall(ctx context.Context, rec connector.CallRecord) (string, error) {
	if rec.Direction == connector.DirInternal && !c.cfg.Bool("log_internal_calls") {
		return "", nil
	}
	var found struct {
		Results []object `json:"results"`
	}
	err := c.api(ctx, "POST", "/crm/v3/objects/calls/search", map[string]any{
		"filterGroups": []filterGroup{{Filters: []filter{{"hs_call_external_id", "EQ", rec.CallID}}}},
		"properties":   []string{"hs_call_external_id"}, "limit": 1,
	}, &found)
	if err != nil {
		return "", err
	}
	if len(found.Results) > 0 {
		return found.Results[0].ID, nil
	}
	dir := "INBOUND"
	if rec.Direction == connector.DirOutbound {
		dir = "OUTBOUND"
	}
	status := map[string]string{
		connector.OutcomeAnswered: "COMPLETED", connector.OutcomeMissed: "NO_ANSWER",
		connector.OutcomeBusy: "BUSY", connector.OutcomeFailed: "FAILED",
	}[rec.Outcome]
	if status == "" {
		status = "COMPLETED"
	}
	props := map[string]string{
		"hs_timestamp":        rec.StartedAt.UTC().Format(time.RFC3339),
		"hs_call_title":       title(rec),
		"hs_call_body":        body(rec),
		"hs_call_direction":   dir,
		"hs_call_duration":    strconv.Itoa(rec.TalkSec * 1000),
		"hs_call_from_number": rec.FromNumber,
		"hs_call_to_number":   rec.ToNumber,
		"hs_call_status":      status,
		"hs_call_external_id": rec.CallID,
	}
	if digits.MatchString(rec.OwnerExternalID) {
		props["hubspot_owner_id"] = rec.OwnerExternalID
	}
	req := map[string]any{"properties": props}
	if ct := rec.Contact; ct != nil && ct.Type == "contact" && digits.MatchString(ct.ExternalID) {
		req["associations"] = []map[string]any{{
			"to":    map[string]string{"id": ct.ExternalID},
			"types": []map[string]any{{"associationCategory": "HUBSPOT_DEFINED", "associationTypeId": assocCallToContact}},
		}}
	}
	var created object
	if err := c.api(ctx, "POST", "/crm/v3/objects/calls", req, &created); err != nil {
		return "", err
	}
	if created.ID == "" {
		return "", connector.Errf(connector.KindUpstream, "call create returned no id")
	}
	return created.ID, nil
}

func title(r connector.CallRecord) string {
	switch {
	case r.Direction == connector.DirInbound && r.Outcome == connector.OutcomeMissed:
		return "Missed call from " + r.FromNumber
	case r.Direction == connector.DirInbound:
		return "Inbound call from " + r.FromNumber
	case r.Direction == connector.DirOutbound:
		return "Outbound call to " + r.ToNumber
	}
	return "Internal call"
}

func body(r connector.CallRecord) string {
	s := fmt.Sprintf("ZenConnect call %s. Outcome: %s. Talk time: %ds.", r.CallID, r.Outcome, r.TalkSec)
	if r.Extension != "" {
		s += " Extension: " + r.Extension + "."
	}
	return s
}
