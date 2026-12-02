package whatsapp

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"testing"
)

func TestValidSignature(t *testing.T) {
	body := []byte(`{"object":"whatsapp_business_account"}`)
	m := hmac.New(sha256.New, []byte("app-secret"))
	m.Write(body)
	good := "sha256=" + hex.EncodeToString(m.Sum(nil))
	if !ValidSignature("app-secret", body, good) {
		t.Fatal("good signature rejected")
	}
	for _, h := range []string{"", "sha256=", "sha1=" + good[7:], good[:len(good)-2] + "00"} {
		if ValidSignature("app-secret", body, h) {
			t.Errorf("bad signature %q accepted", h)
		}
	}
	if ValidSignature("", body, good) {
		t.Error("empty secret accepted")
	}
}

func TestToInbound(t *testing.T) {
	in := toInbound("acct", "Omar", InboundMessage{From: "971501234567", ID: "wamid.1", Type: "text", Text: &struct {
		Body string `json:"body"`
	}{Body: "Hello"}})
	if in == nil || in.Identity.Value != "+971501234567" || in.Text != "Hello" || in.ExternalThread != "971501234567" {
		t.Fatalf("text: %+v", in)
	}
	img := toInbound("acct", "", InboundMessage{From: "971501234567", ID: "wamid.2", Type: "image", Image: &Media{ID: "m1", MimeType: "image/jpeg"}})
	if img == nil || img.Text != "[image]" || len(img.Attachments) != 1 || img.Attachments[0].ExternalRef != "wa-media:m1" {
		t.Fatalf("image: %+v", img)
	}
}
