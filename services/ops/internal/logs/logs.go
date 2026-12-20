// Package logs is the appliance's central log store (build plan P6-04).
//
// Docker sends every container's output to services/ops over syslog (UDP, compose override
// docker-compose.logging.yml; `docker logs` keeps working through Docker's local cache). ops removes
// secrets from each line (package redact), stores it in one file per day under its own volume, keeps
// OPS_LOG_RETENTION_DAYS days (7 by default) and serves searches to the System > Logs page and the
// support bundle. Lines are not sent anywhere else.
package logs

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/ops/internal/redact"
)

// Entry is one stored line.
type Entry struct {
	At      time.Time `json:"at"`
	Service string    `json:"service"`
	Level   string    `json:"level"` // error, warn, info, debug
	Message string    `json:"message"`
}

// Store keeps entries on disk and the newest in memory.
type Store struct {
	Dir           string
	RetentionDays int
	MaxLine       int // bytes kept of one message (default 8 KiB)
	Now           func() time.Time

	mu      sync.Mutex
	ring    []Entry
	ringCap int
	file    *os.File
	day     string
	dropped int64
}

func (s *Store) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

var levelRE = regexp.MustCompile(`(?i)"(?:level|severity|lvl)"\s*:\s*"?(error|err|fatal|panic|critical|crit|warn|warning|info|debug|trace)`)
var levelWordRE = regexp.MustCompile(`(?i)\b(error|fatal|panic|critical|warn(?:ing)?)\b`)

// Level guesses the level of a line: a JSON level field, otherwise a word in the text, otherwise the
// syslog severity.
func Level(msg string, syslogSev int) string {
	if m := levelRE.FindStringSubmatch(msg); m != nil {
		return norm(m[1])
	}
	if m := levelWordRE.FindStringSubmatch(msg); m != nil {
		return norm(m[1])
	}
	switch {
	case syslogSev >= 0 && syslogSev <= 3:
		return "error"
	case syslogSev == 4:
		return "warn"
	case syslogSev == 7:
		return "debug"
	}
	return "info"
}

func norm(l string) string {
	switch strings.ToLower(l) {
	case "error", "err", "fatal", "panic", "critical", "crit":
		return "error"
	case "warn", "warning":
		return "warn"
	case "debug", "trace":
		return "debug"
	}
	return "info"
}

// Add stores one line (secrets removed).
func (s *Store) Add(e Entry) {
	max := s.MaxLine
	if max <= 0 {
		max = 8 << 10
	}
	if len(e.Message) > max {
		e.Message = strings.ToValidUTF8(e.Message[:max], "") + " [cut]"
	}
	e.Message = redact.Secrets(strings.TrimRight(e.Message, "\r\n"))
	if e.Service == "" {
		e.Service = "unknown"
	}
	if e.At.IsZero() {
		e.At = s.now()
	}
	e.At = e.At.UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ringCap == 0 {
		s.ringCap = 5000
	}
	s.ring = append(s.ring, e)
	if len(s.ring) > s.ringCap {
		s.ring = append([]Entry(nil), s.ring[len(s.ring)-s.ringCap:]...)
	}
	if s.Dir == "" {
		return
	}
	day := e.At.Format("2006-01-02")
	if s.file == nil || s.day != day {
		if s.file != nil {
			s.file.Close()
		}
		f, err := os.OpenFile(filepath.Join(s.Dir, day+".ndjson"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o640)
		if err != nil {
			s.file, s.dropped = nil, s.dropped+1
			return
		}
		s.file, s.day = f, day
	}
	b, _ := json.Marshal(e)
	if _, err := s.file.Write(append(b, '\n')); err != nil {
		s.dropped++
	}
}

// Prune removes day files older than the retention.
func (s *Store) Prune() int {
	if s.Dir == "" {
		return 0
	}
	keep := s.RetentionDays
	if keep <= 0 {
		keep = 7
	}
	cut := s.now().UTC().AddDate(0, 0, -keep).Format("2006-01-02")
	files, _ := filepath.Glob(filepath.Join(s.Dir, "*.ndjson"))
	n := 0
	for _, f := range files {
		if strings.TrimSuffix(filepath.Base(f), ".ndjson") < cut {
			if os.Remove(f) == nil {
				n++
			}
		}
	}
	return n
}

// Query filters a search.
type Query struct {
	Service string
	Level   string // minimum: error, warn, info, debug
	Text    string
	Since   time.Time
	Until   time.Time
	Limit   int
}

func rank(l string) int {
	switch l {
	case "error":
		return 3
	case "warn":
		return 2
	case "info":
		return 1
	}
	return 0
}

func (q Query) match(e Entry) bool {
	if q.Service != "" && e.Service != q.Service {
		return false
	}
	if q.Level != "" && rank(e.Level) < rank(q.Level) {
		return false
	}
	if !q.Since.IsZero() && e.At.Before(q.Since) {
		return false
	}
	if !q.Until.IsZero() && e.At.After(q.Until) {
		return false
	}
	if q.Text != "" && !strings.Contains(strings.ToLower(e.Message), strings.ToLower(q.Text)) {
		return false
	}
	return true
}

// Search returns matching entries, newest first: the files on disk (or the in-memory buffer when the
// store has no directory).
func (s *Store) Search(q Query) []Entry {
	if q.Limit <= 0 || q.Limit > 1000 {
		q.Limit = 200
	}
	var out []Entry
	if s.Dir == "" {
		s.mu.Lock()
		for i := len(s.ring) - 1; i >= 0 && len(out) < q.Limit; i-- {
			if q.match(s.ring[i]) {
				out = append(out, s.ring[i])
			}
		}
		s.mu.Unlock()
		return out
	}
	s.mu.Lock()
	if s.file != nil {
		_ = s.file.Sync()
	}
	s.mu.Unlock()
	files, _ := filepath.Glob(filepath.Join(s.Dir, "*.ndjson"))
	sort.Sort(sort.Reverse(sort.StringSlice(files)))
	for _, f := range files {
		day := strings.TrimSuffix(filepath.Base(f), ".ndjson")
		if !q.Since.IsZero() && day < q.Since.UTC().Format("2006-01-02") {
			break
		}
		var dayHits []Entry
		fh, err := os.Open(f)
		if err != nil {
			continue
		}
		sc := bufio.NewScanner(fh)
		sc.Buffer(make([]byte, 64<<10), 1<<20)
		for sc.Scan() {
			var e Entry
			if json.Unmarshal(sc.Bytes(), &e) == nil && q.match(e) {
				dayHits = append(dayHits, e)
			}
		}
		fh.Close()
		for i := len(dayHits) - 1; i >= 0 && len(out) < q.Limit; i-- {
			out = append(out, dayHits[i])
		}
		if len(out) >= q.Limit {
			break
		}
	}
	return out
}

// Services lists the services seen in the in-memory buffer.
func (s *Store) Services() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	seen := map[string]bool{}
	for _, e := range s.ring {
		seen[e.Service] = true
	}
	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// Stats is what the status page shows about the store.
func (s *Store) Stats() map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	var size int64
	days := 0
	if s.Dir != "" {
		files, _ := filepath.Glob(filepath.Join(s.Dir, "*.ndjson"))
		days = len(files)
		for _, f := range files {
			if st, err := os.Stat(f); err == nil {
				size += st.Size()
			}
		}
	}
	return map[string]any{"buffered": len(s.ring), "days": days, "bytes": size, "dropped": s.dropped, "retention_days": max(s.RetentionDays, 7)}
}

