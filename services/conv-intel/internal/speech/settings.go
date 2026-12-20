package speech

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

// Target is one speech provider a company or the site picked in the console's
// AI settings (ai-gateway GET /api/v1/tenants/{tid}/ai/speech/{task}).
type Target struct {
	Provider string         `json:"provider"`
	Model    string         `json:"model"`
	BaseURL  string         `json:"base_url"`
	APIKey   string         `json:"api_key"`
	Options  map[string]any `json:"options"`
	Locality string         `json:"locality"` // cloud or local
}

// TargetSource returns the picks for a task (stt-live or stt-batch); none
// (nil, nil) means "use this service's own configuration".
type TargetSource func(ctx context.Context, tenantID, task string) ([]Target, error)

// Settings is a recognizer that uses the speech keys chosen in the console.
// It goes first in the Router; when a tenant has no picks (or the gateway
// cannot be reached) it reports ErrUnavailable and the Router falls through
// to the providers from SPEECH_PROVIDERS. Keys are cached for TTL and never
// logged.
type Settings struct {
	Fetch      TargetSource
	OnPremOnly func(tenantID string) bool
	OnError    func(err error) // gets errors without keys
	TTL        time.Duration   // default 60 s

	mu    sync.Mutex
	cache map[string]settingsEntry
}

type settingsEntry struct {
	at   time.Time
	ttl  time.Duration
	recs []Recognizer
}

func (s *Settings) Name() string { return "ai-settings" }

// Locality is checked per target in Open (a company may pick a local server).
func (s *Settings) Locality() Locality { return Local }

func (s *Settings) Open(ctx context.Context, cfg Config) (Stream, error) {
	task := "stt-live"
	if cfg.Batch {
		task = "stt-batch"
	}
	recs := s.recognizers(ctx, cfg.TenantID, task)
	if len(recs) == 0 {
		return nil, ErrUnavailable
	}
	onPrem := s.OnPremOnly != nil && s.OnPremOnly(cfg.TenantID)
	var errs []string
	for _, r := range recs {
		if onPrem && r.Locality() == Cloud {
			errs = append(errs, r.Name()+": skipped (on-prem only)")
			continue
		}
		st, err := r.Open(ctx, cfg)
		if err == nil {
			return st, nil
		}
		errs = append(errs, r.Name()+": "+err.Error())
	}
	return nil, fmt.Errorf("%w: %s", ErrUnavailable, strings.Join(errs, "; "))
}

func (s *Settings) recognizers(ctx context.Context, tid, task string) []Recognizer {
	key := tid + "/" + task
	ttl := s.TTL
	if ttl <= 0 {
		ttl = 60 * time.Second
	}
	s.mu.Lock()
	if e, ok := s.cache[key]; ok && time.Since(e.at) < e.ttl {
		s.mu.Unlock()
		return e.recs
	}
	s.mu.Unlock()

	fctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	targets, err := s.Fetch(fctx, tid, task)
	cancel()
	entry := settingsEntry{at: time.Now(), ttl: ttl}
	if err != nil {
		if s.OnError != nil {
			s.OnError(fmt.Errorf("speech settings for %s: %w", task, err))
		}
		entry.ttl = min(ttl, 15*time.Second) // retry the gateway sooner
	}
	for _, t := range targets {
		r, err := FromTarget(t, s.OnError)
		if err != nil {
			if s.OnError != nil {
				s.OnError(err)
			}
			continue
		}
		entry.recs = append(entry.recs, r)
	}
	s.mu.Lock()
	if s.cache == nil {
		s.cache = map[string]settingsEntry{}
	}
	s.cache[key] = entry
	s.mu.Unlock()
	return entry.recs
}

// FromTarget builds a recognizer for a console pick. OpenAI and other
// OpenAI-compatible servers use the Whisper adapter
// (/v1/audio/transcriptions), Deepgram streams, ElevenLabs Scribe is batch.
func FromTarget(t Target, onError func(error)) (Recognizer, error) {
	base := strings.TrimRight(t.BaseURL, "/")
	loc := Cloud
	if t.Locality == "local" {
		loc = Local
	}
	switch t.Provider {
	case "openrouter":
		if base != routerBase || t.APIKey == "" || t.Model != "openai/whisper-large-v3" || loc != Cloud {
			return nil, errors.New("invalid OpenRouter speech target")
		}
		return &openRouter{key: t.APIKey, model: t.Model}, nil
	case "deepgram":
		u := ""
		if base != "" {
			u = strings.Replace(strings.Replace(base, "https://", "wss://", 1), "http://", "ws://", 1)
			u = strings.TrimSuffix(u, "/v1/listen")
			u = strings.TrimSuffix(u, "/v1") + "/v1/listen"
		}
		return &Deepgram{APIKey: t.APIKey, URL: u, Model: t.Model, OnError: onError}, nil
	case "elevenlabs":
		return &ElevenLabs{APIKey: t.APIKey, BaseURL: strings.TrimSuffix(base, "/v1"), Model: t.Model, OnError: onError}, nil
	case "openai", "openai-compatible", "groq", "mistral":
		if base == "" {
			return nil, errors.New("speech settings: " + t.Provider + " has no base URL")
		}
		return &Whisper{BaseURL: strings.TrimSuffix(base, "/v1"), Model: t.Model, APIKey: t.APIKey, Loc: loc, OnError: onError}, nil
	}
	return nil, errors.New("speech settings: provider " + t.Provider + " is not supported for transcription")
}
