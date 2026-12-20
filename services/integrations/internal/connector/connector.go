// Package connector defines the connector framework: what a connector
// declares (its manifest), the capabilities it may implement, the shared
// types they exchange with the engine, and the error kinds the engine uses
// to decide between retrying later and giving up.
//
// A connector is a Go type registered under an id ("salesforce"). A tenant
// creates a connection from it (config + secrets); the engine builds one
// connector instance per connection and calls only the capability
// interfaces the instance implements.
package connector

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sort"
	"time"
)

// Capability names what a connector can do. They appear in the catalogue,
// so the admin UI can show them and the engine can route work.
type Capability string

const (
	// CapContactLookup finds CRM records by phone number (screen-pop).
	CapContactLookup Capability = "contact_lookup"
	// CapCallLogging writes a completed call to the remote system.
	CapCallLogging Capability = "call_logging"
	// CapClickToDial means the remote system can start calls through
	// ZenConnect (its softphone/CTI panel calls our click_to_dial API).
	CapClickToDial Capability = "click_to_dial"
	// CapPresencePublish pushes ZenConnect phone state to the remote system.
	CapPresencePublish Capability = "presence_publish"
	// CapPresenceRead reads the remote system's presence for linked users.
	CapPresenceRead Capability = "presence_read"
	// CapCallEvents streams live call events (started, answered).
	CapCallEvents Capability = "call_events"
	// CapMissedCallNotify posts a notification when an inbound call is missed.
	CapMissedCallNotify Capability = "missed_call_notify"
	// CapTicketCreate opens a ticket or case (the create_ticket AI action, ADR 0023).
	CapTicketCreate Capability = "ticket_create"
	// CapCustomAction runs a company's no-code REST action (build plan P3-10); no connector declares it.
	CapCustomAction Capability = "custom_action"
)

// FieldType is the type of a config or secret field.
type FieldType string

const (
	FieldString FieldType = "string"
	FieldURL    FieldType = "url"
	FieldBool   FieldType = "bool"
	FieldInt    FieldType = "int"
	FieldEnum   FieldType = "enum"
	FieldText   FieldType = "text" // multi-line, e.g. a PEM key
)

// Field describes one setting. Secret fields are write-only through the API
// and stored encrypted; the rest are plain config.
type Field struct {
	Name     string    `json:"name"`
	Label    string    `json:"label"`
	Type     FieldType `json:"type"`
	Required bool      `json:"required,omitempty"`
	// RequiredWhen makes the field required only when another field has a
	// value, e.g. {"auth_mode": "jwt_bearer"}.
	RequiredWhen map[string]string `json:"required_when,omitempty"`
	Secret       bool              `json:"secret,omitempty"`
	Default      any               `json:"default,omitempty"`
	Enum         []string          `json:"enum,omitempty"`
	Help         string            `json:"help,omitempty"`
	// HTTPSOnly rejects http:// URLs (vendor APIs).
	HTTPSOnly bool `json:"https_only,omitempty"`
}

// Manifest is a connector's self-description, served by the catalogue API.
type Manifest struct {
	ID           string       `json:"id"`
	Name         string       `json:"name"`
	Category     string       `json:"category"`
	Description  string       `json:"description"`
	Capabilities []Capability `json:"capabilities"`
	Fields       []Field      `json:"fields"`
	// UserLinks says what a user link maps an extension to, e.g. "Salesforce
	// user id (005...)". Empty when the connector has no per-user features.
	UserLinks string `json:"user_links,omitempty"`
	// Egress lists the hosts the connector talks to, for firewall rules on
	// on-site appliances.
	Egress []string `json:"egress"`
	// Docs is a short setup note shown next to the form.
	Docs string `json:"docs,omitempty"`
}

// Has reports whether the manifest declares c.
func (m Manifest) Has(c Capability) bool {
	for _, x := range m.Capabilities {
		if x == c {
			return true
		}
	}
	return false
}

