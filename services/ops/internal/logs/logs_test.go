package logs

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var now = time.Date(2026, 12, 16, 9, 30, 0, 0, time.UTC)

func TestParse(t *testing.T) {
	cases := []struct {
		line, svc, level, msg string
	}{
		{`<27>1 2026-12-16T09:29:58.123Z zcc zenconnect-acd-1 812 - - {"level":"info","msg":"queue stats"}`, "acd", "info", `{"level":"info","msg":"queue stats"}`},
		{`<27>1 2026-12-16T09:29:58Z zcc zenconnect-web-admin-1 9 - - connection refused`, "web-admin", "error", "connection refused"},
		{`<30>1 2026-12-16T09:29:58Z zcc acd - - [meta x="1"] warning: slow query`, "acd", "warn", "warning: slow query"},
		{`<30>Dec 16 09:29:58 zcc zenconnect-reporting-1[77]: refresh done`, "reporting", "info", "refresh done"},
		{`<11>Dec 16 09:29:58 ivr-studio: boom`, "ivr-studio", "error", "boom"},
		{`plain text without header`, "unknown", "info", "plain text without header"},
	}
	for _, c := range cases {
		e := Parse(c.line, now)
		if e.Service != c.svc || e.Level != c.level || e.Message != c.msg {
			t.Errorf("%s\n got %+v", c.line, e)
		}
	}
	if e := Parse(cases[0].line, now); !e.At.Equal(time.Date(2026, 12, 16, 9, 29, 58, 123e6, time.UTC)) {
		t.Errorf("time: %v", e.At)
	}
}

func TestStoreSearchRedactAndPrune(t *testing.T) {
	dir := t.TempDir()
	clock := now
	s := &Store{Dir: dir, RetentionDays: 7, Now: func() time.Time { return clock }}
	s.Add(Entry{At: now.Add(-48 * time.Hour), Service: "acd", Level: "error", Message: "old failure"})
	s.Add(Entry{At: now.Add(-time.Minute), Service: "acd", Level: "info", Message: "agent signed in"})
	s.Add(Entry{At: now, Service: "channels", Level: "warn", Message: "smtp password=TopSecret1 rejected\n"})
	s.Add(Entry{At: now, Service: "acd", Level: "error", Message: strings.Repeat("x", 9000)})

	if got := s.Search(Query{Text: "TopSecret1"}); len(got) != 0 {
		t.Fatalf("secret stored: %+v", got)
	}
	got := s.Search(Query{Service: "channels"})
	if len(got) != 1 || got[0].Message != "smtp password=[redacted] rejected" {
		t.Fatalf("channels: %+v", got)
	}
	got = s.Search(Query{Level: "warn"})
	if len(got) != 3 || got[0].Service != "acd" || !strings.HasSuffix(got[0].Message, "[cut]") || got[2].Message != "old failure" {
		t.Fatalf("warn+: %+v", got)
	}
	if got = s.Search(Query{Since: now.Add(-time.Hour), Level: "info"}); len(got) != 3 {
		t.Fatalf("since: %d", len(got))
	}
	if got = s.Search(Query{Text: "SIGNED", Limit: 1}); len(got) != 1 {
		t.Fatalf("text: %+v", got)
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*.ndjson"))
	if len(files) != 2 {
		t.Fatalf("day files: %v", files)
	}
	clock = now.Add(6 * 24 * time.Hour)
	if n := s.Prune(); n != 1 {
		t.Fatalf("pruned %d", n)
	}
	if _, err := os.Stat(filepath.Join(dir, "2026-12-14.ndjson")); !os.IsNotExist(err) {
		t.Fatal("old day kept")
	}
	if st := s.Stats(); st["days"] != 1 {
		t.Fatalf("stats: %v", st)
	}
	if sv := s.Services(); strings.Join(sv, ",") != "acd,channels" {
		t.Fatalf("services: %v", sv)
	}
}

func TestListenUDP(t *testing.T) {
	s := &Store{}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	l, _ := net.ListenPacket("udp", "127.0.0.1:0")
	addr := l.LocalAddr().String()
	l.Close()
	go s.ListenUDP(ctx, addr)
	var c net.Conn
	var err error
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if c, err = net.Dial("udp", addr); err == nil {
			c.Write([]byte(`<27>1 2026-12-16T09:29:58Z h zenconnect-dialer-1 1 - - error: token=abcdef123 refused`))
			c.Close()
		}
		if got := s.Search(Query{Service: "dialer"}); len(got) > 0 {
			if got[0].Message != "error: token=[redacted] refused" || got[0].Level != "error" {
				t.Fatalf("got %+v", got[0])
			}
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("no datagram stored")
}
