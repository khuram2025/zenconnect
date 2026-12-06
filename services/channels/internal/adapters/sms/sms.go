// Package sms is the SMS channel through a messaging provider: Twilio or
// Telnyx. Inbound texts and delivery reports arrive on webhooks; replies go out
// through the provider's REST API from the account's number.
//
// Built from the providers' published API documentation; NOT yet run against a
// real account. Tests use local stand-ins for the providers.
//
// Account config: provider ("twilio" or "telnyx"), from_number (E.164, required),
// account_sid (Twilio), messaging_profile_id (Telnyx, optional), public_key
// (Telnyx webhook signing key, base64), api_base (override, tests).
// Secrets: auth_token (Twilio) or api_key (Telnyx).
package sms

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/adapters/hook"
	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

const (
	ProviderTwilio = "twilio"
	ProviderTelnyx = "telnyx"
	twilioBase     = "https://api.twilio.com"
	telnyxBase     = "https://api.telnyx.com"
)

// Config is the non-secret account config.
type Config struct {
	Provider           string `json:"provider"`
	FromNumber         string `json:"from_number"`
	AccountSID         string `json:"account_sid,omitempty"`
	MessagingProfileID string `json:"messaging_profile_id,omitempty"`
	PublicKey          string `json:"public_key,omitempty"`
	APIBase            string `json:"api_base,omitempty"`
}

func ParseConfig(a model.Account) Config {
	var c Config
	_ = json.Unmarshal(a.Config, &c)
	if c.APIBase == "" {
		c.APIBase = twilioBase
		if c.Provider == ProviderTelnyx {
			c.APIBase = telnyxBase
		}
	}
	c.APIBase = strings.TrimRight(c.APIBase, "/")
	return c
}

// Adapter sends texts through the account's provider.
type Adapter struct {
	HTTP *http.Client
	// PublicURL is how the provider reaches this service (CHANNELS_PUBLIC_URL).
	PublicURL string
}

func (a *Adapter) http() *http.Client {
	if a.HTTP != nil {
		return a.HTTP
	}
	return &http.Client{Timeout: 20 * time.Second}
}

// WebhookURL is the inbound-message address; StatusURL receives delivery reports.
func (a *Adapter) WebhookURL(acct model.Account) string {
	return strings.TrimRight(a.PublicURL, "/") + "/webhooks/sms/" + acct.PublicKey
}
func (a *Adapter) StatusURL(acct model.Account) string { return a.WebhookURL(acct) + "/status" }

func classify(status int, msg string) error {
	switch {
	case status == 429 || status >= 500:
		return errors.New(msg)
	case status == 401 || status == 403:
		return errors.New(msg) // credentials: retry after the admin fixes them
	case status/100 == 4:
		return core.Permanent(errors.New(msg)) // bad number, unverified sender
	}
	return errors.New(msg)
}

func recipient(d core.Delivery) string {
	if d.Conversation.ExternalThread != "" {
		return d.Conversation.ExternalThread
	}
	for _, id := range d.Customer.Identities {
		if id.Kind == model.IdentPhone {
			return id.Value
		}
	}
	return ""
}

// Send delivers a text.
func (a *Adapter) Send(ctx context.Context, d core.Delivery) (string, error) {
	cfg := ParseConfig(d.Account)
	to := recipient(d)
	if to == "" {
		return "", core.Permanent(errors.New("customer has no phone number"))
	}
	if len(d.Message.Attachments) > 0 {
		return "", core.Permanent(errors.New("sending attachments by SMS is not supported yet"))
	}
	switch cfg.Provider {
	case ProviderTwilio:
		return a.sendTwilio(ctx, cfg, d, to)
	case ProviderTelnyx:
		return a.sendTelnyx(ctx, cfg, d, to)
	}
	return "", core.Permanent(errors.New("sms account has no provider"))
}

