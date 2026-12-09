// Package model holds the channel service's types: customers, accounts
// (entry points), conversations and messages. See docs/adr/0009-digital-channels.md.
package model

import (
	"encoding/json"
	"time"
)

// Channels.
const (
	ChannelChat     = "chat"
	ChannelWhatsApp = "whatsapp"
	ChannelEmail    = "email"
	// 029: social messaging and SMS.
	ChannelMessenger = "messenger"
	ChannelInstagram = "instagram"
	ChannelTelegram  = "telegram"
	ChannelSMS       = "sms"
)

// Channels lists every channel, in the order screens show them.
var Channels = []string{ChannelChat, ChannelWhatsApp, ChannelEmail, ChannelMessenger, ChannelInstagram, ChannelTelegram, ChannelSMS}

// ValidChannel reports whether c is a digital channel this service handles.
func ValidChannel(c string) bool {
	for _, x := range Channels {
		if c == x {
			return true
		}
	}
	return false
}

// Conversation statuses.
const (
	StatusBot      = "bot"
	StatusQueued   = "queued"
	StatusOffered  = "offered"
	StatusAssigned = "assigned"
	StatusBacklog  = "backlog"
	StatusClosed   = "closed"
)

// Close reasons (conversation.ended reason; "transferred" is used on the event only).
const (
	ClosedByAgent    = "closed_by_agent"
	ClosedByCustomer = "closed_by_customer"
	ClosedExpired    = "expired"
	ClosedBot        = "bot_resolved"
	ClosedOverflow   = "overflow"
	EndTransferred   = "transferred"
)

// Message statuses.
const (
	MsgReceived  = "received"
	MsgQueued    = "queued"
	MsgSent      = "sent"
	MsgDelivered = "delivered"
	MsgRead      = "read"
	MsgFailed    = "failed"
)

// Identity kinds.
const (
	IdentPhone   = "phone"
	IdentEmail   = "email"
	IdentVisitor = "web_visitor"
	// Provider-scoped ids (029): Messenger page-scoped id, Instagram-scoped id, Telegram chat id.
	IdentMessenger = "messenger"
	IdentInstagram = "instagram"
	IdentTelegram  = "telegram"
)

// Identity is one way to reach a customer.
type Identity struct {
	Kind  string `json:"kind"`
	Value string `json:"value"`
}

// Customer is a person a tenant talks to.
type Customer struct {
	ID          string     `json:"id"`
	DisplayName string     `json:"display_name"`
	Language    string     `json:"language,omitempty"`
	Identities  []Identity `json:"identities"`
	MergedInto  string     `json:"merged_into,omitempty"`
	CreatedAt   time.Time  `json:"created_at"`
	UpdatedAt   time.Time  `json:"updated_at"`
}

// Account is a channel entry point: a web chat widget, a WhatsApp number or a mailbox.
type Account struct {
	ID            string          `json:"id"`
	TenantID      string          `json:"-"`
	Kind          string          `json:"kind"`
	Name          string          `json:"name"`
	PublicKey     string          `json:"public_key"`
	Enabled       bool            `json:"enabled"`
	Config        json.RawMessage `json:"config"`
	SecretFields  []string        `json:"secret_fields"`
	Status        string          `json:"status"`
	StatusDetail  string          `json:"status_detail,omitempty"`
	LastCheckedAt *time.Time      `json:"last_checked_at"`
	CreatedAt     time.Time       `json:"created_at"`
	UpdatedAt     time.Time       `json:"updated_at"`

	SecretKeyID string         `json:"-"`
	SecretCT    []byte         `json:"-"`
	PollState   map[string]any `json:"-"`
}

// Routing is the part of an account's config that decides where its conversations go.
type Routing struct {
	QueueName      string   `json:"queue_name"`
	Priority       *int     `json:"priority,omitempty"`
	RequiredSkills []string `json:"required_skills,omitempty"`
	Language       string   `json:"language,omitempty"`
	// LanguageSkills adds lang_<code> (e.g. lang_ar) to required_skills for a detected
	// language other than English. Off by default: the ACD holds a contact whose skill
	// no agent has, so turn it on only when agents carry those skills.
	LanguageSkills bool `json:"language_skills,omitempty"`
	// Bot: answer first with an AI bot through ai-gateway.
	Bot *BotConfig `json:"bot,omitempty"`
	// Automatic replies (empty = none).
	GreetingText  string `json:"greeting_text,omitempty"`
	QueuedText    string `json:"queued_text,omitempty"`
	OfflineText   string `json:"offline_text,omitempty"`
	ClosedText    string `json:"closed_text,omitempty"`
	ReopenHours   int    `json:"reopen_window_hours,omitempty"` // default 24
	IdleCloseMins int    `json:"idle_close_minutes,omitempty"`  // chat/whatsapp only; default 30 for chat, 1440 whatsapp
}

// BotConfig configures the AI bot that answers before a person.
type BotConfig struct {
	Enabled      bool   `json:"enabled"`
	Route        string `json:"route,omitempty"` // ai-gateway route, default "chat"
	SystemPrompt string `json:"system_prompt,omitempty"`
	MaxTurns     int    `json:"max_turns,omitempty"` // default 6, then hand over
}

