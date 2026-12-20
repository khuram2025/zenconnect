package speech

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
	"sync"
)

// Mock is an offline recognizer. It finds utterances with the energy
// detector and, for each one, returns the next line of a script for the
// stream's label (customer, agent, ...). Without a script it returns a
// placeholder such as "(speech, 1.4 s)", which is what dev calls on the
// real phone system show until a real provider is configured.
//
// ScriptFile (SPEECH_MOCK_SCRIPT, for dev appliances and end-to-end tests) is a
// JSON object {label: [lines]} read again for every stream, so a test can
// script what the "caller" says to an AI voice agent without a speech key.
// Every call starts at the first line. A missing file means no script.
type Mock struct {
	mu         sync.Mutex
	script     map[string][]string // label or "callID/label" -> lines
	next       map[string]int      // "callID|key" -> index of the next line
	ScriptFile string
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
	for k := range m.next {
		if strings.HasSuffix(k, "|"+key) {
			delete(m.next, k)
		}
	}
}

// loadScriptFile replaces the label scripts with the ones in ScriptFile, if set and readable.
func (m *Mock) loadScriptFile() error {
	if m.ScriptFile == "" {
		return nil
	}
	b, err := os.ReadFile(m.ScriptFile)
	if errors.Is(err, fs.ErrNotExist) {
		return nil // no script for now: placeholders
	}
	if err != nil {
		return err
	}
	var sc map[string][]string
	if err := json.Unmarshal(b, &sc); err != nil {
		return fmt.Errorf("%s: %w", m.ScriptFile, err)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.script == nil {
		m.script = map[string][]string{}
	}
	for k, v := range sc {
		m.script[k] = v
	}
	return nil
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
		i := m.next[cfg.CallID+"|"+key]
		if i >= len(lines) {
			return "", false
		}
		m.next[cfg.CallID+"|"+key] = i + 1
		return lines[i], true
	}
	return "", false
}

func (m *Mock) peek(cfg Config) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, key := range []string{cfg.CallID + "/" + cfg.Label, cfg.Label} {
		if lines, ok := m.script[key]; ok && m.next[cfg.CallID+"|"+key] < len(lines) {
			return lines[m.next[cfg.CallID+"|"+key]]
		}
	}
	return ""
}

func (m *Mock) Open(ctx context.Context, cfg Config) (Stream, error) {
	if err := m.loadScriptFile(); err != nil {
		return nil, err
	}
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
