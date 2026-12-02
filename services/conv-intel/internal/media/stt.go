package media

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"regexp"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/speech"
)

// STT serves streaming speech-to-text over WebSocket for other services.
// The caller is authenticated before ServeTenant runs.
type STT struct {
	Speech speech.Recognizer
	Log    *slog.Logger
}

type sttIn struct {
	Type          string   `json:"type"` // config, finalize, close
	CallID        string   `json:"call_id"`
	LanguageHints []string `json:"language_hints"`
	SampleRate    int      `json:"sample_rate"`
	Encoding      string   `json:"encoding"`
	ChannelLabel  string   `json:"channel_label"`
}

type sttOut struct {
	Type         string  `json:"type"`
	Text         string  `json:"text,omitempty"`
	Lang         string  `json:"lang,omitempty"`
	StartMS      int64   `json:"start_ms"`
	EndMS        int64   `json:"end_ms"`
	Confidence   float64 `json:"confidence,omitempty"`
	FromFinalize bool    `json:"from_finalize,omitempty"`
	Provider     string  `json:"provider,omitempty"`
	Code         string  `json:"code,omitempty"`
	Message      string  `json:"message,omitempty"`
}

var langRe = regexp.MustCompile(`^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$`)

func validLangs(h []string) bool {
	if len(h) > 5 {
		return false
	}
	for _, l := range h {
		if !langRe.MatchString(l) {
			return false
		}
	}
	return true
}

// ServeTenant runs one STT session for tenant tid.
func (s *STT) ServeTenant(w http.ResponseWriter, r *http.Request, tid string) {
	c, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer c.CloseNow()
	c.SetReadLimit(64 << 10)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	var wmu sync.Mutex
	send := func(o sttOut) {
		b, _ := json.Marshal(o)
		wmu.Lock()
		defer wmu.Unlock()
		wctx, wc := context.WithTimeout(ctx, 5*time.Second)
		defer wc()
		_ = c.Write(wctx, websocket.MessageText, b)
	}
	fail := func(code, msg string) {
		send(sttOut{Type: "error", Code: code, Message: msg})
		_ = c.Close(websocket.StatusPolicyViolation, code)
	}

	rctx, rc := context.WithTimeout(ctx, 10*time.Second)
	typ, b, err := c.Read(rctx)
	rc()
	if err != nil {
		return
	}
	var cfg sttIn
	if typ != websocket.MessageText || json.Unmarshal(b, &cfg) != nil || cfg.Type != "config" {
		fail("invalid", "first frame must be {\"type\":\"config\", ...}")
		return
	}
	if cfg.SampleRate != 8000 && cfg.SampleRate != 16000 {
		fail("invalid", "sample_rate must be 8000 or 16000")
		return
	}
	if cfg.Encoding != "" && cfg.Encoding != "l16" {
		fail("invalid", "encoding must be l16")
		return
	}
	if !validLangs(cfg.LanguageHints) || len(cfg.CallID) > 100 || len(cfg.ChannelLabel) > 40 {
		fail("invalid", "bad language_hints, call_id or channel_label")
		return
	}
	inner, err := s.Speech.Open(ctx, speech.Config{TenantID: tid, CallID: cfg.CallID, Label: cfg.ChannelLabel,
		SampleRate: cfg.SampleRate, LanguageHints: cfg.LanguageHints})
	if err != nil {
		s.Log.Warn("stt open", "err", err)
		send(sttOut{Type: "error", Code: "unavailable", Message: "no speech provider available"})
		_ = c.Close(websocket.StatusTryAgainLater, "unavailable")
		return
	}
	stream := speech.NewRedacting(inner)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for res := range stream.Results() {
			o := sttOut{Type: "partial", Text: res.Text, Lang: res.Lang, StartMS: res.StartMS, EndMS: res.EndMS,
				Confidence: res.Confidence, Provider: res.Provider}
			if res.Final {
				o.Type, o.FromFinalize = "final", res.FromFinalize
			}
			send(o)
		}
	}()
	send(sttOut{Type: "ready", Provider: s.Speech.Name()})
	defer func() {
		_ = stream.Close()
		<-done
		_ = c.Close(websocket.StatusNormalClosure, "")
	}()
	for {
		typ, b, err := c.Read(ctx)
		if err != nil {
			return
		}
		if typ == websocket.MessageBinary {
			if len(b)%2 != 0 {
				continue
			}
			if err := stream.Write(speech.BytesToPCM(b)); err != nil {
				return
			}
			continue
		}
		var m sttIn
		if json.Unmarshal(b, &m) != nil {
			continue
		}
		switch m.Type {
		case "finalize":
			_ = stream.Finalize()
		case "config":
			if validLangs(m.LanguageHints) {
				_ = stream.SetLanguages(m.LanguageHints)
			}
		case "close":
			return
		}
	}
}
