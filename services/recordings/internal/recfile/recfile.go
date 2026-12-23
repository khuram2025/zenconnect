// Package recfile reads and writes encrypted recording files (docs/adr/0167-encryption-at-rest.md).
//
// The same format is read by conv-intel (services/conv-intel/internal/recfile, a copy of this file) and by
// web-admin (server/src/lib/rec-crypt.ts). All three test against testdata/vector.json; change them together.
//
//	0   8   magic "ZCENC\x00\x01\n"
//	8   32  key id, zero padded
//	40  12  nonce of the wrapped data key
//	52  48  data key (32) + tag, AES-256-GCM under the key named above
//	100 4   part size in bytes (big endian)
//	104 8   size of the plain file (big endian)
//	112     parts: AES-256-GCM under the data key, each <part size> bytes + 16 byte tag, nonce = part number
//
// The wrapped data key is bound to the rest of the header and to the file's path on the recordings volume, so a
// file cannot be cut short, or put in place of another company's or call's recording, without being noticed.
// Parts are read on their own, so playback can jump without decrypting from the start.
package recfile

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
)

const (
	headerSize = 112
	partSize   = 64 << 10
	tagSize    = 16
	maxPart    = 4 << 20
)

var magic = []byte("ZCENC\x00\x01\n")

// ErrNoKey means the file was encrypted with a key this service does not have.
var ErrNoKey = errors.New("recording is encrypted with a key this service does not have")

// ErrDamaged means the file does not match its own seal: changed, cut short or moved.
var ErrDamaged = errors.New("encrypted recording is damaged")

var keyIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)

// Keys is the key ring. The first key encrypts, every key decrypts.
type Keys struct {
	current string
	aeads   map[string]cipher.AEAD
}

// ParseKeys reads "id:base64,id:base64" (32 byte keys). Empty gives a ring that can only read plain files.
func ParseKeys(spec string) (*Keys, error) {
	k := &Keys{aeads: map[string]cipher.AEAD{}}
	for _, part := range strings.Split(spec, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		id, enc, ok := strings.Cut(part, ":")
		if !ok || !keyIDRe.MatchString(id) {
			return nil, errors.New("RECORDING_KEYS: each entry must be <id>:<base64 key>")
		}
		raw, err := base64.StdEncoding.DecodeString(enc)
		if err != nil || len(raw) != 32 {
			return nil, fmt.Errorf("RECORDING_KEYS: key %q is not 32 bytes in base64", id)
		}
		if _, dup := k.aeads[id]; dup {
			return nil, fmt.Errorf("RECORDING_KEYS: key id %q is used twice", id)
		}
		a, err := newGCM(raw)
		if err != nil {
			return nil, err
		}
		k.aeads[id] = a
		if k.current == "" {
			k.current = id
		}
	}
	return k, nil
}

// Current is the id of the key that encrypts new files, "" without keys.
func (k *Keys) Current() string {
	if k == nil {
		return ""
	}
	return k.current
}

func newGCM(key []byte) (cipher.AEAD, error) {
	b, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(b)
}

// aad binds the data key to the header fields around it and to the file's path.
func aad(header []byte, rel string) []byte {
	out := make([]byte, 0, 52+len(rel))
	out = append(out, header[:40]...)
	out = append(out, header[100:headerSize]...)
	return append(out, rel...)
}

func partNonce(i int64) []byte {
	n := make([]byte, 12)
	binary.BigEndian.PutUint64(n[4:], uint64(i))
	return n
}

// Encrypt writes size bytes of r to w as an encrypted file. rel is the file's path on the recordings volume.
func (k *Keys) Encrypt(w io.Writer, r io.Reader, size int64, rel string) error {
	if k.Current() == "" {
		return ErrNoKey
	}
	dek := make([]byte, 32)
	h := make([]byte, headerSize)
	if _, err := rand.Read(dek); err != nil {
		return err
	}
	if _, err := rand.Read(h[40:52]); err != nil {
		return err
	}
	return k.encrypt(w, r, size, rel, h, dek)
}

