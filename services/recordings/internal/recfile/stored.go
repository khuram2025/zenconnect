package recfile

import (
	"bytes"
	"io"
	"os"
)

// StoredKey says how a file is stored without opening it: the id of the key it is encrypted with, "" for plain audio.
func StoredKey(path string) (string, error) {
	st, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if !st.Mode().IsRegular() {
		return "", ErrDamaged
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := make([]byte, 40)
	n, err := io.ReadFull(f, h)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return "", err
	}
	if !bytes.HasPrefix(h[:n], magic) {
		return "", nil
	}
	if n < len(h) {
		return "", ErrDamaged
	}
	id := string(bytes.TrimRight(h[8:], "\x00"))
	if !keyIDRe.MatchString(id) {
		return "", ErrDamaged
	}
	return id, nil
}
