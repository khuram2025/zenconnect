package settings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/catalog"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/config"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/events"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/providers"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/secrets"
)

// MaxTargets is how many targets (primary + fallbacks) a task may have.
const MaxTargets = 3

// Actor is who is calling.
type Actor struct {
	ID          string // web user id (uuid) or service:<name>
	Platform    bool   // site (platform) admin
	TenantAdmin bool
}

func (a Actor) userID() *string {
	if config.IsUUID(a.ID) {
		return &a.ID
	}
	return nil
}

// ErrForbidden carries the reason a change is not allowed.
type ErrForbidden struct{ Reason string }

func (e *ErrForbidden) Error() string { return e.Reason }

// FieldError is one invalid input field.
type FieldError struct {
	Field   string `json:"field"`
	Message string `json:"message"`
}

// ValidationError lists invalid fields.
type ValidationError struct{ Errors []FieldError }

func (e *ValidationError) Error() string {
	if len(e.Errors) == 0 {
		return "invalid input"
	}
	return e.Errors[0].Field + ": " + e.Errors[0].Message
}

func invalid(field, msg string) error {
	return &ValidationError{Errors: []FieldError{{Field: field, Message: msg}}}
}

// InUseError is returned when deleting a key that tasks still use.
type InUseError struct{ Uses []string }

func (e *InUseError) Error() string {
	return "this key is still used by: " + strings.Join(e.Uses, ", ")
}

// ErrSecretsUnavailable means no master key is configured, so keys cannot be saved or used.
var ErrSecretsUnavailable = errors.New("the AI gateway has no secrets master key (AI_GATEWAY_SECRETS_KEYS), so provider keys cannot be saved")

// Service is the settings logic used by the HTTP API and by chat routing.
type Service struct {
	Store   *Store
	Keys    *secrets.Keyring
	Catalog *catalog.Catalog
	Events  events.Publisher
	Log     *slog.Logger
	// AllowPrivateTenantURLs lets tenant keys point at private or local
	// addresses (an on-site appliance whose customer runs vLLM on the LAN).
	// Platform keys may always do so.
	AllowPrivateTenantURLs bool
	// EnableMock offers the mock provider (dev and CI only).
	EnableMock bool
	CacheTTL   time.Duration

	initOnce sync.Once
	guarded  *http.Client
	open     *http.Client
	gen      atomic.Int64
	mu       sync.Mutex
	cache    map[string]*resolved
	insts    map[string]inst
}

type resolved struct {
	at    time.Time
	gen   int64
	ts    TenantSettings
	ps    PlatformSettings
	creds map[string]*Credential
}

type inst struct {
	updated time.Time
	p       ai.Provider
}

func (s *Service) init() {
	s.initOnce.Do(func() {
		s.guarded = providers.NewGuardedClient(false, 0)
		s.open = providers.NewGuardedClient(true, 0)
		s.cache = map[string]*resolved{}
		s.insts = map[string]inst{}
		if s.CacheTTL == 0 {
			s.CacheTTL = 15 * time.Second
		}
		if s.Log == nil {
			s.Log = slog.Default()
		}
	})
}

func (s *Service) changed() { s.gen.Add(1) }

func (s *Service) publish(ctx context.Context, tid, event, corr, subject string, data map[string]any) {
	if s.Events == nil {
		return
	}
	if tid == "" {
		tid = "platform"
	}
	s.Events.Publish(ctx, tid, event, corr, subject, data)
}

// CatalogFor returns the catalog the console shows (the mock provider only
// when enabled).
func (s *Service) CatalogFor() *catalog.Catalog {
	c := *s.Catalog
	if !s.EnableMock {
		c.Providers = nil
		for _, p := range s.Catalog.Providers {
			if !p.DevOnly {
				c.Providers = append(c.Providers, p)
			}
		}
	}
	return &c
}

func (s *Service) provider(id string) (catalog.Provider, bool) {
	p, ok := s.Catalog.Provider(id)
	if !ok || (p.DevOnly && !s.EnableMock) {
		return catalog.Provider{}, false
	}
	return p, true
}

func aad(c *Credential) string {
	owner := "platform"
	if c.TenantID != nil {
		owner = *c.TenantID
	}
	return "zc-ai-credential|" + c.ID + "|" + owner
}

// ---- credential views ----

// CredentialView is a key as the console sees it: never the key itself.
type CredentialView struct {
	ID            string         `json:"id"`
	Scope         string         `json:"scope"` // tenant | platform
	Name          string         `json:"name"`
	Provider      string         `json:"provider"`
	ProviderLabel string         `json:"provider_label"`
	Capabilities  []string       `json:"capabilities"`
	BaseURL       *string        `json:"base_url,omitempty"`
	Options       map[string]any `json:"options,omitempty"`
	HasKey        bool           `json:"has_key"`
	KeyHint       string         `json:"key_hint,omitempty"`
	Shared        bool           `json:"shared"`
	Granted       bool           `json:"granted,omitempty"`
	Status        string         `json:"status"`
	StatusDetail  *string        `json:"status_detail,omitempty"`
	TestedAt      *time.Time     `json:"tested_at,omitempty"`
	ModelsCount   int            `json:"models_count"`
	Editable      bool           `json:"editable"`
	CreatedAt     time.Time      `json:"created_at"`
	UpdatedAt     time.Time      `json:"updated_at"`
}

