package accuracy

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/speech"
)

// FLEURS (Google, CC BY 4.0): people reading news-like sentences, 16 kHz. Its Arabic is Standard Arabic read by
// Egyptians, not dialect.
const fleursBase = "https://storage.googleapis.com/xtreme_translations/FLEURS102/"

var fleursDialects = map[string]string{"ar_eg": "msa_egyptian_speakers", "en_us": "english"}

// FetchFLEURS downloads the test part of one language ("ar_eg" or "en_us") into dir with its clips.jsonl. from is a
// local copy of the archive, or empty for Google's own server; the archive is read as a stream, only the test part
// is kept.
func FetchFLEURS(ctx context.Context, lang, from, dir string) (int, error) {
	dialect := fleursDialects[lang]
	if dialect == "" {
		return 0, fmt.Errorf("unknown language %q: ar_eg or en_us", lang)
	}
	var src io.ReadCloser
	if from != "" {
		f, err := os.Open(from)
		if err != nil {
			return 0, err
		}
		src = f
	} else {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, fleursBase+lang+".tar.gz", nil)
		if err != nil {
			return 0, err
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return 0, err
		}
		if resp.StatusCode != http.StatusOK {
			resp.Body.Close()
			return 0, fmt.Errorf("%s: HTTP %d", req.URL, resp.StatusCode)
		}
		src = resp.Body
	}
	defer src.Close()
	gz, err := gzip.NewReader(src)
	if err != nil {
		return 0, err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return 0, err
	}
	var table string
	have := map[string]bool{}
	for tr := tar.NewReader(gz); ; {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return 0, err
		}
		base := path.Base(h.Name)
		switch {
		case h.Typeflag != tar.TypeReg:
		case base == "test.tsv":
			b, err := io.ReadAll(io.LimitReader(tr, 16<<20))
			if err != nil {
				return 0, err
			}
			table = string(b)
		case path.Base(path.Dir(h.Name)) == "test" && strings.HasSuffix(base, ".wav"):
			b, err := io.ReadAll(io.LimitReader(tr, 64<<20))
			if err != nil {
				return 0, err
			}
			if b, err = pcm16(b); err != nil {
				return 0, fmt.Errorf("%s: %w", base, err)
			}
			if err := os.WriteFile(filepath.Join(dir, base), b, 0o644); err != nil {
				return 0, err
			}
			have[base] = true
		}
	}
	// id, file, sentence as written, ...
	var clips []Clip
	for _, line := range strings.Split(table, "\n") {
		f := strings.Split(line, "\t")
		if len(f) < 3 || !have[f[1]] {
			continue
		}
		clips = append(clips, Clip{ID: "fleurs-" + lang + "-" + strings.TrimSuffix(f[1], ".wav"), Group: "fleurs-" + lang + "-" + f[0], Dialect: dialect,
			Kind: Open, Source: "FLEURS test set", Licence: "CC BY 4.0, Google", File: f[1], Text: f[2]})
	}
	if len(clips) == 0 {
		return 0, errors.New("the archive holds no test recordings")
	}
	return len(clips), WriteClips(dir, clips)
}

// pcm16 turns a mono 32-bit float WAV file, as FLEURS has them, into the 16-bit one the product reads.
func pcm16(b []byte) ([]byte, error) {
	if len(b) < 12 || string(b[:4]) != "RIFF" || string(b[8:12]) != "WAVE" {
		return nil, errors.New("not a WAV file")
	}
	rate := 0
	for i := 12; i+8 <= len(b); {
		size := int(binary.LittleEndian.Uint32(b[i+4:]))
		body := b[i+8 : min(len(b), i+8+size)]
		switch id := string(b[i : i+4]); {
		case id == "fmt " && len(body) >= 16:
			format, channels, bits := binary.LittleEndian.Uint16(body), binary.LittleEndian.Uint16(body[2:]), binary.LittleEndian.Uint16(body[14:])
			if format == 1 && bits == 16 {
				return b, nil
			}
			if format != 3 || channels != 1 || bits != 32 {
				return nil, fmt.Errorf("WAV format %d with %d channels of %d bits", format, channels, bits)
			}
			rate = int(binary.LittleEndian.Uint32(body[4:]))
		case id == "data" && rate > 0:
			pcm := make([]int16, len(body)/4)
			for k := range pcm {
				x := float64(math.Float32frombits(binary.LittleEndian.Uint32(body[4*k:])))
				pcm[k] = int16(max(-32768, min(32767, math.Round(x*32768))))
			}
			return speech.WAV(pcm, rate, 1), nil
		}
		i += 8 + size + size%2
	}
	return nil, errors.New("WAV has no data")
}

