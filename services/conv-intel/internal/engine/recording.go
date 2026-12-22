package engine

import (
	"context"
	"encoding/binary"
	"errors"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/recfile"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/speech"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
	"io"
	"sort"
	"time"
)

func (e *Engine) recordedVoice(tid string, c store.Conversation) bool {
	return tid != "" && tid == e.RecordingTenant && !e.RecordingFrom.IsZero() && c.Channel == "voice" && c.Source == "recording" && !c.StartedAt.Before(e.RecordingFrom)
}

// openRecording opens a recording by its path on the volume. Encrypted ones (docs/adr/0167) read as the plain audio.
func (e *Engine) openRecording(rel string) (*recfile.File, error) {
	path, err := safeJoin(e.RecordingsDir, rel)
	if err != nil {
		return nil, err
	}
	return e.RecordingKeys.Open(path, rel)
}

// Stream PCM frames so an hour-long stereo call need not fit in RAM.
func wavFrames(f io.ReadSeeker) (rate, channels int, frames io.Reader, err error) {
	var hdr [16]byte
	bad := errors.New("invalid recording WAV header")
	if _, err = io.ReadFull(f, hdr[:12]); err != nil || string(hdr[:4]) != "RIFF" || string(hdr[8:12]) != "WAVE" {
		return 0, 0, nil, bad
	}
	for {
		if _, err = io.ReadFull(f, hdr[:8]); err != nil {
			return
		}
		size := int64(binary.LittleEndian.Uint32(hdr[4:]))
		switch string(hdr[:4]) {
		case "fmt ":
			if size < 16 {
				return 0, 0, nil, bad
			}
			if _, err = io.ReadFull(f, hdr[:]); err != nil {
				return
			}
			size -= 16
			channels = int(binary.LittleEndian.Uint16(hdr[2:]))
			rate = int(binary.LittleEndian.Uint32(hdr[4:]))
			if binary.LittleEndian.Uint16(hdr[:]) != 1 || binary.LittleEndian.Uint16(hdr[14:]) != 16 || channels < 1 || channels > 2 || rate < 8000 || rate > 48000 || rate%50 != 0 {
				return 0, 0, nil, bad
			}
		case "data":
			if channels == 0 || size == 0 {
				return 0, 0, nil, bad
			}
			return rate, channels, &io.LimitedReader{R: f, N: size}, nil
		}
		if _, err = f.Seek(size+size%2, io.SeekCurrent); err != nil {
			return
		}
	}
}

func (e *Engine) transcribeQueued(ctx context.Context, tid string, c store.Conversation, st store.Settings, from time.Time) error {
	if e.RecordingSpeech == nil || e.RecordingsDir == "" {
		return speech.ErrUnavailable
	}
	rel, roles, err := e.Store.RecordingFile(ctx, tid, c.CallID, from)
	if err != nil {
		return err
	}
	f, err := e.openRecording(rel)
	if err != nil {
		return err
	}
	defer f.Close()
	rate, n, src, err := wavFrames(f)
	if err != nil {
		return err
	}
	labels := []string{"customer", "agent"}
	if n == 1 {
		labels = []string{"unknown"}
	} else if roleOf(roles, 0) == "agent" {
		labels = []string{"agent", "customer"}
	} else if roleOf(roles, 0) == "internal" || (c.Direction != nil && *c.Direction == "internal") {
		labels = []string{"caller", "recipient"}
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var streams []*speech.Redacting
	type part struct {
		speaker string
		result  speech.Result
	}
	results := make(chan []part, n)
	for _, label := range labels {
		stream, err := e.RecordingSpeech.Open(ctx, speech.Config{TenantID: tid, CallID: c.CallID, Label: label, SampleRate: rate, LanguageHints: st.Languages, Batch: true})
		if err != nil {
			return err
		}
		rs := speech.NewRedacting(stream)
		streams = append(streams, rs)
		go func() {
			var lines []part
			for r := range rs.Results() {
				if r.Final && r.Text != "" {
					lines = append(lines, part{label, r})
				}
			}
			results <- lines
		}()
	}
	buf := make([]byte, rate/50*n*2)
	samples := make([]int16, rate/50)
	for {
		count, readErr := io.ReadFull(src, buf)
		if readErr != nil && readErr != io.EOF && readErr != io.ErrUnexpectedEOF {
			return readErr
		}
		for i, rs := range streams {
			length := count / (2 * n)
			for j := 0; j < length; j++ {
				samples[j] = int16(binary.LittleEndian.Uint16(buf[(j*n+i)*2:]))
			}
			if length > 0 {
				if err := rs.Write(samples[:length]); err != nil {
					return err
				}
			}
		}
		if readErr != nil {
			break
		}
	}
	if src.(*io.LimitedReader).N != 0 {
		return io.ErrUnexpectedEOF
	}
	for _, rs := range streams {
		if err := rs.Close(); err != nil {
			return err
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	var segments []store.Segment
	for range streams {
		for _, l := range <-results {
			r := l.result
			side := ""
			if l.speaker == "caller" || l.speaker == "recipient" {
				side = l.speaker
				l.speaker = "unknown"
			}
			segments = append(segments, store.Segment{VoiceSide: side, Speaker: l.speaker, Text: r.Text, Lang: r.Lang, StartMS: r.StartMS, EndMS: r.EndMS, Confidence: float32(r.Confidence)})
		}
	}
	sort.SliceStable(segments, func(i, j int) bool { return segments[i].StartMS < segments[j].StartMS })
	return e.Store.SaveRecordingSegments(ctx, tid, c.ID, segments)
}
