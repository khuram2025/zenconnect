package speech

import (
	"context"
	"errors"
	"sync"
	"unicode"
)

// transcribeFunc turns one utterance into text. partial is true for interim
// results while the utterance is still open.
type transcribeFunc func(ctx context.Context, audio []int16, rate int, langs []string, partial bool) (text, lang string, conf float64, err error)

// chunkStream is a Stream for providers that transcribe whole utterances:
// a Segmenter cuts the audio and transcribe runs per utterance.
type chunkStream struct {
	batchLines  func(context.Context, SegEvent, int, []string) ([]Result, error)
	batchErr    error // read only after done closes
	name        string
	cfg         Config
	tr          transcribeFunc
	partialText bool // provider can produce interim text cheaply
	ctx         context.Context
	cancel      context.CancelFunc
	ops         chan op
	out         chan Result
	done        chan struct{}
	closeOnce   sync.Once
	mu          sync.Mutex
	closed      bool
}

type op struct {
	kind  string // write, finalize, langs, close
	pcm   []int16
	langs []string
}

var errClosed = errors.New("stream closed")

func newChunkStream(ctx context.Context, name string, cfg Config, tr transcribeFunc, partialText bool) *chunkStream {
	return startChunkStream(ctx, name, cfg, tr, partialText, nil)
}
func startChunkStream(ctx context.Context, name string, cfg Config, tr transcribeFunc, partialText bool, lines func(context.Context, SegEvent, int, []string) ([]Result, error)) *chunkStream {
	ctx, cancel := context.WithCancel(ctx)
	s := &chunkStream{batchLines: lines, name: name, cfg: cfg, tr: tr, partialText: partialText, ctx: ctx, cancel: cancel,
		ops: make(chan op, 512), out: make(chan Result, 64), done: make(chan struct{})}
	go s.loop()
	return s
}

func (s *chunkStream) send(o op) error {
	s.mu.Lock()
	closed := s.closed
	if o.kind == "close" {
		s.closed = true
	}
	s.mu.Unlock()
	if closed {
		return errClosed
	}
	select {
	case s.ops <- o:
		return nil
	case <-s.ctx.Done():
		return errClosed
	}
}

func (s *chunkStream) Write(pcm []int16) error {
	return s.send(op{kind: "write", pcm: append([]int16(nil), pcm...)})
}
func (s *chunkStream) Finalize() error { return s.send(op{kind: "finalize"}) }
func (s *chunkStream) SetLanguages(hints []string) error {
	return s.send(op{kind: "langs", langs: hints})
}
func (s *chunkStream) Results() <-chan Result { return s.out }

func (s *chunkStream) Close() error {
	err := s.send(op{kind: "close"})
	if err == nil {
		<-s.done
		if s.cfg.Batch {
			s.closeOnce.Do(s.cancel)
			return s.batchErr
		}
	} else if s.cfg.Batch {
		s.closeOnce.Do(s.cancel)
		return err
	}
	s.closeOnce.Do(s.cancel)
	return nil
}

func (s *chunkStream) loop() {
	defer close(s.done)
	defer close(s.out)
	seg := NewSegmenter(s.cfg.SampleRate)
	if s.batchLines != nil {
		// Keep conversational context on each recording leg. Avoid copying partials.
		seg.EndSilenceMS, seg.MaxUtterMS, seg.PartialEvery = 12000, 48000, 0
		seg.PreRollMS = 320
	}
	langs := s.cfg.LanguageHints
	emit := func(r Result) {
		r.Provider = s.name
		select {
		case s.out <- r:
		case <-s.ctx.Done():
		}
	}
	final := func(ev SegEvent, fromFinalize bool) {
		if s.batchErr != nil {
			return
		}
		if s.batchLines != nil {
			lines, err := s.batchLines(s.ctx, ev, s.cfg.SampleRate, langs)
			if err != nil {
				s.batchErr = err
				return
			}
			if len(lines) == 0 && fromFinalize {
				emit(Result{Final: true, StartMS: ev.EndMS, EndMS: ev.EndMS, FromFinalize: true})
			}
			for i, r := range lines {
				r.FromFinalize = fromFinalize && i == len(lines)-1
				emit(r)
			}
			return
		}
		text, lang, conf, err := s.tr(s.ctx, ev.Audio, s.cfg.SampleRate, langs, false)
		if err != nil {
			if s.cfg.Batch {
				s.batchErr = err
				return
			}
			text, conf = "", 0
		}
		if lang == "" {
			lang = guessLang(text, langs)
		}
		emit(Result{Final: true, Text: text, Lang: NormalizeLang(lang), StartMS: ev.StartMS, EndMS: ev.EndMS, Confidence: conf, FromFinalize: fromFinalize})
	}
	for {
		var o op
		select {
		case o = <-s.ops:
		case <-s.ctx.Done():
			return
		}
		switch o.kind {
		case "write":
			// Prefer a pause near the end of a long window over cutting the next word.
			if s.batchLines != nil && seg.InSpeech() && seg.ms(seg.pos-seg.uttStart) >= 40000 && seg.SilenceMS() >= 750 {
				if ev, ok := seg.Flush(); ok {
					final(ev, false)
				}
			}
			for _, ev := range seg.Feed(o.pcm) {
				switch ev.Kind {
				case "tick":
					r := Result{StartMS: ev.StartMS, EndMS: ev.EndMS}
					if s.partialText {
						r.Text, r.Lang, r.Confidence, _ = s.tr(s.ctx, ev.Audio, s.cfg.SampleRate, langs, true)
						r.Lang = NormalizeLang(r.Lang)
					}
					emit(r)
				case "end":
					final(ev, false)
				}
			}
		case "finalize":
			if ev, ok := seg.Flush(); ok {
				final(ev, true)
			} else {
				// Nothing pending: an empty final still tells the caller the flush is done.
				emit(Result{Final: true, StartMS: seg.PosMS(), EndMS: seg.PosMS(), FromFinalize: true})
			}
		case "langs":
			langs = o.langs
		case "close":
			if ev, ok := seg.Flush(); ok {
				final(ev, false)
			}
			return
		}
	}
}

// guessLang picks "ar" for Arabic script and otherwise the first hint (or "en").
func guessLang(text string, hints []string) string {
	ar, latin := 0, 0
	for _, r := range text {
		switch {
		case unicode.Is(unicode.Arabic, r):
			ar++
		case unicode.IsLetter(r):
			latin++
		}
	}
	if ar > latin {
		for _, h := range hints {
			if len(h) >= 2 && h[:2] == "ar" {
				return h
			}
		}
		return "ar"
	}
	for _, h := range hints {
		if len(h) >= 2 && h[:2] != "ar" {
			return h
		}
	}
	if latin > 0 || len(hints) == 0 {
		return "en"
	}
	return hints[0]
}
