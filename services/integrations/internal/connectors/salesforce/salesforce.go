// Package salesforce connects to Salesforce (Sales Cloud and Service
// Cloud) over the REST API: phone lookup with SOSL for screen-pop, and call
// logging as completed Task records (TaskSubtype "Call"), which is what
// Salesforce's own CTI adapters write. Click-to-dial comes from an Open CTI
// softphone panel served by web-admin that calls our click_to_dial API.
//
// Auth: OAuth 2.0 client credentials flow (an External Client App or
// Connected App with a run-as user) or the JWT bearer flow (certificate).
package salesforce

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

const id = "salesforce"

// Manifest describes the connector.
var Manifest = connector.Manifest{
	ID:          id,
	Name:        "Salesforce",
	Category:    "crm",
	Description: "Screen-pop of Contacts, Leads and Accounts by caller number, and every call logged as a completed Task on the matched record.",
	Capabilities: []connector.Capability{
		connector.CapContactLookup, connector.CapCallLogging, connector.CapClickToDial,
	},
	Fields: []connector.Field{
		{Name: "instance_url", Label: "My Domain URL", Type: connector.FieldURL, Required: true, HTTPSOnly: true,
			Help: "e.g. https://acme.my.salesforce.com"},
		{Name: "auth_mode", Label: "Authentication", Type: connector.FieldEnum, Enum: []string{"client_credentials", "jwt_bearer"},
			Default: "client_credentials"},
		{Name: "client_id", Label: "Consumer key", Type: connector.FieldString, Required: true},
		{Name: "client_secret", Label: "Consumer secret", Type: connector.FieldString, Secret: true,
			RequiredWhen: map[string]string{"auth_mode": "client_credentials"}},
		{Name: "username", Label: "Integration user name", Type: connector.FieldString,
			RequiredWhen: map[string]string{"auth_mode": "jwt_bearer"}},
		{Name: "private_key_pem", Label: "Private key (PEM)", Type: connector.FieldText, Secret: true,
			RequiredWhen: map[string]string{"auth_mode": "jwt_bearer"}},
		{Name: "login_url", Label: "Login URL (JWT audience)", Type: connector.FieldURL, HTTPSOnly: true,
			Default: "https://login.salesforce.com", Help: "https://test.salesforce.com for sandboxes"},
		{Name: "api_version", Label: "API version", Type: connector.FieldString, Default: "v62.0"},
		{Name: "log_calls", Label: "Log calls as Tasks", Type: connector.FieldBool, Default: true},
		{Name: "log_internal_calls", Label: "Also log internal calls", Type: connector.FieldBool, Default: false},
	},
	UserLinks: "Salesforce user id (starts with 005); becomes the Task owner",
	Egress:    []string{"<your-domain>.my.salesforce.com:443", "login.salesforce.com:443 (JWT bearer only)"},
	Docs: "Create an External Client App with OAuth scopes api and refresh_token, enable the client credentials flow and set a run-as user " +
		"with read access to Contacts, Leads, Accounts and create access to Tasks.",
}

// Register adds the connector to r.
func Register(r *connector.Registry) { r.Register(Manifest, New) }

// Conn is one Salesforce connection.
type Conn struct {
	cfg    connector.Config
	deps   connector.Deps
	tokens *connector.TokenCache
	key    *rsa.PrivateKey
}

// New builds a connector from config.
func New(cfg connector.Config, deps connector.Deps) (connector.Connector, error) {
	c := &Conn{cfg: cfg, deps: deps}
	if _, err := connector.CheckURL(cfg.String("instance_url"), true); err != nil {
		return nil, connector.Errf(connector.KindConfig, "instance_url %v", err)
	}
	if !regexp.MustCompile(`^v\d{2,3}\.0$`).MatchString(c.apiVersion()) {
		return nil, connector.Errf(connector.KindConfig, "api_version must look like v62.0")
	}
	if cfg.String("auth_mode") == "jwt_bearer" {
		k, err := parseKey(cfg.Secrets["private_key_pem"])
		if err != nil {
			return nil, connector.Errf(connector.KindConfig, "private_key_pem: %v", err)
		}
		c.key = k
	}
	c.tokens = &connector.TokenCache{Fetch: c.fetchToken, Now: deps.Now}
	return c, nil
}