// Conversation is one thread with a customer on one channel.
type Conversation struct {
	ID             string     `json:"id"`
	TenantID       string     `json:"-"`
	AccountID      string     `json:"account_id"`
	Channel        string     `json:"channel"`
	CustomerID     string     `json:"customer_id"`
	Status         string     `json:"status"`
	Subject        string     `json:"subject,omitempty"`
	Language       string     `json:"language,omitempty"`
	Priority       *int       `json:"priority"`
	RequiredSkills []string   `json:"required_skills"`
	QueueName      string     `json:"queue_name,omitempty"`
	QueueID        string     `json:"queue_id,omitempty"`
	ContactID      string     `json:"contact_id,omitempty"`
	OfferAttempt   int        `json:"offer_attempt"`
	OfferAgentID   string     `json:"offer_agent_id,omitempty"`
	OfferUserID    string     `json:"offer_user_id,omitempty"`
	OfferExpiresAt *time.Time `json:"offer_expires_at"`
	// OfferCandidates: a first_responder offer (052/053) to several agents at once; the
	// first to accept wins. Empty for a normal offer to OfferAgentID alone.
	OfferCandidates []OfferCandidate `json:"offer_candidates,omitempty"`
	// LinkID: the chat link (053) the conversation was started from.
	LinkID                string     `json:"link_id,omitempty"`
	AgentID               string     `json:"agent_id,omitempty"`
	UserID                string     `json:"user_id,omitempty"`
	LastAgentID           string     `json:"last_agent_id,omitempty"`
	ExternalThread        string     `json:"-"`
	LastCustomerMessageAt *time.Time `json:"last_customer_message_at"`
	LastMessageAt         *time.Time `json:"last_message_at"`
	FirstResponseAt       *time.Time `json:"first_response_at"`
	AssignedAt            *time.Time `json:"assigned_at"`
	ClosedAt              *time.Time `json:"closed_at"`
	CloseReason           string     `json:"close_reason,omitempty"`
	Disposition           string     `json:"disposition,omitempty"`
	Note                  string     `json:"note,omitempty"`
	BotTurns              int        `json:"bot_turns"`
	CreatedAt             time.Time  `json:"created_at"`
	UpdatedAt             time.Time  `json:"updated_at"`

	// Filled by list/get for the desktop.
	Customer *Customer `json:"customer,omitempty"`
	// WhatsApp: whether a free-form reply is allowed now (24-hour window).
	ReplyWindowOpen *bool `json:"reply_window_open,omitempty"`
}

// OfferCandidate is one agent of a first_responder offer.
type OfferCandidate struct {
	AgentID string `json:"agent_id"`
	UserID  string `json:"user_id,omitempty"`
	Attempt int    `json:"attempt"`
}

// CandidateFor returns the offer candidate of a web user, if any.
func (c Conversation) CandidateFor(userID string) (OfferCandidate, bool) {
	if userID == "" {
		return OfferCandidate{}, false
	}
	for _, o := range c.OfferCandidates {
		if o.UserID == userID {
			return o, true
		}
	}
	return OfferCandidate{}, false
}

// OfferedTo reports whether an offer is waiting for this web user.
func (c Conversation) OfferedTo(userID string) bool {
	if c.Status != StatusOffered || userID == "" {
		return false
	}
	if _, ok := c.CandidateFor(userID); ok {
		return true
	}
	return len(c.OfferCandidates) == 0 && c.OfferUserID == userID
}

// ChatLink is a branded hosted chat page at /l/<alias> (053).
type ChatLink struct {
	ID           string     `json:"id"`
	TenantID     string     `json:"-"`
	AccountID    string     `json:"account_id"`
	Alias        string     `json:"alias"`
	TargetType   string     `json:"target_type"` // queue | department
	QueueName    string     `json:"queue_name"`
	DepartmentID string     `json:"department_id,omitempty"`
	Title        string     `json:"title"`
	Subtitle     string     `json:"subtitle,omitempty"`
	GreetingText string     `json:"greeting_text,omitempty"`
	Color        string     `json:"color"`
	Language     string     `json:"language,omitempty"`
	Published    bool       `json:"published"`
	PublishedAt  *time.Time `json:"published_at"`
	ExpiresAt    *time.Time `json:"expires_at"`
	CreatedBy    string     `json:"created_by,omitempty"`
	CreatedAt    time.Time  `json:"created_at"`
	UpdatedAt    time.Time  `json:"updated_at"`
}

// Attachment is a file on a message.
type Attachment struct {
	ID          string `json:"id"`
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	Size        int    `json:"size"`
	Content     []byte `json:"-"`
	ExternalRef string `json:"-"`
}

// Message is one message in a conversation.
type Message struct {
	ID             string          `json:"id"`
	TenantID       string          `json:"-"`
	ConversationID string          `json:"conversation_id"`
	AccountID      string          `json:"-"`
	Direction      string          `json:"direction"`
	Author         string          `json:"author"`
	AgentUserID    string          `json:"agent_user_id,omitempty"`
	AgentID        string          `json:"agent_id,omitempty"`
	Text           string          `json:"text"`
	HTML           string          `json:"html,omitempty"`
	Content        json.RawMessage `json:"content,omitempty"`
	ExternalID     string          `json:"-"`
	Status         string          `json:"status"`
	Error          string          `json:"error,omitempty"`
	Attempts       int             `json:"-"`
	NextAttemptAt  *time.Time      `json:"-"`
	CreatedAt      time.Time       `json:"created_at"`
	SentAt         *time.Time      `json:"sent_at"`
	Attachments    []Attachment    `json:"attachments"`
}

// MessageContent is the structured part of a message (chn_messages.content).
type MessageContent struct {
	// Email
	From       string   `json:"from,omitempty"`
	To         []string `json:"to,omitempty"`
	Cc         []string `json:"cc,omitempty"`
	Subject    string   `json:"subject,omitempty"`
	InReplyTo  string   `json:"in_reply_to,omitempty"`
	References []string `json:"references,omitempty"`
	// WhatsApp template (outside the 24-hour window).
	Template *Template `json:"template,omitempty"`
}

// Template is a WhatsApp message template send.
type Template struct {
	Name     string   `json:"name"`
	Language string   `json:"language"`
	Params   []string `json:"params,omitempty"`
}
