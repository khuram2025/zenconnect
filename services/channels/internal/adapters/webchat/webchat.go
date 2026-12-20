// Package webchat is the web chat channel: the public API that the embeddable
// widget (widget.js) talks to, visitor tokens, a live event stream (server-sent
// events) per conversation, and per-IP and per-visitor rate limits. It needs no
// internet connection: an on-site appliance serves the widget to the
// customer's own website or intranet.
package webchat

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/events"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

//go:embed widget.js
var widgetJS []byte

//go:embed demo.html
var demoHTML []byte

// Adapter delivers agent messages to the visitor: they reach the browser over the
// live stream, so sending only marks them sent.
type Adapter struct{}

// Send implements core.Adapter.
func (Adapter) Send(context.Context, core.Delivery) (string, error) { return "", nil }

// Config is a widget's public config (account config fields used by the widget).
type Config struct {
	Title          string   `json:"title"`
	Subtitle       string   `json:"subtitle"`
	Color          string   `json:"color"`
	Position       string   `json:"position"` // right | left
	AskName        bool     `json:"ask_name"`
	AskEmail       bool     `json:"ask_email"`
	GreetingText   string   `json:"greeting_text"`
	AllowedOrigins []string `json:"allowed_origins"`
	Language       string   `json:"language"`
}

var colorRe = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

// ParseConfig reads a widget config with defaults.
func ParseConfig(a model.Account) Config {
	var c Config
	_ = json.Unmarshal(a.Config, &c)
	if c.Title == "" {
		c.Title = a.Name
	}
	if !colorRe.MatchString(c.Color) {
		c.Color = "#2563eb"
	}
	if c.Position != "left" {
		c.Position = "right"
	}
	return c
}

// ---------------------------------------------------------------------------
// Visitor tokens
// ---------------------------------------------------------------------------

// Tokens signs visitor tokens (HMAC-SHA256). They bind a visitor id to one widget.
type Tokens struct {
	Key []byte
	TTL time.Duration
	Now func() time.Time
}

// NewTokens returns a signer; an empty key gets a random one (tokens then end at restart).
func NewTokens(key []byte) *Tokens {
	if len(key) == 0 {
		key = make([]byte, 32)
		_, _ = rand.Read(key)
	}
	return &Tokens{Key: key, TTL: 30 * 24 * time.Hour}
}

func (t *Tokens) now() time.Time {
	if t.Now != nil {
		return t.Now()
	}
	return time.Now()
}

func (t *Tokens) mac(payload string) []byte {
	m := hmac.New(sha256.New, t.Key)
	m.Write([]byte("zc-webchat/v1|" + payload))
	return m.Sum(nil)
}

// Issue returns a token for a visitor of an account.
func (t *Tokens) Issue(tenantID, accountID, visitorID string) string {
	payload := strings.Join([]string{tenantID, accountID, visitorID, strconv.FormatInt(t.now().Add(t.TTL).Unix(), 10)}, "|")
	return base64.RawURLEncoding.EncodeToString([]byte(payload)) + "." + base64.RawURLEncoding.EncodeToString(t.mac(payload))
}

// Verify checks a token for an account and returns the visitor id.
func (t *Tokens) Verify(tok, tenantID, accountID string) (string, bool) {
	p, sig, ok := strings.Cut(tok, ".")
	if !ok {
		return "", false
	}
	pb, err1 := base64.RawURLEncoding.DecodeString(p)
	sb, err2 := base64.RawURLEncoding.DecodeString(sig)
	if err1 != nil || err2 != nil || !hmac.Equal(sb, t.mac(string(pb))) {
		return "", false
	}
	parts := strings.Split(string(pb), "|")
	if len(parts) != 4 || parts[0] != tenantID || parts[1] != accountID {
		return "", false
	}
	exp, err := strconv.ParseInt(parts[3], 10, 64)
	if err != nil || t.now().Unix() > exp {
		return "", false
	}
	return parts[2], true
}