func (s *Service) view(c *Credential, full, editable bool) CredentialView {
	p, _ := s.Catalog.Provider(c.Provider)
	v := CredentialView{ID: c.ID, Scope: "tenant", Name: c.Name, Provider: c.Provider, ProviderLabel: p.Label, Capabilities: p.Capabilities,
		HasKey: c.SecretCipher != nil, Shared: c.Shared, Status: c.Status, StatusDetail: c.StatusDetail, TestedAt: c.TestedAt,
		ModelsCount: len(c.Models), Editable: editable, CreatedAt: c.CreatedAt, UpdatedAt: c.UpdatedAt}
	if c.IsPlatform() {
		v.Scope = "platform"
	}
	if full {
		v.BaseURL, v.Options = c.BaseURL, c.Options
		if c.SecretHint != nil {
			v.KeyHint = *c.SecretHint
		}
	}
	return v
}

func granted(ts TenantSettings, id string) bool {
	for _, g := range ts.GrantedCredentials {
		if g == id {
			return true
		}
	}
	return false
}

// usable reports whether a tenant may route to a credential.
func usable(ts TenantSettings, c *Credential) bool {
	if c.IsPlatform() {
		return c.Shared || granted(ts, c.ID)
	}
	return *c.TenantID == ts.TenantID
}

func (s *Service) canWriteTenantKeys(ts TenantSettings, a Actor) error {
	if a.Platform {
		return nil
	}
	if !a.TenantAdmin {
		return &ErrForbidden{"Only company admins can change AI keys."}
	}
	if ts.ManagedBy == "platform" {
		return &ErrForbidden{"The site admin manages AI for this company."}
	}
	if !ts.AllowOwnKeys {
		return &ErrForbidden{"The site admin has not allowed this company to add its own AI keys."}
	}
	return nil
}

// ListCredentials returns a tenant's own keys and the platform keys it may
// use (tid != ""), or the platform's keys (tid == "", site admins only).
func (s *Service) ListCredentials(ctx context.Context, tid string, a Actor) ([]CredentialView, error) {
	s.init()
	out := []CredentialView{}
	err := s.Store.Tx(ctx, Scope{TenantID: tid, Platform: true}, func(tx pgx.Tx) error {
		creds, err := Credentials(ctx, tx)
		if err != nil {
			return err
		}
		if tid == "" {
			for _, c := range creds {
				if c.IsPlatform() {
					out = append(out, s.view(c, true, true))
				}
			}
			return nil
		}
		ts, err := GetTenant(ctx, tx, tid)
		if err != nil {
			return err
		}
		writable := s.canWriteTenantKeys(ts, a) == nil
		for _, c := range creds {
			switch {
			case !c.IsPlatform():
				out = append(out, s.view(c, true, writable))
			case usable(ts, c):
				v := s.view(c, a.Platform, false)
				v.Granted = granted(ts, c.ID)
				out = append(out, v)
			}
		}
		return nil
	})
	return out, err
}

// CredentialInput is a create or update request. APIKey is write-only.
type CredentialInput struct {
	Name     *string         `json:"name"`
	Provider string          `json:"provider"`
	APIKey   *string         `json:"api_key"`
	BaseURL  *string         `json:"base_url"`
	Options  *map[string]any `json:"options"`
	Shared   *bool           `json:"shared"`
}

var modelRe = regexp.MustCompile(`^[A-Za-z0-9._:/@+-]{1,200}$`)

func (s *Service) checkBaseURL(p catalog.Provider, raw string, platform bool) (*string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		if p.BaseURLRequired {
			return nil, invalid("base_url", p.Label+" needs a base URL.")
		}
		return nil, nil
	}
	if !p.BaseURLRequired {
		return nil, invalid("base_url", p.Label+" uses a fixed address; leave the base URL empty.")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return nil, invalid("base_url", "Enter a URL such as https://ai.example.com/v1 (no user name, query or #).")
	}
	if u.Scheme == "http" && !platform && !s.AllowPrivateTenantURLs {
		return nil, invalid("base_url", "Use https.")
	}
	clean := strings.TrimRight(u.String(), "/")
	if len(clean) > 500 {
		return nil, invalid("base_url", "The URL is too long.")
	}
	return &clean, nil
}

func checkCredOptions(p catalog.Provider, opts map[string]any) error {
	for k, v := range opts {
		switch k {
		case "locality":
			if p.ID != "openai-compatible" {
				return invalid("options.locality", "Only self-hosted servers can be marked on-premises.")
			}
			if v != "local" && v != "cloud" {
				return invalid("options.locality", "Use local or cloud.")
			}
		default:
			return invalid("options."+k, "Unknown option.")
		}
	}
	return nil
}

