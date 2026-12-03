package email

import (
	"bytes"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

const reply = "From: Omar Haddad <Omar@Example.COM>\r\n" +
	"To: support@acme.test, team@acme.test\r\n" +
	"Subject: Re: Invoice question [#ZC-0190ab12]\r\n" +
	"Message-ID: <abc@mail.example.com>\r\n" +
	"In-Reply-To: <first@acme.test>\r\n" +
	"References: <root@example.com> <first@acme.test>\r\n" +
	"MIME-Version: 1.0\r\n" +
	"Content-Type: multipart/alternative; boundary=b1\r\n\r\n" +
	"--b1\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n" +
	"Thanks, that fixed it.\r\n\r\nOn Tue, 1 Dec 2026 at 10:00, Acme <support@acme.test> wrote:\r\n> Please try again.\r\n" +
	"--b1\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Thanks, that fixed it.</p>\r\n" +
	"--b1--\r\n"

func TestParseAndToInbound(t *testing.T) {
	p, err := Parse(strings.NewReader(reply))
	if err != nil {
		t.Fatal(err)
	}
	if p.MessageID != "abc@mail.example.com" || p.AutoSubmitted || Tag(p.Subject) != "0190ab12" {
		t.Fatalf("parsed: %+v", p)
	}
	in := ToInbound("acct", Config{Address: "support@acme.test"}, p)
	if in == nil {
		t.Fatal("nil inbound")
	}
	if in.Identity.Value != "omar@example.com" || in.Name != "Omar Haddad" {
		t.Fatalf("identity: %+v %q", in.Identity, in.Name)
	}
	if in.Text != "Thanks, that fixed it." {
		t.Fatalf("quoted text kept: %q", in.Text)
	}
	if in.Subject != "Re: Invoice question" || in.ThreadTag != "0190ab12" || in.ExternalThread != "root@example.com" {
		t.Fatalf("thread: %q %q %q", in.Subject, in.ThreadTag, in.ExternalThread)
	}
	if strings.Join(in.Content.Cc, ",") != "team@acme.test" {
		t.Fatalf("cc: %v", in.Content.Cc)
	}
	// Our own copy is ignored.
	p.From.Address = "SUPPORT@acme.test"
	if ToInbound("acct", Config{Address: "support@acme.test"}, p) != nil {
		t.Fatal("own mail imported")
	}
}

func TestParseAutoSubmitted(t *testing.T) {
	for _, h := range []string{"Auto-Submitted: auto-replied", "Precedence: bulk", "X-Autoreply: yes"} {
		raw := "From: a@b.test\r\nSubject: Out of office\r\n" + h + "\r\nContent-Type: text/plain\r\n\r\naway\r\n"
		p, err := Parse(strings.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		if !p.AutoSubmitted {
			t.Errorf("%s not detected", h)
		}
	}
}

func TestStripQuotedAndHTML(t *testing.T) {
	cases := map[string]string{
		"New text\n\n> old\n> older": "New text",
		"شكرا\n\nفي الثلاثاء 1 ديسمبر، الدعم كتب:\nنص قديم": "شكرا",
		"Done\n-----Original Message-----\nFrom: x":         "Done",
		"> only quoted": "> only quoted",
	}
	for in, want := range cases {
		if got := StripQuoted(in); got != want {
			t.Errorf("StripQuoted(%q) = %q, want %q", in, got, want)
		}
	}
	h := "<style>p{}</style><p>Hello&nbsp;<b>Omar</b></p><br><div>Line 2</div><script>x()</script>"
	if got := HTMLToText(h); got != "Hello\u00a0Omar\n\nLine 2" {
		t.Errorf("HTMLToText = %q", got)
	}
}

func TestBuildMessage(t *testing.T) {
	cfg := Config{Address: "support@acme.test", DisplayName: "Acme Support"}
	d := core.Delivery{
		Conversation: model.Conversation{ID: "0190ab12-3456-7000-8000-000000000001", Subject: "Invoice question"},
		Customer:     model.Customer{DisplayName: "Omar"},
		Message:      model.Message{Author: "agent", Text: "Fixed, sorry about that."},
		ThreadIDs:    []string{"root@example.com", "abc@mail.example.com"},
	}
	b, err := BuildMessage(cfg, d, "omar@example.com", "m1@acme.test", time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"Subject: Re: Invoice question [#ZC-0190ab12]", "In-Reply-To: <abc@mail.example.com>",
		"References: <root@example.com> <abc@mail.example.com>", "Message-Id: <m1@acme.test>",
		"X-Zenconnect-Conversation: 0190ab12-3456-7000-8000-000000000001", "Fixed, sorry about that.",
	} {
		if !bytes.Contains(b, []byte(want)) {
			t.Errorf("missing %q in:\n%s", want, b)
		}
	}
	if bytes.Contains(b, []byte("Auto-Submitted")) {
		t.Error("agent reply marked auto-submitted")
	}
	// The parser reads back what the builder writes, and system messages are marked automatic.
	d.Message.Author = "system"
	b, _ = BuildMessage(cfg, d, "omar@example.com", "m2@acme.test", time.Now())
	p, err := Parse(bytes.NewReader(b))
	if err != nil || !p.AutoSubmitted || Tag(p.Subject) != "0190ab12" {
		t.Fatalf("round trip: %v %+v", err, p)
	}
}
