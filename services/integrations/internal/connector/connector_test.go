package connector

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestParsePhone(t *testing.T) {
	cases := []struct {
		in, cc, e164, national string
		bad                    bool
	}{
		{"+966 50 123 4567", "", "+966501234567", "501234567", false},
		{"00966501234567", "", "+966501234567", "501234567", false},
		{"0501234567", "966", "+966501234567", "501234567", false},
		{"(415) 555-0100", "1", "+14155550100", "4155550100", false},
		{"+44 20 7946 0958", "", "+442079460958", "2079460958", false},
		{"+971-4-123-4567", "", "+97141234567", "41234567", false},
		{"+92 300 1234567", "", "+923001234567", "3001234567", false},
		{"sip:+14155550100@pbx.example;user=phone", "", "+14155550100", "4155550100", false},
		{"1001", "966", "", "", true},    // extension
		{"0501234567", "", "", "", true}, // national without a default country
		{"+1 415 555 0100 ext 9", "", "", "", true},
		{"' OR 1=1 --", "", "", "", true},
	}
	for _, c := range cases {
		p, err := ParsePhone(c.in, c.cc)
		if c.bad {
			if err == nil {
				t.Errorf("%q: want error, got %+v", c.in, p)
			}
			continue
		}
		if err != nil || p.E164 != c.e164 || p.National != c.national {
			t.Errorf("%q: got %+v %v, want %s/%s", c.in, p, err, c.e164, c.national)
		}
	}
	p, _ := ParsePhone("+966501234567", "")
	want := []string{"+966501234567", "966501234567", "0501234567", "501234567"}
	got := p.Variants()
	if len(got) != len(want) {
		t.Fatalf("variants %v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("variants %v", got)
		}
	}
}

var testManifest = Manifest{ID: "t", Fields: []Field{
	{Name: "url", Type: FieldURL, Required: true, HTTPSOnly: true},
	{Name: "mode", Type: FieldEnum, Enum: []string{"a", "b"}, Default: "a"},
	{Name: "key", Type: FieldString, Secret: true, RequiredWhen: map[string]string{"mode": "b"}},
	{Name: "on", Type: FieldBool, Default: true},
}}

func TestValidateConfig(t *testing.T) {
	cfg, err := ValidateConfig(testManifest, map[string]any{"url": " https://x.example "}, nil)
	if err != nil || cfg["url"] != "https://x.example" {
		t.Fatalf("valid config: %v %v", cfg, err)
	}
	_, err = ValidateConfig(testManifest, map[string]any{"url": "http://x.example", "mode": "b", "key": "k", "nope": 1, "on": "yes"}, nil)
	var ve *ValidationError
	if !errors.As(err, &ve) {
		t.Fatalf("want ValidationError, got %v", err)
	}
	fields := map[string]bool{}
	for _, e := range ve.Errors {
		fields[e.Field] = true
	}
	for _, f := range []string{"config.url", "config.key", "config.nope", "config.on", "secrets.key"} {
		if !fields[f] {
			t.Errorf("missing error for %s in %v", f, ve.Errors)
		}
	}
	if _, err := ValidateConfig(testManifest, map[string]any{"url": "https://x.example", "mode": "b"}, map[string]string{"key": "s"}); err != nil {
		t.Fatalf("required_when satisfied: %v", err)
	}
}

func TestDoClassifiesErrors(t *testing.T) {
	var status atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s := int(status.Load())
		if s == 429 {
			w.Header().Set("Retry-After", "7")
		}
		w.WriteHeader(s)
		_, _ = w.Write([]byte(`{"error":"x"}`))
	}))
	defer ts.Close()
	cases := map[int32]ErrorKind{401: KindAuth, 403: KindAuth, 429: KindRateLimited, 500: KindUpstream, 503: KindUpstream, 400: KindInvalid, 404: KindInvalid}
	for s, kind := range cases {
		status.Store(s)
		_, err := Do(context.Background(), ts.Client(), Request{Method: "GET", URL: ts.URL})
		if KindOf(err) != kind {
			t.Errorf("status %d: kind %s, want %s", s, KindOf(err), kind)
		}
		if s == 429 && RetryAfterOf(err) != 7*time.Second {
			t.Errorf("retry-after %v", RetryAfterOf(err))
		}
	}
	ts.Close()
	_, err := Do(context.Background(), http.DefaultClient, Request{Method: "GET", URL: ts.URL})
	if KindOf(err) != KindUnreachable || !Retryable(err) {
		t.Errorf("closed server: %v", err)
	}
}

func TestWithTokenRefreshesOn401(t *testing.T) {
	var fetches atomic.Int32
	tc := &TokenCache{Fetch: func(context.Context) (Token, error) {
		n := fetches.Add(1)
		return Token{Value: string(rune('a' + n)), Expires: time.Now().Add(time.Hour)}, nil
	}}
	calls := 0
	err := WithToken(context.Background(), tc, func(tok Token) error {
		calls++
		if calls == 1 {
			return &Error{Kind: KindAuth, Status: 401}
		}
		return nil
	})
	if err != nil || calls != 2 || fetches.Load() != 2 {
		t.Fatalf("err=%v calls=%d fetches=%d", err, calls, fetches.Load())
	}
}
