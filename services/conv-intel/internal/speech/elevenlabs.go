package speech

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"time"
)

// ElevenLabs transcribes each utterance with ElevenLabs Scribe
// (POST /v1/speech-to-text). It is a batch API, so it suits recordings; on
// live calls it gives finals only, no partial text.
type ElevenLabs struct {
	APIKey  string
	BaseURL string // default https://api.elevenlabs.io
	Model   string // default scribe_v2
	Client  *http.Client
	OnError func(error)
}

func (e *ElevenLabs) Name() string       { return "elevenlabs" }
func (e *ElevenLabs) Locality() Locality { return Cloud }

func (e *ElevenLabs) Open(ctx context.Context, cfg Config) (Stream, error) {
	if e.APIKey == "" {
		return nil, ErrUnavailable
	}
	tr := func(ctx context.Context, audio []int16, rate int, langs []string, partial bool) (string, string, float64, error) {
		if partial {
			return "", "", 0, nil
		}
		text, lang, err := e.transcribe(ctx, audio, rate, langs)
		if err != nil && e.OnError != nil {
			e.OnError(err)
		}
		return text, lang, 0, err
	}
	return newChunkStream(ctx, "elevenlabs", cfg, tr, false), nil
}

func (e *ElevenLabs) transcribe(ctx context.Context, audio []int16, rate int, langs []string) (string, string, error) {
	if len(audio) < rate/10 { // the API needs at least 100 ms
		return "", "", nil
	}
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, _ := mw.CreateFormFile("file", "utterance.wav")
	_, _ = fw.Write(WAV(audio, rate, 1))
	model := e.Model
	if model == "" {
		model = "scribe_v2"
	}
	_ = mw.WriteField("model_id", model)
	_ = mw.WriteField("tag_audio_events", "false")
	if len(langs) == 1 {
		_ = mw.WriteField("language_code", strings.SplitN(langs[0], "-", 2)[0])
	}
	_ = mw.Close()
	base := strings.TrimRight(e.BaseURL, "/")
	if base == "" {
		base = "https://api.elevenlabs.io"
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/v1/speech-to-text", &body)
	if err != nil {
		return "", "", err
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("xi-api-key", e.APIKey)
	hc := e.Client
	if hc == nil {
		hc = http.DefaultClient
	}
	resp, err := hc.Do(req)
	if err != nil {
		return "", "", fmt.Errorf("elevenlabs: %w", err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != 200 {
		return "", "", fmt.Errorf("elevenlabs: status %d", resp.StatusCode)
	}
	var out struct {
		Text         string `json:"text"`
		LanguageCode string `json:"language_code"`
	}
	if err := json.Unmarshal(b, &out); err != nil {
		return "", "", fmt.Errorf("elevenlabs: %w", err)
	}
	return strings.TrimSpace(out.Text), out.LanguageCode, nil
}
