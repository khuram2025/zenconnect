package appliance

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// Phases. Anything but idle after a crash or power cut means `zenctl recover` has work to do.
const (
	PhaseIdle        = "idle"
	PhaseInstalling  = "installing"
	PhaseUpdating    = "updating"
	PhaseRollingBack = "rolling_back"
	PhaseRestoring   = "restoring"
	PhaseFailed      = "failed"
)

type Event struct {
	Time   time.Time `json:"time"`
	Action string    `json:"action"`
	From   string    `json:"from,omitempty"`
	To     string    `json:"to,omitempty"`
	Result string    `json:"result"`
	Detail string    `json:"detail,omitempty"`
}

type State struct {
	Current   string `json:"current,omitempty"`
	Previous  string `json:"previous,omitempty"`
	Phase     string `json:"phase"`
	Target    string `json:"target,omitempty"`
	Backup    string `json:"backup,omitempty"`
	LastError string `json:"last_error,omitempty"`
	// Rolling: the update under way keeps the database and replaces services without stopping
	// the stack. Undoing it puts the old release's services back and leaves the data alone.
	Rolling bool    `json:"rolling,omitempty"`
	History []Event `json:"history,omitempty"`
}

const maxHistory = 50

func (s *State) record(e Event) {
	s.History = append(s.History, e)
	if len(s.History) > maxHistory {
		s.History = s.History[len(s.History)-maxHistory:]
	}
}

// Runtime runs the stack. The docker package implements it with Docker Compose; tests fake it.
type Runtime interface {
	LoadImages(ctx context.Context, tarPath string) error
	RemoveImages(ctx context.Context, version string) error
	Up(ctx context.Context, services []string, wait time.Duration) error
	Down(ctx context.Context) error
	Run(ctx context.Context, argv []string) error
	DumpDatabase(ctx context.Context, roles, dump io.Writer) error
	RestoreDatabase(ctx context.Context, roles, dump io.Reader) error
	ExportVolume(ctx context.Context, name string, w io.Writer) error
	// ImportVolume replaces the volume's contents with the tar stream (creating it if needed).
	ImportVolume(ctx context.Context, name string, r io.Reader) error
	RemoveVolume(ctx context.Context, name string) error
}

type RuntimeFactory func(stackDir string, cfg *Config) Runtime

func (m *Manager) statePath() string { return filepath.Join(m.Root, "state.json") }
func (m *Manager) stackDir() string  { return filepath.Join(m.Root, "stack") }
func (m *Manager) releaseDir(v string) string {
	return filepath.Join(m.Root, "releases", v)
}
func (m *Manager) backupDir() string { return filepath.Join(m.Root, "backups") }
func (m *Manager) KeyDir() string    { return filepath.Join(m.Root, "keys") }

func (m *Manager) LoadState() (*State, error) {
	b, err := os.ReadFile(m.statePath())
	if os.IsNotExist(err) {
		return &State{Phase: PhaseIdle}, nil
	}
	if err != nil {
		return nil, err
	}
	s := &State{}
	if err := json.Unmarshal(b, s); err != nil {
		return nil, fmt.Errorf("%s: %w", m.statePath(), err)
	}
	return s, nil
}

func (m *Manager) saveState(s *State) error {
	b, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(m.statePath(), append(b, '\n'), 0o600)
}

// lock takes an exclusive lock so two zenctl runs never change the appliance at once.
func (m *Manager) lock() (func(), error) {
	if err := os.MkdirAll(m.Root, 0o755); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(m.Root, ".lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, fmt.Errorf("another zenctl command is running (lock %s)", f.Name())
	}
	return func() { syscall.Flock(int(f.Fd()), syscall.LOCK_UN); f.Close() }, nil
}

// Busy tells whether another zenctl command is changing the appliance.
func Busy(root string) bool {
	f, err := os.Open(filepath.Join(root, ".lock"))
	if err != nil {
		return false
	}
	defer f.Close()
	if syscall.Flock(int(f.Fd()), syscall.LOCK_SH|syscall.LOCK_NB) != nil {
		return true
	}
	syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	return false
}