func (k *Keys) encrypt(w io.Writer, r io.Reader, size int64, rel string, h, dek []byte) error {
	copy(h, magic)
	copy(h[8:40], k.current)
	binary.BigEndian.PutUint32(h[100:], partSize)
	binary.BigEndian.PutUint64(h[104:], uint64(size))
	copy(h[52:100], k.aeads[k.current].Seal(nil, h[40:52], dek, aad(h, rel)))
	if _, err := w.Write(h); err != nil {
		return err
	}
	a, err := newGCM(dek)
	if err != nil {
		return err
	}
	buf := make([]byte, partSize, partSize+tagSize)
	for i, left := int64(0), size; left > 0; i++ {
		n := min(left, partSize)
		if _, err := io.ReadFull(r, buf[:n]); err != nil {
			return fmt.Errorf("read plain file: %w", err)
		}
		if _, err := w.Write(a.Seal(buf[:0], partNonce(i), buf[:n], nil)); err != nil {
			return err
		}
		left -= n
	}
	return nil
}

// File is an open recording, encrypted or plain, read as the plain file.
type File struct {
	f     *os.File
	size  int64
	pos   int64
	keyID string
	aead  cipher.AEAD
	part  int64
	have  int64 // number of the part in buf, -1 = none
	buf   []byte
	raw   []byte
}

// Open opens a recording. rel is its path on the recordings volume.
func (k *Keys) Open(path, rel string) (*File, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	out, err := k.open(f, rel)
	if err != nil {
		f.Close()
		return nil, err
	}
	return out, nil
}

func (k *Keys) open(f *os.File, rel string) (*File, error) {
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() {
		return nil, errors.New("not a regular file")
	}
	h := make([]byte, headerSize)
	n, err := f.ReadAt(h, 0)
	if err != nil && err != io.EOF {
		return nil, err
	}
	if n < len(magic) || !bytes.Equal(h[:len(magic)], magic) {
		return &File{f: f, size: st.Size(), have: -1}, nil
	}
	if n < headerSize {
		return nil, ErrDamaged
	}
	id := string(bytes.TrimRight(h[8:40], "\x00"))
	var wrap cipher.AEAD
	if k != nil {
		wrap = k.aeads[id]
	}
	if wrap == nil {
		return nil, fmt.Errorf("%w (%q)", ErrNoKey, id)
	}
	dek, err := wrap.Open(nil, h[40:52], h[52:100], aad(h, rel))
	if err != nil {
		return nil, ErrDamaged
	}
	part, size := int64(binary.BigEndian.Uint32(h[100:])), int64(binary.BigEndian.Uint64(h[104:]))
	if part < 1 || part > maxPart || size < 0 || st.Size() != headerSize+size+(size+part-1)/part*tagSize {
		return nil, ErrDamaged
	}
	a, err := newGCM(dek)
	if err != nil {
		return nil, err
	}
	return &File{f: f, size: size, keyID: id, aead: a, part: part, have: -1}, nil
}

// Size is the size of the plain file.
func (f *File) Size() int64 { return f.size }

// KeyID names the key of an encrypted file, "" for a plain one.
func (f *File) KeyID() string { return f.keyID }

// Close closes the file.
func (f *File) Close() error { return f.f.Close() }

// Seek implements io.Seeker over the plain file.
func (f *File) Seek(off int64, whence int) (int64, error) {
	switch whence {
	case io.SeekCurrent:
		off += f.pos
	case io.SeekEnd:
		off += f.size
	}
	if off < 0 {
		return 0, errors.New("seek before the start")
	}
	f.pos = off
	return off, nil
}

// Read implements io.Reader over the plain file.
func (f *File) Read(p []byte) (int, error) {
	if f.pos >= f.size {
		return 0, io.EOF
	}
	if len(p) == 0 {
		return 0, nil
	}
	if f.aead == nil {
		n, err := f.f.ReadAt(p[:min(int64(len(p)), f.size-f.pos)], f.pos)
		f.pos += int64(n)
		if n > 0 {
			err = nil
		}
		return n, err
	}
	i := f.pos / f.part
	if err := f.load(i); err != nil {
		return 0, err
	}
	n := copy(p, f.buf[f.pos-i*f.part:])
	f.pos += int64(n)
	return n, nil
}

func (f *File) load(i int64) error {
	if f.have == i {
		return nil
	}
	if f.raw == nil {
		f.raw = make([]byte, f.part+tagSize)
	}
	f.have = -1
	raw := f.raw[:min(f.part, f.size-i*f.part)+tagSize]
	if _, err := f.f.ReadAt(raw, headerSize+i*(f.part+tagSize)); err != nil && err != io.EOF {
		return err
	}
	out, err := f.aead.Open(f.buf[:0], partNonce(i), raw, nil)
	if err != nil {
		return ErrDamaged
	}
	f.buf, f.have = out, i
	return nil
}
