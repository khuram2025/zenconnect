package speech

import (
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/redact"
)

// HoldBack is how long a final that ends in digits waits for the next final,
// so a card number split across two results is checked as one.
const HoldBack = 2 * time.Second

// Redacting wraps a stream so that every result leaving it has card data
// removed. A final that ends in a digit run is held for up to HoldBack and
// merged with the next final (same speaker), because recognisers often split
// "4111 1111 | 1111 1111". Finalize releases held text at once (merged with
// the flush), so the voice agent's end-of-turn is not delayed. Partials mask
// every run of 4+ digits, since they are shown before that check can run.
type Redacting struct {
	inner   Stream
	out     chan Result
	mu      sync.Mutex
	held    *Result
	holdN   int
	timer   *time.Timer
	cardCtx int // finals left during which card words still count
	counts  redact.Counts
	done    chan struct{}
}

// NewRedacting starts forwarding inner's results.
func NewRedacting(inner Stream) *Redacting {
	r := &Redacting{inner: inner, out: make(chan Result, 64), done: make(chan struct{})}
	go r.loop()
	return r
}

func (r *Redacting) Write(pcm []int16) error       { return r.inner.Write(pcm) }
func (r *Redacting) Finalize() error               { return r.inner.Finalize() }
func (r *Redacting) SetLanguages(h []string) error { return r.inner.SetLanguages(h) }
func (r *Redacting) Results() <-chan Result        { return r.out }

// Close flushes the inner stream and any held text.
func (r *Redacting) Close() error {
	err := r.inner.Close()
	<-r.done
	return err
}

// Counts reports what was removed so far.
func (r *Redacting) Counts() redact.Counts {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.counts
}

func (r *Redacting) loop() {
	defer close(r.done)
	defer close(r.out)
	for res := range r.inner.Results() {
		if !res.Final {
			res.Text, _ = redact.Text(res.Text, redact.Options{MaskDigitRunsFrom: 4, CardContext: true})
			r.out <- res
			continue
		}
		for _, x := range r.final(res) {
			r.out <- x
		}
	}
	r.mu.Lock()
	h := r.takeHeld()
	r.mu.Unlock()
	if h != nil {
		r.out <- r.clean(*h)
	}
}

// takeHeld must be called with mu held.
func (r *Redacting) takeHeld() *Result {
	h := r.held
	r.held, r.holdN = nil, 0
	if r.timer != nil {
		r.timer.Stop()
		r.timer = nil
	}
	return h
}

func (r *Redacting) final(res Result) []Result {
	r.mu.Lock()
	defer r.mu.Unlock()
	if h := r.takeHeld(); h != nil {
		n := r.holdN
		if res.Text != "" {
			h.Text = h.Text + " " + res.Text
		}
		h.EndMS = res.EndMS
		h.FromFinalize = res.FromFinalize
		if res.Confidence > 0 && (h.Confidence == 0 || res.Confidence < h.Confidence) {
			h.Confidence = res.Confidence
		}
		res = *h
		r.holdN = n + 1
	}
	if !res.FromFinalize && r.holdN < 3 && redact.TrailingDigits(res.Text) >= 3 {
		held := res
		r.held = &held
		r.timer = time.AfterFunc(HoldBack, r.expire)
		return nil
	}
	r.holdN = 0
	return []Result{r.cleanLocked(res)}
}

func (r *Redacting) expire() {
	r.mu.Lock()
	h := r.takeHeld()
	var out Result
	if h != nil {
		out = r.cleanLocked(*h)
	}
	r.mu.Unlock()
	if h != nil {
		defer func() { _ = recover() }() // out may be closed if the stream ended meanwhile
		r.out <- out
	}
}

func (r *Redacting) clean(res Result) Result {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.cleanLocked(res)
}

func (r *Redacting) cleanLocked(res Result) Result {
	text, c := redact.Text(res.Text, redact.Options{CardContext: r.cardCtx > 0})
	r.counts.Add(c)
	res.Removed = c
	if redact.HasCardWords(res.Text) {
		r.cardCtx = 3
	} else if r.cardCtx > 0 {
		r.cardCtx--
	}
	res.Text = text
	return res
}
