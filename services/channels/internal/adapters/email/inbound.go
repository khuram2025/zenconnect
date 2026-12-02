package email

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"html"
	"io"
	"log/slog"
	"mime"
	"net"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/emersion/go-imap"
	"github.com/emersion/go-imap/client"
	_ "github.com/emersion/go-message/charset" // windows-1256, iso-8859-6 and other legacy charsets
	"github.com/emersion/go-message/mail"

	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

// MaxAttachment is the largest attachment kept from an email (larger ones are listed, not stored).
const MaxAttachment = 10 << 20

// MaxMessage is the largest email fetched.
const MaxMessage = 30 << 20

// Parsed is an inbound email.
type Parsed struct {
	From        *mail.Address
	To, Cc      []string
	Subject     string
	MessageID   string
	InReplyTo   []string
	References  []string
	Text        string
	HTML        string
	Attachments []model.Attachment
	// AutoSubmitted is true for auto-replies, bounces and bulk mail (never answered automatically).
	AutoSubmitted bool
}

var tagRe = regexp.MustCompile(`\[#ZC-([0-9a-fA-F]{8})\]`)

// Tag returns the conversation short id in a subject, if any.
func Tag(subject string) string {
	if m := tagRe.FindStringSubmatch(subject); m != nil {
		return strings.ToLower(m[1])
	}
	return ""
}

// Parse reads an RFC 5322 message.
func Parse(r io.Reader) (*Parsed, error) {
	mr, err := mail.CreateReader(r)
	if err != nil && mr == nil {
		return nil, err
	}
	defer mr.Close()
	p := &Parsed{}
	h := mr.Header
	if from, err := h.AddressList("From"); err == nil && len(from) > 0 {
		p.From = from[0]
	}
	if p.From == nil {
		return nil, errors.New("message has no From address")
	}
	for _, k := range []string{"To", "Cc"} {
		list, _ := h.AddressList(k)
		for _, a := range list {
			if k == "To" {
				p.To = append(p.To, strings.ToLower(a.Address))
			} else {
				p.Cc = append(p.Cc, strings.ToLower(a.Address))
			}
		}
	}
	p.Subject, _ = h.Subject()
	p.MessageID, _ = h.MessageID()
	p.InReplyTo, _ = h.MsgIDList("In-Reply-To")
	p.References, _ = h.MsgIDList("References")
	auto := strings.ToLower(h.Get("Auto-Submitted"))
	prec := strings.ToLower(h.Get("Precedence"))
	p.AutoSubmitted = (auto != "" && auto != "no") || prec == "bulk" || prec == "junk" || prec == "list" ||
		prec == "auto_reply" || h.Get("X-Autoreply") != "" || h.Get("X-Autorespond") != "" ||
		h.Get("List-Id") != "" || strings.EqualFold(h.Get("Return-Path"), "<>")
	ct, _, _ := h.ContentType()
	if strings.HasPrefix(ct, "multipart/report") {
		p.AutoSubmitted = true // delivery status notification
	}
	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			if p.Text != "" || p.HTML != "" {
				break // keep what was readable
			}
			return nil, err
		}
		switch ph := part.Header.(type) {
		case *mail.InlineHeader:
			pct, _, _ := ph.ContentType()
			b, _ := io.ReadAll(io.LimitReader(part.Body, 2<<20))
			switch {
			case pct == "text/plain" && p.Text == "":
				p.Text = string(b)
			case pct == "text/html" && p.HTML == "":
				p.HTML = string(b)
			case strings.HasPrefix(pct, "image/") || strings.HasPrefix(pct, "application/"):
				p.addAttachment(ph.Get("Content-Disposition"), pct, "", b, part.Body)
			}
		case *mail.AttachmentHeader:
			name, _ := ph.Filename()
			pct, _, _ := ph.ContentType()
			b, _ := io.ReadAll(io.LimitReader(part.Body, MaxAttachment+1))
			p.addAttachment("", pct, name, b, part.Body)
		}
	}
	if p.Text == "" && p.HTML != "" {
		p.Text = HTMLToText(p.HTML)
	}
	p.Text = strings.TrimSpace(strings.ReplaceAll(p.Text, "\r\n", "\n"))
	return p, nil
}

