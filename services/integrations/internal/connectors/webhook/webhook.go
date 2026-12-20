// Package webhook is the generic connector that reaches any third party
// without custom code: Zapier, Make, n8n, Power Automate, an in-house CRM or
// a ticketing tool. It sends signed CloudEvents for calls, and can ask an
// HTTP endpoint to look up the caller for screen-pop.
//
// Signatures follow the Standard Webhooks spec (webhook-id,
// webhook-timestamp, webhook-signature: v1,<base64 HMAC-SHA256 of
// "id.timestamp.body">), so receivers can use its libraries.
package webhook

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/events"
)

const id = "webhook"

// Manifest describes the connector.
var Manifest = connector.Manifest{
	ID:          id,
	Name:        "Webhook (any system)",
	Category:    "automation",
	Description: "Signed call events to any HTTPS endpoint (Zapier, Make, n8n, Power Automate, in-house systems), and optional caller lookup from your own API.",
	Capabilities: []connector.Capability{
		connector.CapCallEvents, connector.CapCallLogging, connector.CapContactLookup, connector.CapTicketCreate,
	},
	Fields: []connector.Field{
		{Name: "url", Label: "Event URL", Type: connector.FieldURL, Required: true,
			Help: "Receives call.started, call.answered (live, best effort) and call.ended (retried until delivered)"},
		{Name: "signing_secret", Label: "Signing secret", Type: connector.FieldString, Secret: true, Required: true,
			Help: "whsec_ followed by base64, or any string of at least 24 characters"},
		{Name: "live_events", Label: "Send call.started and call.answered", Type: connector.FieldBool, Default: true},
		{Name: "log_calls", Label: "Send call.ended", Type: connector.FieldBool, Default: true},
		{Name: "log_internal_calls", Label: "Include internal calls", Type: connector.FieldBool, Default: false},
		{Name: "lookup_url", Label: "Caller lookup URL", Type: connector.FieldURL,
			Help: "Optional. GET with ?phone=+E164, signed; answer {\"matches\": [{\"id\", \"type\", \"display_name\", \"company\", \"email\", \"phone\", \"url\"}]}"},
		{Name: "ticket_url", Label: "Ticket URL (AI agents)", Type: connector.FieldURL,
			Help: "Optional. AI agents' create_ticket action POSTs a signed zc.integration.ticket.create event here; answer {\"id\", \"url\"}. The event id repeats on retries, so drop duplicates by it"},
	},
	Egress: []string{"the configured URLs"},
	Docs:   "Verify each request's webhook-signature with the signing secret and reject timestamps older than 5 minutes.",
}

// Register adds the connector to r.
func Register(r *connector.Registry) { r.Register(Manifest, New) }

// Conn is one webhook connection.
type Conn struct {
	cfg  connector.Config
	deps connector.Deps
	key  []byte
}

// New builds a connector from config.
func New(cfg connector.Config, deps connector.Deps) (connector.Connector, error) {
	if _, err := connector.CheckURL(cfg.String("url"), false); err != nil {
		return nil, connector.Errf(connector.KindConfig, "url %v", err)
	}
	if u := cfg.String("lookup_url"); u != "" {
		if _, err := connector.CheckURL(u, false); err != nil {
			return nil, connector.Errf(connector.KindConfig, "lookup_url %v", err)
		}
	}
	key, err := SecretKey(cfg.Secrets["signing_secret"])
	if err != nil {
		return nil, connector.Errf(connector.KindConfig, "signing_secret %v", err)
	}
	return &Conn{cfg: cfg, deps: deps, key: key}, nil
}

// SecretKey decodes a Standard Webhooks secret ("whsec_<base64>") or uses a
// plain string as the key.
func SecretKey(s string) ([]byte, error) {
	if rest, ok := strings.CutPrefix(s, "whsec_"); ok {
		k, err := base64.StdEncoding.DecodeString(rest)
		if err != nil || len(k) < 16 {
			return nil, errString("whsec_ secret is not valid base64 of at least 16 bytes")
		}
		return k, nil
	}
	if len(s) < 24 {
		return nil, errString("must be at least 24 characters")
	}
	return []byte(s), nil
}

type errString string

func (e errString) Error() string { return string(e) }

// Sign returns the webhook-signature header value.
func Sign(key []byte, msgID string, ts int64, body []byte) string {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(msgID + "." + strconv.FormatInt(ts, 10) + "."))
	m.Write(body)
	return "v1," + base64.StdEncoding.EncodeToString(m.Sum(nil))
}

func (c *Conn) now() time.Time {
	if c.deps.Now != nil {
		return c.deps.Now()
	}
	return time.Now()
}

func (c *Conn) headers(msgID string, body []byte) http.Header {
	ts := c.now().Unix()
	return http.Header{
		"Webhook-Id":        {msgID},
		"Webhook-Timestamp": {strconv.FormatInt(ts, 10)},
		"Webhook-Signature": {Sign(c.key, msgID, ts, body)},
	}
}

func (c *Conn) post(ctx context.Context, env any, msgID string) error {
	body, err := json.Marshal(env)
	if err != nil {
		return err
	}
	h := c.headers(msgID, body)
	h.Set("Content-Type", "application/cloudevents+json")
	_, err = connector.Do(ctx, c.deps.HTTP, connector.Request{Method: "POST", URL: c.cfg.String("url"), Header: h, Raw: body})
	return err
}