func (s *Service) seal(c *Credential, key string) error {
	if !s.Keys.Ready() {
		return ErrSecretsUnavailable
	}
	kid, ct, err := s.Keys.Seal(key, aad(c))
	if err != nil {
		return err
	}
	c.SecretCipher, c.SecretKeyID = ct, &kid
	if h := secrets.Hint(key); h != "" {
		c.SecretHint = &h
	} else {
		c.SecretHint = nil
	}
	return nil
}

// CreateCredential adds a key for a tenant (tid != "") or the platform.
func (s *Service) CreateCredential(ctx context.Context, tid string, a Actor, in CredentialInput, corr string) (CredentialView, error) {
	s.init()
	p, ok := s.provider(in.Provider)
	if !ok {
		return CredentialView{}, invalid("provider", "Unknown provider.")
	}
	c := &Credential{ID: events.UUIDv7(), Provider: p.ID, Options: map[string]any{}, CreatedBy: a.userID()}
	if tid != "" {
		c.TenantID = &tid
	}
	if in.Name == nil || strings.TrimSpace(*in.Name) == "" || len(strings.TrimSpace(*in.Name)) > 80 {
		return CredentialView{}, invalid("name", "Give the key a name of 1 to 80 characters.")
	}
	c.Name = strings.TrimSpace(*in.Name)
	var err error
	if in.BaseURL != nil {
		if c.BaseURL, err = s.checkBaseURL(p, *in.BaseURL, tid == ""); err != nil {
			return CredentialView{}, err
		}
	} else if p.BaseURLRequired {
		return CredentialView{}, invalid("base_url", p.Label+" needs a base URL.")
	}
	if in.Options != nil {
		if err := checkCredOptions(p, *in.Options); err != nil {
			return CredentialView{}, err
		}
		c.Options = *in.Options
	}
	if in.Shared != nil {
		if tid != "" && *in.Shared {
			return CredentialView{}, invalid("shared", "Only site keys can be shared.")
		}
		c.Shared = *in.Shared
	}
	key := ""
	if in.APIKey != nil {
		key = strings.TrimSpace(*in.APIKey)
	}
	if key == "" && p.KeyRequired {
		return CredentialView{}, invalid("api_key", "Paste the API key.")
	}
	if len(key) > 4096 {
		return CredentialView{}, invalid("api_key", "The key is too long.")
	}
	if key != "" {
		if err := s.seal(c, key); err != nil {
			return CredentialView{}, err
		}
	}
	err = s.Store.Tx(ctx, Scope{TenantID: tid, Platform: tid == ""}, func(tx pgx.Tx) error {
		if tid != "" {
			ts, err := GetTenant(ctx, tx, tid)
			if err != nil {
				return err
			}
			if err := s.canWriteTenantKeys(ts, a); err != nil {
				return err
			}
		}
		return InsertCredential(ctx, tx, c)
	})
	if err != nil {
		return CredentialView{}, err
	}
	s.changed()
	s.publish(ctx, tid, "credential.created", corr, "ai_credential/"+c.ID, map[string]any{"credential_id": c.ID, "provider": c.Provider, "name": c.Name, "actor": a.ID})
	return s.view(c, true, true), nil
}

// UpdateCredential changes a key's name, address, options or the key itself.
func (s *Service) UpdateCredential(ctx context.Context, tid, id string, a Actor, in CredentialInput, corr string) (CredentialView, error) {
	s.init()
	var out CredentialView
	err := s.Store.Tx(ctx, Scope{TenantID: tid, Platform: tid == ""}, func(tx pgx.Tx) error {
		c, err := GetCredential(ctx, tx, id)
		if err != nil {
			return err
		}
		if (tid == "") != c.IsPlatform() {
			return ErrNotFound
		}
		if tid != "" {
			ts, err := GetTenant(ctx, tx, tid)
			if err != nil {
				return err
			}
			if err := s.canWriteTenantKeys(ts, a); err != nil {
				return err
			}
		}
		p, ok := s.provider(c.Provider)
		if !ok {
			return invalid("provider", "This provider is no longer offered.")
		}
		if in.Provider != "" && in.Provider != c.Provider {
			return invalid("provider", "The provider of a key cannot change; add a new key instead.")
		}
		reset := false
		if in.Name != nil {
			n := strings.TrimSpace(*in.Name)
			if n == "" || len(n) > 80 {
				return invalid("name", "Give the key a name of 1 to 80 characters.")
			}
			c.Name = n
		}
		if in.BaseURL != nil {
			b, err := s.checkBaseURL(p, *in.BaseURL, tid == "")
			if err != nil {
				return err
			}
			if (b == nil) != (c.BaseURL == nil) || (b != nil && *b != *c.BaseURL) {
				reset = true
			}
			c.BaseURL = b
		}
		if in.Options != nil {
			if err := checkCredOptions(p, *in.Options); err != nil {
				return err
			}
			c.Options = *in.Options
		}
		if in.Shared != nil {
			if tid != "" && *in.Shared {
				return invalid("shared", "Only site keys can be shared.")
			}
			c.Shared = *in.Shared
		}
		if in.APIKey != nil {
			key := strings.TrimSpace(*in.APIKey)
			if len(key) > 4096 {
				return invalid("api_key", "The key is too long.")
			}
			if key == "" {
				if p.KeyRequired {
					return invalid("api_key", "Paste the API key.")
				}
				c.SecretCipher, c.SecretKeyID, c.SecretHint = nil, nil, nil
			} else if err := s.seal(c, key); err != nil {
				return err
			}
			reset = true
		}
		if err := UpdateCredential(ctx, tx, c, reset); err != nil {
			return err
		}
		if reset {
			c.Status, c.StatusDetail, c.Models = "untested", nil, nil
		}
		out = s.view(c, true, true)
		return nil
	})
	if err != nil {
		return out, err
	}
	s.changed()
	s.publish(ctx, tid, "credential.updated", corr, "ai_credential/"+id, map[string]any{"credential_id": id, "key_changed": in.APIKey != nil, "actor": a.ID})
	return out, nil
}

