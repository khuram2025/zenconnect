package speech

import "math"

// Segmenter finds utterances in a PCM stream with an energy voice-activity
// detector and an adaptive noise floor. Providers that are not streaming
// (Whisper, the mock) use it to decide when an utterance ends.
//
// It is deliberately simple: it is good enough to cut telephone audio into
// utterances, not a turn-taking model (the voice agent runs its own).
type Segmenter struct {
	Rate          int
	MinLevel      float64 // RMS (0..32767) below which nothing is speech
	EndSilenceMS  int     // silence that ends an utterance
	MaxUtterMS    int     // force an end after this long
	PartialEvery  int     // ms between partial ticks while speaking
	PreRollMS     int     // audio kept from before speech started
	frameLen      int
	pending       []int16
	pos           int64 // samples consumed
	noise         float64
	inSpeech      bool
	speechRun     int
	silenceRun    int
	uttStart      int64
	lastTick      int64
	utter         []int16
	preroll       []int16
	lastSpeechPos int64
}

// SegEvent is what Feed reports.
type SegEvent struct {
	Kind    string // "start", "tick" (still speaking), "end"
	StartMS int64
	EndMS   int64
	Audio   []int16 // utterance audio so far (tick) or complete (end)
}

// NewSegmenter returns a segmenter with telephone defaults.
func NewSegmenter(rate int) *Segmenter {
	return &Segmenter{Rate: rate, MinLevel: 300, EndSilenceMS: 600, MaxUtterMS: 15000, PartialEvery: 300, PreRollMS: 200,
		frameLen: rate / 50, noise: 100}
}

func (s *Segmenter) ms(samples int64) int64 { return samples * 1000 / int64(s.Rate) }

// Feed adds PCM and returns the events it caused.
func (s *Segmenter) Feed(pcm []int16) []SegEvent {
	if s.frameLen == 0 {
		s.frameLen = s.Rate / 50
	}
	s.pending = append(s.pending, pcm...)
	var out []SegEvent
	for len(s.pending) >= s.frameLen {
		f := s.pending[:s.frameLen]
		out = append(out, s.frame(f)...)
		s.pending = s.pending[s.frameLen:]
	}
	return out
}

func rms(f []int16) float64 {
	var sum float64
	for _, v := range f {
		sum += float64(v) * float64(v)
	}
	return math.Sqrt(sum / float64(len(f)))
}

func (s *Segmenter) frame(f []int16) []SegEvent {
	level := rms(f)
	threshold := math.Max(s.MinLevel, s.noise*3)
	speech := level > threshold
	if !speech {
		// Track the noise floor only on non-speech frames.
		s.noise = 0.95*s.noise + 0.05*level
	}
	var out []SegEvent
	frameStart := s.pos
	s.pos += int64(len(f))
	if !s.inSpeech {
		s.preroll = append(s.preroll, f...)
		if max := s.Rate * s.PreRollMS / 1000; len(s.preroll) > max {
			s.preroll = s.preroll[len(s.preroll)-max:]
		}
		if speech {
			s.speechRun++
		} else {
			s.speechRun = 0
		}
		if s.speechRun >= 2 {
			s.inSpeech = true
			s.silenceRun = 0
			s.utter = append([]int16(nil), s.preroll...)
			s.uttStart = s.pos - int64(len(s.utter))
			if s.uttStart < 0 {
				s.uttStart = 0
			}
			s.lastTick = s.pos
			s.lastSpeechPos = s.pos
			s.preroll = s.preroll[:0]
			out = append(out, SegEvent{Kind: "start", StartMS: s.ms(s.uttStart), EndMS: s.ms(s.pos)})
		}
		return out
	}
	s.utter = append(s.utter, f...)
	if speech {
		s.silenceRun = 0
		s.lastSpeechPos = s.pos
	} else {
		s.silenceRun++
	}
	_ = frameStart
	silenceMS := s.silenceRun * 20
	if silenceMS >= s.EndSilenceMS || s.ms(s.pos-s.uttStart) >= int64(s.MaxUtterMS) {
		out = append(out, s.end())
		return out
	}
	if s.PartialEvery > 0 && s.ms(s.pos-s.lastTick) >= int64(s.PartialEvery) {
		s.lastTick = s.pos
		out = append(out, SegEvent{Kind: "tick", StartMS: s.ms(s.uttStart), EndMS: s.ms(s.pos), Audio: s.utter})
	}
	return out
}

func (s *Segmenter) end() SegEvent {
	ev := SegEvent{Kind: "end", StartMS: s.ms(s.uttStart), EndMS: s.ms(s.lastSpeechPos), Audio: s.utter}
	s.inSpeech, s.speechRun, s.silenceRun = false, 0, 0
	s.utter = nil
	return ev
}

// Flush ends the current utterance now (finalize / close). ok is false when
// nobody is speaking.
func (s *Segmenter) Flush() (SegEvent, bool) {
	if len(s.pending) > 0 {
		// Count the partial frame as audio of the utterance.
		if s.inSpeech {
			s.utter = append(s.utter, s.pending...)
		}
		s.pos += int64(len(s.pending))
		s.pending = s.pending[:0]
	}
	if !s.inSpeech {
		return SegEvent{}, false
	}
	return s.end(), true
}

// InSpeech reports whether an utterance is open.
func (s *Segmenter) InSpeech() bool { return s.inSpeech }

// PosMS is the stream position in milliseconds.
func (s *Segmenter) PosMS() int64 { return s.ms(s.pos + int64(len(s.pending))) }

// SilenceMS is how long it has been since the last speech frame.
func (s *Segmenter) SilenceMS() int64 { return s.ms(s.pos - s.lastSpeechPos) }

// Upsample8to16 doubles the sample rate with linear interpolation.
func Upsample8to16(in []int16) []int16 {
	out := make([]int16, 0, len(in)*2)
	for i, v := range in {
		next := v
		if i+1 < len(in) {
			next = in[i+1]
		}
		out = append(out, v, int16((int32(v)+int32(next))/2))
	}
	return out
}

// Deinterleave splits interleaved stereo PCM into two channels.
func Deinterleave(in []int16) (left, right []int16) {
	left = make([]int16, len(in)/2)
	right = make([]int16, len(in)/2)
	for i := 0; i+1 < len(in); i += 2 {
		left[i/2], right[i/2] = in[i], in[i+1]
	}
	return
}

// BytesToPCM decodes little-endian 16-bit samples.
func BytesToPCM(b []byte) []int16 {
	out := make([]int16, len(b)/2)
	for i := range out {
		out[i] = int16(uint16(b[2*i]) | uint16(b[2*i+1])<<8)
	}
	return out
}

// PCMToBytes encodes little-endian 16-bit samples.
func PCMToBytes(in []int16) []byte {
	out := make([]byte, len(in)*2)
	for i, v := range in {
		out[2*i] = byte(uint16(v))
		out[2*i+1] = byte(uint16(v) >> 8)
	}
	return out
}
