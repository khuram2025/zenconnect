// Package telegram is the Telegram channel (Bot API): a webhook for customer
// messages and sendMessage for replies.
//
// Built from the published Bot API documentation; NOT yet run against a real bot.
// Tests use a local stand-in for api.telegram.org.
//
// Account config: bot_username (shown to admins, optional), api_base (default
// https://api.telegram.org).
// Secrets: bot_token (from @BotFather).
//
// "Check" calls getMe and registers this service's webhook with setWebhook, with
// a secret_token derived from the bot token and the account key, so the admin
// never has to call the Bot API by hand.
package telegram

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/hook"
	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

const DefaultAPIBase = "https://api.telegram.org"

// Config is the non-secret account config.
type Config struct {
	BotUsername string `json:"bot_username,omitempty"`
	APIBase     string `json:"api_base,omitempty"`
}

func ParseConfig(a model.Account) Config {
	var c Config
	_ = json.Unmarshal(a.Config, &c)
	if c.APIBase == "" {
		c.APIBase = DefaultAPIBase
	}
	c.APIBase = strings.TrimRight(c.APIBase, "/")
	return c
}

// SecretToken is the X-Telegram-Bot-Api-Secret-Token we ask Telegram to send:
// HMAC(bot token, account key), so it changes when either does.
func SecretToken(botToken, publicKey string) string {
	m := hmac.New(sha256.New, []byte(botToken))
	m.Write([]byte("zc-telegram-webhook:" + publicKey))
	return hex.EncodeToString(m.Sum(nil))[:48]
}

// Adapter sends replies and sets up the webhook.
type Adapter struct {
	HTTP *http.Client
	// PublicURL is how Telegram reaches this service (CHANNELS_PUBLIC_URL).
	PublicURL string
}

func (a *Adapter) http() *http.Client {
	if a.HTTP != nil {
		return a.HTTP
	}
	return &http.Client{Timeout: 20 * time.Second}
}

type apiResult struct {
	OK          bool            `json:"ok"`
	Result      json.RawMessage `json:"result"`
	ErrorCode   int             `json:"error_code"`
	Description string          `json:"description"`
	Parameters  *struct {
		RetryAfter int `json:"retry_after"`
	} `json:"parameters"`
}