func newVisitorID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return "v_" + base64.RawURLEncoding.EncodeToString(b)
}

// ---------------------------------------------------------------------------
// Rate limits
// ---------------------------------------------------------------------------

// Limiter is a small token bucket per key.
type Limiter struct {
	Rate  float64 // tokens per second
	Burst float64
	mu    sync.Mutex
	b     map[string]*bucket
	n     int
}

type bucket struct {
	tokens float64
	last   time.Time
}

// Allow takes one token for key.
func (l *Limiter) Allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if l.b == nil {
		l.b = map[string]*bucket{}
	}
	l.n++
	if l.n%1000 == 0 { // drop idle buckets now and then
		for k, v := range l.b {
			if now.Sub(v.last) > 10*time.Minute {
				delete(l.b, k)
			}
		}
	}
	bk, ok := l.b[key]
	if !ok {
		bk = &bucket{tokens: l.Burst, last: now}
		l.b[key] = bk
	}
	bk.tokens = minf(l.Burst, bk.tokens+now.Sub(bk.last).Seconds()*l.Rate)
	bk.last = now
	if bk.tokens < 1 {
		return false
	}
	bk.tokens--
	return true
}

func minf(a, b float64) float64 {
	if a < b {
		return a
	}
	return b
}

// ---------------------------------------------------------------------------
// Live hub
// ---------------------------------------------------------------------------

// Hub fans conversation events out to the visitors' streams.
type Hub struct {
	mu   sync.Mutex
	subs map[string]map[chan []byte]struct{}
}

// Subscribe returns a channel of visitor-safe events for a conversation.
func (h *Hub) Subscribe(convID string) (chan []byte, func()) {
	ch := make(chan []byte, 32)
	h.mu.Lock()
	if h.subs == nil {
		h.subs = map[string]map[chan []byte]struct{}{}
	}
	if h.subs[convID] == nil {
		h.subs[convID] = map[chan []byte]struct{}{}
	}
	h.subs[convID][ch] = struct{}{}
	h.mu.Unlock()
	return ch, func() {
		h.mu.Lock()
		delete(h.subs[convID], ch)
		if len(h.subs[convID]) == 0 {
			delete(h.subs, convID)
		}
		h.mu.Unlock()
	}
}

// Feed takes a conversation event from the bus and forwards a visitor-safe form.
// Agent and user ids never reach the visitor.
func (h *Hub) Feed(env events.Envelope) {
	var d map[string]any
	if json.Unmarshal(env.Data, &d) != nil {
		return
	}
	convID, _ := d["conversation_id"].(string)
	if convID == "" {
		return
	}
	if d["channel"] != nil && d["channel"] != model.ChannelChat {
		return
	}
	var out map[string]any
	switch env.Type {
	case "zc.conversation.message_sent", "zc.conversation.message_received":
		out = map[string]any{"type": "message", "message": map[string]any{
			"id": d["message_id"], "author": d["author"], "text": d["text"], "created_at": d["sent_at"], "attachments": d["attachments"],
		}}
	case "zc.conversation.status_changed":
		out = map[string]any{"type": "status", "status": visitorStatus(fmt.Sprint(d["status"]))}
	case "zc.conversation.typing":
		if d["author"] == "customer" {
			return
		}
		out = map[string]any{"type": "typing"}
	case "zc.conversation.ended":
		out = map[string]any{"type": "ended", "reason": d["reason"]}
	default:
		return
	}
	b, _ := json.Marshal(out)
	h.mu.Lock()
	for ch := range h.subs[convID] {
		select {
		case ch <- b:
		default: // slow reader: it reloads messages on reconnect
		}
	}
	h.mu.Unlock()
}

