package probe

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

// udpServer answers every datagram with answer(datagram) (nil: silence).
func udpServer(t *testing.T, answer func([]byte) []byte) string {
	t.Helper()
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pc.Close() })
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			if a := answer(buf[:n]); a != nil {
				_, _ = pc.WriteTo(a, from)
			}
		}
	}()
	return pc.LocalAddr().String()
}

func rtpengine(msg []byte) []byte {
	cookie, cmd, _ := strings.Cut(string(msg), " ")
	if cmd != "d7:command4:pinge" {
		return []byte(cookie + " d12:error-reason13:Unknown command6:result5:errore")
	}
	return []byte(cookie + " d6:result4:ponge")
}

func stunServer(msg []byte) []byte {
	a := append([]byte{}, msg[:20]...)
	a[0], a[1] = 0x01, 0x01
	return a
}

func TestHostChecks(t *testing.T) {
	ready := false
	ctl := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/readyz" && !ready {
			w.WriteHeader(503)
			fmt.Fprint(w, `{"status":"unavailable"}`)
			return
		}
		fmt.Fprint(w, `{"status":"ok"}`)
	}))
	defer ctl.Close()
	targets := []Target{
		{Name: "rtpengine", Check: "ng", URL: udpServer(t, rtpengine)},
		{Name: "rtpengine-odd", Check: "ng", URL: udpServer(t, func([]byte) []byte { return []byte("x d6:result4:ponge") })},
		{Name: "turn", Check: "stun", URL: udpServer(t, stunServer)},
		{Name: "turn-odd", Check: "stun", URL: udpServer(t, func(b []byte) []byte { return b })},
		{Name: "pbx-control", Check: "http", URL: ctl.URL + "/healthz", Ready: ctl.URL + "/readyz"},
	}
	r := (&Collector{}).HostChecksOnce(context.Background(), targets)
	want := []string{Up, Down, Up, Down, Degraded}
	for i, x := range r.Checks {
		if x.State != want[i] {
			t.Errorf("%s: %s (%s), want %s", x.Name, x.State, x.Detail, want[i])
		}
	}
	ready = true
	if st := (&Collector{}).check(context.Background(), targets[4], NATS{}); st.State != Up {
		t.Errorf("ready: %+v", st)
	}
}

// The ops service shows what the helper last reported, and says so when it stops reporting.
func TestHostReport(t *testing.T) {
	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	c := &Collector{Host: &HostChecks{}, Now: func() time.Time { return now }}
	fs, ctl := Target{Name: "freeswitch", Check: "host"}, Target{Name: "pbx-control", Check: "bus"}
	bus := NATS{Up: true, Clients: []string{"pbx-control"}}
	ctx := context.Background()
	if st := c.check(ctx, fs, bus); st.State != Unknown {
		t.Fatalf("before the first report: %+v", st)
	}
	send := func(at time.Time, fsState, ctlState string) {
		b, _ := json.Marshal(HostReport{At: at, Checks: []ServiceStatus{
			{Name: "freeswitch", State: fsState, Detail: "no answer (timeout)"},
			{Name: "pbx-control", State: ctlState, Detail: "readiness answered 503"}}})
		c.Host.Apply(b)
	}
	send(now, Down, Up)
	if st := c.check(ctx, fs, bus); st.State != Down || st.Detail != "no answer (timeout)" {
		t.Fatalf("down: %+v", st)
	}
	if st := c.check(ctx, ctl, bus); st.State != Up {
		t.Fatalf("on the bus and ready: %+v", st)
	}
	now = now.Add(10 * time.Second)
	send(now, Up, Degraded)
	send(now.Add(-5*time.Second), Down, Down) // a late report does not replace a newer one
	c.Host.Apply([]byte("not json"))
	if st := c.check(ctx, fs, bus); st.State != Up {
		t.Fatalf("up: %+v", st)
	}
	if st := c.check(ctx, ctl, bus); st.State != Degraded || st.Detail != "readiness answered 503" {
		t.Fatalf("on the bus but not ready: %+v", st)
	}
	now = now.Add(HostReportMaxAge + time.Second)
	if st := c.check(ctx, fs, bus); st.State != Unknown {
		t.Fatalf("stale report: %+v", st)
	}
	if st := c.check(ctx, ctl, bus); st.State != Up {
		t.Fatalf("the bus still shows it: %+v", st)
	}
	s := c.Collect(ctx)
	if !strings.Contains(strings.Join(s.CollectErrors, "\n"), "host checks") {
		t.Fatalf("a silent helper is a monitoring problem: %v", s.CollectErrors)
	}
	if !s.CompaniesUnread {
		t.Error("without a database nothing was read about companies")
	}
}

// fakeValkey speaks enough RESP for AUTH, PING and INFO.
func fakeValkey(t *testing.T, password, info string) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	serve := func(c net.Conn) {
		defer c.Close()
		r := bufio.NewReader(c)
		num := func() (int, error) {
			line, err := r.ReadString('\n')
			if err != nil || len(line) < 2 {
				return 0, io.ErrUnexpectedEOF
			}
			return strconv.Atoi(strings.TrimSpace(line[1:]))
		}
		for {
			n, err := num()
			if err != nil {
				return
			}
			args := make([]string, n)
			for i := range args {
				size, err := num()
				if err != nil {
					return
				}
				b := make([]byte, size+2)
				if _, err := io.ReadFull(r, b); err != nil {
					return
				}
				args[i] = string(b[:size])
			}
			switch {
			case args[0] == "AUTH" && args[1] == password:
				fmt.Fprint(c, "+OK\r\n")
			case args[0] == "AUTH":
				fmt.Fprint(c, "-WRONGPASS invalid\r\n")
			case args[0] == "PING":
				fmt.Fprint(c, "+PONG\r\n")
			case args[0] == "INFO":
				fmt.Fprintf(c, "$%d\r\n%s\r\n", len(info), info)
			}
		}
	}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go serve(c)
		}
	}()
	return l.Addr().String()
}

func TestValkeyFigures(t *testing.T) {
	addr := fakeValkey(t, "test-only", "# Memory\r\nused_memory:104857600\r\nused_memory_human:100.00M\r\nmaxmemory:134217728\r\nmaxmemory_policy:noeviction\r\n\r\n# Stats\r\nevicted_keys:3\r\n")
	ctx := context.Background()
	if err := respPing(ctx, addr, "test-only"); err != nil {
		t.Fatal(err)
	}
	if err := respPing(ctx, addr, "wrong"); err == nil {
		t.Fatal("a wrong password passed")
	}
	want := Valkey{UsedBytes: 104857600, MaxBytes: 134217728, Policy: "noeviction", Evicted: 3}
	if v := valkeyInfo(ctx, addr, "test-only"); v != want {
		t.Fatalf("%+v", v)
	}
	if v := valkeyInfo(ctx, addr, "wrong"); v != (Valkey{}) {
		t.Fatalf("refused: %+v", v)
	}
}