// DeleteCredential removes a key that no task uses.
func (s *Service) DeleteCredential(ctx context.Context, tid, id string, a Actor, corr string) error {
	s.init()
	err := s.Store.Tx(ctx, Scope{TenantID: tid, Platform: true}, func(tx pgx.Tx) error {
		c, err := GetCredential(ctx, tx, id)
		if err != nil {
			return err
		}
		if (tid == "") != c.IsPlatform() {
			return ErrNotFound
		}
		var uses []string
		if tid != "" {
			ts, err := GetTenant(ctx, tx, tid)
			if err != nil {
				return err
			}
			if err := s.canWriteTenantKeys(ts, a); err != nil {
				return err
			}
			uses = usesOf(ts.Tasks, id, "")
		} else {
			ps, err := GetPlatform(ctx, tx)
			if err != nil {
				return err
			}
			uses = usesOf(ps.Tasks, id, "site default ")
			all, err := ListTenants(ctx, tx)
			if err != nil {
				return err
			}
			for _, ts := range all {
				if u := usesOf(ts.Tasks, id, ""); len(u) > 0 {
					uses = append(uses, fmt.Sprintf("a company's %s", strings.Join(u, ", ")))
				}
			}
		}
		if len(uses) > 0 {
			return &InUseError{Uses: uses}
		}
		return DeleteCredential(ctx, tx, id)
	})
	if err != nil {
		return err
	}
	s.changed()
	s.publish(ctx, tid, "credential.deleted", corr, "ai_credential/"+id, map[string]any{"credential_id": id, "actor": a.ID})
	return nil
}

func usesOf(t Tasks, id, prefix string) []string {
	var out []string
	for task, ch := range t {
		for _, c := range ch.Targets {
			if c.CredentialID == id {
				out = append(out, prefix+task)
				break
			}
		}
	}
	sort.Strings(out)
	return out
}

func (s *Service) spec(c *Credential) (providers.Spec, error) {
	p, ok := s.provider(c.Provider)
	if !ok {
		return providers.Spec{}, fmt.Errorf("provider %s is not offered", c.Provider)
	}
	sp := providers.Spec{CredentialID: c.ID, Provider: p}
	if c.BaseURL != nil {
		sp.BaseURL = *c.BaseURL
	}
	if c.Options["locality"] == "local" {
		sp.Locality = ai.Local
	}
	if c.SecretCipher != nil {
		if !s.Keys.Ready() {
			return sp, ErrSecretsUnavailable
		}
		key, err := s.Keys.Open(*c.SecretKeyID, c.SecretCipher, aad(c))
		if err != nil {
			return sp, err
		}
		sp.APIKey = key
	}
	return sp, nil
}

func (s *Service) client(c *Credential) *http.Client {
	if c.IsPlatform() || s.AllowPrivateTenantURLs {
		return s.open
	}
	return s.guarded
}

// TestResult is a connection test as the console sees it.
type TestResult struct {
	OK          bool           `json:"ok"`
	Detail      string         `json:"detail"`
	ModelsCount int            `json:"models_count"`
	LatencyMS   int64          `json:"latency_ms"`
	Credential  CredentialView `json:"credential"`
}

