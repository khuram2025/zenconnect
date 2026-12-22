package probe

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"
)

// Load is how busy the server is (measured by the host-network helper).
type Load struct {
	At       time.Time `json:"at"`
	CPUPct   float64   `json:"cpu_pct"` // of all cores, since the report before
	MemTotal uint64    `json:"mem_total_bytes"`
	MemFree  uint64    `json:"mem_available_bytes"`
	// Legs: phones and outside lines with audio through the relay. A call between two phones is two.
	Legs       int `json:"call_legs"`
	PortsUsed  int `json:"ports_used"`  // audio ports of the relay's outside address
	PortsTotal int `json:"ports_total"` // 0 = not known
}

// MemPct is the memory in use, in percent.
func (l Load) MemPct() float64 {
	if l.MemTotal == 0 {
		return 0
	}
	return 100 - float64(l.MemFree)*100/float64(l.MemTotal)
}

// PortsPct is the share of audio ports in use, in percent.
func (l Load) PortsPct() float64 {
	if l.PortsTotal == 0 {
		return 0
	}
	return float64(l.PortsUsed) * 100 / float64(l.PortsTotal)
}

// loadMeter reads Load. The processor's share needs two readings: the first Read reports none.
type loadMeter struct {
	proc        string // /proc
	ng          string // rtpengine's control address
	busy, total uint64
}

func (m *loadMeter) read(ctx context.Context, now time.Time) (*Load, error) {
	busy, total, err := cpuTimes(m.proc + "/stat")
	if err != nil {
		return nil, err
	}
	first := m.total == 0
	db, dt := busy-m.busy, total-m.total
	m.busy, m.total = busy, total
	if first || dt == 0 {
		return nil, nil
	}
	l := &Load{At: now.UTC(), CPUPct: float64(db) * 100 / float64(dt)}
	if l.MemTotal, l.MemFree, err = memory(m.proc + "/meminfo"); err != nil {
		return nil, err
	}
	// Without the relay's figures the rest still counts; that the relay is down is a check of its own.
	_ = l.relay(ctx, m.ng)
	return l, nil
}

// cpuTimes adds up the first line of /proc/stat.
func cpuTimes(file string) (busy, total uint64, err error) {
	f, err := os.Open(file)
	if err != nil {
		return 0, 0, err
	}
	defer f.Close()
	line, err := bufio.NewReader(f).ReadString('\n')
	if err != nil {
		return 0, 0, err
	}
	fs := strings.Fields(line)
	if len(fs) < 9 || fs[0] != "cpu" {
		return 0, 0, errors.New("unexpected " + file)
	}
	for i, s := range fs[1:9] { // user nice system idle iowait irq softirq steal
		n, err := strconv.ParseUint(s, 10, 64)
		if err != nil {
			return 0, 0, err
		}
		total += n
		if i != 3 && i != 4 {
			busy += n
		}
	}
	return busy, total, nil
}

func memory(file string) (total, available uint64, err error) {
	f, err := os.Open(file)
	if err != nil {
		return 0, 0, err
	}
	defer f.Close()
	for sc := bufio.NewScanner(f); sc.Scan(); {
		k, v, _ := strings.Cut(sc.Text(), ":")
		n, _ := strconv.ParseUint(strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(v), "kB")), 10, 64)
		switch k {
		case "MemTotal":
			total = n << 10
		case "MemAvailable":
			available = n << 10
		}
	}
	if total == 0 {
		return 0, 0, errors.New("no MemTotal in " + file)
	}
	return total, available, nil
}

// relay asks rtpengine for its figures.
func (l *Load) relay(ctx context.Context, addr string) error {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	cookie := hex.EncodeToString(b)
	ans, err := udpAsk(ctx, addr, []byte(cookie+" d7:command10:statisticse"))
	if err != nil {
		return err
	}
	body, ok := strings.CutPrefix(string(ans), cookie+" ")
	if !ok {
		return errors.New("unexpected answer to statistics")
	}
	v, _, err := bdecode(body, 0)
	if err != nil {
		return err
	}
	st := dict(dict(v)["statistics"])
	if st == nil {
		st = dict(v)
	}
	legs, ok := dict(st["currentstatistics"])["sessionstotal"].(int64)
	if !ok {
		return errors.New("no sessions in the answer")
	}
	l.Legs = int(legs)
	ifs, _ := st["interfaces"].([]any)
	for _, i := range ifs {
		p := dict(dict(i)["ports"])
		used, _ := p["used"].(int64)
		total, _ := p["totals"].(int64)
		// Each interface has its own ports; the one nearest its end counts.
		if total > 0 && (l.PortsTotal == 0 || float64(used)/float64(total) > float64(l.PortsUsed)/float64(l.PortsTotal)) {
			l.PortsUsed, l.PortsTotal = int(used), int(total)
		}
	}
	return nil
}

func dict(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

// bdecode reads one bencoded value (rtpengine's control protocol) and returns what follows it.
func bdecode(s string, depth int) (any, string, error) {
	if s == "" || depth > 20 {
		return nil, "", io.ErrUnexpectedEOF
	}
	switch {
	case s[0] == 'i':
		num, rest, ok := strings.Cut(s[1:], "e")
		n, err := strconv.ParseInt(num, 10, 64)
		if !ok || err != nil {
			return nil, "", fmt.Errorf("bad number %.20q", s)
		}
		return n, rest, nil
	case s[0] == 'l' || s[0] == 'd':
		var list []any
		isDict := s[0] == 'd'
		s = s[1:]
		for s != "" && s[0] != 'e' {
			v, rest, err := bdecode(s, depth+1)
			if err != nil {
				return nil, "", err
			}
			list, s = append(list, v), rest
		}
		if s == "" {
			return nil, "", io.ErrUnexpectedEOF
		}
		if !isDict {
			return list, s[1:], nil
		}
		m := map[string]any{}
		for i := 0; i+1 < len(list); i += 2 {
			k, ok := list[i].(string)
			if !ok {
				return nil, "", errors.New("key is not text")
			}
			m[k] = list[i+1]
		}
		return m, s[1:], nil
	default:
		num, rest, ok := strings.Cut(s, ":")
		n, err := strconv.Atoi(num)
		if !ok || err != nil || n < 0 || n > len(rest) {
			return nil, "", fmt.Errorf("bad text %.20q", s)
		}
		return rest[:n], rest[n:], nil
	}
}
