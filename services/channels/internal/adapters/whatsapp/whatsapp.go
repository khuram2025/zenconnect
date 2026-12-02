// Package whatsapp is the WhatsApp Business Platform (Meta Cloud API) channel:
// the webhook that receives customer messages and delivery statuses, and the
// Graph API client that sends replies and templates.
//
// Built from Meta's published API documentation; it has NOT been run against a
// real WhatsApp Business account yet (none exists for the project). The tests use
// a local stand-in for graph.facebook.com that follows the documented shapes.
//
// Account config: phone_number_id (required), api_base (default
// https://graph.facebook.com), graph_version (default v21.0).
// Secrets: access_token (system user token), app_secret (signs webhooks),
// verify_token (webhook subscription handshake).
package whatsapp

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
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

// DefaultAPIBase is Meta's Graph API host.
const DefaultAPIBase = "https://graph.facebook.com"

// DefaultVersion is the Graph API version used when the account names none.
const DefaultVersion = "v21.0"

// Config is the non-secret account config.
type Config struct {
	PhoneNumberID      string `json:"phone_number_id"`
	WABAID             string `json:"waba_id,omitempty"`
	DisplayPhoneNumber string `json:"display_phone_number,omitempty"`
	APIBase            string `json:"api_base,omitempty"`
	GraphVersion       string `json:"graph_version,omitempty"`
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

// Client talks to the Graph API.
type Client struct {
	HTTP *http.Client
}

func (cl *Client) http() *http.Client {
	if cl.HTTP != nil {
		return cl.HTTP
	}
	return &http.Client{Timeout: 20 * time.Second}
}

// apiError is Graph's error body.
type apiError struct {
	Error struct {
		Message   string `json:"message"`
		Type      string `json:"type"`
		Code      int    `json:"code"`
		Subcode   int    `json:"error_subcode"`
		FBTraceID string `json:"fbtrace_id"`
	} `json:"error"`
}

// Error codes that retrying cannot fix (Meta error code reference).
var permanentCodes = map[int]bool{
	100:    true, // invalid parameter
	131008: true, // required parameter missing
	131009: true, // parameter value invalid
	131021: true, // recipient cannot be sender
	131026: true, // message undeliverable
	131047: true, // re-engagement: more than 24 hours since the customer's last message
	131051: true, // unsupported message type
	132000: true, // template parameter count mismatch
	132001: true, // template does not exist
	132005: true, // template hydrated text too long
	132007: true, // template format character policy violated
	132012: true, // template parameter format mismatch
	132015: true, // template paused
	132016: true, // template disabled
	133010: true, // phone number not registered
}

func (cl *Client) do(ctx context.Context, method, u, token string, body any, out any) error {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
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
	resp, err := cl.http().Do(req)
	if err != nil {
		return fmt.Errorf("whatsapp api unreachable: %w", err) // retry: offline appliance, DNS, proxy
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 == 2 {
		if out != nil {
			return json.Unmarshal(b, out)
		}
		return nil
	}
	var ae apiError
	_ = json.Unmarshal(b, &ae)
	msg := fmt.Sprintf("whatsapp api %d: code %d: %s", resp.StatusCode, ae.Error.Code, ae.Error.Message)
	switch {
	case resp.StatusCode == 429 || resp.StatusCode >= 500 || ae.Error.Code == 4 || ae.Error.Code == 80007 || ae.Error.Code == 130429:
		return errors.New(msg) // rate limited or Meta-side trouble: retry
	case resp.StatusCode == 401 || ae.Error.Code == 190:
		return errors.New(msg) // token expired: retry after the admin fixes it
	case permanentCodes[ae.Error.Code] || resp.StatusCode/100 == 4:
		return core.Permanent(errors.New(msg))
	}
	return errors.New(msg)
}

// SendRequest is the body of POST /{phone_number_id}/messages.
type SendRequest struct {
	MessagingProduct string          `json:"messaging_product"`
	RecipientType    string          `json:"recipient_type"`
	To               string          `json:"to"`
	Type             string          `json:"type"`
	Text             *TextBody       `json:"text,omitempty"`
	Template         *TemplateBody   `json:"template,omitempty"`
	Context          *MessageContext `json:"context,omitempty"`
}

// TextBody is a text message.
type TextBody struct {
	PreviewURL bool   `json:"preview_url"`
	Body       string `json:"body"`
}

// TemplateBody is a template message.
type TemplateBody struct {
	Name       string              `json:"name"`
	Language   map[string]string   `json:"language"`
	Components []TemplateComponent `json:"components,omitempty"`
}

// TemplateComponent holds template parameters.
type TemplateComponent struct {
	Type       string              `json:"type"`
	Parameters []map[string]string `json:"parameters"`
}

// MessageContext quotes an earlier message.
type MessageContext struct {
	MessageID string `json:"message_id"`
}

type sendResponse struct {
	Messages []struct {
		ID string `json:"id"`
	} `json:"messages"`
}

// Adapter sends WhatsApp messages (core.Adapter).
type Adapter struct {
	Client *Client
}

// Send delivers one message.
func (a *Adapter) Send(ctx context.Context, d core.Delivery) (string, error) {
	cfg := ParseConfig(d.Account)
	token := d.Secrets["access_token"]
	if token == "" {
		return "", core.Permanent(errors.New("whatsapp account has no access_token"))
	}
	to := d.Conversation.ExternalThread
	if to == "" {
		for _, id := range d.Customer.Identities {
			if id.Kind == model.IdentPhone {
				to = strings.TrimPrefix(id.Value, "+")
				break
			}
		}
	}
	if to == "" {
		return "", core.Permanent(errors.New("customer has no WhatsApp number"))
	}
	req := SendRequest{MessagingProduct: "whatsapp", RecipientType: "individual", To: to}
	var mc model.MessageContent
	_ = json.Unmarshal(d.Message.Content, &mc)
	if mc.Template != nil {
		req.Type = "template"
		t := &TemplateBody{Name: mc.Template.Name, Language: map[string]string{"code": mc.Template.Language}}
		if len(mc.Template.Params) > 0 {
			comp := TemplateComponent{Type: "body"}
			for _, p := range mc.Template.Params {
				comp.Parameters = append(comp.Parameters, map[string]string{"type": "text", "text": p})
			}
			t.Components = []TemplateComponent{comp}
		}
		req.Template = t
	} else {
		if len(d.Message.Attachments) > 0 {
			return "", core.Permanent(errors.New("sending attachments on WhatsApp is not supported yet"))
		}
		req.Type = "text"
		req.Text = &TextBody{Body: d.Message.Text, PreviewURL: strings.Contains(d.Message.Text, "https://")}
	}
	var out sendResponse
	u := fmt.Sprintf("%s/%s/%s/messages", cfg.APIBase, cfg.GraphVersion, url.PathEscape(cfg.PhoneNumberID))
	if err := a.Client.do(ctx, http.MethodPost, u, token, req, &out); err != nil {
		return "", err
	}
	if len(out.Messages) == 0 || out.Messages[0].ID == "" {
		return "", errors.New("whatsapp api returned no message id")
	}
	return out.Messages[0].ID, nil
}

// Check verifies the token and number (GET /{phone_number_id}).
func (a *Adapter) Check(ctx context.Context, acct model.Account, sec map[string]string) error {
	cfg := ParseConfig(acct)
	if sec["access_token"] == "" {
		return errors.New("no access_token")
	}
	u := fmt.Sprintf("%s/%s/%s?fields=display_phone_number,verified_name,quality_rating", cfg.APIBase, cfg.GraphVersion,
		url.PathEscape(cfg.PhoneNumberID))
	return a.Client.do(ctx, http.MethodGet, u, sec["access_token"], nil, nil)
}

// FetchMedia downloads an inbound media file (GET /{media-id} gives a short-lived URL).
func (a *Adapter) FetchMedia(ctx context.Context, acct model.Account, sec map[string]string, mediaID string) ([]byte, string, error) {
	cfg := ParseConfig(acct)
	var meta struct {
		URL      string `json:"url"`
		MimeType string `json:"mime_type"`
	}
	u := fmt.Sprintf("%s/%s/%s", cfg.APIBase, cfg.GraphVersion, url.PathEscape(mediaID))
	if err := a.Client.do(ctx, http.MethodGet, u, sec["access_token"], nil, &meta); err != nil {
		return nil, "", err
	}
	mu, err := url.Parse(meta.URL)
	if err != nil || (mu.Scheme != "https" && mu.Scheme != "http") {
		return nil, "", errors.New("whatsapp media url is invalid")
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, meta.URL, nil)
	req.Header.Set("Authorization", "Bearer "+sec["access_token"])
	resp, err := a.Client.http().Do(req)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, "", fmt.Errorf("whatsapp media download: %d", resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 25<<20+1))
	if err != nil {
		return nil, "", err
	}
	if len(b) > 25<<20 {
		return nil, "", errors.New("media larger than 25 MB")
	}
	return b, meta.MimeType, nil
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

// Webhook payload (field "messages").
type Webhook struct {
	Object string `json:"object"`
	Entry  []struct {
		ID      string `json:"id"`
		Changes []struct {
			Field string `json:"field"`
			Value struct {
				MessagingProduct string `json:"messaging_product"`
				Metadata         struct {
					DisplayPhoneNumber string `json:"display_phone_number"`
					PhoneNumberID      string `json:"phone_number_id"`
				} `json:"metadata"`
				Contacts []struct {
					Profile struct {
						Name string `json:"name"`
					} `json:"profile"`
					WaID string `json:"wa_id"`
				} `json:"contacts"`
				Messages []InboundMessage `json:"messages"`
				Statuses []struct {
					ID          string `json:"id"`
					Status      string `json:"status"`
					Timestamp   string `json:"timestamp"`
					RecipientID string `json:"recipient_id"`
					Errors      []struct {
						Code    int    `json:"code"`
						Title   string `json:"title"`
						Message string `json:"message"`
					} `json:"errors"`
				} `json:"statuses"`
			} `json:"value"`
		} `json:"changes"`
	} `json:"entry"`
}

// Media is an inbound media object.
type Media struct {
	ID       string `json:"id"`
	MimeType string `json:"mime_type"`
	Caption  string `json:"caption"`
	Filename string `json:"filename"`
}

// InboundMessage is one customer message.
type InboundMessage struct {
	From      string `json:"from"`
	ID        string `json:"id"`
	Timestamp string `json:"timestamp"`
	Type      string `json:"type"`
	Text      *struct {
		Body string `json:"body"`
	} `json:"text"`
	Image    *Media `json:"image"`
	Document *Media `json:"document"`
	Audio    *Media `json:"audio"`
	Video    *Media `json:"video"`
	Sticker  *Media `json:"sticker"`
	Location *struct {
		Latitude  float64 `json:"latitude"`
		Longitude float64 `json:"longitude"`
		Name      string  `json:"name"`
		Address   string  `json:"address"`
	} `json:"location"`
	Button *struct {
		Text    string `json:"text"`
		Payload string `json:"payload"`
	} `json:"button"`
	Interactive *struct {
		Type        string `json:"type"`
		ButtonReply *struct {
			ID    string `json:"id"`
			Title string `json:"title"`
		} `json:"button_reply"`
		ListReply *struct {
			ID    string `json:"id"`
			Title string `json:"title"`
		} `json:"list_reply"`
	} `json:"interactive"`
	Reaction *struct {
		MessageID string `json:"message_id"`
		Emoji     string `json:"emoji"`
	} `json:"reaction"`
	Context *struct {
		ID string `json:"id"`
	} `json:"context"`
}

// toInbound converts a WhatsApp message to the core's Inbound (nil to ignore).
func toInbound(accountID, name string, m InboundMessage) *core.Inbound {
	in := &core.Inbound{
		AccountID: accountID, Identity: model.Identity{Kind: model.IdentPhone, Value: "+" + strings.TrimPrefix(m.From, "+")},
		Name: name, ExternalID: m.ID, ExternalThread: m.From,
	}
	media := func(kind string, md *Media) {
		if md == nil {
			return
		}
		in.Text = md.Caption
		fn := md.Filename
		if fn == "" {
			fn = kind + extFor(md.MimeType)
		}
		in.Attachments = append(in.Attachments, model.Attachment{Filename: fn, ContentType: firstNonEmpty(md.MimeType, "application/octet-stream"), ExternalRef: "wa-media:" + md.ID})
		if in.Text == "" {
			in.Text = "[" + kind + "]"
		}
	}
	switch m.Type {
	case "text":
		if m.Text != nil {
			in.Text = m.Text.Body
		}
	case "image":
		media("image", m.Image)
	case "document":
		media("document", m.Document)
	case "audio":
		media("audio", m.Audio)
	case "video":
		media("video", m.Video)
	case "sticker":
		media("sticker", m.Sticker)
	case "location":
		if l := m.Location; l != nil {
			in.Text = strings.TrimSpace(fmt.Sprintf("[location] %s %s https://maps.google.com/?q=%f,%f", l.Name, l.Address, l.Latitude, l.Longitude))
		}
	case "button":
		if m.Button != nil {
			in.Text = m.Button.Text
		}
	case "interactive":
		if it := m.Interactive; it != nil {
			if it.ButtonReply != nil {
				in.Text = it.ButtonReply.Title
			} else if it.ListReply != nil {
				in.Text = it.ListReply.Title
			}
		}
	case "reaction":
		return nil // reactions are not messages in the inbox
	default:
		in.Text = "[unsupported WhatsApp message type: " + m.Type + "]"
	}
	if in.Text == "" && len(in.Attachments) == 0 {
		return nil
	}
	return in
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

func extFor(mime string) string {
	switch strings.SplitN(mime, ";", 2)[0] {
	case "image/jpeg":
		return ".jpg"
	case "image/png":
		return ".png"
	case "image/webp":
		return ".webp"
	case "application/pdf":
		return ".pdf"
	case "audio/ogg":
		return ".ogg"
	case "audio/mpeg":
		return ".mp3"
	case "video/mp4":
		return ".mp4"
	}
	return ""
}

var keyRe = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

// Handler serves /webhooks/whatsapp/{key}.
type Handler struct {
	Svc *core.Service
	Log *slog.Logger
}

const maxWebhookBody = 3 << 20

// Verify answers Meta's subscription handshake (GET).
func (h *Handler) Verify(w http.ResponseWriter, r *http.Request) {
	acct, sec, ok := h.account(w, r)
	if !ok {
		return
	}
	_ = acct
	q := r.URL.Query()
	want := sec["verify_token"]
	got := q.Get("hub.verify_token")
	if q.Get("hub.mode") != "subscribe" || want == "" || subtle.ConstantTimeCompare([]byte(got), []byte(want)) != 1 {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	w.Header().Set("Content-Type", "text/plain")
	_, _ = io.WriteString(w, q.Get("hub.challenge"))
}

func (h *Handler) account(w http.ResponseWriter, r *http.Request) (model.Account, map[string]string, bool) {
	key := r.PathValue("key")
	if !keyRe.MatchString(key) {
		http.NotFound(w, r)
		return model.Account{}, nil, false
	}
	ref, err := h.Svc.Store.AccountByPublicKey(r.Context(), model.ChannelWhatsApp, key)
	if err != nil {
		if !errors.Is(err, store.ErrNotFound) {
			h.Log.Error("whatsapp webhook account lookup", "err", err)
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
		} else {
			http.NotFound(w, r)
		}
		return model.Account{}, nil, false
	}
	var acct model.Account
	err = h.Svc.Store.InTenant(r.Context(), ref.TenantID, func(tx *store.Tx) error {
		var err error
		acct, err = tx.Account(r.Context(), ref.ID)
		return err
	})
	if err != nil {
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
		return acct, nil, false
	}
	sec, err := h.Svc.AccountSecrets(acct)
	if err != nil {
		h.Log.Error("whatsapp webhook secrets", "account_id", acct.ID, "err", err)
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
		return acct, nil, false
	}
	return acct, sec, true
}

// ValidSignature checks X-Hub-Signature-256 (HMAC-SHA256 of the raw body with the app secret).
func ValidSignature(appSecret string, body []byte, header string) bool {
	sig, ok := strings.CutPrefix(header, "sha256=")
	if !ok || appSecret == "" {
		return false
	}
	got, err := hex.DecodeString(sig)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, []byte(appSecret))
	mac.Write(body)
	return hmac.Equal(got, mac.Sum(nil))
}

// Receive handles a webhook delivery (POST).
func (h *Handler) Receive(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxWebhookBody+1))
	if err != nil || len(body) > maxWebhookBody {
		http.Error(w, "too large", http.StatusRequestEntityTooLarge)
		return
	}
	acct, sec, ok := h.account(w, r)
	if !ok {
		return
	}
	if !ValidSignature(sec["app_secret"], body, r.Header.Get("X-Hub-Signature-256")) {
		h.Log.Warn("whatsapp webhook with a bad signature", "account_id", acct.ID)
		http.Error(w, "bad signature", http.StatusUnauthorized)
		return
	}
	var wh Webhook
	if err := json.Unmarshal(body, &wh); err != nil {
		http.Error(w, "bad payload", http.StatusBadRequest)
		return
	}
	cfg := ParseConfig(acct)
	tid := acct.TenantID
	failed := false
	for _, e := range wh.Entry {
		for _, ch := range e.Changes {
			if ch.Field != "messages" {
				continue
			}
			v := ch.Value
			if v.Metadata.PhoneNumberID != "" && v.Metadata.PhoneNumberID != cfg.PhoneNumberID {
				h.Log.Warn("whatsapp webhook for another phone number id", "account_id", acct.ID)
				continue
			}
			names := map[string]string{}
			for _, c := range v.Contacts {
				names[c.WaID] = c.Profile.Name
			}
			for _, m := range v.Messages {
				in := toInbound(acct.ID, names[m.From], m)
				if in == nil {
					continue
				}
				if _, err := h.Svc.Receive(r.Context(), tid, *in); err != nil {
					h.Log.Error("whatsapp inbound", "account_id", acct.ID, "err", err)
					failed = true
				}
			}
			for _, st := range v.Statuses {
				status := st.Status
				errText := ""
				if len(st.Errors) > 0 {
					errText = strconv.Itoa(st.Errors[0].Code) + " " + firstNonEmpty(st.Errors[0].Message, st.Errors[0].Title)
				}
				switch status {
				case "sent", "delivered", "read", "failed":
				default:
					continue
				}
				if err := h.Svc.MessageStatus(r.Context(), tid, acct.ID, st.ID, status, errText); err != nil {
					h.Log.Error("whatsapp status", "account_id", acct.ID, "err", err)
					failed = true
				}
			}
		}
	}
	if failed {
		// Meta retries non-2xx deliveries; inbound messages are de-duplicated by id.
		http.Error(w, "retry", http.StatusServiceUnavailable)
		return
	}
	w.WriteHeader(http.StatusOK)
}