// TestCredential checks a key with a free, read-only call and stores the result.
func (s *Service) TestCredential(ctx context.Context, tid, id string, a Actor, corr string) (TestResult, error) {
	s.init()
	var c *Credential
	err := s.Store.Tx(ctx, Scope{TenantID: tid, Platform: tid == ""}, func(tx pgx.Tx) error {
		var err error
		if c, err = GetCredential(ctx, tx, id); err != nil {
			return err
		}
		if (tid == "") != c.IsPlatform() {
			return ErrNotFound
		}
		return nil
	})
	if err != nil {
		return TestResult{}, err
	}
	sp, err := s.spec(c)
	if err != nil {
		return TestResult{}, err
	}
	res := providers.Probe(ctx, sp, s.client(c))
	res.Detail = secrets.Scrub(res.Detail, sp.APIKey)
	err = s.Store.Tx(ctx, Scope{TenantID: tid, Platform: tid == ""}, func(tx pgx.Tx) error {
		if err := SetTestResult(ctx, tx, id, res.OK, res.Detail, res.Models); err != nil {
			return err
		}
		c, err = GetCredential(ctx, tx, id)
		return err
	})
	if err != nil {
		return TestResult{}, err
	}
	s.changed()
	s.publish(ctx, tid, "credential.tested", corr, "ai_credential/"+id, map[string]any{"credential_id": id, "ok": res.OK, "actor": a.ID})
	return TestResult{OK: res.OK, Detail: res.Detail, ModelsCount: len(res.Models), LatencyMS: res.LatencyMS, Credential: s.view(c, true, true)}, nil
}

// Models returns the model ids a key's provider listed at the last test.
func (s *Service) Models(ctx context.Context, tid, id string) ([]string, error) {
	s.init()
	var out []string
	err := s.Store.Tx(ctx, Scope{TenantID: tid, Platform: true}, func(tx pgx.Tx) error {
		c, err := GetCredential(ctx, tx, id)
		if err != nil {
			return err
		}
		if tid != "" {
			ts, err := GetTenant(ctx, tx, tid)
			if err != nil {
				return err
			}
			if !usable(ts, c) {
				return ErrNotFound
			}
		} else if !c.IsPlatform() {
			return ErrNotFound
		}
		out = c.Models
		return nil
	})
	return out, err
}

// ---- task choices ----

var allowedTargetOptions = map[string]bool{"effort": true, "reasoning_effort": true, "reasoning": true, "thinking_level": true, "language": true, "voice_id": true}

// validateTasks checks every choice against the catalog and the keys the
// scope may use. creds holds every visible key.
func (s *Service) validateTasks(tasks Tasks, creds map[string]*Credential, allowed func(*Credential) bool) error {
	var errs []FieldError
	for task, ch := range tasks {
		t, ok := s.Catalog.Task(task)
		if !ok {
			errs = append(errs, FieldError{"tasks." + task, "Unknown task."})
			continue
		}
		if len(ch.Targets) > MaxTargets {
			errs = append(errs, FieldError{"tasks." + task, fmt.Sprintf("Pick at most %d models (one main, two fallbacks).", MaxTargets)})
		}
		for i, c := range ch.Targets {
			f := fmt.Sprintf("tasks.%s.targets[%d]", task, i)
			cred, ok := creds[c.CredentialID]
			if !ok || !allowed(cred) {
				errs = append(errs, FieldError{f + ".credential_id", "Choose one of your AI keys."})
				continue
			}
			p, _ := s.Catalog.Provider(cred.Provider)
			if !p.Can(t.Kind) {
				errs = append(errs, FieldError{f + ".credential_id", fmt.Sprintf("%s keys cannot be used for %s.", p.Label, strings.ToLower(t.Label))})
			}
			if !modelRe.MatchString(c.Model) {
				errs = append(errs, FieldError{f + ".model", "Enter a model id such as " + s.example(task, cred.Provider) + "."})
			}
			if b, _ := json.Marshal(c.Options); len(b) > 1024 {
				errs = append(errs, FieldError{f + ".options", "Too many options."})
			}
			for k := range c.Options {
				if !allowedTargetOptions[k] {
					errs = append(errs, FieldError{f + ".options." + k, "Unknown option."})
				}
			}
		}
	}
	if len(errs) > 0 {
		sort.Slice(errs, func(i, j int) bool { return errs[i].Field < errs[j].Field })
		return &ValidationError{Errors: errs}
	}
	return nil
}

func (s *Service) example(task, provider string) string {
	if id, _, ok := s.Catalog.Suggest(task, provider); ok {
		return id
	}
	return "the model name from your provider"
}

func cleanTasks(t Tasks) Tasks {
	out := Tasks{}
	for k, v := range t {
		if len(v.Targets) > 0 {
			for i := range v.Targets {
				v.Targets[i].Model = strings.TrimSpace(v.Targets[i].Model)
			}
			out[k] = v
		}
	}
	return out
}

// TenantInput changes a tenant's settings. Site-admin-only fields are marked.
type TenantInput struct {
	Tasks              *Tasks    `json:"tasks"`
	FallbackToPlatform *bool     `json:"fallback_to_platform"`
	ManagedBy          *string   `json:"managed_by"`          // site admin only
	AllowOwnKeys       *bool     `json:"allow_own_keys"`      // site admin only
	GrantedCredentials *[]string `json:"granted_credentials"` // site admin only
}

