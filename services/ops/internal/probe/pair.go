package probe

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"time"
)

// PairFormat is the status file `zenctl ha agent` writes on a server with a standby
// (<status dir>/ha.json; deploy/appliance/zenctl/internal/ha, ADR 0046).
const PairFormat = "zenconnect-ha-status/v1"

// PairMaxAge is how old the file may be before the agent counts as stopped (it writes it every few seconds).
const PairMaxAge = time.Minute

// PairMember is the other server, or the witness.
type PairMember struct {
	Name      string `json:"name"`
	Reachable bool   `json:"reachable"`
	Role      string `json:"role,omitempty"`
	Ready     bool   `json:"ready"`
	// Missing: files that are on one server only, because that one cannot read them. Their names stay in the agent.
	Missing int `json:"missing_files,omitempty"`
}

// Takeover is one change of the server at work.
type Takeover struct {
	At      time.Time `json:"at"`
	From    string    `json:"from,omitempty"`
	To      string    `json:"to"`
	Reason  string    `json:"reason"` // failure, switchover, sick, forced, start
	Epoch   uint64    `json:"epoch"`
	Seconds float64   `json:"seconds"` // without service
}

// Pair is a server with a standby, as the server at work sees it.
type Pair struct {
	Format  string     `json:"format"`
	At      time.Time  `json:"at"`
	Node    string     `json:"node"`
	Role    string     `json:"role"`
	Address string     `json:"floating_address"`
	Peer    PairMember `json:"peer"`
	Witness PairMember `json:"witness"`
	Alone   bool       `json:"alone,omitempty"`
	Missing int        `json:"missing_files,omitempty"`
	Last    *Takeover  `json:"last_takeover,omitempty"`
}

// ReadPair reads the pair's status; nil without a standby server.
func ReadPair(dir string) (*Pair, error) {
	b, err := os.ReadFile(filepath.Join(dir, "ha.json"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var p Pair
	if err := json.Unmarshal(b, &p); err != nil || p.Format != PairFormat || p.At.IsZero() {
		return nil, fmt.Errorf("ha.json is not a status of a pair")
	}
	return &p, nil
}
