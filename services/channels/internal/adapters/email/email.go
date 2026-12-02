// Package email is the email channel: an IMAP poller that turns new mail in a
// mailbox into conversation messages, and an SMTP sender for replies. It works
// with any standards-based mail server on the customer's network (Exchange,
// Postfix/Dovecot, a hosted IMAP/SMTP provider), so an offline appliance keeps
// email working when its mail server is on-site.
//
// Tested against in-process IMAP and SMTP servers (emersion go-imap/go-smtp);
// NOT yet tested against Exchange Online or Gmail, which need OAuth2 (XOAUTH2)
// instead of passwords; that is listed as follow-up work.
//
// Account config: address, display_name, imap_host, imap_port (993), imap_tls
// (tls | starttls | none), imap_username (default address), imap_folder
// (INBOX), smtp_host, smtp_port (587), smtp_tls (starttls | tls | none),
// smtp_username (default imap username), poll_seconds (30), mark_seen (true),
// insecure_skip_verify (false; self-signed on-site servers only).
// Secrets: imap_password, smtp_password (default imap_password).
package email

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-message/mail"
	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"

	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

// Config is the non-secret mailbox config.
type Config struct {
	Address            string `json:"address"`
	DisplayName        string `json:"display_name"`
	IMAPHost           string `json:"imap_host"`
	IMAPPort           int    `json:"imap_port"`
	IMAPTLS            string `json:"imap_tls"`
	IMAPUsername       string `json:"imap_username"`
	IMAPFolder         string `json:"imap_folder"`
	SMTPHost           string `json:"smtp_host"`
	SMTPPort           int    `json:"smtp_port"`
	SMTPTLS            string `json:"smtp_tls"`
	SMTPUsername       string `json:"smtp_username"`
	PollSeconds        int    `json:"poll_seconds"`
	MarkSeen           *bool  `json:"mark_seen"`
	InsecureSkipVerify bool   `json:"insecure_skip_verify"`
}

// ParseConfig reads a mailbox config with defaults.
func ParseConfig(a model.Account) Config {
	var c Config
	_ = json.Unmarshal(a.Config, &c)
	if c.IMAPTLS == "" {
		c.IMAPTLS = "tls"
	}
	if c.IMAPPort == 0 {
		c.IMAPPort = map[string]int{"tls": 993, "starttls": 143, "none": 143}[c.IMAPTLS]
	}
	if c.IMAPUsername == "" {
		c.IMAPUsername = c.Address
	}
	if c.IMAPFolder == "" {
		c.IMAPFolder = "INBOX"
	}
	if c.SMTPTLS == "" {
		c.SMTPTLS = "starttls"
	}
	if c.SMTPPort == 0 {
		c.SMTPPort = map[string]int{"tls": 465, "starttls": 587, "none": 25}[c.SMTPTLS]
	}
	if c.SMTPUsername == "" {
		c.SMTPUsername = c.IMAPUsername
	}
	if c.PollSeconds <= 0 {
		c.PollSeconds = 30
	}
	if c.PollSeconds < 5 {
		c.PollSeconds = 5
	}
	return c
}

func (c Config) tlsConfig(host string) *tls.Config {
	return &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12, InsecureSkipVerify: c.InsecureSkipVerify} //nolint:gosec // opt-in for on-site servers
}

// Domain is the part of the address after @ (used in Message-IDs).
func (c Config) Domain() string {
	if _, d, ok := strings.Cut(c.Address, "@"); ok {
		return d
	}
	return "zenconnect.local"
}

// ShortTag is the [#ZC-xxxxxxxx] subject tag of a conversation.
func ShortTag(convID string) string {
	return "[#ZC-" + strings.ReplaceAll(convID, "-", "")[:8] + "]"
}

// Sender sends email replies over SMTP (core.Adapter).
type Sender struct {
	// Dial is used by tests; nil dials the configured host.
	Dial func(ctx context.Context, network, addr string) (net.Conn, error)
	Now  func() time.Time
}

// Send builds and sends one reply. It returns the Message-ID (without angle brackets).
func (s *Sender) Send(ctx context.Context, d core.Delivery) (string, error) {
	cfg := ParseConfig(d.Account)
	to := ""
	for _, id := range d.Customer.Identities {
		if id.Kind == model.IdentEmail {
			to = id.Value
			break
		}
	}
	var mc model.MessageContent
	_ = json.Unmarshal(d.Message.Content, &mc)
	// Reply to the address the customer last wrote from, if known.
	if d.ReplyTo != "" {
		to = d.ReplyTo
	}
	if to == "" {
		return "", core.Permanent(errors.New("customer has no email address"))
	}
	msgID := strings.ReplaceAll(d.Message.ID, "-", "") + "@" + cfg.Domain()
	raw, err := BuildMessage(cfg, d, to, msgID, s.now())
	if err != nil {
		return "", core.Permanent(err)
	}
	rcpts := append([]string{to}, mc.Cc...)
	if err := s.smtpSend(ctx, cfg, d.Secrets, cfg.Address, rcpts, raw); err != nil {
		return "", err
	}
	return msgID, nil
}