// TenantView is a tenant's AI settings for the console.
type TenantView struct {
	TenantSettings
	CanEdit      bool            `json:"can_edit"`
	CanAddKeys   bool            `json:"can_add_keys"`
	SecretsReady bool            `json:"secrets_ready"`
	Effective    []EffectiveTask `json:"effective"`
}

// EffectiveTask says where a task's calls go now.
type EffectiveTask struct {
	Task    string            `json:"task"`
	Kind    string            `json:"kind"`
	Source  string            `json:"source"` // company | company-default | site | site-default | built-in | none
	Targets []EffectiveTarget `json:"targets"`
}

// EffectiveTarget is one step of a task's chain.
type EffectiveTarget struct {
	CredentialID   string `json:"credential_id,omitempty"`
	CredentialName string `json:"credential_name,omitempty"`
	Provider       string `json:"provider"`
	Model          string `json:"model"`
	Source         string `json:"source"`
}

// GetTenant returns a tenant's settings and where each task's calls go.
func (s *Service) GetTenant(ctx context.Context, tid string, a Actor, builtIn func(task string) []EffectiveTarget) (TenantView, error) {
	s.init()
	var v TenantView
	err := s.Store.Tx(ctx, Scope{TenantID: tid, Platform: true}, func(tx pgx.Tx) error {
		ts, err := GetTenant(ctx, tx, tid)
		if err != nil {
			return err
		}
		ps, err := GetPlatform(ctx, tx)
		if err != nil {
			return err
		}
		creds, err := Credentials(ctx, tx)
		if err != nil {
			return err
		}
		v = s.tenantView(ts, ps, byID(creds), a, builtIn)
		return nil
	})
	return v, err
}

func byID(cs []*Credential) map[string]*Credential {
	m := map[string]*Credential{}
	for _, c := range cs {
		m[c.ID] = c
	}
	return m
}

func (s *Service) tenantView(ts TenantSettings, ps PlatformSettings, creds map[string]*Credential, a Actor, builtIn func(string) []EffectiveTarget) TenantView {
	v := TenantView{TenantSettings: ts, SecretsReady: s.Keys.Ready()}
	v.CanEdit = a.Platform || (a.TenantAdmin && ts.ManagedBy == "tenant")
	v.CanAddKeys = s.canWriteTenantKeys(ts, a) == nil
	for _, t := range s.Catalog.Tasks {
		chain, src := s.chain(ts, ps, creds, t.ID)
		e := EffectiveTask{Task: t.ID, Kind: t.Kind, Source: src, Targets: []EffectiveTarget{}}
		for _, c := range chain {
			e.Targets = append(e.Targets, EffectiveTarget{CredentialID: c.cred.ID, CredentialName: c.cred.Name, Provider: c.cred.Provider, Model: c.Model, Source: c.source})
		}
		if t.Kind == "llm" && (len(chain) == 0 || ts.FallbackToPlatform) && builtIn != nil {
			bi := builtIn(t.ID)
			e.Targets = append(e.Targets, bi...)
			if src == "none" && len(bi) > 0 {
				e.Source = "built-in"
			}
		}
		v.Effective = append(v.Effective, e)
	}
	return v
}

type chosen struct {
	Choice
	cred   *Credential
	source string
}

// chain resolves a task for a tenant: the company's picks for the task (or
// its default task), then, if allowed or if the company picked nothing, the
// site's picks for the task (or its default). Keys that are missing, not
// usable or have no stored key (when one is required) are skipped.
func (s *Service) chain(ts TenantSettings, ps PlatformSettings, creds map[string]*Credential, task string) ([]chosen, string) {
	kind := "llm"
	if t, ok := s.Catalog.Task(task); ok {
		kind = t.Kind
	}
	pick := func(tasks Tasks, src string, ok func(*Credential) bool) []chosen {
		var out []chosen
		for _, name := range []string{task, "default"} {
			if name == "default" && kind != "llm" {
				break
			}
			ch, has := tasks[name]
			if !has || len(ch.Targets) == 0 {
				continue
			}
			label := src
			if name != task {
				label = src + "-default"
			}
			for _, c := range ch.Targets {
				cred, found := creds[c.CredentialID]
				if !found || !ok(cred) {
					continue
				}
				p, known := s.provider(cred.Provider)
				if !known || !p.Can(kind) || (p.KeyRequired && cred.SecretCipher == nil) {
					continue
				}
				out = append(out, chosen{Choice: c, cred: cred, source: label})
			}
			if len(out) > 0 {
				return out
			}
		}
		return nil
	}
	own := pick(ts.Tasks, "company", func(c *Credential) bool { return usable(ts, c) })
	src := "none"
	if len(own) > 0 {
		src = own[0].source
	}
	if len(own) == 0 || ts.FallbackToPlatform {
		site := pick(ps.Tasks, "site", func(c *Credential) bool { return c.IsPlatform() })
		if len(own) == 0 && len(site) > 0 {
			src = site[0].source
		}
		seen := map[string]bool{}
		for _, c := range own {
			seen[c.cred.ID+"|"+c.Model] = true
		}
		for _, c := range site {
			if !seen[c.cred.ID+"|"+c.Model] {
				own = append(own, c)
			}
		}
	}
	return own, src
}

