package speech

import (
	"context"
	"fmt"
	"strings"
	"sync"
)

// Mock is an offline recognizer. It finds utterances with the energy
// detector and, for each one, returns the next line of a script for the
// stream's label (customer, agent, ...). Without a script it returns a
// placeholder such as "(speech, 1.4 s)", which is what dev calls on the
// real phone system show until a real provider is configured.
type Mock struct {
	mu     sync.Mutex
	script map[string][]string // label -> lines
	next   map[string]int      // label -> index (per call+label)
}

// NewMock returns a mock with an optional script.
func NewMock(script map[string][]string) *Mock {
	return &Mock{script: script, next: map[string]int{}}
}

// SetScript replaces the script for a call (key "callID/label" or "label").
func (m *Mock) SetScript(key string, lines []string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.script == nil {
		m.script = map[string][]string{}
	}
	m.script[key] = lines
	delete(m.next, key)
}

func (m *Mock) Name() string       { return "mock" }
func (m *Mock) Locality() Locality { return Local }

func (m *Mock) line(cfg Config) (string, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, key := range []string{cfg.CallID + "/" + cfg.Label, cfg.Label} {
		lines, ok := m.script[key]
		if !ok {
			continue
		}
		i := m.next[key]
		if i >= len(lines) {
			return "", false
		}
		m.next[key] = i + 1
		return lines[i], true
	}
	return "", false
}

func (m *Mock) peek(cfg Config) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, key := range []string{cfg.CallID + "/" + cfg.Label, cfg.Label} {
		if lines, ok := m.script[key]; ok && m.next[key] < len(lines) {
			return lines[m.next[key]]
		}
	}
	return ""
}

func (m *Mock) Open(ctx context.Context, cfg Config) (Stream, error) {
	tr := func(_ context.Context, audio []int16, rate int, langs []string, partial bool) (string, string, float64, error) {
		dur := float64(len(audio)) / float64(rate)
		if partial {
			// Reveal the scripted line a word per 250 ms.
			words := strings.Fields(m.peek(cfg))
			n := int(dur * 4)
			if n > len(words) {
				n = len(words)
			}
			return strings.Join(words[:n], " "), "", 0.5, nil
		}
		if l, ok := m.line(cfg); ok {
			return l, "", 0.95, nil
		}
		return fmt.Sprintf("(speech, %.1f s)", dur), "", 0.1, nil
	}
	return newChunkStream(ctx, "mock", cfg, tr, true), nil
}
