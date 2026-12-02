// Package media serves the two WebSocket endpoints that carry audio in:
//
//   - /media/v1/streams: the phone system's media gateway forks a live
//     call's audio here after call.cmd.media_stream_start (ADR 0008):
//     a JSON start frame, then 20 ms binary L16 little-endian frames,
//     stereo interleaved (ch0 caller, ch1 agent) or mono mixed, plus
//     JSON dtmf / pause / resume / stop frames.
//   - /api/v1/tenants/{tid}/speech/stt: streaming speech-to-text for other
//     services (the AI voice agent runtime), ADR 0009 section 3.
package media

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/engine"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/speech"
)

// Handler serves /media/v1/streams.
type Handler struct {
	Engine *engine.Engine
	Speech speech.Recognizer
	Log    *slog.Logger
	// MaxStreams bounds concurrent calls (each holds two recognizer streams).
	MaxStreams int

	mu     sync.Mutex
	active int
}

type startFrame struct {
	Type       string `json:"type"`
	StreamID   string `json:"stream_id"`
	CallID     string `json:"call_id"`
	TenantID   string `json:"tenant_id"`
	SampleRate int    `json:"sample_rate"`
	Channels   int    `json:"channels"`
	Legs       string `json:"legs"`
	Token      string `json:"token"`
}

type ctlFrame struct {
	Type   string `json:"type"`
	Reason string `json:"reason"`
}

// ServeHTTP accepts one media stream.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	if h.MaxStreams > 0 && h.active >= h.MaxStreams {
		h.mu.Unlock()
		http.Error(w, "too many streams", http.StatusServiceUnavailable)
		return
	}
	h.active++
	h.mu.Unlock()
	defer func() { h.mu.Lock(); h.active--; h.mu.Unlock() }()

	c, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer c.CloseNow()
	c.SetReadLimit(64 << 10)
	ctx := r.Context()

	rctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	typ, b, err := c.Read(rctx)
	cancel()
	if err != nil || typ != websocket.MessageText {
		_ = c.Close(websocket.StatusPolicyViolation, "start frame expected")
		return
	}
	var sf startFrame
	if json.Unmarshal(b, &sf) != nil || sf.Type != "start" || sf.CallID == "" || sf.TenantID == "" {
		_ = c.Close(websocket.StatusPolicyViolation, "bad start frame")
		return
	}
	tok := sf.Token
	if tok == "" {
		tok = r.URL.Query().Get("token")
	}
	if !h.Engine.CheckMediaToken(sf.TenantID, sf.CallID, tok) {
		_ = c.Close(websocket.StatusPolicyViolation, "bad token")
		return
	}
	if !h.Engine.IsLive(sf.TenantID, sf.CallID) {
		_ = c.Close(websocket.StatusPolicyViolation, "call is not followed")
		return
	}
	if sf.SampleRate != 8000 && sf.SampleRate != 16000 {
		_ = c.Close(websocket.StatusPolicyViolation, "sample_rate must be 8000 or 16000")
		return
	}
	if sf.Channels == 0 {
		sf.Channels = 2
	}
	labels := []string{"customer", "agent"}
	if sf.Channels == 1 || sf.Legs == "mixed" {
		sf.Channels = 1
		labels = []string{"unknown"}
		h.Engine.SetMixed(sf.TenantID, sf.CallID)
	} else if sf.Channels != 2 {
		_ = c.Close(websocket.StatusPolicyViolation, "channels must be 1 or 2")
		return
	}
	langs := h.Engine.Languages(sf.TenantID, sf.CallID)
	var streams []*speech.Redacting
	var wg sync.WaitGroup
	for _, label := range labels {
		s, err := h.Speech.Open(ctx, speech.Config{TenantID: sf.TenantID, CallID: sf.CallID, Label: label, SampleRate: sf.SampleRate, LanguageHints: langs})
		if err != nil {
			h.Log.Warn("speech provider", "call_id", sf.CallID, "err", err)
			_ = c.Close(websocket.StatusTryAgainLater, "no speech provider")
			for _, o := range streams {
				_ = o.Close()
			}
			return
		}
		rs := speech.NewRedacting(s)
		streams = append(streams, rs)
		wg.Add(1)
		go func(label string, rs *speech.Redacting) {
			defer wg.Done()
			for res := range rs.Results() {
				if !res.Final {
					h.Engine.Partial(sf.TenantID, sf.CallID, label, res)
					continue
				}
				if res.Text == "" {
					continue
				}
				_, err := h.Engine.AddSegment(context.Background(), sf.TenantID, sf.CallID, engine.SegmentIn{Speaker: label, Text: res.Text,
					Lang: res.Lang, StartMS: res.StartMS, EndMS: res.EndMS, Confidence: res.Confidence, Removed: res.Removed}, nil)
				if err != nil && !errors.Is(err, engine.ErrEnded) {
					h.Log.Warn("store segment", "call_id", sf.CallID, "err", err)
				}
			}
		}(label, rs)
	}
	defer func() {
		for _, s := range streams {
			_ = s.Close()
		}
		wg.Wait()
	}()
	h.Log.Info("media stream started", "call_id", sf.CallID, "stream_id", sf.StreamID, "channels", sf.Channels, "rate", sf.SampleRate)

	paused := false
	var pausedAt time.Time
	var pos int64 // samples per channel so far
	system := func(text string) {
		ms := pos * 1000 / int64(sf.SampleRate)
		_, _ = h.Engine.AddSegment(context.Background(), sf.TenantID, sf.CallID, engine.SegmentIn{Speaker: "system", Text: text, StartMS: ms, EndMS: ms}, nil)
	}
	for {
		typ, b, err := c.Read(ctx)
		if err != nil {
			return
		}
		if typ == websocket.MessageBinary {
			if paused {
				// Payment capture: audio is dropped, never transcribed. Count time so
				// later segments keep their call-relative offsets.
				pos += int64(len(b) / 2 / sf.Channels)
				continue
			}
			pcm := speech.BytesToPCM(b)
			if sf.Channels == 2 {
				l, rch := speech.Deinterleave(pcm)
				_ = streams[0].Write(l)
				_ = streams[1].Write(rch)
				pos += int64(len(l))
			} else {
				_ = streams[0].Write(pcm)
				pos += int64(len(pcm))
			}
			continue
		}
		var f ctlFrame
		if json.Unmarshal(b, &f) != nil {
			continue
		}
		switch f.Type {
		case "dtmf":
			// Never stored or forwarded: digits may be card data.
		case "pause":
			if !paused {
				paused, pausedAt = true, time.Now()
				for _, s := range streams {
					_ = s.Finalize()
				}
				reason := "payment"
				if f.Reason != "" && f.Reason != "pci" {
					reason = strings.ToLower(f.Reason)
				}
				system("Transcription paused (" + reason + ")")
			}
		case "resume":
			if paused {
				paused = false
				system("Transcription resumed after " + time.Since(pausedAt).Round(time.Second).String())
			}
		case "stop":
			_ = c.Close(websocket.StatusNormalClosure, "")
			return
		}
	}
}