// Field returns the named field.
func (m Manifest) Field(name string) (Field, bool) {
	for _, f := range m.Fields {
		if f.Name == name {
			return f, true
		}
	}
	return Field{}, false
}

// Config is what a factory receives for one connection.
type Config struct {
	TenantID     string
	ConnectionID string
	// Values holds plain config with defaults applied.
	Values map[string]any
	// Secrets holds decrypted secret fields that are set.
	Secrets map[string]string
}

// String returns a string value (or "").
func (c Config) String(name string) string {
	if v, ok := c.Values[name]; ok {
		switch t := v.(type) {
		case string:
			return t
		case fmt.Stringer:
			return t.String()
		}
	}
	return ""
}

// Bool returns a bool value (false when unset).
func (c Config) Bool(name string) bool {
	b, _ := c.Values[name].(bool)
	return b
}

// Int returns an int value (0 when unset). JSON numbers arrive as float64.
func (c Config) Int(name string) int {
	switch t := c.Values[name].(type) {
	case float64:
		return int(t)
	case int:
		return t
	case int64:
		return int(t)
	}
	return 0
}

// Deps are shared services a connector may use.
type Deps struct {
	// HTTP is the outbound client: it already carries the egress guard,
	// proxy settings and a timeout. Connectors must use it.
	HTTP *http.Client
	Log  *slog.Logger
	Now  func() time.Time
}

// Factory builds a connector for one connection.
type Factory func(cfg Config, deps Deps) (Connector, error)

// Connector is the base every connector implements.
type Connector interface {
	// Check verifies credentials and reachability. It returns a short,
	// human-readable detail on success ("authenticated as org 00D...").
	Check(ctx context.Context) (string, error)
}

// ContactLookuper finds records by phone number.
type ContactLookuper interface {
	LookupContacts(ctx context.Context, phone Phone) ([]Contact, error)
}

// CallLogger writes a completed call. Implementations must be idempotent on
// rec.CallID: the engine retries after timeouts, so a second call for the
// same CallID must return the first record's id, not create a duplicate.
type CallLogger interface {
	LogCall(ctx context.Context, rec CallRecord) (externalID string, err error)
}

// PresencePublisher pushes ZenConnect phone state for one linked user.
type PresencePublisher interface {
	PublishPresence(ctx context.Context, externalUserID string, p Presence) error
}

// PresenceReader reads presence for linked users (keyed by external id).
type PresenceReader interface {
	ReadPresence(ctx context.Context, externalUserIDs []string) (map[string]Presence, error)
}

// CallEventSink receives live call events (best effort, not retried).
type CallEventSink interface {
	DeliverCallEvent(ctx context.Context, ev LiveCallEvent) error
}

// TicketCreator opens a ticket or case in the remote system. It must be
// idempotent on req.IdempotencyKey: a retry with the same key returns the
// first ticket. It returns ErrNotConfigured when this connection is not set
// up for tickets, so the engine tries the next one.
type TicketCreator interface {
	CreateTicket(ctx context.Context, req TicketRequest) (TicketRef, error)
}

// ErrNotConfigured: the connection does not do this (optional settings unset).
var ErrNotConfigured = errors.New("not configured on this connection")

// TicketRequest is a new ticket. Text fields come from an AI action's
// arguments, which the AI gateway has checked against the action's schema.
type TicketRequest struct {
	IdempotencyKey string `json:"-"`
	Subject        string `json:"subject"`
	Details        string `json:"details,omitempty"`
	Priority       string `json:"priority,omitempty"`
	ConversationID string `json:"conversation_id,omitempty"`
	CallerNumber   string `json:"caller_number,omitempty"`
}

// TicketRef is the ticket the remote system created.
type TicketRef struct {
	ID  string `json:"ticket_id"`
	URL string `json:"url,omitempty"`
}