func (p *Parsed) addAttachment(disp, ct, name string, b []byte, rest io.Reader) {
	if name == "" {
		if _, params, err := mime.ParseMediaType(disp); err == nil {
			name = params["filename"]
		}
	}
	if name == "" {
		name = "attachment"
		if exts, _ := mime.ExtensionsByType(ct); len(exts) > 0 {
			name += exts[0]
		}
	}
	a := model.Attachment{Filename: name, ContentType: ct, Size: len(b), Content: b}
	if len(b) > MaxAttachment {
		n, _ := io.Copy(io.Discard, rest)
		a.Size, a.Content = len(b)+int(n), nil
		a.ExternalRef = "email:too-large"
	}
	p.Attachments = append(p.Attachments, a)
}

var (
	tagStripRe   = regexp.MustCompile(`(?is)<(script|style|head)[^>]*>.*?</(script|style|head)>`)
	breakRe      = regexp.MustCompile(`(?i)<\s*(br|/p|/div|/li|/tr|/h[1-6])\s*/?>`)
	anyTagRe     = regexp.MustCompile(`(?s)<[^>]*>`)
	blankLinesRe = regexp.MustCompile(`\n{3,}`)
)

// HTMLToText renders HTML mail as plain text for the inbox and the bot.
func HTMLToText(s string) string {
	s = tagStripRe.ReplaceAllString(s, "")
	s = breakRe.ReplaceAllString(s, "\n")
	s = anyTagRe.ReplaceAllString(s, "")
	s = html.UnescapeString(s)
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		lines[i] = strings.TrimSpace(l)
	}
	return strings.TrimSpace(blankLinesRe.ReplaceAllString(strings.Join(lines, "\n"), "\n\n"))
}

var quoteHeaderRe = regexp.MustCompile(`(?m)^(On .{5,200} wrote:|في .{5,200} كتب:|-----Original Message-----|From: .+\nSent: .+)$`)

// StripQuoted removes the quoted earlier conversation from a reply, so the inbox shows
// what is new. The full text stays in the stored HTML/original.
func StripQuoted(text string) string {
	if loc := quoteHeaderRe.FindStringIndex(text); loc != nil && loc[0] > 0 {
		text = text[:loc[0]]
	}
	var out []string
	for _, l := range strings.Split(text, "\n") {
		if strings.HasPrefix(strings.TrimSpace(l), ">") {
			continue
		}
		out = append(out, l)
	}
	s := strings.TrimSpace(strings.Join(out, "\n"))
	if s == "" {
		return strings.TrimSpace(text)
	}
	return s
}

// ToInbound converts a parsed email for the core.
func ToInbound(accountID string, cfg Config, p *Parsed) *core.Inbound {
	from := strings.ToLower(p.From.Address)
	if from == "" || strings.EqualFold(from, cfg.Address) {
		return nil // our own copy
	}
	refs := append(append([]string{}, p.InReplyTo...), p.References...)
	thread := p.MessageID
	if len(p.References) > 0 {
		thread = p.References[0]
	}
	var cc []string
	for _, a := range append(append([]string{}, p.To...), p.Cc...) {
		if a != strings.ToLower(cfg.Address) && a != from {
			cc = append(cc, a)
		}
	}
	return &core.Inbound{
		AccountID: accountID, Identity: model.Identity{Kind: model.IdentEmail, Value: from}, Name: p.From.Name,
		Text: StripQuoted(p.Text), HTML: p.HTML, Subject: strings.TrimSpace(tagRe.ReplaceAllString(p.Subject, "")),
		ExternalID: p.MessageID, ThreadRefs: refs, ThreadTag: Tag(p.Subject), ExternalThread: thread,
		Content:     &model.MessageContent{From: from, To: p.To, Cc: cc, Subject: p.Subject, InReplyTo: first(p.InReplyTo), References: p.References},
		Attachments: p.Attachments,
	}
}

func first(s []string) string {
	if len(s) > 0 {
		return s[0]
	}
	return ""
}

// ---------------------------------------------------------------------------
// IMAP poller
// ---------------------------------------------------------------------------

// Poller watches every enabled mailbox across tenants.
type Poller struct {
	Svc *core.Service
	Log *slog.Logger
	// Dial is used by tests; nil dials the configured host.
	Dial func(ctx context.Context, network, addr string) (net.Conn, error)
	// FirstRunWindow limits how far back the first poll of a new mailbox imports unread mail.
	FirstRunWindow time.Duration

	mu      sync.Mutex
	running map[string]context.CancelFunc
}