func (c *Conn) apiVersion() string {
	if v := c.cfg.String("api_version"); v != "" {
		return v
	}
	return "v62.0"
}

func parseKey(p string) (*rsa.PrivateKey, error) {
	blk, _ := pem.Decode([]byte(p))
	if blk == nil {
		return nil, fmt.Errorf("not PEM")
	}
	if k, err := x509.ParsePKCS1PrivateKey(blk.Bytes); err == nil {
		return k, nil
	}
	k, err := x509.ParsePKCS8PrivateKey(blk.Bytes)
	if err != nil {
		return nil, fmt.Errorf("not an RSA private key")
	}
	rk, ok := k.(*rsa.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("not an RSA private key")
	}
	return rk, nil
}

type tokenResp struct {
	AccessToken string `json:"access_token"`
	InstanceURL string `json:"instance_url"`
}

func (c *Conn) now() time.Time {
	if c.deps.Now != nil {
		return c.deps.Now()
	}
	return time.Now()
}

func (c *Conn) fetchToken(ctx context.Context) (connector.Token, error) {
	form := url.Values{}
	var endpoint string
	if c.key != nil {
		aud := strings.TrimRight(c.cfg.String("login_url"), "/")
		if aud == "" {
			aud = "https://login.salesforce.com"
		}
		assertion, err := c.jwtAssertion(aud)
		if err != nil {
			return connector.Token{}, err
		}
		endpoint = aud + "/services/oauth2/token"
		form.Set("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer")
		form.Set("assertion", assertion)
	} else {
		endpoint = connector.JoinURL(c.cfg.String("instance_url"), "/services/oauth2/token")
		form.Set("grant_type", "client_credentials")
		form.Set("client_id", c.cfg.String("client_id"))
		form.Set("client_secret", c.cfg.Secrets["client_secret"])
	}
	var tr tokenResp
	_, err := connector.Do(ctx, c.deps.HTTP, connector.Request{Method: "POST", URL: endpoint, Form: form, Out: &tr})
	if err != nil {
		// Salesforce answers bad credentials with 400 invalid_grant/invalid_client.
		if e, ok := err.(*connector.Error); ok && e.Status == 400 {
			e.Kind = connector.KindAuth
		}
		return connector.Token{}, err
	}
	inst := tr.InstanceURL
	if inst == "" {
		inst = c.cfg.String("instance_url")
	}
	if _, err := connector.CheckURL(inst, true); err != nil {
		return connector.Token{}, connector.Errf(connector.KindUpstream, "token response instance_url %v", err)
	}
	// Salesforce does not return expires_in; sessions last at least 15
	// minutes by org policy. A 401 refreshes earlier.
	return connector.Token{Value: tr.AccessToken, Expires: c.now().Add(30 * time.Minute),
		Extra: map[string]string{"instance_url": strings.TrimRight(inst, "/")}}, nil
}