// MissedCallNotifier posts a missed-call notification.
type MissedCallNotifier interface {
	NotifyMissedCall(ctx context.Context, rec CallRecord) error
}

// Contact is one match from a lookup.
type Contact struct {
	ConnectionID string `json:"connection_id"`
	Connector    string `json:"connector"`
	ExternalID   string `json:"external_id"`
	// Type is the remote object kind: contact, lead, account, company, user.
	Type        string `json:"type"`
	DisplayName string `json:"display_name"`
	Company     string `json:"company,omitempty"`
	Email       string `json:"email,omitempty"`
	Phone       string `json:"phone,omitempty"`
	OwnerID     string `json:"owner_external_id,omitempty"`
	// URL opens the record in the remote system (screen-pop).
	URL string `json:"url,omitempty"`
	// Profile holds the business facts for the Customer 360 card (P3-12), when the connection maps them.
	Profile *Profile `json:"profile,omitempty"`
}

// Profile is what a business system knows about a customer that helps the agent on the call (build plan
// P3-12): segment, lifetime value, open cases and recent orders. Every part is optional; a connector fills
// what its connection maps and leaves the rest empty.
type Profile struct {
	Segment       string        `json:"segment,omitempty"`
	LifetimeValue *Money        `json:"lifetime_value,omitempty"`
	OpenCases     []ProfileItem `json:"open_cases,omitempty"`
	RecentOrders  []ProfileItem `json:"recent_orders,omitempty"`
}

// Money is an amount in a currency (ISO 4217 code, or "" when the system does not say).
type Money struct {
	Amount   float64 `json:"amount"`
	Currency string  `json:"currency,omitempty"`
}

// ProfileItem is one case or order on the card: newest first, at most ProfileItems of each.
type ProfileItem struct {
	ID     string     `json:"id"`
	Title  string     `json:"title,omitempty"`
	Status string     `json:"status,omitempty"`
	Amount *Money     `json:"amount,omitempty"`
	At     *time.Time `json:"at,omitempty"`
	URL    string     `json:"url,omitempty"`
}

// ProfileItems is how many cases and orders a profile carries.
const ProfileItems = 3

// Direction values follow the call events (ADR 0004).
const (
	DirInbound  = "inbound"
	DirOutbound = "outbound"
	DirInternal = "internal"
)

// Outcome values for a finished call.
const (
	OutcomeAnswered = "answered"
	OutcomeMissed   = "missed"
	OutcomeBusy     = "busy"
	OutcomeFailed   = "failed"
)

// CallRecord is a finished call as the engine hands it to call loggers.
type CallRecord struct {
	CallID       string     `json:"call_id"`
	Direction    string     `json:"direction"`
	FromNumber   string     `json:"from_number"`
	FromName     string     `json:"from_name,omitempty"`
	ToNumber     string     `json:"to_number"`
	Extension    string     `json:"extension,omitempty"`
	QueueID      string     `json:"queue_id,omitempty"`
	StartedAt    time.Time  `json:"started_at"`
	AnsweredAt   *time.Time `json:"answered_at,omitempty"`
	EndedAt      time.Time  `json:"ended_at"`
	DurationSec  int        `json:"duration_sec"`
	TalkSec      int        `json:"talk_sec"`
	HangupCause  string     `json:"hangup_cause,omitempty"`
	Outcome      string     `json:"outcome"`
	Recorded     bool       `json:"recorded,omitempty"`
	OriginRecord string     `json:"origin_record_id,omitempty"`
	// Contact is the matched record in this connection, if any.
	Contact *Contact `json:"contact,omitempty"`
	// OwnerExternalID is the remote user linked to Extension, if any.
	OwnerExternalID string `json:"owner_external_id,omitempty"`
}

// RemoteNumber is the other party: the caller for inbound calls, the
// dialled number otherwise.
func (r CallRecord) RemoteNumber() string {
	if r.Direction == DirInbound {
		return r.FromNumber
	}
	return r.ToNumber
}

