// Package catalog is the built-in list of AI providers, models and per-task
// recommendations shown in the admin console (catalog.json, researched on the
// date in as_of). It is data only: what a tenant actually uses is in its
// settings (internal/settings).
package catalog

import (
	_ "embed"
	"encoding/json"
	"fmt"
)

//go:embed catalog.json
var raw []byte

// Catalog is the parsed catalog.json.
type Catalog struct {
	AsOf      string     `json:"as_of"`
	Note      string     `json:"note"`
	Sources   []Source   `json:"sources"`
	Providers []Provider `json:"providers"`
	Models    []Model    `json:"models"`
	Tasks     []Task     `json:"tasks"`
}

type Source struct {
	Title string `json:"title"`
	URL   string `json:"url"`
}

// Provider is a kind of credential an admin can add.
type Provider struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
	// Type is the adapter: anthropic | openai | gemini | speech | mock.
	Type            string   `json:"type"`
	BaseURL         string   `json:"base_url,omitempty"`
	BaseURLRequired bool     `json:"base_url_required,omitempty"`
	AuthHeader      string   `json:"auth_header,omitempty"`
	MaxTokensField  string   `json:"max_tokens_field,omitempty"`
	Capabilities    []string `json:"capabilities"`
	KeyRequired     bool     `json:"key_required"`
	KeyHelpURL      string   `json:"key_help_url,omitempty"`
	DevOnly         bool     `json:"dev_only,omitempty"`
}

// Can reports whether the provider serves a task kind (llm, stt, tts).
func (p Provider) Can(kind string) bool {
	for _, c := range p.Capabilities {
		if c == kind {
			return true
		}
	}
	return false
}

// Price is USD per million tokens.
type Price struct {
	InputPerMTok  float64 `json:"input_per_mtok"`
	OutputPerMTok float64 `json:"output_per_mtok"`
}

// Model is one model, with its id at each provider that serves it.
type Model struct {
	ID        string            `json:"id"`
	Label     string            `json:"label"`
	Vendor    string            `json:"vendor"`
	Released  string            `json:"released,omitempty"`
	Kind      string            `json:"kind"`
	Price     *Price            `json:"price,omitempty"`
	PriceNote string            `json:"price_note,omitempty"`
	IDs       map[string]string `json:"ids"`
}

// Recommendation is one suggested model for a task.
type Recommendation struct {
	Tier    string                    `json:"tier"` // recommended | budget | alternative | premium | on_prem
	Model   string                    `json:"model"`
	Options map[string]map[string]any `json:"options,omitempty"` // per provider id
	Why     string                    `json:"why"`
}

// Task is something ZenConnect uses AI for. LLM task ids are AI gateway route names.
type Task struct {
	ID               string           `json:"id"`
	Kind             string           `json:"kind"` // llm | stt | tts
	Label            string           `json:"label"`
	Description      string           `json:"description"`
	UsedBy           []string         `json:"used_by"`
	LatencySensitive bool             `json:"latency_sensitive,omitempty"`
	Recommendations  []Recommendation `json:"recommendations"`
	Note             string           `json:"note,omitempty"`
}

// Load parses the embedded catalog and checks its references.
func Load() (*Catalog, error) {
	var c Catalog
	if err := json.Unmarshal(raw, &c); err != nil {
		return nil, fmt.Errorf("catalog: %w", err)
	}
	return &c, c.validate()
}

// MustLoad panics on an invalid embedded catalog (caught by tests).
func MustLoad() *Catalog {
	c, err := Load()
	if err != nil {
		panic(err)
	}
	return c
}

func (c *Catalog) validate() error {
	provs := map[string]Provider{}
	for _, p := range c.Providers {
		if _, dup := provs[p.ID]; dup {
			return fmt.Errorf("catalog: duplicate provider %s", p.ID)
		}
		provs[p.ID] = p
	}
	models := map[string]Model{}
	for _, m := range c.Models {
		if _, dup := models[m.ID]; dup {
			return fmt.Errorf("catalog: duplicate model %s", m.ID)
		}
		for pid := range m.IDs {
			p, ok := provs[pid]
			if !ok {
				return fmt.Errorf("catalog: model %s names unknown provider %s", m.ID, pid)
			}
			if !p.Can(m.Kind) {
				return fmt.Errorf("catalog: provider %s cannot serve %s model %s", pid, m.Kind, m.ID)
			}
		}
		models[m.ID] = m
	}
	seen := map[string]bool{}
	for _, t := range c.Tasks {
		if seen[t.ID] {
			return fmt.Errorf("catalog: duplicate task %s", t.ID)
		}
		seen[t.ID] = true
		if t.Kind != "llm" && t.Kind != "stt" && t.Kind != "tts" {
			return fmt.Errorf("catalog: task %s has kind %q", t.ID, t.Kind)
		}
		if len(t.Recommendations) == 0 || t.Recommendations[0].Tier != "recommended" {
			return fmt.Errorf("catalog: task %s must start with its recommended model", t.ID)
		}
		for _, r := range t.Recommendations {
			m, ok := models[r.Model]
			if !ok {
				return fmt.Errorf("catalog: task %s recommends unknown model %s", t.ID, r.Model)
			}
			if m.Kind != t.Kind {
				return fmt.Errorf("catalog: task %s (%s) recommends %s model %s", t.ID, t.Kind, m.Kind, m.ID)
			}
			for pid := range r.Options {
				if _, ok := m.IDs[pid]; !ok {
					return fmt.Errorf("catalog: task %s sets options for %s, which does not serve %s", t.ID, pid, m.ID)
				}
			}
		}
	}
	if !seen["default"] {
		return fmt.Errorf("catalog: the default task is required")
	}
	return nil
}

// Provider returns a provider by id.
func (c *Catalog) Provider(id string) (Provider, bool) {
	for _, p := range c.Providers {
		if p.ID == id {
			return p, true
		}
	}
	return Provider{}, false
}

// Task returns a task by id.
func (c *Catalog) Task(id string) (Task, bool) {
	for _, t := range c.Tasks {
		if t.ID == id {
			return t, true
		}
	}
	return Task{}, false
}

// Model returns a model by catalog id.
func (c *Catalog) Model(id string) (Model, bool) {
	for _, m := range c.Models {
		if m.ID == id {
			return m, true
		}
	}
	return Model{}, false
}

// Suggest returns the first recommended model for a task that the given
// provider serves: its provider-specific id and options. ok is false when
// none of the task's recommendations is available from that provider.
func (c *Catalog) Suggest(taskID, providerID string) (modelID string, options map[string]any, ok bool) {
	t, found := c.Task(taskID)
	if !found {
		return "", nil, false
	}
	for _, r := range t.Recommendations {
		m, _ := c.Model(r.Model)
		if id, has := m.IDs[providerID]; has {
			return id, r.Options[providerID], true
		}
	}
	return "", nil, false
}

// Prices returns list prices keyed "<provider>/<model id at that provider>",
// the key the gateway's meter uses.
func (c *Catalog) Prices() map[string]Price {
	out := map[string]Price{}
	for _, m := range c.Models {
		if m.Price == nil {
			continue
		}
		for pid, id := range m.IDs {
			out[pid+"/"+id] = *m.Price
		}
	}
	return out
}