func (s *Sender) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// BuildMessage renders a reply as RFC 5322 bytes.
func BuildMessage(cfg Config, d core.Delivery, to, msgID string, now time.Time) ([]byte, error) {
	var mc model.MessageContent
	_ = json.Unmarshal(d.Message.Content, &mc)
	subject := mc.Subject
	if subject == "" {
		subject = d.Conversation.Subject
	}
	if subject == "" {
		subject = "Your message"
	}
	tag := ShortTag(d.Conversation.ID)
	if !strings.Contains(subject, tag) {
		subject = subject + " " + tag
	}
	if !hasRePrefix(subject) && len(d.ThreadIDs) > 0 {
		subject = "Re: " + subject
	}
	var h mail.Header
	h.SetDate(now)
	h.SetAddressList("From", []*mail.Address{{Name: cfg.DisplayName, Address: cfg.Address}})
	h.SetAddressList("To", []*mail.Address{{Name: d.Customer.DisplayName, Address: to}})
	if len(mc.Cc) > 0 {
		var cc []*mail.Address
		for _, a := range mc.Cc {
			cc = append(cc, &mail.Address{Address: a})
		}
		h.SetAddressList("Cc", cc)
	}
	h.SetSubject(subject)
	h.SetMessageID(msgID)
	if n := len(d.ThreadIDs); n > 0 {
		h.SetMsgIDList("In-Reply-To", []string{d.ThreadIDs[n-1]})
		refs := d.ThreadIDs
		if len(refs) > 20 {
			refs = append([]string{refs[0]}, refs[len(refs)-19:]...)
		}
		h.SetMsgIDList("References", refs)
	}
	if d.Message.Author == "system" || d.Message.Author == "bot" {
		// RFC 3834: automatic replies must not trigger other automatic replies.
		h.Set("Auto-Submitted", "auto-replied")
	}
	h.Set("X-ZenConnect-Conversation", d.Conversation.ID)

	var buf bytes.Buffer
	text := d.Message.Text
	if d.Message.HTML == "" && len(d.Message.Attachments) == 0 {
		h.SetContentType("text/plain", map[string]string{"charset": "utf-8"})
		w, err := mail.CreateSingleInlineWriter(&buf, h)
		if err != nil {
			return nil, err
		}
		if _, err := io.WriteString(w, text); err != nil {
			return nil, err
		}
		if err := w.Close(); err != nil {
			return nil, err
		}
		return buf.Bytes(), nil
	}
	mw, err := mail.CreateWriter(&buf, h)
	if err != nil {
		return nil, err
	}
	iw, err := mw.CreateInline()
	if err != nil {
		return nil, err
	}
	var th mail.InlineHeader
	th.SetContentType("text/plain", map[string]string{"charset": "utf-8"})
	pw, err := iw.CreatePart(th)
	if err != nil {
		return nil, err
	}
	_, _ = io.WriteString(pw, text)
	_ = pw.Close()
	if d.Message.HTML != "" {
		var hh mail.InlineHeader
		hh.SetContentType("text/html", map[string]string{"charset": "utf-8"})
		pw, err := iw.CreatePart(hh)
		if err != nil {
			return nil, err
		}
		_, _ = io.WriteString(pw, d.Message.HTML)
		_ = pw.Close()
	}
	_ = iw.Close()
	for _, a := range d.Message.Attachments {
		var ah mail.AttachmentHeader
		ah.SetContentType(a.ContentType, nil)
		ah.SetFilename(a.Filename)
		aw, err := mw.CreateAttachment(ah)
		if err != nil {
			return nil, err
		}
		_, _ = aw.Write(a.Content)
		_ = aw.Close()
	}
	if err := mw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func hasRePrefix(s string) bool {
	l := strings.ToLower(strings.TrimSpace(s))
	return strings.HasPrefix(l, "re:") || strings.HasPrefix(l, "aw:") || strings.HasPrefix(l, "رد:")
}

func (s *Sender) smtpSend(ctx context.Context, cfg Config, sec map[string]string, from string, to []string, raw []byte) error {
	addr := net.JoinHostPort(cfg.SMTPHost, strconv.Itoa(cfg.SMTPPort))
	dial := s.Dial
	if dial == nil {
		d := &net.Dialer{Timeout: 15 * time.Second}
		dial = d.DialContext
	}
	conn, err := dial(ctx, "tcp", addr)
	if err != nil {
		return fmt.Errorf("smtp %s unreachable: %w", addr, err)
	}
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	var c *smtp.Client
	switch cfg.SMTPTLS {
	case "tls":
		c = smtp.NewClient(tls.Client(conn, cfg.tlsConfig(cfg.SMTPHost)))
	case "starttls":
		c, err = smtp.NewClientStartTLS(conn, cfg.tlsConfig(cfg.SMTPHost))
		if err != nil {
			conn.Close()
			return fmt.Errorf("smtp starttls: %w", err)
		}
	default:
		c = smtp.NewClient(conn)
	}
	defer c.Close()
	pass := sec["smtp_password"]
	if pass == "" {
		pass = sec["imap_password"]
	}
	if pass != "" {
		if err := c.Auth(sasl.NewPlainClient("", cfg.SMTPUsername, pass)); err != nil {
			return classifySMTP(fmt.Errorf("smtp auth: %w", err))
		}
	}
	if err := c.SendMail(from, to, bytes.NewReader(raw)); err != nil {
		return classifySMTP(fmt.Errorf("smtp send: %w", err))
	}
	_ = c.Quit()
	return nil
}

// classifySMTP makes 5xx replies (except auth failures, which an admin can fix) permanent.
func classifySMTP(err error) error {
	var se *smtp.SMTPError
	if errors.As(err, &se) && se.Code >= 500 && se.Code != 535 && se.Code != 530 {
		return core.Permanent(err)
	}
	return err
}
