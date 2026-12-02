package schedule

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"mime"
	"net"
	"net/smtp"
	"strings"
	"time"
)

// MaxAttachment is the largest file attached to an e-mail (larger ones are linked).
const MaxAttachment = 10 << 20

// Mailer sends report e-mails.
type Mailer interface {
	Send(ctx context.Context, to []string, subject, body string, attachment *File) error
}

// SMTPMailer sends through an SMTP relay (the customer's mail server on an
// appliance). STARTTLS is required unless Insecure is set (tests, local relays).
type SMTPMailer struct {
	Host, Port, User, Password, From string
	Insecure                         bool
	Timeout                          time.Duration
}

// Send delivers one message to every recipient.
func (m *SMTPMailer) Send(ctx context.Context, to []string, subject, body string, att *File) error {
	if len(to) == 0 {
		return nil
	}
	for _, a := range append([]string{m.From}, to...) {
		if strings.ContainsAny(a, "\r\n<>,;") || !strings.Contains(a, "@") {
			return fmt.Errorf("invalid address %q", a)
		}
	}
	timeout := m.Timeout
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	d := net.Dialer{Timeout: timeout}
	conn, err := d.DialContext(ctx, "tcp", net.JoinHostPort(m.Host, m.Port))
	if err != nil {
		return err
	}
	_ = conn.SetDeadline(time.Now().Add(2 * timeout))
	c, err := smtp.NewClient(conn, m.Host)
	if err != nil {
		conn.Close()
		return err
	}
	defer c.Close()
	if ok, _ := c.Extension("STARTTLS"); ok {
		if err := c.StartTLS(&tls.Config{ServerName: m.Host, MinVersion: tls.VersionTLS12}); err != nil {
			return err
		}
	} else if !m.Insecure {
		return errors.New("SMTP server does not offer STARTTLS (set SMTP_INSECURE=1 only for a local relay)")
	}
	if m.User != "" {
		if err := c.Auth(smtp.PlainAuth("", m.User, m.Password, m.Host)); err != nil {
			return err
		}
	}
	if err := c.Mail(m.From); err != nil {
		return err
	}
	for _, r := range to {
		if err := c.Rcpt(r); err != nil {
			return err
		}
	}
	w, err := c.Data()
	if err != nil {
		return err
	}
	if _, err := w.Write(buildMessage(m.From, to, subject, body, att)); err != nil {
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	return c.Quit()
}

func buildMessage(from string, to []string, subject, body string, att *File) []byte {
	var b strings.Builder
	rb := make([]byte, 12)
	_, _ = rand.Read(rb)
	boundary := "zc-" + hex.EncodeToString(rb)
	fmt.Fprintf(&b, "From: %s\r\nTo: %s\r\nSubject: %s\r\nDate: %s\r\nMIME-Version: 1.0\r\n",
		from, strings.Join(to, ", "), mime.QEncoding.Encode("utf-8", subject), time.Now().UTC().Format(time.RFC1123Z))
	if att == nil {
		fmt.Fprintf(&b, "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n%s\r\n", wrap(base64.StdEncoding.EncodeToString([]byte(body))))
		return []byte(b.String())
	}
	fmt.Fprintf(&b, "Content-Type: multipart/mixed; boundary=%q\r\n\r\n", boundary)
	fmt.Fprintf(&b, "--%s\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n%s\r\n", boundary,
		wrap(base64.StdEncoding.EncodeToString([]byte(body))))
	ctype := strings.SplitN(att.ContentType, ";", 2)[0]
	fmt.Fprintf(&b, "--%s\r\nContent-Type: %s\r\nContent-Disposition: attachment; filename=%q\r\nContent-Transfer-Encoding: base64\r\n\r\n%s\r\n",
		boundary, ctype, att.Filename, wrap(base64.StdEncoding.EncodeToString(att.Content)))
	fmt.Fprintf(&b, "--%s--\r\n", boundary)
	return []byte(b.String())
}

func wrap(s string) string {
	var b strings.Builder
	for len(s) > 76 {
		b.WriteString(s[:76])
		b.WriteString("\r\n")
		s = s[76:]
	}
	b.WriteString(s)
	return b.String()
}
