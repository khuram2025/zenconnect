// Package teams connects to Microsoft Teams through Microsoft Graph:
//
//   - presence to Teams: while a linked user is on a ZenConnect call, their
//     Teams status shows Busy / In a call (setPresence with an application
//     session); it is cleared when the call ends;
//   - presence from Teams: the engine polls linked users' Teams presence so
//     routing and the agent desktop can see who is in a Teams meeting;
//   - missed-call notifications posted to a Teams channel through a
//     Workflows (Power Automate) webhook.
//
// Teams calling itself (Direct Routing) is not a connector concern: it needs
// a Microsoft-certified SBC in front of the phone system.
package teams

import (
	"context"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

const id = "teams"

// Manifest describes the connector.
var Manifest = connector.Manifest{
	ID:          id,
	Name:        "Microsoft Teams",
	Category:    "collaboration",
	Description: "Two-way presence between ZenConnect phones and Teams, and missed-call alerts in a Teams channel.",
	Capabilities: []connector.Capability{
		connector.CapPresencePublish, connector.CapPresenceRead, connector.CapMissedCallNotify,
	},
	Fields: []connector.Field{
		{Name: "directory_id", Label: "Directory (tenant) id", Type: connector.FieldString, Required: true},
		{Name: "client_id", Label: "Application (client) id", Type: connector.FieldString, Required: true},
		{Name: "client_secret", Label: "Client secret", Type: connector.FieldString, Secret: true, Required: true},
		{Name: "presence_sync", Label: "Presence sync", Type: connector.FieldEnum,
			Enum: []string{"off", "to_teams", "from_teams", "both"}, Default: "both"},
		{Name: "missed_call_webhook_url", Label: "Missed-call Workflows URL", Type: connector.FieldURL, Secret: true, HTTPSOnly: true,
			Help: "Teams Workflows 'Post to a channel when a webhook request is received' URL; leave empty to turn off"},
		{Name: "login_base", Label: "Sign-in endpoint", Type: connector.FieldURL, HTTPSOnly: true, Default: "https://login.microsoftonline.com"},
		{Name: "graph_base", Label: "Graph endpoint", Type: connector.FieldURL, HTTPSOnly: true, Default: "https://graph.microsoft.com/v1.0"},
	},
	UserLinks: "Microsoft Entra user object id (GUID) of the person who uses the extension",
	Egress:    []string{"login.microsoftonline.com:443", "graph.microsoft.com:443", "<region>.logic.azure.com:443 (missed-call alerts)"},
	Docs: "Register an app in Microsoft Entra with application permissions Presence.ReadWrite.All (and Presence.Read.All), " +
		"grant admin consent and create a client secret.",
}

// Register adds the connector to r.
func Register(r *connector.Registry) { r.Register(Manifest, New) }

// Conn is one Teams connection.
type Conn struct {
	cfg    connector.Config
	deps   connector.Deps
	tokens *connector.TokenCache
}

var guidRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// New builds a connector from config.
func New(cfg connector.Config, deps connector.Deps) (connector.Connector, error) {
	c := &Conn{cfg: cfg, deps: deps}
	if d := cfg.String("directory_id"); !guidRe.MatchString(d) && !regexp.MustCompile(`^[a-z0-9.-]+\.[a-z]{2,}$`).MatchString(d) {
		return nil, connector.Errf(connector.KindConfig, "directory_id must be a GUID or a verified domain")
	}
	for _, f := range []string{"login_base", "graph_base"} {
		if _, err := connector.CheckURL(c.base(f), true); err != nil {
			return nil, connector.Errf(connector.KindConfig, "%s %v", f, err)
		}
	}
	if u := cfg.Secrets["missed_call_webhook_url"]; u != "" {
		if _, err := connector.CheckURL(u, true); err != nil {
			return nil, connector.Errf(connector.KindConfig, "missed_call_webhook_url %v", err)
		}
	}
	c.tokens = &connector.TokenCache{Fetch: c.fetchToken, Now: deps.Now}
	return c, nil
}

func (c *Conn) base(f string) string {
	if v := c.cfg.String(f); v != "" {
		return strings.TrimRight(v, "/")
	}
	if f == "login_base" {
		return "https://login.microsoftonline.com"
	}
	return "https://graph.microsoft.com/v1.0"
}

func (c *Conn) now() time.Time {
	if c.deps.Now != nil {
		return c.deps.Now()
	}
	return time.Now()
}

func (c *Conn) fetchToken(ctx context.Context) (connector.Token, error) {
	form := url.Values{
		"client_id":     {c.cfg.String("client_id")},
		"client_secret": {c.cfg.Secrets["client_secret"]},
		"grant_type":    {"client_credentials"},
		// The .default scope of the Graph resource, derived from graph_base
		// so national clouds work.
		"scope": {graphResource(c.base("graph_base")) + "/.default"},
	}
	var tr struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	endpoint := c.base("login_base") + "/" + url.PathEscape(c.cfg.String("directory_id")) + "/oauth2/v2.0/token"
	_, err := connector.Do(ctx, c.deps.HTTP, connector.Request{Method: "POST", URL: endpoint, Form: form, Out: &tr})
	if e, ok := err.(*connector.Error); ok && (e.Status == 400 || e.Status == 401) {
		e.Kind = connector.KindAuth
	}
	if err != nil {
		return connector.Token{}, err
	}
	if tr.ExpiresIn <= 0 {
		tr.ExpiresIn = 3599
	}
	return connector.Token{Value: tr.AccessToken, Expires: c.now().Add(time.Duration(tr.ExpiresIn) * time.Second)}, nil
}

func graphResource(graphBase string) string {
	u, err := url.Parse(graphBase)
	if err != nil {
		return "https://graph.microsoft.com"
	}
	return u.Scheme + "://" + u.Host
}

func (c *Conn) graph(ctx context.Context, method, path string, body, out any) error {
	return connector.WithToken(ctx, c.tokens, func(tok connector.Token) error {
		_, err := connector.Do(ctx, c.deps.HTTP, connector.Request{
			Method: method, URL: c.base("graph_base") + path, Header: connector.Bearer(tok.Value), JSON: body, Out: out})
		return err
	})
}

// Check obtains an app token, which proves the directory, app id and secret.
func (c *Conn) Check(ctx context.Context) (string, error) {
	c.tokens.Invalidate()
	if _, err := c.tokens.Get(ctx); err != nil {
		return "", err
	}
	return "signed in to Microsoft Entra as the app", nil
}

func (c *Conn) syncMode() string {
	if m := c.cfg.String("presence_sync"); m != "" {
		return m
	}
	return "both"
}

// SyncsTo reports whether ZenConnect state is pushed to Teams.
func (c *Conn) SyncsTo() bool { m := c.syncMode(); return m == "to_teams" || m == "both" }

// SyncsFrom reports whether Teams presence is read.
func (c *Conn) SyncsFrom() bool { m := c.syncMode(); return m == "from_teams" || m == "both" }

// teamsState maps a ZenConnect state to one of the availability/activity
// pairs setPresence accepts. ok=false means "clear our session" so the
// user's own Teams presence shows again.
func teamsState(p connector.Presence) (availability, activity string, ok bool) {
	switch {
	case p.Activity == "in_a_call" || p.Availability == "busy":
		return "Busy", "InACall", true
	case p.Availability == "do_not_disturb":
		return "DoNotDisturb", "Presenting", true
	case p.Availability == "away":
		return "Away", "Away", true
	}
	return "", "", false
}

// PublishPresence sets or clears the app's presence session for a user.
func (c *Conn) PublishPresence(ctx context.Context, userID string, p connector.Presence) error {
	if !c.SyncsTo() {
		return nil
	}
	if !guidRe.MatchString(userID) {
		return connector.Errf(connector.KindInvalid, "Teams user id must be an Entra object id (GUID)")
	}
	session := c.cfg.String("client_id")
	if av, act, ok := teamsState(p); ok {
		return c.graph(ctx, "POST", "/users/"+userID+"/presence/setPresence", map[string]string{
			"sessionId": session, "availability": av, "activity": act, "expirationDuration": "PT1H",
		}, nil)
	}
	return c.graph(ctx, "POST", "/users/"+userID+"/presence/clearPresence", map[string]string{"sessionId": session}, nil)
}

// ReadPresence reads presence for up to 650 users per request.
func (c *Conn) ReadPresence(ctx context.Context, userIDs []string) (map[string]connector.Presence, error) {
	out := map[string]connector.Presence{}
	if !c.SyncsFrom() {
		return out, nil
	}
	var ids []string
	for _, u := range userIDs {
		if guidRe.MatchString(u) {
			ids = append(ids, strings.ToLower(u))
		}
	}
	for len(ids) > 0 {
		n := min(len(ids), 650)
		var res struct {
			Value []struct {
				ID           string `json:"id"`
				Availability string `json:"availability"`
				Activity     string `json:"activity"`
			} `json:"value"`
		}
		if err := c.graph(ctx, "POST", "/communications/getPresencesByUserId", map[string]any{"ids": ids[:n]}, &res); err != nil {
			return nil, err
		}
		for _, v := range res.Value {
			out[strings.ToLower(v.ID)] = fromTeams(v.Availability, v.Activity)
		}
		ids = ids[n:]
	}
	return out, nil
}

func fromTeams(av, act string) connector.Presence {
	p := connector.Presence{Availability: "unknown", Activity: snake(act)}
	switch av {
	case "Available", "AvailableIdle":
		p.Availability = "available"
	case "Busy", "BusyIdle":
		p.Availability = "busy"
	case "DoNotDisturb":
		p.Availability = "do_not_disturb"
	case "Away", "BeRightBack":
		p.Availability = "away"
	case "Offline":
		p.Availability = "offline"
	}
	return p
}

// snake turns "InAConferenceCall" into "in_a_conference_call".
func snake(s string) string {
	var b strings.Builder
	for i, r := range s {
		if r >= 'A' && r <= 'Z' {
			if i > 0 {
				b.WriteByte('_')
			}
			b.WriteRune(r + ('a' - 'A'))
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// NotifyMissedCall posts an Adaptive Card to the Workflows webhook.
func (c *Conn) NotifyMissedCall(ctx context.Context, rec connector.CallRecord) error {
	hook := c.cfg.Secrets["missed_call_webhook_url"]
	if hook == "" {
		return nil
	}
	who := rec.FromNumber
	if rec.FromName != "" {
		who = rec.FromName + " (" + rec.FromNumber + ")"
	}
	if rec.Contact != nil && rec.Contact.DisplayName != "" {
		who = rec.Contact.DisplayName + " (" + rec.FromNumber + ")"
	}
	facts := []map[string]string{
		{"title": "From", "value": who},
		{"title": "To", "value": rec.ToNumber},
		{"title": "Time", "value": rec.StartedAt.UTC().Format("2006-01-02 15:04 UTC")},
	}
	card := map[string]any{
		"$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
		"type":    "AdaptiveCard", "version": "1.4",
		"body": []any{
			map[string]any{"type": "TextBlock", "text": "Missed call", "weight": "Bolder", "size": "Medium"},
			map[string]any{"type": "FactSet", "facts": facts},
		},
	}
	if rec.Contact != nil && rec.Contact.URL != "" {
		card["actions"] = []any{map[string]string{"type": "Action.OpenUrl", "title": "Open record", "url": rec.Contact.URL}}
	}
	_, err := connector.Do(ctx, c.deps.HTTP, connector.Request{Method: "POST", URL: hook, JSON: map[string]any{
		"type": "message",
		"attachments": []any{map[string]any{
			"contentType": "application/vnd.microsoft.card.adaptive", "content": card,
		}},
	}})
	if err != nil {
		return fmt.Errorf("missed-call webhook: %w", err)
	}
	return nil
}
