package probe

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLoad(t *testing.T) {
	dir := t.TempDir()
	write := func(name, s string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(s), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("stat", "cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 1 2\n")
	write("meminfo", "MemTotal:       16000000 kB\nMemFree:          100000 kB\nMemAvailable:    4000000 kB\n")
	// rtpengine with two interfaces, answering like the real one: several kilobytes
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	go func() {
		b := make([]byte, 200)
		n, from, err := pc.ReadFrom(b)
		if err != nil {
			return
		}
		cookie, _, _ := strings.Cut(string(b[:n]), " ")
		pc.WriteTo([]byte(cookie+" d17:currentstatisticsd11:sessionsowni7e13:sessionstotali7ee10:interfacesl"+
			"d4:name3:pub5:portsd4:usedi28e6:totalsi100eee"+"d4:name4:priv5:portsd4:usedi2e6:totalsi100eeee6:result6000:"+strings.Repeat("x", 6000)+"e"), from)
	}()
	m := &loadMeter{proc: dir, ng: pc.LocalAddr().String()}
	now := time.Now()
	if l, err := m.read(context.Background(), now); l != nil || err != nil {
		t.Fatalf("the first reading has nothing to compare with: %+v %v", l, err)
	}
	write("stat", "cpu  160 0 120 710 110 0 0 0 0 0\n") // 80 busy of 100
	l, err := m.read(context.Background(), now)
	if err != nil {
		t.Fatal(err)
	}
	if l.CPUPct != 80 || l.MemPct() != 75 || l.Legs != 7 || l.PortsUsed != 28 || l.PortsPct() != 28 {
		t.Errorf("%+v", l)
	}
}

func TestBdecodeRefusesNonsense(t *testing.T) {
	for _, s := range []string{"", "i5", "ie", "5:abc", "-1:a", "d3:abc", "di1ei2ee", "l", strings.Repeat("l", 1000), "99999999999999999999:x"} {
		if v, _, err := bdecode(s, 0); err == nil {
			t.Errorf("%.20q gave %v", s, v)
		}
	}
}

func TestReadPair(t *testing.T) {
	dir := t.TempDir()
	if p, err := ReadPair(dir); p != nil || err != nil {
		t.Errorf("no standby server: %v %v", p, err)
	}
	f := filepath.Join(dir, "ha.json")
	os.WriteFile(f, []byte(`{"format":"zenconnect-ha-status/v1","at":"2026-12-22T06:00:00Z","node":"a","role":"active","peer":{"name":"b","reachable":true,"role":"standby","ready":true},"witness":{"name":"w","reachable":true},"last_takeover":{"at":"2026-12-22T05:00:00Z","from":"b","to":"a","reason":"failure","epoch":4,"seconds":16.2}}`), 0o600)
	if p, err := ReadPair(dir); err != nil || !p.Peer.Ready || p.Last.Seconds != 16.2 {
		t.Errorf("%+v %v", p, err)
	}
	os.WriteFile(f, []byte(`{"format":"other"}`), 0o600)
	if _, err := ReadPair(dir); err == nil {
		t.Error("took a file that is not a status")
	}
}
