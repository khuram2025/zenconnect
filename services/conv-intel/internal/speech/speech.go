// Package speech is ZenConnect's one speech-to-text layer. The live copilot
// (this service) and the AI voice agent runtime (services/voice-agent, over
// the WebSocket endpoint in internal/media) both use it.
//
// A Recognizer opens a Stream for one audio channel. Callers write 16-bit
// mono PCM and read Results: partials while someone speaks (at most 300 ms
// apart) and finals per utterance. Finalize flushes a final for the audio so
// far right away (the voice agent calls it at end of turn).
//
// Providers: "mock" (offline, deterministic, used by tests and dev),
// "whisper" (any OpenAI-compatible /v1/audio/transcriptions server: local
// faster-whisper, whisper.cpp, vLLM, or OpenAI itself), and "deepgram"
// (streaming WebSocket). A Router picks the first usable provider for the
// tenant; tenants marked on-prem-only never reach a cloud provider.
//
// Every provider's text passes through Redacting (card numbers removed)
// before anyone sees it.
package speech

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/redact"
)

// Locality says where audio goes.
type Locality string

const (
	Local Locality = "local"
	Cloud Locality = "cloud"
)

// Config opens a stream.
type Config struct {
	TenantID      string
	CallID        string
	Label         string   // channel label, e.g. "customer" or "agent"
	SampleRate    int      // 8000 or 16000
	LanguageHints []string // BCP-47, e.g. ["en", "ar"]
	// Batch is true for recordings transcribed after the call (AI settings task
	// stt-batch) and false for live audio (stt-live).
	Batch bool
}

// Result is one recognition result.
type Result struct {
	Final        bool    `json:"-"`
	Text         string  `json:"text"`
	Lang         string  `json:"lang,omitempty"` // BCP-47
	StartMS      int64   `json:"start_ms"`
	EndMS        int64   `json:"end_ms"`
	Confidence   float64 `json:"confidence,omitempty"`
	FromFinalize bool    `json:"from_finalize,omitempty"`
	Provider     string  `json:"-"`
	// Removed counts what Redacting took out of this result.
	Removed redact.Counts `json:"-"`
}

// Stream is one channel of audio being recognised.
type Stream interface {
	// Write adds 16-bit mono PCM at the configured sample rate.
	Write(pcm []int16) error
	// Finalize asks for a final covering all audio written so far.
	Finalize() error
	// SetLanguages changes the language hints mid-stream.
	SetLanguages(hints []string) error
	// Results delivers results; it is closed after Close returns.
	Results() <-chan Result
	// Close flushes pending speech as a final and ends the stream.
	Close() error
}

// Recognizer opens streams.
type Recognizer interface {
	Name() string
	Locality() Locality
	Open(ctx context.Context, cfg Config) (Stream, error)
}

// ErrUnavailable means a provider cannot be used (no key, no server).
var ErrUnavailable = errors.New("speech provider unavailable")

// Router tries providers in order.
type Router struct {
	Providers []Recognizer
	// OnPremOnly reports whether a tenant must not send audio to cloud providers.
	OnPremOnly func(tenantID string) bool
}

// Name lists the chain.
func (r *Router) Name() string {
	var n []string
	for _, p := range r.Providers {
		n = append(n, p.Name())
	}
	return "router(" + strings.Join(n, ",") + ")"
}

// Locality is local only when every provider is local.
func (r *Router) Locality() Locality {
	for _, p := range r.Providers {
		if p.Locality() == Cloud {
			return Cloud
		}
	}
	return Local
}

// Open returns the first provider stream that opens.
func (r *Router) Open(ctx context.Context, cfg Config) (Stream, error) {
	if cfg.SampleRate != 8000 && cfg.SampleRate != 16000 {
		return nil, fmt.Errorf("sample_rate must be 8000 or 16000")
	}
	onPrem := r.OnPremOnly != nil && r.OnPremOnly(cfg.TenantID)
	var errs []string
	for _, p := range r.Providers {
		if onPrem && p.Locality() == Cloud {
			errs = append(errs, p.Name()+": skipped (on-prem only)")
			continue
		}
		s, err := p.Open(ctx, cfg)
		if err == nil {
			return s, nil
		}
		errs = append(errs, p.Name()+": "+err.Error())
	}
	return nil, fmt.Errorf("%w: %s", ErrUnavailable, strings.Join(errs, "; "))
}

// NormalizeLang turns provider language names and codes into BCP-47.
func NormalizeLang(s string) string {
	s = strings.TrimSpace(s)
	switch strings.ToLower(s) {
	case "":
		return ""
	case "english", "eng":
		return "en"
	case "arabic", "ara", "arb":
		return "ar"
	case "urdu", "urd":
		return "ur"
	case "hin", "hindi":
		return "hi"
	case "fra", "fre", "french":
		return "fr"
	}
	s = strings.ReplaceAll(s, "_", "-")
	parts := strings.Split(s, "-")
	parts[0] = strings.ToLower(parts[0])
	for i := 1; i < len(parts); i++ {
		if len(parts[i]) == 2 {
			parts[i] = strings.ToUpper(parts[i])
		}
	}
	return strings.Join(parts, "-")
}
