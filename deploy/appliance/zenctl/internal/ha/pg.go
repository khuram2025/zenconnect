package ha

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"time"
)

// Query runs one query over PostgreSQL's Unix socket and returns the first row. The agent asks
// for the database's position every second; starting psql in the container each time would cost
// more than everything else it does.
func Query(ctx context.Context, socket, user, sql string) ([]string, error) {
	d := net.Dialer{Timeout: 2 * time.Second}
	c, err := d.DialContext(ctx, "unix", socket)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(5 * time.Second))

	start := binary.BigEndian.AppendUint32(nil, 3<<16)
	start = append(start, "user\x00"+user+"\x00database\x00postgres\x00application_name\x00zenctl ha\x00\x00"...)
	if _, err := c.Write(append(binary.BigEndian.AppendUint32(nil, uint32(len(start)+4)), start...)); err != nil {
		return nil, err
	}
	r := bufio.NewReader(c)
	var row []string
	var failed error
	sent := false
	for {
		kind, err := r.ReadByte()
		if err != nil {
			return nil, err
		}
		var size [4]byte
		if _, err := io.ReadFull(r, size[:]); err != nil {
			return nil, err
		}
		n := binary.BigEndian.Uint32(size[:])
		if n < 4 || n > 1<<20 {
			return nil, errors.New("unexpected answer from PostgreSQL")
		}
		body := make([]byte, n-4)
		if _, err := io.ReadFull(r, body); err != nil {
			return nil, err
		}
		switch kind {
		case 'R':
			if len(body) < 4 || binary.BigEndian.Uint32(body) != 0 {
				return nil, errors.New("PostgreSQL asks for a password on its local socket")
			}
		case 'E':
			failed = errors.New("PostgreSQL: " + pgMessage(body))
			if !sent {
				return nil, failed // refused before the query, for example while starting
			}
		case 'D':
			if row == nil {
				if row, err = pgRow(body); err != nil {
					return nil, err
				}
			}
		case 'Z':
			if sent {
				if failed == nil && row == nil {
					failed = errors.New("PostgreSQL returned no row")
				}
				return row, failed
			}
			q := append([]byte(sql), 0)
			msg := binary.BigEndian.AppendUint32([]byte{'Q'}, uint32(len(q)+4))
			if _, err := c.Write(append(msg, q...)); err != nil {
				return nil, err
			}
			sent = true
		}
	}
}

func pgMessage(b []byte) string {
	for _, f := range strings.Split(string(b), "\x00") {
		if strings.HasPrefix(f, "M") {
			return f[1:]
		}
	}
	return "error"
}

func pgRow(b []byte) ([]string, error) {
	bad := errors.New("unexpected row from PostgreSQL")
	if len(b) < 2 {
		return nil, bad
	}
	n := int(binary.BigEndian.Uint16(b))
	b = b[2:]
	out := make([]string, n)
	for i := range out {
		if len(b) < 4 {
			return nil, bad
		}
		size := int32(binary.BigEndian.Uint32(b))
		b = b[4:]
		if size < 0 {
			continue // NULL
		}
		if int(size) > len(b) {
			return nil, bad
		}
		out[i], b = string(b[:size]), b[size:]
	}
	return out, nil
}

// ParseLSN reads "16/B374D848".
func ParseLSN(s string) (uint64, error) {
	var hi, lo uint32
	if _, err := fmt.Sscanf(s, "%X/%X", &hi, &lo); err != nil {
		return 0, fmt.Errorf("log position %q: %w", s, err)
	}
	return uint64(hi)<<32 | uint64(lo), nil
}