// visitorStatus hides internal routing states from the visitor.
func visitorStatus(s string) string {
	switch s {
	case model.StatusAssigned:
		return "connected"
	case model.StatusClosed:
		return "closed"
	case model.StatusBot:
		return "bot"
	default:
		return "waiting"
	}
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

// Handler serves the widget's public API.
type Handler struct {
	Svc    *core.Service
	Tokens *Tokens
	Hub    *Hub
	Log    *slog.Logger
	// TrustProxy uses X-Forwarded-For for rate limits (behind the appliance's reverse proxy).
	TrustProxy bool

	ipLimit  Limiter
	msgLimit Limiter
	once     sync.Once
}

func (h *Handler) init() {
	h.once.Do(func() {
		h.ipLimit = Limiter{Rate: 1, Burst: 30}    // sessions and reads per IP
		h.msgLimit = Limiter{Rate: 0.5, Burst: 10} // messages per visitor
	})
}

// Register adds the routes.
func (h *Handler) Register(mux *http.ServeMux) {
	h.init()
	const p = "/public/v1/widgets/{key}"
	mux.HandleFunc("GET /widget.js", h.script)
	mux.HandleFunc("GET /widget/demo", h.demo)
	mux.HandleFunc("OPTIONS "+p+"/", h.preflight)
	mux.HandleFunc("GET "+p+"/config", h.wrap(h.config, false))
	mux.HandleFunc("POST "+p+"/sessions", h.wrap(h.session, false))
	mux.HandleFunc("POST "+p+"/messages", h.wrap(h.postMessage, true))
	mux.HandleFunc("GET "+p+"/conversations/{cid}/messages", h.wrap(h.messages, true))
	mux.HandleFunc("GET "+p+"/conversations/{cid}/stream", h.wrap(h.stream, true))
	mux.HandleFunc("POST "+p+"/conversations/{cid}/typing", h.wrap(h.typing, true))
	mux.HandleFunc("POST "+p+"/conversations/{cid}/close", h.wrap(h.close, true))
	h.registerLinks(mux)
}

func (h *Handler) script(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=300")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = w.Write(widgetJS)
}

func (h *Handler) demo(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(demoHTML)
}

func (h *Handler) preflight(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST")
	w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
	w.Header().Set("Access-Control-Max-Age", "600")
	w.WriteHeader(http.StatusNoContent)
}

type reqCtx struct {
	acct      model.Account
	cfg       Config
	visitorID string
	link      *model.ChatLink // chat link page (053); nil for the embeddable widget
}

// scope is what a visitor token is bound to: the widget's account, or one chat link. A
// widget token never works on a link page and the other way round.
func (rc reqCtx) scope() string {
	if rc.link != nil {
		return "link:" + rc.link.ID
	}
	return rc.acct.ID
}

func (h *Handler) clientIP(r *http.Request) string {
	if h.TrustProxy {
		if f := r.Header.Get("X-Forwarded-For"); f != "" {
			return strings.TrimSpace(strings.Split(f, ",")[0])
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

var keyRe = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

func (h *Handler) wrap(fn func(http.ResponseWriter, *http.Request, reqCtx), needToken bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		key := r.PathValue("key")
		if !keyRe.MatchString(key) {
			jsonErr(w, 404, "not_found", "Unknown widget")
			return
		}
		if !h.ipLimit.Allow("ip:" + h.clientIP(r)) {
			jsonErr(w, 429, "rate_limited", "Too many requests")
			return
		}
		ref, err := h.Svc.Store.AccountByPublicKey(r.Context(), model.ChannelChat, key)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				jsonErr(w, 404, "not_found", "Unknown widget")
			} else {
				h.Log.Error("widget lookup", "err", err)
				jsonErr(w, 503, "unavailable", "Chat is unavailable")
			}
			return
		}
		var acct model.Account
		if err := h.Svc.Store.InTenant(r.Context(), ref.TenantID, func(tx *store.Tx) error {
			var err error
			acct, err = tx.Account(r.Context(), ref.ID)
			return err
		}); err != nil {
			jsonErr(w, 503, "unavailable", "Chat is unavailable")
			return
		}
		cfg := ParseConfig(acct)
		origin := r.Header.Get("Origin")
		if origin != "" {
			if !originAllowed(cfg.AllowedOrigins, origin) {
				jsonErr(w, 403, "origin_not_allowed", "This website may not use this chat widget")
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
		}
		h.finish(w, r, reqCtx{acct: acct, cfg: cfg}, fn, needToken)
	}
}

func (h *Handler) finish(w http.ResponseWriter, r *http.Request, rc reqCtx, fn func(http.ResponseWriter, *http.Request, reqCtx), needToken bool) {
	if needToken {
		tok, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if tok == "" {
			tok = r.URL.Query().Get("token") // EventSource cannot set headers
		}
		vid, ok := h.Tokens.Verify(tok, rc.acct.TenantID, rc.scope())
		if !ok {
			jsonErr(w, 401, "unauthorized", "Start a new chat session")
			return
		}
		rc.visitorID = vid
	}
	fn(w, r, rc)
}

func originAllowed(list []string, origin string) bool {
	if len(list) == 0 {
		return true
	}
	for _, o := range list {
		if o == "*" || strings.EqualFold(strings.TrimRight(o, "/"), origin) {
			return true
		}
	}
	return false
}

func jsonErr(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, map[string]any{"error": code, "message": msg})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func decode(r *http.Request, v any) error {
	dec := json.NewDecoder(io.LimitReader(r.Body, 32<<10))
	dec.DisallowUnknownFields()
	return dec.Decode(v)
}

func (h *Handler) config(w http.ResponseWriter, _ *http.Request, rc reqCtx) {
	if l := rc.link; l != nil {
		writeJSON(w, 200, map[string]any{
			"title": l.Title, "subtitle": l.Subtitle, "color": l.Color, "greeting_text": l.GreetingText,
			"language": l.Language, "ask_name": true, "ask_email": true, "require_name": true, "require_email": true,
			"enabled": rc.acct.Enabled,
		})
		return
	}
	c := rc.cfg
	writeJSON(w, 200, map[string]any{
		"title": c.Title, "subtitle": c.Subtitle, "color": c.Color, "position": c.Position,
		"ask_name": c.AskName, "ask_email": c.AskEmail, "greeting_text": c.GreetingText,
		"language": c.Language, "enabled": rc.acct.Enabled,
	})
}

// session issues (or renews) a visitor token and returns the visitor's open conversation.
func (h *Handler) session(w http.ResponseWriter, r *http.Request, rc reqCtx) {
	var body struct {
		Token string `json:"token"`
	}
	if r.ContentLength != 0 {
		if err := decode(r, &body); err != nil {
			jsonErr(w, 400, "invalid_json", "Invalid request")
			return
		}
	}
	vid, ok := h.Tokens.Verify(body.Token, rc.acct.TenantID, rc.scope())
	if !ok {
		vid = newVisitorID()
	}
	convID := ""
	status := ""
	_ = h.Svc.Store.InTenant(r.Context(), rc.acct.TenantID, func(tx *store.Tx) error {
		cust, err := tx.CustomerByIdentity(r.Context(), model.Identity{Kind: model.IdentVisitor, Value: vid})
		if err != nil {
			return err
		}
		c, err := tx.LatestConversation(r.Context(), rc.acct.ID, cust, "")
		if err != nil {
			return err
		}
		if c.Status != model.StatusClosed && (rc.link == nil || c.LinkID == rc.link.ID) {
			convID, status = c.ID, visitorStatus(c.Status)
		}
		return nil
	})
	writeJSON(w, 200, map[string]any{
		"token": h.Tokens.Issue(rc.acct.TenantID, rc.scope(), vid), "visitor_id": vid,
		"conversation_id": nullable(convID), "status": nullable(status),
	})
}

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

var emailRe = regexp.MustCompile(`^[^@\s<>"]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}$`)

func (h *Handler) postMessage(w http.ResponseWriter, r *http.Request, rc reqCtx) {
	if !h.msgLimit.Allow("v:" + rc.visitorID) {
		jsonErr(w, 429, "rate_limited", "You are sending messages too quickly")
		return
	}
	if !rc.acct.Enabled {
		jsonErr(w, 503, "unavailable", "Chat is unavailable")
		return
	}
	var body struct {
		ConversationID string `json:"conversation_id"`
		Text           string `json:"text"`
		Name           string `json:"name"`
		Email          string `json:"email"`
		Language       string `json:"language"`
		Page           string `json:"page"`
	}
	if err := decode(r, &body); err != nil {
		jsonErr(w, 400, "invalid_json", "Invalid request")
		return
	}
	body.Text = strings.TrimSpace(body.Text)
	if body.Text == "" || len(body.Text) > 4000 {
		jsonErr(w, 400, "invalid", "A message of 1 to 4000 characters is required")
		return
	}
	if rc.link != nil && body.ConversationID == "" {
		// A chat link always asks who is writing before the first message.
		n := strings.TrimSpace(body.Name)
		if n == "" || len([]rune(n)) > 100 || strings.ContainsAny(n, "<>\r\n\t") {
			jsonErr(w, 400, "name_required", "Please enter your name")
			return
		}
		if !emailRe.MatchString(strings.TrimSpace(body.Email)) {
			jsonErr(w, 400, "email_required", "Please enter a valid e-mail address")
			return
		}
	}
	if len(body.Name) > 100 {
		body.Name = body.Name[:100]
	}
	in := core.Inbound{
		AccountID: rc.acct.ID, Identity: model.Identity{Kind: model.IdentVisitor, Value: rc.visitorID},
		Name: strings.TrimSpace(body.Name), Text: body.Text, ConversationID: body.ConversationID,
		ExternalThread: rc.visitorID,
	}
	if l := body.Language; len(l) >= 2 && len(l) <= 8 && regexp.MustCompile(`^[a-z]{2,3}(-[A-Za-z0-9]{2,4})?$`).MatchString(l) {
		in.Language = strings.SplitN(l, "-", 2)[0]
		if d := core.DetectLanguage(body.Text); d != "" {
			in.Language = d // what they write beats the browser setting
		}
	}
	if rc.link != nil {
		in.QueueName, in.LinkID = rc.link.QueueName, rc.link.ID
		g := rc.link.GreetingText
		in.Greeting = &g
	}
	if e := strings.ToLower(strings.TrimSpace(body.Email)); e != "" && emailRe.MatchString(e) {
		// Unverified: attached only if no other customer holds it (never merges).
		in.Extra = []model.Identity{{Kind: model.IdentEmail, Value: e}}
	}
	res, err := h.Svc.Receive(r.Context(), rc.acct.TenantID, in)
	if errors.Is(err, store.ErrNotFound) && body.ConversationID != "" {
		jsonErr(w, 404, "not_found", "Conversation not found")
		return
	}
	if err != nil {
		h.Log.Error("widget message", "err", err)
		jsonErr(w, 503, "unavailable", "Your message could not be sent, please try again")
		return
	}
	writeJSON(w, 201, map[string]any{
		"conversation_id": res.Conversation.ID, "status": visitorStatus(res.Conversation.Status),
		"message": visitorMessage(res.Message),
	})
}

func visitorMessage(m model.Message) map[string]any {
	atts := make([]map[string]any, 0, len(m.Attachments))
	for _, a := range m.Attachments {
		atts = append(atts, map[string]any{"id": a.ID, "name": a.Filename, "type": a.ContentType, "size": a.Size})
	}
	return map[string]any{"id": m.ID, "author": m.Author, "text": m.Text, "created_at": m.CreatedAt, "attachments": atts}
}

// ownConversation loads a conversation if it belongs to the visitor.
func (h *Handler) ownConversation(ctx context.Context, rc reqCtx, convID string, fn func(tx *store.Tx, c model.Conversation) error) error {
	return h.Svc.Store.InTenant(ctx, rc.acct.TenantID, func(tx *store.Tx) error {
		c, err := tx.Conversation(ctx, convID)
		if err != nil {
			return err
		}
		cust, err := tx.CustomerByIdentity(ctx, model.Identity{Kind: model.IdentVisitor, Value: rc.visitorID})
		if err != nil || c.CustomerID != cust || c.AccountID != rc.acct.ID {
			return store.ErrNotFound
		}
		if rc.link != nil && c.LinkID != rc.link.ID {
			return store.ErrNotFound
		}
		if fn != nil {
			return fn(tx, c)
		}
		return nil
	})
}

func (h *Handler) messages(w http.ResponseWriter, r *http.Request, rc reqCtx) {
	var out []map[string]any
	next := ""
	var status string
	err := h.ownConversation(r.Context(), rc, r.PathValue("cid"), func(tx *store.Tx, c model.Conversation) error {
		status = visitorStatus(c.Status)
		msgs, n, err := tx.Messages(r.Context(), c.ID, r.URL.Query().Get("after"), 200)
		if err != nil {
			return err
		}
		next = n
		for _, m := range msgs {
			out = append(out, visitorMessage(m))
		}
		return nil
	})
	if err != nil {
		jsonErr(w, 404, "not_found", "Conversation not found")
		return
	}
	if out == nil {
		out = []map[string]any{}
	}
	writeJSON(w, 200, map[string]any{"items": out, "next_cursor": nullable(next), "status": status})
}

// stream is a server-sent event stream of the conversation for the visitor.
func (h *Handler) stream(w http.ResponseWriter, r *http.Request, rc reqCtx) {
	convID := r.PathValue("cid")
	if err := h.ownConversation(r.Context(), rc, convID, nil); err != nil {
		jsonErr(w, 404, "not_found", "Conversation not found")
		return
	}
	fl, ok := w.(http.Flusher)
	if !ok {
		jsonErr(w, 500, "internal", "streaming unsupported")
		return
	}
	ch, cancel := h.Hub.Subscribe(convID)
	defer cancel()
	// The server's write timeout is for normal requests; a stream lives up to 30 minutes.
	_ = http.NewResponseController(w).SetWriteDeadline(time.Time{})
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(200)
	_, _ = io.WriteString(w, "retry: 3000\n\n")
	fl.Flush()
	ping := time.NewTicker(20 * time.Second)
	defer ping.Stop()
	limit := time.NewTimer(30 * time.Minute) // reconnects keep proxies happy
	defer limit.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-limit.C:
			return
		case <-ping.C:
			_, _ = io.WriteString(w, ": ping\n\n")
			fl.Flush()
		case b := <-ch:
			_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
			fl.Flush()
		}
	}
}

func (h *Handler) typing(w http.ResponseWriter, r *http.Request, rc reqCtx) {
	convID := r.PathValue("cid")
	var ch string
	if err := h.ownConversation(r.Context(), rc, convID, func(_ *store.Tx, c model.Conversation) error {
		ch = c.Channel
		return nil
	}); err != nil {
		jsonErr(w, 404, "not_found", "Conversation not found")
		return
	}
	if h.msgLimit.Allow("t:" + rc.visitorID) {
		h.Svc.Bus.Publish(r.Context(), rc.acct.TenantID, "conversation.typing", convID, "conversation/"+convID,
			map[string]any{"conversation_id": convID, "author": "customer", "channel": ch})
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) close(w http.ResponseWriter, r *http.Request, rc reqCtx) {
	convID := r.PathValue("cid")
	if err := h.ownConversation(r.Context(), rc, convID, nil); err != nil {
		jsonErr(w, 404, "not_found", "Conversation not found")
		return
	}
	if _, err := h.Svc.CustomerClosed(r.Context(), rc.acct.TenantID, convID); err != nil {
		h.Log.Error("widget close", "err", err)
		jsonErr(w, 503, "unavailable", "Please try again")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