// PutTenant saves a tenant's settings.
func (s *Service) PutTenant(ctx context.Context, tid string, a Actor, in TenantInput, builtIn func(string) []EffectiveTarget, corr string) (TenantView, error) {
	s.init()
	var v TenantView
	err := s.Store.Tx(ctx, Scope{TenantID: tid, Platform: true}, func(tx pgx.Tx) error {
		ts, err := GetTenant(ctx, tx, tid)
		if err != nil {
			return err
		}
		ps, err := GetPlatform(ctx, tx)
		if err != nil {
			return err
		}
		list, err := Credentials(ctx, tx)
		if err != nil {
			return err
		}
		creds := byID(list)
		if !a.Platform {
			if !a.TenantAdmin {
				return &ErrForbidden{"Only company admins can change AI settings."}
			}
			if in.ManagedBy != nil || in.AllowOwnKeys != nil || in.GrantedCredentials != nil {
				return &ErrForbidden{"Only the site admin can change who manages AI, own keys and granted site keys."}
			}
			if ts.ManagedBy == "platform" {
				return &ErrForbidden{"The site admin manages AI for this company."}
			}
		}
		if in.ManagedBy != nil {
			if *in.ManagedBy != "tenant" && *in.ManagedBy != "platform" {
				return invalid("managed_by", "Use tenant or platform.")
			}
			ts.ManagedBy = *in.ManagedBy
		}
		if in.AllowOwnKeys != nil {
			ts.AllowOwnKeys = *in.AllowOwnKeys
		}
		if in.GrantedCredentials != nil {
			g := []string{}
			seen := map[string]bool{}
			for _, id := range *in.GrantedCredentials {
				c, ok := creds[id]
				if !ok || !c.IsPlatform() {
					return invalid("granted_credentials", "Choose site keys only.")
				}
				if !seen[id] {
					seen[id] = true
					g = append(g, id)
				}
			}
			if len(g) > 50 {
				return invalid("granted_credentials", "At most 50 keys.")
			}
			ts.GrantedCredentials = g
		}
		if in.FallbackToPlatform != nil {
			ts.FallbackToPlatform = *in.FallbackToPlatform
		}
		if in.Tasks != nil {
			ts.Tasks = cleanTasks(*in.Tasks)
		}
		if err := s.validateTasks(ts.Tasks, creds, func(c *Credential) bool { return usable(ts, c) }); err != nil {
			if in.Tasks != nil {
				return err
			}
			// A grant was removed under existing picks: tell the site admin which ones.
			return invalid("granted_credentials", "Some of this company's task picks use a site key you are removing; change those picks first.")
		}
		ts.UpdatedBy = a.userID()
		if err := PutTenant(ctx, tx, ts); err != nil {
			return err
		}
		now := time.Now()
		ts.UpdatedAt = &now
		v = s.tenantView(ts, ps, creds, a, builtIn)
		return nil
	})
	if err != nil {
		return v, err
	}
	s.changed()
	s.publish(ctx, tid, "settings.updated", corr, "ai_settings/"+tid, map[string]any{"tenant_id": tid, "managed_by": v.ManagedBy, "tasks": len(v.Tasks), "actor": a.ID})
	return v, nil
}

// PlatformView is the site defaults and the companies' AI modes.
type PlatformView struct {
	PlatformSettings
	SecretsReady bool             `json:"secrets_ready"`
	Tenants      []TenantSettings `json:"tenants"`
}

// GetPlatform returns the site defaults (site admins only).
func (s *Service) GetPlatform(ctx context.Context) (PlatformView, error) {
	s.init()
	v := PlatformView{SecretsReady: s.Keys.Ready()}
	err := s.Store.Tx(ctx, Scope{Platform: true}, func(tx pgx.Tx) error {
		var err error
		if v.PlatformSettings, err = GetPlatform(ctx, tx); err != nil {
			return err
		}
		v.Tenants, err = ListTenants(ctx, tx)
		return err
	})
	if v.Tenants == nil {
		v.Tenants = []TenantSettings{}
	}
	return v, err
}

// PutPlatform saves the site defaults.
func (s *Service) PutPlatform(ctx context.Context, a Actor, tasks Tasks, corr string) (PlatformView, error) {
	s.init()
	tasks = cleanTasks(tasks)
	err := s.Store.Tx(ctx, Scope{Platform: true}, func(tx pgx.Tx) error {
		list, err := Credentials(ctx, tx)
		if err != nil {
			return err
		}
		if err := s.validateTasks(tasks, byID(list), func(c *Credential) bool { return c.IsPlatform() }); err != nil {
			return err
		}
		return PutPlatform(ctx, tx, tasks, a.userID())
	})
	if err != nil {
		return PlatformView{}, err
	}
	s.changed()
	s.publish(ctx, "", "settings.updated", corr, "ai_settings/platform", map[string]any{"tasks": len(tasks), "actor": a.ID})
	return s.GetPlatform(ctx)
}