func (a *Adapter) sendTwilio(ctx context.Context, cfg Config, d core.Delivery, to string) (string, error) {
	token := d.Secrets["auth_token"]
	if token == "" || cfg.AccountSID == "" {
		return "", core.Permanent(errors.New("twilio account needs account_sid and auth_token"))
	}
	form := url.Values{"To": {to}, "From": {cfg.FromNumber}, "Body": {d.Message.Text}}
	if strings.HasPrefix(a.PublicURL, "https://") {
		form.Set("StatusCallback", a.StatusURL(d.Account))
	}
	u := fmt.Sprintf("%s/2010-04-01/Accounts/%s/Messages.json", cfg.APIBase, url.PathEscape(cfg.AccountSID))
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, u, strings.NewReader(form.Encode()))
	req.SetBasicAuth(cfg.AccountSID, token)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := a.http().Do(req)
	if err != nil {
		return "", fmt.Errorf("twilio unreachable: %w", err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var out struct {
		SID     string `json:"sid"`
		Code    int    `json:"code"`
		Message string `json:"message"`
	}
	_ = json.Unmarshal(b, &out)
	if resp.StatusCode/100 != 2 {
		return "", classify(resp.StatusCode, fmt.Sprintf("twilio %d: %d %s", resp.StatusCode, out.Code, out.Message))
	}
	if out.SID == "" {
		return "", errors.New("twilio returned no message sid")
	}
	return out.SID, nil
}

func (a *Adapter) sendTelnyx(ctx context.Context, cfg Config, d core.Delivery, to string) (string, error) {
	key := d.Secrets["api_key"]
	if key == "" {
		return "", core.Permanent(errors.New("telnyx account has no api_key"))
	}
	body := map[string]any{"from": cfg.FromNumber, "to": to, "text": d.Message.Text}
	if cfg.MessagingProfileID != "" {
		body["messaging_profile_id"] = cfg.MessagingProfileID
	}
	if strings.HasPrefix(a.PublicURL, "https://") {
		body["webhook_url"] = a.StatusURL(d.Account)
	}
	b, _ := json.Marshal(body)
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, cfg.APIBase+"/v2/messages", bytes.NewReader(b))
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.http().Do(req)
	if err != nil {
		return "", fmt.Errorf("telnyx unreachable: %w", err)
	}
	defer resp.Body.Close()
	rb, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var out struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
		Errors []struct {
			Code   string `json:"code"`
			Title  string `json:"title"`
			Detail string `json:"detail"`
		} `json:"errors"`
	}
	_ = json.Unmarshal(rb, &out)
	if resp.StatusCode/100 != 2 {
		msg := fmt.Sprintf("telnyx %d", resp.StatusCode)
		if len(out.Errors) > 0 {
			msg += ": " + out.Errors[0].Code + " " + out.Errors[0].Title + " " + out.Errors[0].Detail
		}
		return "", classify(resp.StatusCode, msg)
	}
	if out.Data.ID == "" {
		return "", errors.New("telnyx returned no message id")
	}
	return out.Data.ID, nil
}

// Check proves the credentials by reading the account (Twilio) or the number (Telnyx).
func (a *Adapter) Check(ctx context.Context, acct model.Account, sec map[string]string) error {
	cfg := ParseConfig(acct)
	var req *http.Request
	switch cfg.Provider {
	case ProviderTwilio:
		if sec["auth_token"] == "" {
			return errors.New("no auth_token")
		}
		req, _ = http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("%s/2010-04-01/Accounts/%s.json", cfg.APIBase, url.PathEscape(cfg.AccountSID)), nil)
		req.SetBasicAuth(cfg.AccountSID, sec["auth_token"])
	case ProviderTelnyx:
		if sec["api_key"] == "" {
			return errors.New("no api_key")
		}
		req, _ = http.NewRequestWithContext(ctx, http.MethodGet, cfg.APIBase+"/v2/phone_numbers?filter[phone_number]="+url.QueryEscape(cfg.FromNumber), nil)
		req.Header.Set("Authorization", "Bearer "+sec["api_key"])
	default:
		return errors.New("no provider")
	}
	resp, err := a.http().Do(req)
	if err != nil {
		return fmt.Errorf("%s unreachable", cfg.Provider)
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("%s answered %d: check the credentials", cfg.Provider, resp.StatusCode)
	}
	return nil
}

// ---- webhooks -----------------------------------------------------------------------