// Check sends a signed ping event.
func (c *Conn) Check(ctx context.Context) (string, error) {
	msgID := events.UUIDv7()
	err := c.post(ctx, map[string]any{
		"specversion": "1.0", "id": msgID, "type": "zc.integration.ping", "source": events.Source,
		"time": c.now().UTC(), "tenantid": c.cfg.TenantID, "datacontenttype": "application/json",
		"data": map[string]string{"connection_id": c.cfg.ConnectionID},
	}, msgID)
	if err != nil {
		return "", err
	}
	return "endpoint accepted a signed ping", nil
}

// DeliverCallEvent forwards call.started / call.answered.
func (c *Conn) DeliverCallEvent(ctx context.Context, ev connector.LiveCallEvent) error {
	if !c.cfg.Bool("live_events") {
		return nil
	}
	return c.post(ctx, map[string]any{
		"specversion": "1.0", "id": ev.ID, "type": ev.Type, "source": events.Source, "time": ev.Time,
		"tenantid": ev.TenantID, "correlationid": ev.CorrelationID, "datacontenttype": "application/json",
		"data": ev.Data,
	}, ev.ID)
}

// LogCall delivers zc.call.ended with the finished call. The message id is
// derived from the call id, so receivers can drop retried duplicates.
func (c *Conn) LogCall(ctx context.Context, rec connector.CallRecord) (string, error) {
	if rec.Direction == connector.DirInternal && !c.cfg.Bool("log_internal_calls") {
		return "", nil
	}
	msgID := "call-ended-" + rec.CallID
	err := c.post(ctx, map[string]any{
		"specversion": "1.0", "id": msgID, "type": "zc.call.ended", "source": events.Source, "time": rec.EndedAt.UTC(),
		"tenantid": c.cfg.TenantID, "correlationid": rec.CallID, "datacontenttype": "application/json",
		"dataschema": "zc.integration.call_record/v1", "data": rec,
	}, msgID)
	if err != nil {
		return "", err
	}
	return msgID, nil
}

// LookupContacts calls the customer's lookup endpoint, if configured.
func (c *Conn) LookupContacts(ctx context.Context, p connector.Phone) ([]connector.Contact, error) {
	lu := c.cfg.String("lookup_url")
	if lu == "" {
		return nil, nil
	}
	u, _ := url.Parse(lu)
	q := u.Query()
	q.Set("phone", p.E164)
	u.RawQuery = q.Encode()
	msgID := events.UUIDv7()
	var res struct {
		Matches []struct {
			ID          string `json:"id"`
			Type        string `json:"type"`
			DisplayName string `json:"display_name"`
			Company     string `json:"company"`
			Email       string `json:"email"`
			Phone       string `json:"phone"`
			URL         string `json:"url"`
			OwnerID     string `json:"owner_id"`
		} `json:"matches"`
	}
	if _, err := connector.Do(ctx, c.deps.HTTP, connector.Request{
		Method: "GET", URL: u.String(), Header: c.headers(msgID, nil), Out: &res}); err != nil {
		return nil, err
	}
	out := make([]connector.Contact, 0, len(res.Matches))
	for i, m := range res.Matches {
		if i >= 10 {
			break
		}
		link := ""
		if pu, err := connector.CheckURL(m.URL, false); err == nil {
			link = pu.String()
		}
		typ := m.Type
		if typ == "" {
			typ = "contact"
		}
		out = append(out, connector.Contact{
			Connector: id, ConnectionID: c.cfg.ConnectionID, ExternalID: clip(m.ID, 255), Type: clip(typ, 40),
			DisplayName: clip(m.DisplayName, 200), Company: clip(m.Company, 200), Email: clip(m.Email, 200),
			Phone: clip(m.Phone, 40), URL: link, OwnerID: clip(m.OwnerID, 255),
		})
	}
	return out, nil
}

// CreateTicket posts a signed zc.integration.ticket.create event to
// ticket_url. The event id is derived from the idempotency key (the AI tool
// call), so a retried action carries the same id and the receiver can return
// the ticket it already made.
func (c *Conn) CreateTicket(ctx context.Context, req connector.TicketRequest) (connector.TicketRef, error) {
	tu := c.cfg.String("ticket_url")
	if tu == "" {
		return connector.TicketRef{}, connector.ErrNotConfigured
	}
	msgID := "ticket-" + req.IdempotencyKey
	if req.IdempotencyKey == "" {
		msgID = events.UUIDv7()
	}
	body, err := json.Marshal(map[string]any{
		"specversion": "1.0", "id": msgID, "type": "zc.integration.ticket.create", "source": events.Source,
		"time": c.now().UTC(), "tenantid": c.cfg.TenantID, "correlationid": req.ConversationID,
		"datacontenttype": "application/json", "data": req,
	})
	if err != nil {
		return connector.TicketRef{}, err
	}
	h := c.headers(msgID, body)
	h.Set("Content-Type", "application/cloudevents+json")
	var res struct {
		ID  any    `json:"id"`
		URL string `json:"url"`
	}
	if _, err := connector.Do(ctx, c.deps.HTTP, connector.Request{Method: "POST", URL: tu, Header: h, Raw: body, Out: &res}); err != nil {
		return connector.TicketRef{}, err
	}
	ref := connector.TicketRef{}
	switch v := res.ID.(type) {
	case string:
		ref.ID = clip(v, 255)
	case float64:
		ref.ID = strconv.FormatFloat(v, 'f', -1, 64)
	}
	if pu, err := connector.CheckURL(res.URL, false); err == nil && res.URL != "" {
		ref.URL = pu.String()
	}
	return ref, nil
}

func clip(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}