// Run keeps one polling loop per enabled mailbox until ctx ends.
func (p *Poller) Run(ctx context.Context, rescan time.Duration) {
	p.running = map[string]context.CancelFunc{}
	t := time.NewTicker(rescan)
	defer t.Stop()
	for {
		p.sync(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (p *Poller) sync(ctx context.Context) {
	refs, err := p.Svc.Store.ActiveAccounts(ctx, model.ChannelEmail)
	if err != nil {
		if ctx.Err() == nil {
			p.Log.Warn("list mailboxes", "err", err)
		}
		return
	}
	want := map[string]store.TenantRef{}
	for _, r := range refs {
		want[r.ID] = r
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	for id, cancel := range p.running {
		if _, ok := want[id]; !ok {
			cancel()
			delete(p.running, id)
		}
	}
	for id, r := range want {
		if _, ok := p.running[id]; ok {
			continue
		}
		lctx, cancel := context.WithCancel(ctx)
		p.running[id] = cancel
		go p.loop(lctx, r)
	}
}

func (p *Poller) loop(ctx context.Context, r store.TenantRef) {
	for {
		wait := 30 * time.Second
		acct, err := p.account(ctx, r)
		if err == nil {
			cfg := ParseConfig(acct)
			wait = time.Duration(cfg.PollSeconds) * time.Second
			if err := p.PollOnce(ctx, acct); err != nil {
				if ctx.Err() != nil {
					return
				}
				p.Log.Warn("mailbox poll failed", "account_id", acct.ID, "err", err)
				p.Svc.SetHealth(ctx, r.TenantID, acct.ID, model.ChannelEmail, "down", err.Error())
				wait = min(wait*4, 5*time.Minute)
			} else {
				p.Svc.SetHealth(ctx, r.TenantID, acct.ID, model.ChannelEmail, "ok", "")
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

func (p *Poller) account(ctx context.Context, r store.TenantRef) (model.Account, error) {
	var a model.Account
	err := p.Svc.Store.InTenant(ctx, r.TenantID, func(tx *store.Tx) error {
		var err error
		a, err = tx.Account(ctx, r.ID)
		return err
	})
	return a, err
}

func (p *Poller) connect(ctx context.Context, cfg Config, pass string) (*client.Client, error) {
	addr := net.JoinHostPort(cfg.IMAPHost, strconv.Itoa(cfg.IMAPPort))
	dial := p.Dial
	if dial == nil {
		d := &net.Dialer{Timeout: 15 * time.Second}
		dial = d.DialContext
	}
	conn, err := dial(ctx, "tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("imap %s unreachable: %w", addr, err)
	}
	_ = conn.SetDeadline(time.Now().Add(2 * time.Minute))
	if cfg.IMAPTLS == "tls" {
		conn = tls.Client(conn, cfg.tlsConfig(cfg.IMAPHost))
	}
	c, err := client.New(conn)
	if err != nil {
		conn.Close()
		return nil, fmt.Errorf("imap greeting: %w", err)
	}
	if cfg.IMAPTLS == "starttls" {
		if err := c.StartTLS(cfg.tlsConfig(cfg.IMAPHost)); err != nil {
			c.Logout()
			return nil, fmt.Errorf("imap starttls: %w", err)
		}
	}
	if err := c.Login(cfg.IMAPUsername, pass); err != nil {
		c.Logout()
		return nil, fmt.Errorf("imap login: %w", err)
	}
	return c, nil
}

// Check logs in to the mailbox (account health check).
func (p *Poller) Check(ctx context.Context, acct model.Account, sec map[string]string) error {
	c, err := p.connect(ctx, ParseConfig(acct), sec["imap_password"])
	if err != nil {
		return err
	}
	return c.Logout()
}

// PollOnce imports new mail from one mailbox.
func (p *Poller) PollOnce(ctx context.Context, acct model.Account) error {
	cfg := ParseConfig(acct)
	sec, err := p.Svc.AccountSecrets(acct)
	if err != nil {
		return err
	}
	c, err := p.connect(ctx, cfg, sec["imap_password"])
	if err != nil {
		return err
	}
	defer c.Logout()
	mbox, err := c.Select(cfg.IMAPFolder, false)
	if err != nil {
		return fmt.Errorf("imap select %s: %w", cfg.IMAPFolder, err)
	}
	validity, _ := acct.PollState["uid_validity"].(float64)
	lastUID, _ := acct.PollState["last_uid"].(float64)
	var uids []uint32
	if uint32(validity) != mbox.UidValidity || lastUID == 0 {
		// New mailbox (or the server renumbered it): import unread mail from the recent
		// window only, then follow new UIDs. De-duplication by Message-ID makes a
		// renumbering harmless.
		window := p.FirstRunWindow
		if window == 0 {
			window = 7 * 24 * time.Hour
		}
		crit := imap.NewSearchCriteria()
		crit.WithoutFlags = []string{imap.SeenFlag}
		crit.Since = time.Now().Add(-window)
		if uids, err = c.UidSearch(crit); err != nil {
			return fmt.Errorf("imap search: %w", err)
		}
		lastUID = 0
		if mbox.UidNext > 0 {
			lastUID = float64(mbox.UidNext - 1)
		}
		for _, u := range uids {
			if float64(u) > lastUID {
				lastUID = float64(u)
			}
		}
	} else {
		crit := imap.NewSearchCriteria()
		set := new(imap.SeqSet)
		set.AddRange(uint32(lastUID)+1, 0)
		crit.Uid = set
		if uids, err = c.UidSearch(crit); err != nil {
			return fmt.Errorf("imap search: %w", err)
		}
	}
	state := map[string]any{"uid_validity": float64(mbox.UidValidity), "last_uid": lastUID}
	for _, uid := range uids {
		if float64(uid) <= lastUID && uint32(validity) == mbox.UidValidity && validity != 0 {
			continue // UID n:* returns the last message even when nothing is new
		}
		if err := p.importOne(ctx, c, acct, cfg, mbox.UidValidity, uid); err != nil {
			_ = p.saveState(ctx, acct, state)
			return err
		}
		if float64(uid) > state["last_uid"].(float64) {
			state["last_uid"] = float64(uid)
		}
	}
	return p.saveState(ctx, acct, state)
}

func (p *Poller) saveState(ctx context.Context, acct model.Account, state map[string]any) error {
	return p.Svc.Store.InTenant(ctx, acct.TenantID, func(tx *store.Tx) error {
		return tx.SavePollState(ctx, acct.ID, state)
	})
}

func (p *Poller) importOne(ctx context.Context, c *client.Client, acct model.Account, cfg Config, validity, uid uint32) error {
	set := new(imap.SeqSet)
	set.AddNum(uid)
	section := &imap.BodySectionName{Peek: true}
	items := []imap.FetchItem{section.FetchItem(), imap.FetchRFC822Size}
	ch := make(chan *imap.Message, 1)
	done := make(chan error, 1)
	go func() { done <- c.UidFetch(set, items, ch) }()
	var raw []byte
	for msg := range ch {
		if msg.Size > MaxMessage {
			p.Log.Warn("skipping oversized email", "account_id", acct.ID, "uid", uid, "size", msg.Size)
			continue
		}
		if r := msg.GetBody(section); r != nil {
			raw, _ = io.ReadAll(io.LimitReader(r, MaxMessage))
		}
	}
	if err := <-done; err != nil {
		return fmt.Errorf("imap fetch %d: %w", uid, err)
	}
	if raw == nil {
		return nil
	}
	parsed, err := Parse(bytes.NewReader(raw))
	if err != nil {
		p.Log.Warn("unreadable email skipped", "account_id", acct.ID, "uid", uid, "err", err)
		return nil
	}
	if parsed.AutoSubmitted {
		p.Log.Info("automatic email skipped", "account_id", acct.ID, "uid", uid)
		return nil
	}
	if parsed.MessageID == "" {
		parsed.MessageID = fmt.Sprintf("uid-%d-%d@%s", uid, validity, cfg.Domain())
	}
	in := ToInbound(acct.ID, cfg, parsed)
	if in == nil {
		return nil
	}
	if _, err := p.Svc.Receive(ctx, acct.TenantID, *in); err != nil {
		return fmt.Errorf("store email: %w", err)
	}
	if cfg.MarkSeen == nil || *cfg.MarkSeen {
		_ = c.UidStore(set, imap.FormatFlagsOp(imap.AddFlags, true), []interface{}{imap.SeenFlag}, nil)
	}
	return nil
}
