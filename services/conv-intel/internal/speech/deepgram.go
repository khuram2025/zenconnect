package speech

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// Deepgram streams audio to Deepgram's live transcription WebSocket
// (wss://api.deepgram.com/v1/listen). Interim results become partials, and
// {"type":"Finalize"} gives the from_finalize flush the voice agent needs.
//
// Unverified: no Deepgram key exists yet. The message shapes follow
// Deepgram's public documentation and are tested against a local fake server
// only. Arabic quality on telephone audio is part of the plan's speech
// bake-off, not assumed here.
type Deepgram struct {
	APIKey  string
	URL     string // default wss://api.deepgram.com/v1/listen
	Model   string // default nova-3
	Dialer  *websocket.DialOptions
	OnError func(error)
}

func (d *Deepgram) Name() string       { return "deepgram" }
func (d *Deepgram) Locality() Locality { return Cloud }

func (d *Deepgram) Open(ctx context.Context, cfg Config) (Stream, error) {
	if d.APIKey == "" {
		return nil, ErrUnavailable
	}
	base := d.URL
	if base == "" {
		base = "wss://api.deepgram.com/v1/listen"
	}
	q := url.Values{}
	model := d.Model
	if model == "" {
		model = "nova-3"
	}
	q.Set("model", model)
	q.Set("encoding", "linear16")
	q.Set("sample_rate", fmt.Sprint(cfg.SampleRate))
	q.Set("channels", "1")
	q.Set("interim_results", "true")
	q.Set("punctuate", "true")
	q.Set("smart_format", "true")
	q.Set("endpointing", "300")
	switch len(cfg.LanguageHints) {
	case 0:
		q.Set("language", "multi")
	case 1:
		q.Set("language", cfg.LanguageHints[0])
	default:
		q.Set("language", "multi")
	}
	opts := &websocket.DialOptions{HTTPHeader: http.Header{}}
	if d.Dialer != nil {
		opts = d.Dialer
		if opts.HTTPHeader == nil {
			opts.HTTPHeader = http.Header{}
		}
	}
	opts.HTTPHeader.Set("Authorization", "Token "+d.APIKey)
	dctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(dctx, base+"?"+q.Encode(), opts)
	if err != nil {
		return nil, fmt.Errorf("deepgram dial: %w", err)
	}
	conn.SetReadLimit(1 << 20)
	sctx, scancel := context.WithCancel(ctx)
	s := &dgStream{conn: conn, ctx: sctx, cancel: scancel, out: make(chan Result, 64), done: make(chan struct{}), langs: cfg.LanguageHints, onErr: d.OnError}
	go s.read()
	go s.keepAlive()
	return s, nil
}

type dgStream struct {
	conn    *websocket.Conn
	ctx     context.Context
	cancel  context.CancelFunc
	out     chan Result
	done    chan struct{}
	wmu     sync.Mutex
	langs   []string
	closed  bool
	lastLen time.Time
	onErr   func(error)
}

func (s *dgStream) write(typ websocket.MessageType, b []byte) error {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	if s.closed {
		return errClosed
	}
	ctx, cancel := context.WithTimeout(s.ctx, 5*time.Second)
	defer cancel()
	s.lastLen = time.Now()
	return s.conn.Write(ctx, typ, b)
}

func (s *dgStream) Write(pcm []int16) error { return s.write(websocket.MessageBinary, PCMToBytes(pcm)) }
func (s *dgStream) Finalize() error {
	return s.write(websocket.MessageText, []byte(`{"type":"Finalize"}`))
}

// SetLanguages is kept for the next stream: Deepgram fixes the language when
// the socket opens ("multi" detects English/Arabic switches on its own).
func (s *dgStream) SetLanguages(h []string) error { s.langs = h; return nil }
func (s *dgStream) Results() <-chan Result        { return s.out }

func (s *dgStream) Close() error {
	_ = s.write(websocket.MessageText, []byte(`{"type":"CloseStream"}`))
	select {
	case <-s.done:
	case <-time.After(5 * time.Second):
	}
	s.wmu.Lock()
	s.closed = true
	s.wmu.Unlock()
	s.cancel()
	_ = s.conn.Close(websocket.StatusNormalClosure, "")
	return nil
}

func (s *dgStream) keepAlive() {
	t := time.NewTicker(5 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-t.C:
			s.wmu.Lock()
			idle := time.Since(s.lastLen) > 5*time.Second
			s.wmu.Unlock()
			if idle {
				_ = s.write(websocket.MessageText, []byte(`{"type":"KeepAlive"}`))
			}
		}
	}
}

type dgMessage struct {
	Type         string  `json:"type"`
	IsFinal      bool    `json:"is_final"`
	FromFinalize bool    `json:"from_finalize"`
	Start        float64 `json:"start"`
	Duration     float64 `json:"duration"`
	Channel      struct {
		Alternatives []struct {
			Transcript string   `json:"transcript"`
			Confidence float64  `json:"confidence"`
			Languages  []string `json:"languages"`
		} `json:"alternatives"`
	} `json:"channel"`
}

func (s *dgStream) read() {
	defer close(s.done)
	defer close(s.out)
	for {
		_, b, err := s.conn.Read(s.ctx)
		if err != nil {
			if s.onErr != nil && s.ctx.Err() == nil && websocket.CloseStatus(err) != websocket.StatusNormalClosure {
				s.onErr(fmt.Errorf("deepgram: %w", err))
			}
			return
		}
		var m dgMessage
		if json.Unmarshal(b, &m) != nil || m.Type != "Results" || len(m.Channel.Alternatives) == 0 {
			continue
		}
		alt := m.Channel.Alternatives[0]
		lang := ""
		if len(alt.Languages) > 0 {
			lang = alt.Languages[0]
		} else if len(s.langs) == 1 {
			lang = s.langs[0]
		}
		if lang == "" {
			lang = guessLang(alt.Transcript, s.langs)
		}
		r := Result{Final: m.IsFinal, Text: strings.TrimSpace(alt.Transcript), Lang: NormalizeLang(lang),
			StartMS: int64(m.Start * 1000), EndMS: int64((m.Start + m.Duration) * 1000), Confidence: alt.Confidence,
			FromFinalize: m.FromFinalize, Provider: "deepgram"}
		if r.Final && r.Text == "" && !r.FromFinalize {
			continue
		}
		select {
		case s.out <- r:
		case <-s.ctx.Done():
			return
		}
	}
}