func (a *Adapter) call(ctx context.Context, cfg Config, token, method string, body any, out any) error {
	if token == "" {
		return core.Permanent(errors.New("telegram account has no bot_token"))
	}
	b, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.APIBase+"/bot"+token+"/"+method, bytes.NewReader(b))
	if err != nil {
		return core.Permanent(errors.New("telegram request could not be built"))
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.http().Do(req)
	if err != nil {
		// The URL holds the token: never put the raw error (which quotes it) in logs.
		return errors.New("telegram api unreachable")
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var r apiResult
	_ = json.Unmarshal(raw, &r)
	if r.OK {
		if out != nil {
			return json.Unmarshal(r.Result, out)
		}
		return nil
	}
	msg := fmt.Sprintf("telegram api %d: %s", resp.StatusCode, r.Description)
	switch {
	case resp.StatusCode == 429 || resp.StatusCode >= 500:
		return errors.New(msg)
	case resp.StatusCode == 401 || resp.StatusCode == 404:
		return errors.New(msg) // wrong or revoked token: retry after the admin fixes it
	case resp.StatusCode == 400 || resp.StatusCode == 403:
		return core.Permanent(errors.New(msg)) // chat not found, bot blocked by the user
	}
	return errors.New(msg)
}

// Send delivers a text reply to the customer's chat.
func (a *Adapter) Send(ctx context.Context, d core.Delivery) (string, error) {
	cfg := ParseConfig(d.Account)
	chat := d.Conversation.ExternalThread
	if chat == "" {
		for _, id := range d.Customer.Identities {
			if id.Kind == model.IdentTelegram {
				chat = id.Value
				break
			}
		}
	}
	if chat == "" {
		return "", core.Permanent(errors.New("customer has no Telegram chat"))
	}
	if len(d.Message.Attachments) > 0 {
		return "", core.Permanent(errors.New("sending attachments on Telegram is not supported yet"))
	}
	var out struct {
		MessageID int64 `json:"message_id"`
	}
	if err := a.call(ctx, cfg, d.Secrets["bot_token"], "sendMessage", map[string]any{"chat_id": chat, "text": d.Message.Text}, &out); err != nil {
		return "", err
	}
	return chat + ":" + strconv.FormatInt(out.MessageID, 10), nil
}

// WebhookURL is where Telegram posts updates for an account.
func (a *Adapter) WebhookURL(acct model.Account) string {
	return strings.TrimRight(a.PublicURL, "/") + "/webhooks/telegram/" + acct.PublicKey
}

// Check proves the token (getMe) and points the bot's webhook at this service.
func (a *Adapter) Check(ctx context.Context, acct model.Account, sec map[string]string) error {
	cfg := ParseConfig(acct)
	var me struct {
		Username string `json:"username"`
		IsBot    bool   `json:"is_bot"`
	}
	if err := a.call(ctx, cfg, sec["bot_token"], "getMe", map[string]any{}, &me); err != nil {
		return err
	}
	if !strings.HasPrefix(a.PublicURL, "https://") {
		return errors.New("the bot token works, but Telegram only delivers to an https address: set CHANNELS_PUBLIC_URL to the appliance's public https address")
	}
	return a.call(ctx, cfg, sec["bot_token"], "setWebhook", map[string]any{
		"url": a.WebhookURL(acct), "secret_token": SecretToken(sec["bot_token"], acct.PublicKey),
		"allowed_updates": []string{"message", "edited_message"}, "drop_pending_updates": false,
	}, nil)
}

// Update is a Bot API update.
type Update struct {
	UpdateID int64    `json:"update_id"`
	Message  *Message `json:"message"`
	Edited   *Message `json:"edited_message"`
}

// Message is a Bot API message.
type Message struct {
	MessageID int64 `json:"message_id"`
	From      *struct {
		ID           int64  `json:"id"`
		IsBot        bool   `json:"is_bot"`
		FirstName    string `json:"first_name"`
		LastName     string `json:"last_name"`
		Username     string `json:"username"`
		LanguageCode string `json:"language_code"`
	} `json:"from"`
	Chat struct {
		ID   int64  `json:"id"`
		Type string `json:"type"`
	} `json:"chat"`
	Text     string            `json:"text"`
	Caption  string            `json:"caption"`
	Photo    []json.RawMessage `json:"photo"`
	Document *struct {
		FileName string `json:"file_name"`
	} `json:"document"`
	Voice    json.RawMessage `json:"voice"`
	Sticker  json.RawMessage `json:"sticker"`
	Location *struct {
		Latitude  float64 `json:"latitude"`
		Longitude float64 `json:"longitude"`
	} `json:"location"`
	Contact *struct {
		PhoneNumber string `json:"phone_number"`
	} `json:"contact"`
}

// ToInbound turns an update into an inbound message; nil = nothing for the inbox.
func ToInbound(accountID string, u Update) *core.Inbound {
	m := u.Message
	edited := false
	if m == nil {
		m, edited = u.Edited, true
	}
	if m == nil || m.Chat.Type != "private" || (m.From != nil && m.From.IsBot) {
		return nil // groups and channels are not customer conversations
	}
	chat := strconv.FormatInt(m.Chat.ID, 10)
	in := &core.Inbound{AccountID: accountID, Identity: model.Identity{Kind: model.IdentTelegram, Value: chat}, ExternalThread: chat,
		ExternalID: chat + ":" + strconv.FormatInt(m.MessageID, 10)}
	if m.From != nil {
		in.Name = strings.TrimSpace(m.From.FirstName + " " + m.From.LastName)
		if in.Name == "" && m.From.Username != "" {
			in.Name = "@" + m.From.Username
		}
		in.Language = m.From.LanguageCode
	}
	text := m.Text
	if text == "" {
		text = m.Caption
	}
	switch {
	case len(m.Photo) > 0:
		text = strings.TrimSpace("[photo] " + text)
	case m.Document != nil:
		text = strings.TrimSpace("[file " + m.Document.FileName + "] " + text)
	case len(m.Voice) > 0:
		text = "[voice message]"
	case len(m.Sticker) > 0:
		text = "[sticker]"
	case m.Location != nil:
		text = fmt.Sprintf("[location] https://maps.google.com/?q=%f,%f", m.Location.Latitude, m.Location.Longitude)
	case m.Contact != nil:
		text = "[contact] " + m.Contact.PhoneNumber
	}
	if edited {
		in.ExternalID += ":edit"
		text = "(edited) " + text
	}
	if text == "" {
		return nil
	}
	in.Text = text
	return in
}

// Handler serves /webhooks/telegram/{key}.
type Handler struct {
	Svc *core.Service
	Log *slog.Logger
}

// Receive handles an update (POST).
func (h *Handler) Receive(w http.ResponseWriter, r *http.Request) {
	body, ok := hook.Body(w, r)
	if !ok {
		return
	}
	acct, sec, ok := hook.Account(h.Svc, h.Log, model.ChannelTelegram, w, r)
	if !ok {
		return
	}
	want := SecretToken(sec["bot_token"], acct.PublicKey)
	if sec["bot_token"] == "" || subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Telegram-Bot-Api-Secret-Token")), []byte(want)) != 1 {
		h.Log.Warn("telegram webhook with a bad secret token", "account_id", acct.ID)
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	var u Update
	if err := json.Unmarshal(body, &u); err != nil {
		http.Error(w, "bad payload", http.StatusBadRequest)
		return
	}
	in := ToInbound(acct.ID, u)
	if in != nil {
		if _, err := h.Svc.Receive(r.Context(), acct.TenantID, *in); err != nil {
			h.Log.Error("telegram inbound", "account_id", acct.ID, "err", err)
			http.Error(w, "retry", http.StatusServiceUnavailable) // Telegram retries; de-duplicated by id
			return
		}
	}
	w.WriteHeader(http.StatusOK)
}