// --- syslog receiver ---

// rfc5424: <PRI>1 TIMESTAMP HOST APP PROCID MSGID [SD] MSG ("-" for empty fields)
var rfc5424 = regexp.MustCompile(`^<(\d{1,3})>1 (\S+) (\S+) (\S+) (\S+) (\S+) (-|\[.*?\](?:\[.*?\])*) ?(.*)$`)

// rfc3164 / docker's default: <PRI>Mmm dd hh:mm:ss [host] tag[pid]: msg
var rfc3164 = regexp.MustCompile(`^<(\d{1,3})>([A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d) (?:(\S+) )?([^\s\[:]+)(?:\[\d+\])?: ?(.*)$`)

// Parse turns one syslog datagram into an entry.
func Parse(line string, now time.Time) Entry {
	line = strings.TrimRight(line, "\r\n\x00")
	if m := rfc5424.FindStringSubmatch(line); m != nil {
		pri, _ := strconv.Atoi(m[1])
		at, err := time.Parse(time.RFC3339Nano, m[2])
		if err != nil {
			at = now
		}
		msg := strings.TrimPrefix(m[8], "\ufeff")
		return Entry{At: at, Service: service(m[4]), Level: Level(msg, pri%8), Message: msg}
	}
	if m := rfc3164.FindStringSubmatch(line); m != nil {
		pri, _ := strconv.Atoi(m[1])
		return Entry{At: now, Service: service(m[4]), Level: Level(m[5], pri%8), Message: m[5]}
	}
	return Entry{At: now, Service: "unknown", Level: Level(line, -1), Message: line}
}

var composeName = regexp.MustCompile(`^(?:zenconnect[-_])?([a-z0-9][a-z0-9-]*?)(?:[-_]\d+)?$`)

// service maps a container tag ("zenconnect-acd-1", "acd") to the compose service name.
func service(tag string) string {
	tag = strings.TrimPrefix(tag, "/")
	if m := composeName.FindStringSubmatch(tag); m != nil {
		return m[1]
	}
	if len(tag) > 64 {
		tag = tag[:64]
	}
	return tag
}

// ListenUDP receives syslog datagrams until ctx ends.
func (s *Store) ListenUDP(ctx context.Context, addr string) error {
	pc, err := net.ListenPacket("udp", addr)
	if err != nil {
		return fmt.Errorf("syslog listen %s: %w", addr, err)
	}
	go func() {
		<-ctx.Done()
		pc.Close()
	}()
	buf := make([]byte, 64<<10)
	for {
		n, _, err := pc.ReadFrom(buf)
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			continue
		}
		s.Add(Parse(string(buf[:n]), s.now()))
	}
}

// Writer lets ops' own logger write into the store.
type Writer struct {
	S       *Store
	Service string
}

func (w Writer) Write(p []byte) (int, error) {
	for _, l := range strings.Split(strings.TrimRight(string(p), "\n"), "\n") {
		if l != "" {
			w.S.Add(Entry{Service: w.Service, Level: Level(l, -1), Message: l})
		}
	}
	return len(p), nil
}
