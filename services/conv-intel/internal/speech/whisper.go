package speech

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"time"
)

// Whisper transcribes utterances with any server that implements OpenAI's
// POST /v1/audio/transcriptions: faster-whisper-server / speaches,
// whisper.cpp's server, vLLM, or OpenAI itself. It is not a streaming API, so
// utterances are cut by the energy detector and partials carry no text
// unless PartialText is set (which re-sends the open utterance every tick
// and costs CPU or GPU time).
type Whisper struct {
	BaseURL     string // e.g. http://127.0.0.1:8000
	Model       string // e.g. Systran/faster-whisper-large-v3
	APIKey      string // optional
	Loc         Locality
	PartialText bool
	Client      *http.Client
	OnError     func(error)
}

func (w *Whisper) Name() string { return "whisper" }
func (w *Whisper) Locality() Locality {
	if w.Loc != "" {
		return w.Loc
	}
	return Local
}

func (w *Whisper) Open(ctx context.Context, cfg Config) (Stream, error) {
	if w.BaseURL == "" {
		return nil, ErrUnavailable
	}
	tr := func(ctx context.Context, audio []int16, rate int, langs []string, partial bool) (string, string, float64, error) {
		text, lang, err := w.transcribe(ctx, audio, rate, langs)
		if err != nil && w.OnError != nil {
			w.OnError(err)
		}
		return text, lang, 0, err
	}
	return newChunkStream(ctx, "whisper", cfg, tr, w.PartialText), nil
}

func (w *Whisper) transcribe(ctx context.Context, audio []int16, rate int, langs []string) (string, string, error) {
	if len(audio) == 0 {
		return "", "", nil
	}
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, _ := mw.CreateFormFile("file", "utterance.wav")
	_, _ = fw.Write(WAV(audio, rate, 1))
	model := w.Model
	if model == "" {
		model = "whisper-1"
	}
	_ = mw.WriteField("model", model)
	_ = mw.WriteField("response_format", "verbose_json")
	if len(langs) == 1 {
		// Whisper takes one ISO-639-1 code; with several hints it detects.
		_ = mw.WriteField("language", strings.SplitN(langs[0], "-", 2)[0])
	}
	_ = mw.Close()
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(w.BaseURL, "/")+"/v1/audio/transcriptions", &body)
	if err != nil {
		return "", "", err
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if w.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+w.APIKey)
	}
	hc := w.Client
	if hc == nil {
		hc = http.DefaultClient
	}
	resp, err := hc.Do(req)
	if err != nil {
		return "", "", fmt.Errorf("whisper: %w", err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != 200 {
		return "", "", fmt.Errorf("whisper: status %d", resp.StatusCode)
	}
	var out struct {
		Text     string `json:"text"`
		Language string `json:"language"`
	}
	if err := json.Unmarshal(b, &out); err != nil {
		return "", "", fmt.Errorf("whisper: %w", err)
	}
	return strings.TrimSpace(out.Text), out.Language, nil
}

// WAV encodes PCM as a RIFF/WAVE file.
func WAV(pcm []int16, rate, channels int) []byte {
	var b bytes.Buffer
	dataLen := len(pcm) * 2
	b.WriteString("RIFF")
	_ = binary.Write(&b, binary.LittleEndian, uint32(36+dataLen))
	b.WriteString("WAVEfmt ")
	_ = binary.Write(&b, binary.LittleEndian, uint32(16))
	_ = binary.Write(&b, binary.LittleEndian, uint16(1))
	_ = binary.Write(&b, binary.LittleEndian, uint16(channels))
	_ = binary.Write(&b, binary.LittleEndian, uint32(rate))
	_ = binary.Write(&b, binary.LittleEndian, uint32(rate*channels*2))
	_ = binary.Write(&b, binary.LittleEndian, uint16(channels*2))
	_ = binary.Write(&b, binary.LittleEndian, uint16(16))
	b.WriteString("data")
	_ = binary.Write(&b, binary.LittleEndian, uint32(dataLen))
	b.Write(PCMToBytes(pcm))
	return b.Bytes()
}

// ReadWAV decodes a 16-bit PCM WAV file (mono or stereo).
func ReadWAV(r io.Reader) (pcm []int16, rate, channels int, err error) {
	b, err := io.ReadAll(io.LimitReader(r, 1<<31))
	if err != nil {
		return nil, 0, 0, err
	}
	if len(b) < 12 || string(b[:4]) != "RIFF" || string(b[8:12]) != "WAVE" {
		return nil, 0, 0, fmt.Errorf("not a WAV file")
	}
	i := 12
	var bits int
	for i+8 <= len(b) {
		id := string(b[i : i+4])
		size := int(binary.LittleEndian.Uint32(b[i+4 : i+8]))
		body := i + 8
		if body+size > len(b) {
			size = len(b) - body
		}
		switch id {
		case "fmt ":
			if size < 16 {
				return nil, 0, 0, fmt.Errorf("bad fmt chunk")
			}
			if f := binary.LittleEndian.Uint16(b[body:]); f != 1 && f != 0xFFFE {
				return nil, 0, 0, fmt.Errorf("WAV format %d is not PCM", f)
			}
			channels = int(binary.LittleEndian.Uint16(b[body+2:]))
			rate = int(binary.LittleEndian.Uint32(b[body+4:]))
			bits = int(binary.LittleEndian.Uint16(b[body+14:]))
		case "data":
			if bits != 16 {
				return nil, 0, 0, fmt.Errorf("WAV must be 16-bit PCM (got %d bits)", bits)
			}
			return BytesToPCM(b[body : body+size]), rate, channels, nil
		}
		i = body + size + size%2
	}
	return nil, 0, 0, fmt.Errorf("WAV has no data chunk")
}