// ---- runtime ----

func (s *Service) load(ctx context.Context, tid string) (*resolved, error) {
	s.init()
	gen := s.gen.Load()
	s.mu.Lock()
	r := s.cache[tid]
	s.mu.Unlock()
	if r != nil && r.gen == gen && time.Since(r.at) < s.CacheTTL {
		return r, nil
	}
	r = &resolved{at: time.Now(), gen: gen}
	err := s.Store.Tx(ctx, Scope{TenantID: tid, Platform: true}, func(tx pgx.Tx) error {
		var err error
		if r.ts, err = GetTenant(ctx, tx, tid); err != nil {
			return err
		}
		if r.ps, err = GetPlatform(ctx, tx); err != nil {
			return err
		}
		list, err := Credentials(ctx, tx)
		r.creds = byID(list)
		return err
	})
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.cache[tid] = r
	s.mu.Unlock()
	return r, nil
}

func (s *Service) instance(c *Credential) (inst, error) {
	s.mu.Lock()
	in, ok := s.insts[c.ID]
	s.mu.Unlock()
	if ok && in.updated.Equal(c.UpdatedAt) {
		return in, nil
	}
	sp, err := s.spec(c)
	if err != nil {
		return inst{}, err
	}
	p, err := providers.FromSpec(sp, s.client(c))
	if err != nil {
		return inst{}, err
	}
	in = inst{updated: c.UpdatedAt, p: p}
	s.mu.Lock()
	s.insts[c.ID] = in
	s.mu.Unlock()
	return in, nil
}

// Targets returns the route targets admins chose for a tenant's task, in
// order, and whether the policy file's built-in chain should follow them.
// With no choices it returns (nil, true): the gateway behaves as before.
func (s *Service) Targets(ctx context.Context, tid, task string) ([]config.Target, bool, error) {
	r, err := s.load(ctx, tid)
	if err != nil {
		return nil, true, err
	}
	chain, _ := s.chain(r.ts, r.ps, r.creds, task)
	if task == "admin-assistant" {
		if len(chain) == 0 || chain[0].cred.Provider != "openrouter" || chain[0].Model != "deepseek/deepseek-v4.1-flash-1214" || (chain[0].source != "company" && chain[0].source != "site") {
			return nil, false, nil
		}
		chain = chain[:1]
	}
	var out []config.Target
	for _, c := range chain {
		in, err := s.instance(c.cred)
		if err != nil {
			s.Log.Warn("AI key skipped", "credential_id", c.cred.ID, "err", err)
			continue
		}
		out = append(out, config.Target{Provider: "cred:" + c.cred.ID, Model: c.Model, Options: c.Options, Instance: in.p})
	}
	ownOnly := len(chain) > 0 && strings.HasPrefix(chain[0].source, "company") && !r.ts.FallbackToPlatform
	return out, !ownOnly, nil
}

// SpeechTarget is a speech provider choice with its decrypted key, for the
// transcription and voice services only.
type SpeechTarget struct {
	CredentialID string         `json:"credential_id"`
	Provider     string         `json:"provider"`
	Model        string         `json:"model"`
	BaseURL      string         `json:"base_url"`
	APIKey       string         `json:"api_key"`
	Options      map[string]any `json:"options"`
	Locality     string         `json:"locality"`
	UpdatedAt    time.Time      `json:"updated_at"`
}

// Speech returns a tenant's speech choices for stt-live, stt-batch or tts.
func (s *Service) Speech(ctx context.Context, tid, task string) ([]SpeechTarget, error) {
	t, ok := s.Catalog.Task(task)
	if !ok || t.Kind == "llm" {
		return nil, ErrNotFound
	}
	r, err := s.load(ctx, tid)
	if err != nil {
		return nil, err
	}
	chain, _ := s.chain(r.ts, r.ps, r.creds, task)
	out := []SpeechTarget{}
	for _, c := range chain {
		sp, err := s.spec(c.cred)
		if err != nil {
			s.Log.Warn("AI key skipped", "credential_id", c.cred.ID, "err", err)
			continue
		}
		base := sp.BaseURL
		if base == "" {
			base = sp.Provider.BaseURL
		}
		loc := "cloud"
		if sp.Locality == ai.Local {
			loc = "local"
		}
		opts := c.Options
		if opts == nil {
			opts = map[string]any{}
		}
		out = append(out, SpeechTarget{CredentialID: c.cred.ID, Provider: c.cred.Provider, Model: c.Model, BaseURL: strings.TrimRight(base, "/"),
			APIKey: sp.APIKey, Options: opts, Locality: loc, UpdatedAt: c.cred.UpdatedAt})
	}
	return out, nil
}