// LiveCallEvent is a call event forwarded to event sinks.
type LiveCallEvent struct {
	ID            string         `json:"id"`
	Type          string         `json:"type"`
	Time          time.Time      `json:"time"`
	TenantID      string         `json:"tenantid"`
	CorrelationID string         `json:"correlationid,omitempty"`
	Data          map[string]any `json:"data"`
}

// Presence values are normalised across systems.
type Presence struct {
	// Availability: available, busy, away, do_not_disturb, offline, unknown.
	Availability string `json:"availability"`
	// Activity: in_a_call, in_a_meeting, presenting, available, away, ...
	Activity string `json:"activity,omitempty"`
}

// ErrorKind classifies connector failures.
type ErrorKind string

const (
	// KindUnreachable: network, DNS, TLS or timeout. Retry later; trips the
	// circuit breaker (expected when an appliance has no internet).
	KindUnreachable ErrorKind = "unreachable"
	// KindAuth: credentials rejected. Retrying will not help until an admin
	// fixes the connection.
	KindAuth ErrorKind = "auth_failed"
	// KindRateLimited: retry after RetryAfter.
	KindRateLimited ErrorKind = "rate_limited"
	// KindUpstream: remote 5xx. Retry later.
	KindUpstream ErrorKind = "upstream_error"
	// KindInvalid: the remote rejected the request (4xx). Permanent.
	KindInvalid ErrorKind = "invalid_request"
	// KindConfig: the connection's config is incomplete or wrong.
	KindConfig ErrorKind = "config_error"
)

// Error is a classified connector error.
type Error struct {
	Kind       ErrorKind
	Status     int
	Msg        string
	RetryAfter time.Duration
}

func (e *Error) Error() string {
	if e.Status != 0 {
		return fmt.Sprintf("%s (HTTP %d): %s", e.Kind, e.Status, e.Msg)
	}
	return fmt.Sprintf("%s: %s", e.Kind, e.Msg)
}

// Errf builds an Error.
func Errf(kind ErrorKind, format string, a ...any) *Error {
	return &Error{Kind: kind, Msg: fmt.Sprintf(format, a...)}
}

// KindOf returns the error's kind ("" for nil); unclassified errors count
// as upstream.
func KindOf(err error) ErrorKind {
	if err == nil {
		return ""
	}
	var e *Error
	if errors.As(err, &e) {
		return e.Kind
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return KindUnreachable
	}
	return KindUpstream
}

// Retryable reports whether trying again later may succeed.
func Retryable(err error) bool {
	switch KindOf(err) {
	case KindUnreachable, KindRateLimited, KindUpstream:
		return true
	}
	return false
}

// RetryAfterOf returns the server-requested delay, if any.
func RetryAfterOf(err error) time.Duration {
	var e *Error
	if errors.As(err, &e) {
		return e.RetryAfter
	}
	return 0
}

// Registry maps connector ids to manifests and factories.
type Registry struct {
	m map[string]entry
}

type entry struct {
	man Manifest
	f   Factory
}

// NewRegistry returns an empty registry.
func NewRegistry() *Registry { return &Registry{m: map[string]entry{}} }

// Register adds a connector. It panics on duplicates (a programming error).
func (r *Registry) Register(m Manifest, f Factory) {
	if _, ok := r.m[m.ID]; ok {
		panic("connector registered twice: " + m.ID)
	}
	r.m[m.ID] = entry{m, f}
}

// Get returns a connector's manifest and factory.
func (r *Registry) Get(id string) (Manifest, Factory, bool) {
	e, ok := r.m[id]
	return e.man, e.f, ok
}

// Manifests returns every manifest sorted by id.
func (r *Registry) Manifests() []Manifest {
	out := make([]Manifest, 0, len(r.m))
	for _, e := range r.m {
		out = append(out, e.man)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}
