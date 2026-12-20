package core

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/model"
)

func TestDetectLanguage(t *testing.T) {
	for in, want := range map[string]string{
		"مرحبا، أحتاج مساعدة": "ar", "Hello, I need help": "en", "My order رقم 123": "en", "وين طلبي order 123": "ar", "12345": "", "ok": "", "abi a3ref el raseed": "ar",
	} {
		if got := DetectLanguage(in); got != want {
			t.Errorf("DetectLanguage(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestWantsHuman(t *testing.T) {
	yes := []string{"Can I talk to an agent?", "HUMAN please", "أريد التحدث مع موظف", "اريد الموظف", "real person"}
	no := []string{"update my personal details", "what is the agenda", "بياناتي الشخصية", "thanks"}
	for _, s := range yes {
		if !WantsHuman(s) {
			t.Errorf("WantsHuman(%q) = false", s)
		}
	}
	for _, s := range no {
		if WantsHuman(s) {
			t.Errorf("WantsHuman(%q) = true", s)
		}
	}
}

func TestBackoff(t *testing.T) {
	want := []time.Duration{5 * time.Second, 10 * time.Second, 20 * time.Second}
	for i, w := range want {
		if got := Backoff(i + 1); got != w {
			t.Errorf("Backoff(%d) = %v, want %v", i+1, got, w)
		}
	}
	if got := Backoff(50); got != 15*time.Minute {
		t.Errorf("Backoff(50) = %v", got)
	}
}

func TestNormalizeIdentity(t *testing.T) {
	got, err := NormalizeIdentity(model.Identity{Kind: model.IdentPhone, Value: "00971 (50) 123-4567"})
	if err != nil || got.Value != "+971501234567" {
		t.Errorf("phone: %v %v", got, err)
	}
	if _, err := NormalizeIdentity(model.Identity{Kind: model.IdentPhone, Value: "123"}); err == nil {
		t.Error("short phone accepted")
	}
	got, err = NormalizeIdentity(model.Identity{Kind: model.IdentEmail, Value: " Omar@Example.COM "})
	if err != nil || got.Value != "omar@example.com" {
		t.Errorf("email: %v %v", got, err)
	}
	if _, err := NormalizeIdentity(model.Identity{Kind: model.IdentEmail, Value: "not-an-email"}); err == nil {
		t.Error("bad email accepted")
	}
}

func TestValidateConfig(t *testing.T) {
	ok := map[string]string{
		model.ChannelChat:     `{"queue_name":"support","allowed_origins":["https://acme.test"]}`,
		model.ChannelWhatsApp: `{"phone_number_id":"1234567890"}`,
		model.ChannelEmail:    `{"address":"support@acme.test","imap_host":"imap.acme.test","smtp_host":"smtp.acme.test"}`,
	}
	for kind, cfg := range ok {
		if err := ValidateConfig(kind, json.RawMessage(cfg)); err != nil {
			t.Errorf("%s: %v", kind, err)
		}
	}
	bad := map[string]string{
		model.ChannelWhatsApp: `{}`,
		model.ChannelEmail:    `{"address":"support@acme.test"}`,
		"fax":                 `{}`,
	}
	for kind, cfg := range bad {
		var fe *FieldError
		if err := ValidateConfig(kind, json.RawMessage(cfg)); !errors.As(err, &fe) {
			t.Errorf("%s %s: want a field error, got %v", kind, cfg, err)
		}
	}
}

func TestWindowOpen(t *testing.T) {
	now := time.Now()
	recent, old := now.Add(-23*time.Hour), now.Add(-25*time.Hour)
	if !WindowOpen(model.Conversation{LastCustomerMessageAt: &recent}, now) {
		t.Error("window closed after 23 h")
	}
	if WindowOpen(model.Conversation{LastCustomerMessageAt: &old}, now) || WindowOpen(model.Conversation{}, now) {
		t.Error("window open after 25 h or with no customer message")
	}
}

func TestParseSurveyReply(t *testing.T) {
	scores := map[string]int{"5": 5, " 4 ": 4, "3.": 3, "١": 1, "٥": 5, "۴": 4, "5/5": 5, "4 out of 5": 4, "2 stars": 2, "⭐⭐⭐": 3, "٤ من ٥": 4, "５": 5}
	for in, want := range scores {
		if got, out, ok := ParseSurveyReply(in); !ok || out || got != want {
			t.Errorf("ParseSurveyReply(%q) = %d %v %v, want %d", in, got, out, ok, want)
		}
	}
	for _, in := range []string{"STOP", "stop.", "Unsubscribe", "توقف", "إيقاف", "no more surveys"} {
		if _, out, ok := ParseSurveyReply(in); !ok || !out {
			t.Errorf("ParseSurveyReply(%q): not an opt-out", in)
		}
	}
	for _, in := range []string{"0", "6", "10", "I want order 5", "5 but the delivery is late", "hello", "⭐⭐⭐⭐⭐⭐", "", "stop the delivery"} {
		if _, _, ok := ParseSurveyReply(in); ok {
			t.Errorf("ParseSurveyReply(%q) taken as an answer", in)
		}
	}
}
