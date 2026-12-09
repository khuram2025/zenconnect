// Package meta is the Facebook Messenger and Instagram Direct channel (Meta
// Messenger Platform): the webhook that receives customer messages and the Send
// API client for replies. Both channels use a Facebook Page and its Page access
// token; Instagram needs the Instagram professional account linked to that Page.
//
// Built from Meta's published Messenger Platform documentation; NOT yet run
// against a real Page or Instagram account (none exists for the project). Tests
// use a local stand-in for graph.facebook.com.
//
// Account config: page_id (required), instagram_id (Instagram only, optional:
// filters deliveries), api_base (default https://graph.facebook.com),
// graph_version (default v21.0).
// Secrets: page_access_token, app_secret (signs webhooks), verify_token.
package meta

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/hook"
	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/whatsapp"
	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

const (
	DefaultAPIBase = "https://graph.facebook.com"
	DefaultVersion = "v21.0"
)

// Config is the non-secret account config.
type Config struct {
	PageID       string `json:"page_id"`
	InstagramID  string `json:"instagram_id,omitempty"`
	APIBase      string `json:"api_base,omitempty"`
	GraphVersion string `json:"graph_version,omitempty"`
}

// ParseConfig reads an account's config with defaults.
func ParseConfig(a model.Account) Config {
	var c Config
	_ = json.Unmarshal(a.Config, &c)
	if c.APIBase == "" {
		c.APIBase = DefaultAPIBase
	}
	c.APIBase = strings.TrimRight(c.APIBase, "/")
	if c.GraphVersion == "" {
		c.GraphVersion = DefaultVersion
	}
	return c
}

// IdentityKind is the customer identity a channel's sender ids are stored under.
func IdentityKind(channel string) string {
	if channel == model.ChannelInstagram {
		return model.IdentInstagram
	}
	return model.IdentMessenger
}

// Adapter sends replies through the Send API. One value serves both channels.
type Adapter struct {
	HTTP *http.Client
}

func (a *Adapter) http() *http.Client {
	if a.HTTP != nil {
		return a.HTTP
	}
	return &http.Client{Timeout: 20 * time.Second}
}

type graphError struct {
	Error struct {
		Message string `json:"message"`
		Code    int    `json:"code"`
		Subcode int    `json:"error_subcode"`
	} `json:"error"`
}

// Error codes that retrying cannot fix (Messenger Platform error reference).
var permanentCodes = map[int]bool{
	10:  true, // outside the allowed messaging window / permission denied
	100: true, // invalid parameter (e.g. no matching user)
	200: true, // permissions error
	551: true, // person isn't available right now
}

