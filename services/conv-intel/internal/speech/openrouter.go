package speech

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"
)

const routerBase = "https://openrouter.ai/api/v1"

type openRouter struct {
	key, model string
	client     *http.Client
}

func (*openRouter) Name() string       { return "openrouter" }
func (*openRouter) Locality() Locality { return Cloud }
func (r *openRouter) Open(ctx context.Context, cfg Config) (Stream, error) {
	if !cfg.Batch {
		return nil, ErrUnavailable
	}
	return startChunkStream(ctx, r.Name(), cfg, nil, false, r.lines), nil
}

type routerWord struct {
	Word       string
	Start, End float64
}
type routerReply struct {
	Text     *string
	Language string
	Words    []routerWord
	Segments []struct {
		Text       string
		Start, End float64
	}
}

func (r *openRouter) recognize(ctx context.Context, pcm []int16, rate int, language, prompt string) (*routerReply, error) {
	args := map[string]any{"model": r.model, "input_audio": map[string]any{"data": WAV(pcm, rate, 1), "format": "wav"}, "response_format": "verbose_json", "timestamp_granularities": []string{"segment", "word"}, "temperature": 0}
	if language != "" {
		args["language"] = language
	}
	if prompt != "" {
		args["prompt"] = prompt
	}
	body, err := json.Marshal(args)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, routerBase+"/audio/transcriptions", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+r.key)
	client := r.client
	if client == nil {
		client = &http.Client{Timeout: 50 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, errors.New("OpenRouter transcription connection failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("OpenRouter transcription HTTP %d", resp.StatusCode)
	}
	var out routerReply
	if json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out) != nil || out.Text == nil {
		return nil, errors.New("invalid OpenRouter transcription response")
	}
	return &out, nil

}