// TwilioSignature is X-Twilio-Signature for a form POST to fullURL.
func TwilioSignature(authToken, fullURL string, form url.Values) string {
	keys := make([]string, 0, len(form))
	for k := range form {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	b.WriteString(fullURL)
	for _, k := range keys {
		for _, v := range form[k] {
			b.WriteString(k)
			b.WriteString(v)
		}
	}
	m := hmac.New(sha1.New, []byte(authToken))
	m.Write([]byte(b.String()))
	return base64.StdEncoding.EncodeToString(m.Sum(nil))
}

// ValidTelnyx checks telnyx-signature-ed25519 over "timestamp|body", within 5 minutes.
func ValidTelnyx(publicKeyB64, sigB64, ts string, body []byte, now time.Time) bool {
	pk, err := base64.StdEncoding.DecodeString(publicKeyB64)
	if err != nil || len(pk) != ed25519.PublicKeySize {
		return false
	}
	sig, err := base64.StdEncoding.DecodeString(sigB64)
	if err != nil {
		return false
	}
	sec, err := strconv.ParseInt(ts, 10, 64)
	if err != nil || now.Sub(time.Unix(sec, 0)).Abs() > 5*time.Minute {
		return false
	}
	return ed25519.Verify(pk, append([]byte(ts+"|"), body...), sig)
}

// Handler serves /webhooks/sms/{key} (inbound) and /webhooks/sms/{key}/status.
type Handler struct {
	Svc     *core.Service
	Log     *slog.Logger
	Adapter *Adapter
	Now     func() time.Time
}

func (h *Handler) now() time.Time {
	if h.Now != nil {
		return h.Now()
	}
	return time.Now()
}

type telnyxEvent struct {
	Data struct {
		EventType string `json:"event_type"`
		Payload   struct {
			ID   string `json:"id"`
			Text string `json:"text"`
			From struct {
				PhoneNumber string `json:"phone_number"`
			} `json:"from"`
			To []struct {
				PhoneNumber string `json:"phone_number"`
				Status      string `json:"status"`
			} `json:"to"`
			Media []struct {
				URL string `json:"url"`
			} `json:"media"`
			Errors []struct {
				Title string `json:"title"`
			} `json:"errors"`
		} `json:"payload"`
	} `json:"data"`
}

// Inbound handles a received text.
func (h *Handler) Inbound(w http.ResponseWriter, r *http.Request) { h.serve(w, r, false) }

// Status handles a delivery report.
func (h *Handler) Status(w http.ResponseWriter, r *http.Request) { h.serve(w, r, true) }

func (h *Handler) serve(w http.ResponseWriter, r *http.Request, status bool) {
	body, ok := hook.Body(w, r)
	if !ok {
		return
	}
	acct, sec, ok := hook.Account(h.Svc, h.Log, model.ChannelSMS, w, r)
	if !ok {
		return
	}
	cfg := ParseConfig(acct)
	var in *core.Inbound
	var ext, st, errText string
	switch cfg.Provider {
	case ProviderTwilio:
		form, err := url.ParseQuery(string(body))
		if err != nil {
			http.Error(w, "bad payload", http.StatusBadRequest)
			return
		}
		target := h.Adapter.WebhookURL(acct)
		if status {
			target = h.Adapter.StatusURL(acct)
		}
		want := TwilioSignature(sec["auth_token"], target, form)
		if sec["auth_token"] == "" || subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Twilio-Signature")), []byte(want)) != 1 {
			h.Log.Warn("sms webhook with a bad Twilio signature", "account_id", acct.ID)
			http.Error(w, "bad signature", http.StatusForbidden)
			return
		}
		if status {
			ext, st, errText = form.Get("MessageSid"), form.Get("MessageStatus"), form.Get("ErrorCode")
		} else {
			text := form.Get("Body")
			if n, _ := strconv.Atoi(form.Get("NumMedia")); n > 0 {
				for i := 0; i < n && i < 10; i++ {
					text = strings.TrimSpace(text + "\n[media] " + form.Get("MediaUrl"+strconv.Itoa(i)))
				}
			}
			in = &core.Inbound{AccountID: acct.ID, Identity: model.Identity{Kind: model.IdentPhone, Value: form.Get("From")},
				ExternalID: form.Get("MessageSid"), ExternalThread: form.Get("From"), Text: text}
		}
	case ProviderTelnyx:
		if !ValidTelnyx(cfg.PublicKey, r.Header.Get("telnyx-signature-ed25519"), r.Header.Get("telnyx-timestamp"), body, h.now()) {
			h.Log.Warn("sms webhook with a bad Telnyx signature", "account_id", acct.ID)
			http.Error(w, "bad signature", http.StatusForbidden)
			return
		}
		var ev telnyxEvent
		if err := json.Unmarshal(body, &ev); err != nil {
			http.Error(w, "bad payload", http.StatusBadRequest)
			return
		}
		p := ev.Data.Payload
		switch ev.Data.EventType {
		case "message.received":
			text := p.Text
			for _, m := range p.Media {
				text = strings.TrimSpace(text + "\n[media] " + m.URL)
			}
			in = &core.Inbound{AccountID: acct.ID, Identity: model.Identity{Kind: model.IdentPhone, Value: p.From.PhoneNumber},
				ExternalID: p.ID, ExternalThread: p.From.PhoneNumber, Text: text}
		case "message.sent", "message.finalized":
			ext = p.ID
			if len(p.To) > 0 {
				st = p.To[0].Status
			}
			if len(p.Errors) > 0 {
				errText = p.Errors[0].Title
			}
		}
	default:
		http.Error(w, "account has no provider", http.StatusConflict)
		return
	}
	if in != nil && in.Text != "" && strings.HasPrefix(in.Identity.Value, "+") {
		if _, err := h.Svc.Receive(r.Context(), acct.TenantID, *in); err != nil {
			h.Log.Error("sms inbound", "account_id", acct.ID, "err", err)
			http.Error(w, "retry", http.StatusServiceUnavailable)
			return
		}
	}
	if ext != "" {
		if s := mapStatus(st); s != "" {
			if err := h.Svc.MessageStatus(r.Context(), acct.TenantID, acct.ID, ext, s, errText); err != nil {
				h.Log.Error("sms status", "account_id", acct.ID, "err", err)
			}
		}
	}
	if cfg.Provider == ProviderTwilio {
		w.Header().Set("Content-Type", "text/xml") // empty TwiML: no automatic reply
		_, _ = io.WriteString(w, "<Response></Response>")
		return
	}
	w.WriteHeader(http.StatusOK)
}

// mapStatus turns provider delivery states into ours (sent, delivered, failed).
func mapStatus(s string) string {
	switch s {
	case "sent", "queued", "sending", "accepted":
		return "sent"
	case "delivered":
		return "delivered"
	case "failed", "undelivered", "delivery_failed", "sending_failed", "delivery_unconfirmed":
		return "failed"
	}
	return ""
}