func (a *Adapter) do(ctx context.Context, method, u, token string, body any, out any) error {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, u, rd)
	if err != nil {
		return core.Permanent(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := a.http().Do(req)
	if err != nil {
		return fmt.Errorf("meta api unreachable: %w", err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 == 2 {
		if out != nil {
			return json.Unmarshal(b, out)
		}
		return nil
	}
	var ge graphError
	_ = json.Unmarshal(b, &ge)
	msg := fmt.Sprintf("meta api %d: code %d: %s", resp.StatusCode, ge.Error.Code, ge.Error.Message)
	switch {
	case resp.StatusCode == 429 || resp.StatusCode >= 500 || ge.Error.Code == 4 || ge.Error.Code == 613:
		return errors.New(msg)
	case resp.StatusCode == 401 || ge.Error.Code == 190:
		return errors.New(msg) // token expired: retry after the admin fixes it
	case permanentCodes[ge.Error.Code] || resp.StatusCode/100 == 4:
		return core.Permanent(errors.New(msg))
	}
	return errors.New(msg)
}

// SendRequest is a Send API call.
type SendRequest struct {
	Recipient     map[string]string `json:"recipient"`
	MessagingType string            `json:"messaging_type"`
	Message       map[string]string `json:"message"`
	Tag           string            `json:"tag,omitempty"`
}

// Send delivers a text reply to the customer's page-scoped id.
func (a *Adapter) Send(ctx context.Context, d core.Delivery) (string, error) {
	cfg := ParseConfig(d.Account)
	token := d.Secrets["page_access_token"]
	if token == "" {
		return "", core.Permanent(errors.New(d.Account.Kind + " account has no page_access_token"))
	}
	to := d.Conversation.ExternalThread
	if to == "" {
		kind := IdentityKind(d.Account.Kind)
		for _, id := range d.Customer.Identities {
			if id.Kind == kind {
				to = id.Value
				break
			}
		}
	}
	if to == "" {
		return "", core.Permanent(errors.New("customer has no " + d.Account.Kind + " id"))
	}
	if len(d.Message.Attachments) > 0 {
		return "", core.Permanent(errors.New("sending attachments on " + d.Account.Kind + " is not supported yet"))
	}
	// Replies inside the 24-hour window are RESPONSE; after it Meta only allows tagged
	// messages, and HUMAN_AGENT (7 days) is the tag for a person answering.
	req := SendRequest{Recipient: map[string]string{"id": to}, MessagingType: "RESPONSE", Message: map[string]string{"text": d.Message.Text}}
	if d.Conversation.LastCustomerMessageAt != nil && time.Since(*d.Conversation.LastCustomerMessageAt) > 24*time.Hour {
		req.MessagingType, req.Tag = "MESSAGE_TAG", "HUMAN_AGENT"
	}
	var out struct {
		MessageID string `json:"message_id"`
	}
	u := fmt.Sprintf("%s/%s/%s/messages", cfg.APIBase, cfg.GraphVersion, url.PathEscape(cfg.PageID))
	if err := a.do(ctx, http.MethodPost, u, token, req, &out); err != nil {
		return "", err
	}
	if out.MessageID == "" {
		return "", errors.New("meta api returned no message id")
	}
	return out.MessageID, nil
}

// Check reads the Page with the token, proving both are right.
func (a *Adapter) Check(ctx context.Context, acct model.Account, sec map[string]string) error {
	cfg := ParseConfig(acct)
	if sec["page_access_token"] == "" {
		return errors.New("no page_access_token")
	}
	fields := "name"
	if acct.Kind == model.ChannelInstagram {
		fields = "name,instagram_business_account"
	}
	var out struct {
		Name string `json:"name"`
		IG   *struct {
			ID string `json:"id"`
		} `json:"instagram_business_account"`
	}
	u := fmt.Sprintf("%s/%s/%s?fields=%s", cfg.APIBase, cfg.GraphVersion, url.PathEscape(cfg.PageID), fields)
	if err := a.do(ctx, http.MethodGet, u, sec["page_access_token"], nil, &out); err != nil {
		return err
	}
	if acct.Kind == model.ChannelInstagram && out.IG == nil {
		return errors.New("this Page has no Instagram professional account linked")
	}
	return nil
}

// ---- webhook ------------------------------------------------------------------------

// Webhook is a Messenger Platform delivery (object "page" or "instagram").
type Webhook struct {
	Object string `json:"object"`
	Entry  []struct {
		ID        string      `json:"id"`
		Messaging []Messaging `json:"messaging"`
	} `json:"entry"`
}

// Messaging is one event in an entry.
type Messaging struct {
	Sender struct {
		ID string `json:"id"`
	} `json:"sender"`
	Recipient struct {
		ID string `json:"id"`
	} `json:"recipient"`
	Timestamp int64 `json:"timestamp"`
	Message   *struct {
		MID         string `json:"mid"`
		Text        string `json:"text"`
		IsEcho      bool   `json:"is_echo"`
		IsDeleted   bool   `json:"is_deleted"`
		Attachments []struct {
			Type    string `json:"type"`
			Payload struct {
				URL string `json:"url"`
			} `json:"payload"`
		} `json:"attachments"`
		QuickReply *struct {
			Payload string `json:"payload"`
		} `json:"quick_reply"`
	} `json:"message"`
	Postback *struct {
		MID   string `json:"mid"`
		Title string `json:"title"`
	} `json:"postback"`
	Delivery *struct {
		MIDs []string `json:"mids"`
	} `json:"delivery"`
	Read *struct {
		MID string `json:"mid"`
	} `json:"read"`
}

// ToInbound turns one messaging event into an inbound message; nil = not a customer message.
func ToInbound(channel, accountID string, m Messaging) *core.Inbound {
	in := &core.Inbound{AccountID: accountID, Identity: model.Identity{Kind: IdentityKind(channel), Value: m.Sender.ID}, ExternalThread: m.Sender.ID}
	switch {
	case m.Message != nil:
		if m.Message.IsEcho || m.Message.IsDeleted {
			return nil // our own sends, and unsends
		}
		in.ExternalID = m.Message.MID
		in.Text = m.Message.Text
		var links []string
		for _, at := range m.Message.Attachments {
			if at.Payload.URL != "" {
				links = append(links, fmt.Sprintf("[%s] %s", at.Type, at.Payload.URL))
			} else {
				links = append(links, "["+at.Type+"]")
			}
		}
		if len(links) > 0 {
			in.Text = strings.TrimSpace(in.Text + "\n" + strings.Join(links, "\n"))
		}
	case m.Postback != nil:
		in.ExternalID = m.Postback.MID
		in.Text = m.Postback.Title
	default:
		return nil
	}
	if in.Text == "" || m.Sender.ID == "" {
		return nil
	}
	return in
}

// Handler serves /webhooks/messenger/{key} and /webhooks/instagram/{key}.
type Handler struct {
	Svc     *core.Service
	Log     *slog.Logger
	Channel string // model.ChannelMessenger or model.ChannelInstagram
}

// Verify answers Meta's subscription handshake (GET).
func (h *Handler) Verify(w http.ResponseWriter, r *http.Request) {
	_, sec, ok := hook.Account(h.Svc, h.Log, h.Channel, w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	want := sec["verify_token"]
	if q.Get("hub.mode") != "subscribe" || want == "" || subtle.ConstantTimeCompare([]byte(q.Get("hub.verify_token")), []byte(want)) != 1 {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	w.Header().Set("Content-Type", "text/plain")
	_, _ = io.WriteString(w, q.Get("hub.challenge"))
}

// Receive handles a delivery (POST).
func (h *Handler) Receive(w http.ResponseWriter, r *http.Request) {
	body, ok := hook.Body(w, r)
	if !ok {
		return
	}
	acct, sec, ok := hook.Account(h.Svc, h.Log, h.Channel, w, r)
	if !ok {
		return
	}
	if !whatsapp.ValidSignature(sec["app_secret"], body, r.Header.Get("X-Hub-Signature-256")) {
		h.Log.Warn(h.Channel+" webhook with a bad signature", "account_id", acct.ID)
		http.Error(w, "bad signature", http.StatusUnauthorized)
		return
	}
	var wh Webhook
	if err := json.Unmarshal(body, &wh); err != nil {
		http.Error(w, "bad payload", http.StatusBadRequest)
		return
	}
	cfg := ParseConfig(acct)
	own := cfg.PageID
	if h.Channel == model.ChannelInstagram && cfg.InstagramID != "" {
		own = cfg.InstagramID
	}
	failed := false
	for _, e := range wh.Entry {
		if e.ID != "" && e.ID != own && e.ID != cfg.PageID {
			h.Log.Warn(h.Channel+" webhook for another page", "account_id", acct.ID)
			continue
		}
		for _, m := range e.Messaging {
			if m.Delivery != nil {
				for _, mid := range m.Delivery.MIDs {
					_ = h.Svc.MessageStatus(r.Context(), acct.TenantID, acct.ID, mid, "delivered", "")
				}
				continue
			}
			if m.Read != nil {
				if m.Read.MID != "" {
					_ = h.Svc.MessageStatus(r.Context(), acct.TenantID, acct.ID, m.Read.MID, "read", "")
				}
				continue
			}
			in := ToInbound(h.Channel, acct.ID, m)
			if in == nil {
				continue
			}
			if _, err := h.Svc.Receive(r.Context(), acct.TenantID, *in); err != nil {
				h.Log.Error(h.Channel+" inbound", "account_id", acct.ID, "err", err)
				failed = true
			}
		}
	}
	if failed {
		http.Error(w, "retry", http.StatusServiceUnavailable) // Meta retries; inbound is de-duplicated by mid
		return
	}
	w.WriteHeader(http.StatusOK)
}
