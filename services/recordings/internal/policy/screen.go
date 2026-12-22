package policy

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"
)

// Screen is a tenant's screen recording policy (rec_screen_policies.policy). A screen is only ever recorded while
// the call recording runs, so whatever keeps a call from being recorded keeps the screen from it too.
type Screen struct {
	Mode       string   `json:"mode"` // off, selected (queues and extensions below) or always
	QueueIDs   []string `json:"queue_ids"`
	Extensions []string `json:"extensions"`
	// RetentionDays: parts are deleted this many days after the call, and never outlive the call recording.
	// 0 keeps them as long as the call recording.
	RetentionDays int `json:"retention_days"`
	MaxHeight     int `json:"max_height"` // 720 or 1080
	FPS           int `json:"fps"`
	// Notice is what an agent reads and agrees to before anything is recorded.
	Notice string `json:"notice"`
}

// DefaultNotice is shown until a company writes its own.
const DefaultNotice = "Your screen is recorded while you are on a recorded call. Supervisors and quality reviewers can watch it next to the call recording. " +
	"It stops during payments, when you pause the call recording and when the call ends. Close private windows before you take calls. You can turn it off at any time."

// DefaultScreen is the policy of a tenant that has not saved one: off.
func DefaultScreen() Screen {
	return Screen{Mode: ModeOff, QueueIDs: []string{}, Extensions: []string{}, RetentionDays: 30, MaxHeight: 720, FPS: 5, Notice: DefaultNotice}
}

// NoticeHash identifies the words of the notice.
func (s Screen) NoticeHash() string {
	h := sha256.Sum256([]byte(s.Notice))
	return hex.EncodeToString(h[:])
}

// Validate checks the policy and fills nil lists.
func (s *Screen) Validate() error {
	var errs []error
	if !slices.Contains([]string{ModeAlways, ModeSelected, ModeOff}, s.Mode) {
		errs = append(errs, errors.New("mode must be always, selected or off"))
	}
	lists := Policy{Mode: ModeOnDemand, QueueIDs: s.QueueIDs, Extensions: s.Extensions}
	if err := lists.Validate(); err != nil {
		errs = append(errs, err)
	}
	s.QueueIDs, s.Extensions = lists.QueueIDs, lists.Extensions
	if s.Mode == ModeSelected && len(s.QueueIDs) == 0 && len(s.Extensions) == 0 {
		errs = append(errs, errors.New("selected mode needs at least one queue or extension"))
	}
	if s.RetentionDays < 0 || s.RetentionDays > MaxRetentionDays {
		errs = append(errs, fmt.Errorf("retention_days must be 0 (as long as the call recording) to %d", MaxRetentionDays))
	}
	if s.MaxHeight != 720 && s.MaxHeight != 1080 {
		errs = append(errs, errors.New("max_height must be 720 or 1080"))
	}
	if s.FPS < 1 || s.FPS > 10 {
		errs = append(errs, errors.New("fps must be 1 to 10"))
	}
	s.Notice = strings.TrimSpace(s.Notice)
	if n := utf8.RuneCountInString(s.Notice); n < 20 || n > 2000 {
		errs = append(errs, errors.New("notice must be 20 to 2000 characters: agents have to know what they agree to"))
	}
	return errors.Join(errs...)
}

// MayCover reports whether calls of this extension can be covered at all. With queues in the list only the call
// itself can tell.
func (s Screen) MayCover(ext string) bool {
	return s.Mode == ModeAlways || s.Mode == ModeSelected && (len(s.QueueIDs) > 0 || slices.Contains(s.Extensions, ext))
}

// Covers reports whether this extension's screen is recorded on a call from this queue.
func (s Screen) Covers(ext, queue string) bool {
	return s.Mode == ModeAlways || s.Mode == ModeSelected && (slices.Contains(s.Extensions, ext) || queue != "" && slices.Contains(s.QueueIDs, queue))
}
