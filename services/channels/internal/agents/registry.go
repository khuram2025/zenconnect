// Package agents keeps the AI agents a company published in the console (build plan P2-01, ADR 0026) for
// the messaging AI agent (P4-03, ADR 0030).
//
// web-admin copies each published definition to the NATS key-value bucket zc_ai_agents, key
// <tenant_id>.<agent_id>, value {tenant_id, agent_id, version, published_at, definition}. The voice agent
// and this service both follow the bucket, so the same agent answers calls and messages, and a publish, a
// rollback or an archive applies to the next message without a restart. A turn already running keeps the
// definition it started with.
//
// A company's definition is untrusted input: tools may use only the mock, knowledge and integration
// executors, and the addresses of other services come from this service's configuration, never from the
// definition. A definition that does not pass is logged and skipped; the previous version stays in use.
package agents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"sort"
	"sync"
	"time"

	"github.com/nats-io/nats.go/jetstream"
)

// Bucket is the NATS key-value bucket web-admin publishes to.
const Bucket = "zc_ai_agents"

var keyRe = regexp.MustCompile(`^([0-9a-f-]{36})\.([a-z][a-z0-9_-]{1,39})$`)
var toolNameRe = regexp.MustCompile(`^[a-z][a-z0-9_]{1,63}$`)

// Executor says how a business tool runs.
type Executor struct {
	Type string `json:"type"` // mock | knowledge | integration
	// integration: the action's name in services/integrations when it differs from the tool's.
	Tool      string `json:"tool,omitempty"`
	TimeoutMS int    `json:"timeout_ms,omitempty"`
	// mock
	Result            json.RawMessage `json:"result,omitempty"`
	ResultsByArgument *struct {
		Argument string                     `json:"argument"`
		Values   map[string]json.RawMessage `json:"values"`
	} `json:"results_by_argument,omitempty"`
	DelayMS int    `json:"delay_ms,omitempty"`
	Error   string `json:"error,omitempty"`
	// knowledge
	Limit int `json:"limit,omitempty"`
}

// Tool is one business tool of an agent.
type Tool struct {
	Name          string            `json:"name"`
	Description   string            `json:"description"`
	Parameters    json.RawMessage   `json:"parameters"`
	Executor      Executor          `json:"executor"`
	Facts         map[string]string `json:"facts,omitempty"`
	ConfirmPrompt map[string]string `json:"confirm_prompt,omitempty"`
}

// Handoff says where the agent hands a customer to people.
type Handoff struct {
	Queue           string              `json:"queue,omitempty"`
	SkillsByLang    map[string][]string `json:"skills_by_language,omitempty"`
	Priority        *int                `json:"priority,omitempty"`
	Say             map[string]string   `json:"say,omitempty"`
	OnCallerRequest *bool               `json:"on_caller_request,omitempty"`
	Topics          []string            `json:"topics,omitempty"`
}

// Definition is the part of a registry definition the messaging agent uses. Voice-only fields (profile,
// voices, barge-in, keypad, lexicon ...) are ignored here.
type Definition struct {
	Name            string                     `json:"name"`
	Instructions    string                     `json:"instructions"`
	Languages       []string                   `json:"languages"`
	DefaultLanguage string                     `json:"default_language"`
	Greeting        map[string]string          `json:"greeting,omitempty"`
	Disclosure      map[string]string          `json:"disclosure,omitempty"`
	Goodbye         map[string]string          `json:"goodbye,omitempty"`
	Tools           []Tool                     `json:"tools,omitempty"`
	Outcomes        map[string]json.RawMessage `json:"outcomes,omitempty"`
	Handoff         Handoff                    `json:"handoff"`
	MaxTurns        int                        `json:"max_turns,omitempty"`
	MaxToolRounds   int                        `json:"max_tool_rounds,omitempty"`
}

// Agent is one published agent.
type Agent struct {
	TenantID string
	ID       string
	Version  int
	Def      Definition
}

// Text picks a text for a language: the language, its base, the agent's default, then any.
func (a Agent) Text(table map[string]string, lang string) string {
	if v := table[lang]; v != "" {
		return v
	}
	if v := table[a.Def.DefaultLanguage]; v != "" {
		return v
	}
	keys := make([]string, 0, len(table))
	for k := range table {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if table[k] != "" {
			return table[k]
		}
	}
	return ""
}

// Tool returns the agent's tool of that name.
func (a Agent) Tool(name string) (Tool, bool) {
	for _, t := range a.Def.Tools {
		if t.Name == name {
			return t, true
		}
	}
	return Tool{}, false
}

// Speaks reports whether the agent answers in lang.
func (a Agent) Speaks(lang string) bool {
	for _, l := range a.Def.Languages {
		if l == lang {
			return true
		}
	}
	return false
}

// Validate checks a definition the way the registry would run it.
func Validate(d Definition) error {
	if d.Name == "" {
		return errors.New("name is required")
	}
	if len(d.Languages) == 0 {
		return errors.New("languages is required")
	}
	found := false
	for _, l := range d.Languages {
		if l == d.DefaultLanguage {
			found = true
		}
	}
	if !found {
		return errors.New("default_language must be one of languages")
	}
	seen := map[string]bool{}
	for _, t := range d.Tools {
		if !toolNameRe.MatchString(t.Name) {
			return fmt.Errorf("tool %q: bad name", t.Name)
		}
		if seen[t.Name] {
			return fmt.Errorf("tool %q twice", t.Name)
		}
		seen[t.Name] = true
		switch t.Executor.Type {
		case "", "mock", "knowledge", "integration":
		default:
			return fmt.Errorf("tool %q: executor %q is not allowed in the registry", t.Name, t.Executor.Type)
		}
		if t.Executor.Tool != "" && !toolNameRe.MatchString(t.Executor.Tool) {
			return fmt.Errorf("tool %q: bad integration action name", t.Name)
		}
		var p map[string]any
		if err := json.Unmarshal(t.Parameters, &p); err != nil || p["type"] != "object" {
			return fmt.Errorf("tool %q: parameters must be a JSON schema with type object", t.Name)
		}
	}
	return nil
}

