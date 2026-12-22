package engine

// Voicemail to text (ADR 0010 section 12, migration 156). pbx-control asks once per new message; the text goes
// into voicemail_transcripts for the phone app and into the reply for the voicemail e-mail.

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/speech"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// Longest message turned into text; the rest of a longer one is left out.
const voicemailMax = 10 * time.Minute

const voicemailTextMax = 20000 // characters, as in the table

var (
	voicemailExt  = regexp.MustCompile(`^[0-9]{3,6}$`)
	voicemailID   = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	voicemailFile = regexp.MustCompile(`^[A-Za-z0-9_-]+/([a-zA-Z0-9][a-zA-Z0-9.-]{0,252})/([0-9]{3,6})/msg_[A-Za-z0-9-]+\.wav$`)
)

// VoicemailRequest is zc.<tid>.insight.cmd.voicemail_transcribe.
type VoicemailRequest struct {
	MessageID string `json:"message_id"`
	Extension string `json:"extension"`
	Path      string `json:"path"` // <profile>/<company domain>/<extension>/msg_<id>.wav
}

// VoicemailReply answers it. Code: off (the company has not turned it on), unavailable (no speech provider),
// no_speech, not_found, invalid, failed.
type VoicemailReply struct {
	OK       bool   `json:"ok"`
	Code     string `json:"code,omitempty"`
	Text     string `json:"text,omitempty"`
	Language string `json:"language,omitempty"`
}

// TranscribeVoicemail writes one message out as text and stores it.
func (e *Engine) TranscribeVoicemail(ctx context.Context, tid string, data json.RawMessage) VoicemailReply {
	var r VoicemailRequest
	if json.Unmarshal(data, &r) != nil || !voicemailID.MatchString(r.MessageID) || !voicemailExt.MatchString(r.Extension) {
		return VoicemailReply{Code: "invalid"}
	}
	on, domain, err := e.Store.VoicemailText(ctx, tid)
	if err != nil {
		e.Log.Error("voicemail text setting", "err", err)
		return VoicemailReply{Code: "failed"}
	}
	if !on {
		return VoicemailReply{Code: "off"}
	}
	// The file must be in that extension's box of that company.
	if m := voicemailFile.FindStringSubmatch(r.Path); m == nil || !strings.EqualFold(m[1], domain) || m[2] != r.Extension {
		return VoicemailReply{Code: "invalid"}
	}
	path, err := safeJoin(e.VoicemailDir, r.Path)
	if err != nil {
		return VoicemailReply{Code: "invalid"}
	}
	if e.VoicemailSpeech == nil {
		return VoicemailReply{Code: "unavailable"}
	}
	fresh, err := e.Store.StartVoicemail(ctx, tid, r.MessageID, r.Extension)
	if err != nil {
		e.Log.Error("voicemail text", "err", err)
		return VoicemailReply{Code: "failed"}
	}
	if !fresh { // asked again (a restart of pbx-control): what is stored is the answer
		return e.storedVoicemail(ctx, tid, r.MessageID)
	}
	st, err := e.Store.Settings(ctx, tid)
	if err != nil {
		st = store.DefaultSettings()
	}
	text, lang, err := e.readVoicemail(ctx, tid, r.MessageID, path, st.Languages)
	rep := VoicemailReply{OK: true, Text: text, Language: lang}
	switch {
	case errors.Is(err, speech.ErrUnavailable):
		rep = VoicemailReply{Code: "unavailable"}
	case errors.Is(err, os.ErrNotExist):
		rep = VoicemailReply{Code: "not_found"}
	case err != nil:
		e.Log.Warn("voicemail text failed", "tenant", tid, "err", err)
		rep = VoicemailReply{Code: "failed"}
	case text == "":
		rep = VoicemailReply{Code: "no_speech"}
	}
	// Written also when the request ran out of time, so the message does not stay "pending".
	sctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := e.Store.FinishVoicemail(sctx, tid, r.MessageID, voicemailStatus(rep), rep.Text, rep.Language); err != nil {
		e.Log.Error("voicemail text not stored", "err", err)
	}
	return rep
}

func voicemailStatus(r VoicemailReply) string {
	switch {
	case r.OK:
		return "done"
	case r.Code == "no_speech":
		return "no_speech"
	}
	return "failed"
}

func (e *Engine) storedVoicemail(ctx context.Context, tid, id string) VoicemailReply {
	status, text, lang, err := e.Store.Voicemail(ctx, tid, id)
	switch {
	case err != nil || status == "failed" || status == "pending":
		return VoicemailReply{Code: "failed"}
	case status == "no_speech":
		return VoicemailReply{Code: "no_speech"}
	}
	return VoicemailReply{OK: true, Text: text, Language: lang}
}

// readVoicemail streams the file to the speech provider; card numbers are masked before the text leaves the stream.
func (e *Engine) readVoicemail(ctx context.Context, tid, id, path string, hints []string) (text, lang string, err error) {
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", "", err
	}
	root, err := filepath.EvalSymlinks(e.VoicemailDir)
	if err != nil || !strings.HasPrefix(real, root+string(filepath.Separator)) {
		return "", "", errors.New("the file is outside the voicemail volume")
	}
	f, err := os.Open(real)
	if err != nil {
		return "", "", err
	}
	defer f.Close()
	rate, n, src, err := wavFrames(f)
	if err != nil {
		return "", "", err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	inner, err := e.VoicemailSpeech.Open(ctx, speech.Config{TenantID: tid, CallID: id, Label: "customer", SampleRate: rate, LanguageHints: hints, Batch: true})
	if err != nil {
		return "", "", err
	}
	rs := speech.NewRedacting(inner)
	type out struct {
		text  []string
		words map[string]int // per language
	}
	done := make(chan out, 1)
	go func() {
		o := out{words: map[string]int{}}
		for r := range rs.Results() {
			if t := strings.TrimSpace(r.Text); r.Final && t != "" {
				o.text = append(o.text, t)
				o.words[r.Lang] += len(strings.Fields(t))
			}
		}
		done <- o
	}()
	buf, samples := make([]byte, rate/50*n*2), make([]int16, rate/50)
	for left := int(voicemailMax / (20 * time.Millisecond)); left > 0; left-- {
		count, readErr := io.ReadFull(src, buf)
		frames := count / (2 * n)
		for j := 0; j < frames; j++ {
			sum := 0
			for i := 0; i < n; i++ {
				sum += int(int16(binary.LittleEndian.Uint16(buf[(j*n+i)*2:])))
			}
			samples[j] = int16(sum / n)
		}
		if frames > 0 {
			if err := rs.Write(samples[:frames]); err != nil {
				return "", "", err
			}
		}
		if readErr != nil {
			break // the end; mod_voicemail may leave a shorter file than its header says
		}
	}
	if err := rs.Close(); err != nil {
		return "", "", err
	}
	if err := ctx.Err(); err != nil {
		return "", "", err
	}
	o := <-done
	best := 0
	for l, w := range o.words {
		if l != "" && w > best {
			lang, best = l, w
		}
	}
	text = strings.Join(o.text, " ")
	if r := []rune(text); len(r) > voicemailTextMax {
		text = string(r[:voicemailTextMax-1]) + "…"
	}
	return text, lang, nil
}