// accents tells a voice how to read a call. Computer voices only approximate a dialect.
var accents = map[string]string{
	"msa": "Modern Standard Arabic", "najdi": "Saudi Najdi Arabic", "hijazi": "Saudi Hijazi Arabic from Jeddah", "emirati": "Emirati Gulf Arabic",
	"kuwaiti": "Kuwaiti Gulf Arabic", "egyptian": "Egyptian Arabic from Cairo", "levantine": "Levantine Arabic from Syria and Lebanon", "moroccan": "Moroccan Darija",
	"algerian": "Algerian Darija", "arabic_english": "Gulf Arabic mixed with English words", "english": "neutral English",
}

// Voices reads the test calls aloud with an OpenRouter text-to-speech model into dir. The clips are marked
// synthetic and are reported apart from recordings of people.
func Voices(ctx context.Context, base, key, model, agentVoice, customerVoice, dir string, calls []Call) (int, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return 0, err
	}
	hc := &http.Client{Timeout: 90 * time.Second}
	var clips []Clip
	for _, c := range calls {
		for i, t := range c.Turns {
			voice := customerVoice
			if t.Speaker == "agent" {
				voice = agentVoice
			}
			body, _ := json.Marshal(map[string]any{"model": model, "input": t.Text, "voice": voice, "response_format": "pcm",
				"instructions": "A phone call to a contact center. Speak naturally, at normal speed, in " + accents[c.Dialect] + "."})
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/audio/speech", strings.NewReader(string(body)))
			if err != nil {
				return 0, err
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+key)
			resp, err := hc.Do(req)
			if err != nil {
				return 0, err
			}
			b, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
			resp.Body.Close()
			if err != nil {
				return 0, err
			}
			if resp.StatusCode != http.StatusOK || len(b) < 4800 {
				return 0, fmt.Errorf("%s: HTTP %d, %d bytes of speech", c.ClipID(i), resp.StatusCode, len(b))
			}
			file := c.ClipID(i) + ".wav"
			// OpenRouter's pcm is 24 kHz, 16-bit, mono.
			if err := os.WriteFile(filepath.Join(dir, file), speech.WAV(speech.BytesToPCM(b[:len(b)&^1]), 24000, 1), 0o644); err != nil {
				return 0, err
			}
			clips = append(clips, Clip{ID: c.ClipID(i), Dialect: c.Dialect, Kind: Synthetic, Source: "Test calls read by " + model, Licence: "generated for this test", File: file, Text: t.Text})
		}
	}
	return len(clips), WriteClips(dir, clips)
}

// Sheets writes one reading sheet per dialect for volunteers and an empty clips.jsonl per dialect folder: record
// each line into the file named next to it.
func Sheets(dir string, calls []Call) error {
	by := map[string][]Call{}
	for _, c := range calls {
		by[c.Dialect] = append(by[c.Dialect], c)
	}
	for _, d := range sortedKeys(by) {
		sub := filepath.Join(dir, d)
		if err := os.MkdirAll(sub, 0o755); err != nil {
			return err
		}
		var b strings.Builder
		fmt.Fprintf(&b, `# Reading sheet: %s

For a native speaker of this dialect. About ten minutes.

1. Record on a phone in a quiet room, one file per line, as WAV (16-bit) with the name shown.
2. Read each line the way you would really say it on the phone. If a line is not how people speak, change it, and
   write your wording here and in clips.jsonl: the written words must be exactly the spoken words.
3. Use a second person for the agent's lines if you can. Say no real names, numbers or addresses.

**Consent.** By sending the files I agree that ZenConnect may store them and use them only to measure and improve
speech recognition. I can ask for them to be deleted at any time.
Name and date: ______________________ (keep this sheet private; do not put it in Git)

`, name(d))
		var clips []Clip
		for _, c := range by[d] {
			fmt.Fprintf(&b, "## Call %s\n\n| File | Speaker | Say this |\n|---|---|---|\n", c.ID)
			for i, t := range c.Turns {
				fmt.Fprintf(&b, "| %s.wav | %s | %s |\n", c.ClipID(i), t.Speaker, t.Text)
				clips = append(clips, Clip{ID: c.ClipID(i), Dialect: d, Kind: Volunteer, Source: "Test calls read by volunteers", Licence: "reader's consent, internal use",
					File: c.ClipID(i) + ".wav", Text: t.Text})
			}
			b.WriteByte('\n')
		}
		if err := os.WriteFile(filepath.Join(sub, "read-me-first.md"), []byte(b.String()), 0o644); err != nil {
			return err
		}
		if err := WriteClips(sub, clips); err != nil {
			return err
		}
	}
	return nil
}