// Registry is the in-memory copy of the bucket.
type Registry struct {
	Log *slog.Logger

	mu     sync.RWMutex
	agents map[string]map[string]Agent // tenant -> agent id -> agent
	errs   map[string]string
	ready  bool
}

func (r *Registry) log() *slog.Logger {
	if r.Log == nil {
		return slog.Default()
	}
	return r.Log
}

// Get returns a company's published agent.
func (r *Registry) Get(tid, aid string) (Agent, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	a, ok := r.agents[tid][aid]
	return a, ok
}

// List returns a company's published agents, by id.
func (r *Registry) List(tid string) []Agent {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]Agent, 0, len(r.agents[tid]))
	for _, a := range r.agents[tid] {
		out = append(out, a)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// Ready reports whether the bucket's current values have been read.
func (r *Registry) Ready() bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.ready
}

// Put adds or replaces an agent (tests, and Apply).
func (r *Registry) Put(a Agent) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.agents == nil {
		r.agents = map[string]map[string]Agent{}
	}
	if r.agents[a.TenantID] == nil {
		r.agents[a.TenantID] = map[string]Agent{}
	}
	r.agents[a.TenantID][a.ID] = a
}

// Apply handles one bucket entry: a value publishes, nil (delete or purge) archives. False when refused.
func (r *Registry) Apply(key string, value []byte) bool {
	m := keyRe.FindStringSubmatch(key)
	if m == nil {
		r.log().Warn("ai agent registry: ignoring key", "key", key)
		return false
	}
	tid, aid := m[1], m[2]
	if value == nil {
		r.mu.Lock()
		delete(r.agents[tid], aid)
		delete(r.errs, key)
		r.mu.Unlock()
		r.log().Info("ai agent archived", "tenant_id", tid, "agent_id", aid)
		return true
	}
	var doc struct {
		TenantID   string     `json:"tenant_id"`
		AgentID    string     `json:"agent_id"`
		Version    int        `json:"version"`
		Definition Definition `json:"definition"`
	}
	err := json.Unmarshal(value, &doc)
	switch {
	case err != nil:
	case doc.TenantID != tid || doc.AgentID != aid:
		err = errors.New("tenant or agent id does not match the key")
	case doc.Version <= 0:
		err = errors.New("version must be positive")
	default:
		err = Validate(doc.Definition)
	}
	if err != nil {
		r.mu.Lock()
		if r.errs == nil {
			r.errs = map[string]string{}
		}
		r.errs[key] = err.Error()
		r.mu.Unlock()
		r.log().Warn("ai agent registry: refused a definition; the previous version stays in use", "key", key, "err", err)
		return false
	}
	for i := range doc.Definition.Tools {
		if doc.Definition.Tools[i].Executor.Type == "" {
			doc.Definition.Tools[i].Executor.Type = "mock"
		}
	}
	r.Put(Agent{TenantID: tid, ID: aid, Version: doc.Version, Def: doc.Definition})
	r.mu.Lock()
	delete(r.errs, key)
	r.mu.Unlock()
	r.log().Info("ai agent published", "tenant_id", tid, "agent_id", aid, "version", doc.Version)
	return true
}

// Follow opens (or creates) the bucket and applies its entries until ctx ends, current values first.
func (r *Registry) Follow(ctx context.Context, js jetstream.JetStream) error {
	kv, err := js.KeyValue(ctx, Bucket)
	if errors.Is(err, jetstream.ErrBucketNotFound) {
		kv, err = js.CreateKeyValue(ctx, jetstream.KeyValueConfig{Bucket: Bucket, History: 5})
		if errors.Is(err, jetstream.ErrBucketExists) {
			kv, err = js.KeyValue(ctx, Bucket)
		}
	}
	if err != nil {
		return fmt.Errorf("open key-value bucket %s: %w", Bucket, err)
	}
	w, err := kv.WatchAll(ctx)
	if err != nil {
		return fmt.Errorf("watch %s: %w", Bucket, err)
	}
	go func() {
		defer w.Stop() //nolint:errcheck
		for {
			select {
			case <-ctx.Done():
				return
			case e, ok := <-w.Updates():
				if !ok {
					// The watcher stopped (NATS gone for good): try again shortly.
					r.log().Warn("ai agent registry watcher stopped; restarting")
					time.Sleep(2 * time.Second)
					if ctx.Err() == nil {
						_ = r.Follow(ctx, js)
					}
					return
				}
				if e == nil {
					r.mu.Lock()
					r.ready = true
					r.mu.Unlock()
					continue
				}
				switch e.Operation() {
				case jetstream.KeyValueDelete, jetstream.KeyValuePurge:
					r.Apply(e.Key(), nil)
				default:
					r.Apply(e.Key(), e.Value())
				}
			}
		}
	}()
	return nil
}