func (c *Conn) jwtAssertion(aud string) (string, error) {
	h, _ := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT"})
	p, _ := json.Marshal(map[string]any{
		"iss": c.cfg.String("client_id"), "sub": c.cfg.String("username"), "aud": aud,
		"exp": c.now().Add(3 * time.Minute).Unix(),
	})
	signing := base64.RawURLEncoding.EncodeToString(h) + "." + base64.RawURLEncoding.EncodeToString(p)
	sum := sha256.Sum256([]byte(signing))
	sig, err := rsa.SignPKCS1v15(rand.Reader, c.key, crypto.SHA256, sum[:])
	if err != nil {
		return "", connector.Errf(connector.KindConfig, "sign JWT: %v", err)
	}
	return signing + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

// api calls the REST API under /services/data/<version>/.
func (c *Conn) api(ctx context.Context, method, path string, q url.Values, body, out any) error {
	return connector.WithToken(ctx, c.tokens, func(tok connector.Token) error {
		u := tok.Extra["instance_url"] + "/services/data/" + c.apiVersion() + path
		if len(q) > 0 {
			u += "?" + q.Encode()
		}
		_, err := connector.Do(ctx, c.deps.HTTP, connector.Request{
			Method: method, URL: u, Header: connector.Bearer(tok.Value), JSON: body, Out: out})
		return err
	})
}

// Check fetches API limits, which needs a valid session.
func (c *Conn) Check(ctx context.Context) (string, error) {
	var limits map[string]struct {
		Max       int `json:"Max"`
		Remaining int `json:"Remaining"`
	}
	if err := c.api(ctx, "GET", "/limits", nil, nil, &limits); err != nil {
		return "", err
	}
	if l, ok := limits["DailyApiRequests"]; ok {
		return fmt.Sprintf("connected; %d of %d daily API requests left", l.Remaining, l.Max), nil
	}
	return "connected", nil
}

type record struct {
	Attributes struct {
		Type string `json:"type"`
	} `json:"attributes"`
	ID          string `json:"Id"`
	Name        string `json:"Name"`
	Email       string `json:"Email"`
	Phone       string `json:"Phone"`
	MobilePhone string `json:"MobilePhone"`
	Company     string `json:"Company"`
	OwnerID     string `json:"OwnerId"`
	AccountID   string `json:"AccountId"`
	Account     *struct {
		Name string `json:"Name"`
	} `json:"Account"`
}

// sosl builds the phone search. Terms are digits only, so nothing needs
// escaping; SOSL's phone-field search ignores punctuation in stored values.
func sosl(p connector.Phone) string {
	terms := []string{}
	for _, v := range p.Variants() {
		v = strings.TrimPrefix(v, "+")
		if len(v) >= 6 {
			terms = append(terms, `"`+v+`"`)
		}
	}
	return "FIND {" + strings.Join(dedupe(terms), " OR ") + "} IN PHONE FIELDS RETURNING " +
		"Contact(Id, Name, Email, Phone, MobilePhone, OwnerId, AccountId, Account.Name), " +
		"Lead(Id, Name, Email, Phone, MobilePhone, Company, OwnerId WHERE IsConverted = false), " +
		"Account(Id, Name, Phone, OwnerId) LIMIT 10"
}

func dedupe(in []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

var rank = map[string]int{"Contact": 0, "Lead": 1, "Account": 2}

// LookupContacts runs a SOSL phone search.
func (c *Conn) LookupContacts(ctx context.Context, p connector.Phone) ([]connector.Contact, error) {
	var res struct {
		SearchRecords []record `json:"searchRecords"`
	}
	if err := c.api(ctx, "GET", "/search/", url.Values{"q": {sosl(p)}}, nil, &res); err != nil {
		return nil, err
	}
	tok, _ := c.tokens.Get(ctx)
	base := tok.Extra["instance_url"]
	out := make([]connector.Contact, 0, len(res.SearchRecords))
	for _, r := range res.SearchRecords {
		typ := r.Attributes.Type
		if _, ok := rank[typ]; !ok || !validID(r.ID) {
			continue
		}
		ct := connector.Contact{
			Connector: id, ConnectionID: c.cfg.ConnectionID, ExternalID: r.ID, Type: strings.ToLower(typ),
			DisplayName: r.Name, Email: r.Email, Phone: firstNonEmpty(r.Phone, r.MobilePhone), OwnerID: r.OwnerID,
			URL: base + "/lightning/r/" + typ + "/" + r.ID + "/view",
		}
		switch {
		case r.Account != nil:
			ct.Company = r.Account.Name
		case typ == "Lead":
			ct.Company = r.Company
		}
		out = append(out, ct)
	}
	// Contacts first, then leads, then accounts; stable within a type.
	sort.SliceStable(out, func(i, j int) bool { return rank[titleCase(out[i].Type)] < rank[titleCase(out[j].Type)] })
	return out, nil
}

func titleCase(s string) string {
	if s == "" {
		return s
	}
	return strings.ToUpper(s[:1]) + s[1:]
}

func firstNonEmpty(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}

var idRe = regexp.MustCompile(`^[a-zA-Z0-9]{15}([a-zA-Z0-9]{3})?$`)

func validID(s string) bool { return idRe.MatchString(s) }

var callIDRe = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,100}$`)

// LogCall creates a completed Task. CallObject holds our call id, which
// makes the write idempotent: an existing Task with that CallObject wins.
func (c *Conn) LogCall(ctx context.Context, rec connector.CallRecord) (string, error) {
	if !callIDRe.MatchString(rec.CallID) {
		return "", connector.Errf(connector.KindInvalid, "call id has unexpected characters")
	}
	if rec.Direction == connector.DirInternal && !c.cfg.Bool("log_internal_calls") {
		return "", nil
	}
	var q struct {
		Records []struct {
			ID string `json:"Id"`
		} `json:"records"`
	}
	soql := "SELECT Id FROM Task WHERE CallObject = '" + rec.CallID + "' LIMIT 1"
	if err := c.api(ctx, "GET", "/query/", url.Values{"q": {soql}}, nil, &q); err != nil {
		return "", err
	}
	if len(q.Records) > 0 {
		return q.Records[0].ID, nil
	}
	task := map[string]any{
		"Subject":               subject(rec),
		"TaskSubtype":           "Call",
		"Status":                "Completed",
		"Priority":              "Normal",
		"CallType":              map[string]string{connector.DirInbound: "Inbound", connector.DirOutbound: "Outbound"}[rec.Direction],
		"CallDurationInSeconds": rec.TalkSec,
		"CallObject":            rec.CallID,
		"CallDisposition":       rec.Outcome,
		"ActivityDate":          rec.StartedAt.UTC().Format("2006-01-02"),
		"Description":           description(rec),
	}
	if task["CallType"] == "" {
		task["CallType"] = "Internal"
	}
	if ct := rec.Contact; ct != nil && validID(ct.ExternalID) {
		switch ct.Type {
		case "contact", "lead":
			task["WhoId"] = ct.ExternalID
		case "account":
			task["WhatId"] = ct.ExternalID
		}
	}
	if validID(rec.OwnerExternalID) {
		task["OwnerId"] = rec.OwnerExternalID
	}
	var created struct {
		ID      string `json:"id"`
		Success bool   `json:"success"`
	}
	if err := c.api(ctx, "POST", "/sobjects/Task/", nil, task, &created); err != nil {
		return "", err
	}
	if !created.Success || created.ID == "" {
		return "", connector.Errf(connector.KindUpstream, "Task create did not report success")
	}
	return created.ID, nil
}

func subject(r connector.CallRecord) string {
	switch {
	case r.Direction == connector.DirInbound && r.Outcome == connector.OutcomeMissed:
		return "Missed call from " + r.FromNumber
	case r.Direction == connector.DirInbound:
		return "Inbound call from " + r.FromNumber
	case r.Direction == connector.DirOutbound:
		return "Outbound call to " + r.ToNumber
	}
	return "Internal call " + r.FromNumber + " to " + r.ToNumber
}

func description(r connector.CallRecord) string {
	var b strings.Builder
	fmt.Fprintf(&b, "ZenConnect call %s\nFrom: %s", r.CallID, r.FromNumber)
	if r.FromName != "" {
		fmt.Fprintf(&b, " (%s)", r.FromName)
	}
	fmt.Fprintf(&b, "\nTo: %s\nStarted: %s\nOutcome: %s\nTalk time: %ds", r.ToNumber,
		r.StartedAt.UTC().Format(time.RFC3339), r.Outcome, r.TalkSec)
	if r.Extension != "" {
		fmt.Fprintf(&b, "\nExtension: %s", r.Extension)
	}
	if r.HangupCause != "" {
		fmt.Fprintf(&b, "\nHangup cause: %s", r.HangupCause)
	}
	if r.Recorded {
		b.WriteString("\nRecorded: yes")
	}
	return b.String()
}
