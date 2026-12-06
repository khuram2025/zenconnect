package core

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"github.com/khuram2025/zenconnect/services/channels/internal/events"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

var (
	phoneCleanRe = regexp.MustCompile(`[\s().-]`)
	e164Re       = regexp.MustCompile(`^\+[1-9][0-9]{6,14}$`)
	mailRe       = regexp.MustCompile(`^[^@\s<>"]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}$`)
)

// NormalizeIdentity checks and normalises a phone (E.164) or email identity.
func NormalizeIdentity(id model.Identity) (model.Identity, error) {
	switch id.Kind {
	case model.IdentPhone:
		v := phoneCleanRe.ReplaceAllString(id.Value, "")
		if strings.HasPrefix(v, "00") {
			v = "+" + v[2:]
		}
		if !strings.HasPrefix(v, "+") {
			v = "+" + v
		}
		if !e164Re.MatchString(v) {
			return id, &FieldError{"identity.value", "phone number in international format, like +971501234567"}
		}
		return model.Identity{Kind: model.IdentPhone, Value: v}, nil
	case model.IdentEmail:
		v := strings.ToLower(strings.TrimSpace(id.Value))
		if !mailRe.MatchString(v) {
			return id, &FieldError{"identity.value", "email address"}
		}
		return model.Identity{Kind: model.IdentEmail, Value: v}, nil
	}
	return id, &FieldError{"identity.kind", "phone or email"}
}

// StartRequest starts an outbound conversation (email, or a WhatsApp template).
type StartRequest struct {
	AccountID string          `json:"account_id"`
	To        string          `json:"to"`
	Name      string          `json:"name,omitempty"`
	Subject   string          `json:"subject,omitempty"`
	Text      string          `json:"text,omitempty"`
	Template  *model.Template `json:"template,omitempty"`
}

// Start creates a conversation assigned to the acting person and sends its first message.
// Outbound conversations are not routed by the ACD, so they do not use agent capacity.
func (s *Service) Start(ctx context.Context, tid string, a Actor, req StartRequest) (model.Conversation, model.Message, error) {
	var c model.Conversation
	var msg model.Message
	if a.UserID == "" {
		return c, msg, ErrForbidden
	}
	if len(req.Name) > 200 || len(req.Subject) > 500 || len(req.Text) > 16384 {
		return c, msg, &FieldError{"text", "name, subject or text too long"}
	}
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		acct, err := tx.Account(ctx, req.AccountID)
		if errors.Is(err, store.ErrNotFound) {
			return &FieldError{"account_id", "unknown channel account"}
		}
		if err != nil {
			return err
		}
		if !acct.Enabled {
			return &FieldError{"account_id", "account is disabled"}
		}
		var ident model.Identity
		content := model.MessageContent{}
		switch acct.Kind {
		case model.ChannelEmail:
			if ident, err = NormalizeIdentity(model.Identity{Kind: model.IdentEmail, Value: req.To}); err != nil {
				return &FieldError{"to", "email address"}
			}
			if strings.TrimSpace(req.Text) == "" {
				return &FieldError{"text", "required"}
			}
			if strings.TrimSpace(req.Subject) == "" {
				return &FieldError{"subject", "required"}
			}
			content.Subject = strings.TrimSpace(req.Subject)
		case model.ChannelWhatsApp:
			if ident, err = NormalizeIdentity(model.Identity{Kind: model.IdentPhone, Value: req.To}); err != nil {
				return &FieldError{"to", "phone number in international format"}
			}
			if req.Template == nil || req.Template.Name == "" || req.Template.Language == "" {
				return &FieldError{"template", "WhatsApp conversations you start need an approved template (name and language)"}
			}
			content.Template = req.Template
			if req.Text == "" {
				req.Text = "[template " + req.Template.Name + "]"
			}
		case model.ChannelSMS:
			if ident, err = NormalizeIdentity(model.Identity{Kind: model.IdentPhone, Value: req.To}); err != nil {
				return &FieldError{"to", "phone number in international format"}
			}
			if strings.TrimSpace(req.Text) == "" {
				return &FieldError{"text", "required"}
			}
		default:
			// Messenger, Instagram and Telegram only allow replies to people who wrote first.
			return &FieldError{"account_id", "outbound conversations are for email, WhatsApp and SMS"}
		}
		custID, _, err := tx.FindOrCreateCustomer(ctx, events.UUIDv7(), ident, req.Name, "")
		if err != nil {
			return err
		}
		if acct.Kind == model.ChannelWhatsApp || acct.Kind == model.ChannelSMS {
			if prev, err := tx.LatestConversation(ctx, acct.ID, custID, ""); err == nil && prev.Status != model.StatusClosed {
				return ErrState // one open thread per customer: reply in it instead
			}
		}
		now := s.now()
		thread := ""
		switch acct.Kind {
		case model.ChannelWhatsApp:
			thread = strings.TrimPrefix(ident.Value, "+")
		case model.ChannelSMS:
			thread = ident.Value
		}
		c = model.Conversation{
			ID: events.UUIDv7(), TenantID: tid, AccountID: acct.ID, Channel: acct.Kind, CustomerID: custID,
			Status: model.StatusAssigned, Subject: content.Subject, RequiredSkills: []string{}, ExternalThread: thread,
			CreatedAt: now,
		}
		if err := tx.InsertConversation(ctx, c); err != nil {
			return err
		}
		c.UserID, c.AssignedAt, c.FirstResponseAt, c.LastMessageAt = a.UserID, tp(now), tp(now), tp(now)
		if err := tx.SaveConversation(ctx, c); err != nil {
			return err
		}
		msg = model.Message{
			ID: events.UUIDv7(), TenantID: tid, ConversationID: c.ID, AccountID: acct.ID, Direction: "out",
			Author: "agent", AgentUserID: a.UserID, Text: strings.TrimSpace(req.Text), Status: model.MsgQueued,
			NextAttemptAt: tp(now), CreatedAt: now,
		}
		msg.Content, _ = json.Marshal(content)
		_, err = tx.InsertMessage(ctx, msg)
		return err
	})
	if err != nil {
		return c, msg, err
	}
	s.publish(ctx, tid, "created", c, map[string]any{
		"conversation_id": c.ID, "channel": c.Channel, "customer_id": c.CustomerID, "status": c.Status,
		"subject": c.Subject, "language": c.Language, "account_id": c.AccountID, "outbound": true,
	})
	s.messageEvent(ctx, c, msg)
	id := msg.ID
	s.goBG(func(ctx context.Context) { s.Deliver(ctx, tid, id) })
	return c, msg, nil
}
