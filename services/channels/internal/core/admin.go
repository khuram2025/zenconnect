package core

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strings"

	"github.com/khuram2025/zenconnect/services/channels/internal/events"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

// AccountSpec describes the settings of one account kind.
type AccountSpec struct {
	Kind    string   `json:"kind"`
	Secrets []string `json:"secret_fields"`
	// Required config fields (strings unless noted in validate).
	Required []string `json:"required_fields"`
}

// Specs lists the account kinds.
var Specs = map[string]AccountSpec{
	model.ChannelChat:     {Kind: model.ChannelChat},
	model.ChannelWhatsApp: {Kind: model.ChannelWhatsApp, Secrets: []string{"access_token", "app_secret", "verify_token"}, Required: []string{"phone_number_id"}},
	model.ChannelEmail:    {Kind: model.ChannelEmail, Secrets: []string{"imap_password", "smtp_password"}, Required: []string{"address", "imap_host", "smtp_host"}},
	// 029
	model.ChannelMessenger: {Kind: model.ChannelMessenger, Secrets: []string{"page_access_token", "app_secret", "verify_token"}, Required: []string{"page_id"}},
	model.ChannelInstagram: {Kind: model.ChannelInstagram, Secrets: []string{"page_access_token", "app_secret", "verify_token"}, Required: []string{"page_id"}},
	model.ChannelTelegram:  {Kind: model.ChannelTelegram, Secrets: []string{"bot_token"}},
	model.ChannelSMS:       {Kind: model.ChannelSMS, Secrets: []string{"auth_token", "api_key"}, Required: []string{"provider", "from_number"}},
}

// kindList is the message for an unknown kind.
const kindList = "chat, whatsapp, email, messenger, instagram, telegram or sms"

var (
	queueNameRe = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)
	skillRe     = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)
	digitsRe    = regexp.MustCompile(`^[0-9]{5,30}$`)
	hostRe      = regexp.MustCompile(`^[A-Za-z0-9.-]{1,253}$`)
	emailRe     = regexp.MustCompile(`^[^@\s<>"]{1,64}@[A-Za-z0-9.-]{1,253}$`)
)

// AccountInput creates or updates an account. Secrets are write-only: a field
// present with a value sets it, present and empty clears it, absent keeps it.
type AccountInput struct {
	Kind    string            `json:"kind"`
	Name    *string           `json:"name"`
	Enabled *bool             `json:"enabled"`
	Config  json.RawMessage   `json:"config"`
	Secrets map[string]string `json:"secrets"`
}

func newPublicKey() string {
	b := make([]byte, 18)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

// ValidateConfig checks an account's config for its kind.
var aiAgentIDRe = regexp.MustCompile(`^[a-z][a-z0-9_-]{1,39}$`)

func ValidateConfig(kind string, raw json.RawMessage) error {
	if _, ok := Specs[kind]; !ok {
		return &FieldError{"kind", kindList}
	}
	var m map[string]any
	if len(raw) == 0 {
		raw = json.RawMessage("{}")
	}
	if err := json.Unmarshal(raw, &m); err != nil || m == nil {
		return &FieldError{"config", "must be a JSON object"}
	}
	var r model.Routing
	if err := json.Unmarshal(raw, &r); err != nil {
		return &FieldError{"config", err.Error()}
	}
	if r.QueueName != "" && !queueNameRe.MatchString(r.QueueName) {
		return &FieldError{"config.queue_name", "snake_case ACD queue name"}
	}
	if r.Priority != nil && (*r.Priority < 0 || *r.Priority > 9) {
		return &FieldError{"config.priority", "0-9"}
	}
	for _, sk := range r.RequiredSkills {
		if !skillRe.MatchString(sk) {
			return &FieldError{"config.required_skills", "snake_case skill names"}
		}
	}
	if r.Bot != nil && (r.Bot.MaxTurns < 0 || r.Bot.MaxTurns > 50 || len(r.Bot.SystemPrompt) > 8000) {
		return &FieldError{"config.bot", "max_turns 0-50, system_prompt at most 8000 characters"}
	}
	if r.Bot != nil && r.Bot.AgentID != "" && !aiAgentIDRe.MatchString(r.Bot.AgentID) {
		return &FieldError{"config.bot.agent_id", "an AI agent id from AI agents, like billing_helper"}
	}
	if sv := r.Survey; sv != nil {
		if sv.AnswerHours < 0 || sv.AnswerHours > 168 {
			return &FieldError{"config.survey.answer_window_hours", "0-168 (0 = 24)"}
		}
		for _, t := range []string{sv.Question, sv.QuestionAR, sv.Thanks, sv.ThanksAR} {
			if len(t) > 1000 {
				return &FieldError{"config.survey", "texts are at most 1000 characters"}
			}
		}
	}
	for _, t := range []string{r.GreetingText, r.QueuedText, r.OfflineText, r.ClosedText} {
		if len(t) > 2000 {
			return &FieldError{"config", "automatic replies are at most 2000 characters"}
		}
	}
	str := func(k string) string { v, _ := m[k].(string); return v }
	for _, k := range Specs[kind].Required {
		if str(k) == "" {
			return &FieldError{"config." + k, "required"}
		}
	}
	switch kind {
	case model.ChannelChat:
		if v, ok := m["allowed_origins"]; ok {
			list, ok := v.([]any)
			if !ok {
				return &FieldError{"config.allowed_origins", "list of origins like https://www.example.com"}
			}
			for _, o := range list {
				s, _ := o.(string)
				u, err := url.Parse(s)
				if s != "*" && (err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.Path != "") {
					return &FieldError{"config.allowed_origins", "list of origins like https://www.example.com"}
				}
			}
		}
	case model.ChannelWhatsApp:
		if !digitsRe.MatchString(str("phone_number_id")) {
			return &FieldError{"config.phone_number_id", "the numeric phone number id from Meta"}
		}
		if b := str("api_base"); b != "" {
			u, err := url.Parse(b)
			if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
				return &FieldError{"config.api_base", "URL"}
			}
		}
		if v := str("graph_version"); v != "" && !regexp.MustCompile(`^v[0-9]{1,3}\.[0-9]{1,2}$`).MatchString(v) {
			return &FieldError{"config.graph_version", "like v21.0"}
		}
	case model.ChannelMessenger, model.ChannelInstagram:
		if !digitsRe.MatchString(str("page_id")) {
			return &FieldError{"config.page_id", "the numeric Facebook Page id"}
		}
		if v := str("instagram_id"); v != "" && !digitsRe.MatchString(v) {
			return &FieldError{"config.instagram_id", "the numeric Instagram account id"}
		}
		if err := apiBase(str("api_base")); err != nil {
			return err
		}
	case model.ChannelTelegram:
		if v := str("bot_username"); v != "" && !regexp.MustCompile(`^@?[A-Za-z0-9_]{5,32}$`).MatchString(v) {
			return &FieldError{"config.bot_username", "like @AcmeSupportBot"}
		}
		if err := apiBase(str("api_base")); err != nil {
			return err
		}
	case model.ChannelSMS:
		switch str("provider") {
		case "twilio":
			if !regexp.MustCompile(`^AC[0-9a-fA-F]{32}$`).MatchString(str("account_sid")) {
				return &FieldError{"config.account_sid", "the Twilio Account SID (AC followed by 32 characters)"}
			}
		case "telnyx":
			if pk := str("public_key"); pk == "" || len(pk) < 40 || len(pk) > 60 {
				return &FieldError{"config.public_key", "the Telnyx public key for webhook signatures (base64)"}
			}
		default:
			return &FieldError{"config.provider", "twilio or telnyx"}
		}
		if !e164Re.MatchString(str("from_number")) {
			return &FieldError{"config.from_number", "your SMS number in +E.164 form"}
		}
		if err := apiBase(str("api_base")); err != nil {
			return err
		}
	case model.ChannelEmail:
		if !emailRe.MatchString(str("address")) {
			return &FieldError{"config.address", "email address"}
		}
		for _, h := range []string{"imap_host", "smtp_host"} {
			if !hostRe.MatchString(str(h)) {
				return &FieldError{"config." + h, "host name"}
			}
		}
		for _, k := range []string{"imap_tls", "smtp_tls"} {
			switch str(k) {
			case "", "tls", "starttls", "none":
			default:
				return &FieldError{"config." + k, "tls, starttls or none"}
			}
		}
		for _, k := range []string{"imap_port", "smtp_port", "poll_seconds"} {
			if v, ok := m[k]; ok {
				f, ok := v.(float64)
				if !ok || f < 1 || f > 65535 || f != float64(int(f)) {
					return &FieldError{"config." + k, "whole number"}
				}
			}
		}
	}
	return nil
}

func validSecrets(kind string, in map[string]string) error {
	allowed := map[string]bool{}
	for _, f := range Specs[kind].Secrets {
		allowed[f] = true
	}
	for k, v := range in {
		if !allowed[k] {
			return &FieldError{"secrets." + k, "unknown secret field for " + kind}
		}
		if len(v) > 4096 {
			return &FieldError{"secrets." + k, "too long"}
		}
	}
	return nil
}

// CreateAccount adds a channel account.
func (s *Service) CreateAccount(ctx context.Context, tid string, in AccountInput) (model.Account, error) {
	if _, ok := Specs[in.Kind]; !ok {
		return model.Account{}, &FieldError{"kind", kindList}
	}
	if in.Name == nil || strings.TrimSpace(*in.Name) == "" || len(*in.Name) > 100 {
		return model.Account{}, &FieldError{"name", "1-100 characters"}
	}
	if len(in.Config) == 0 {
		in.Config = json.RawMessage("{}")
	}
	if err := ValidateConfig(in.Kind, in.Config); err != nil {
		return model.Account{}, err
	}
	if err := validSecrets(in.Kind, in.Secrets); err != nil {
		return model.Account{}, err
	}
	a := model.Account{ID: events.UUIDv7(), TenantID: tid, Kind: in.Kind, Name: strings.TrimSpace(*in.Name),
		PublicKey: newPublicKey(), Enabled: true, Config: in.Config, Status: "unchecked"}
	if in.Enabled != nil {
		a.Enabled = *in.Enabled
	}
	if err := s.sealSecrets(&a, nil, in.Secrets); err != nil {
		return a, err
	}
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		if err := tx.InsertAccount(ctx, a); err != nil {
			return err
		}
		var err error
		a, err = tx.Account(ctx, a.ID)
		return err
	})
	return a, err
}

func (s *Service) sealSecrets(a *model.Account, current map[string]string, set map[string]string) error {
	merged := map[string]string{}
	for k, v := range current {
		merged[k] = v
	}
	for k, v := range set {
		if v == "" {
			delete(merged, k)
		} else {
			merged[k] = v
		}
	}
	if len(merged) == 0 {
		a.SecretKeyID, a.SecretCT, a.SecretFields = "", nil, []string{}
		return nil
	}
	if !s.Box.Enabled() {
		return &FieldError{"secrets", "CHANNELS_SECRET_KEYS is not configured on the server, so secrets cannot be stored"}
	}
	kid, ct, err := s.Box.Seal(a.TenantID, a.ID, merged)
	if err != nil {
		return err
	}
	a.SecretKeyID, a.SecretCT = kid, ct
	a.SecretFields = a.SecretFields[:0]
	for _, f := range Specs[a.Kind].Secrets {
		if merged[f] != "" {
			a.SecretFields = append(a.SecretFields, f)
		}
	}
	return nil
}

// UpdateAccount changes an account (JSON merge of config is done by the caller sending the full config).
func (s *Service) UpdateAccount(ctx context.Context, tid, id string, in AccountInput) (model.Account, error) {
	var a model.Account
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		if a, err = tx.Account(ctx, id); err != nil {
			return err
		}
		if in.Kind != "" && in.Kind != a.Kind {
			return &FieldError{"kind", "cannot be changed"}
		}
		if in.Name != nil {
			if strings.TrimSpace(*in.Name) == "" || len(*in.Name) > 100 {
				return &FieldError{"name", "1-100 characters"}
			}
			a.Name = strings.TrimSpace(*in.Name)
		}
		if in.Enabled != nil {
			a.Enabled = *in.Enabled
		}
		if len(in.Config) > 0 {
			merged, err := mergeJSON(a.Config, in.Config)
			if err != nil {
				return &FieldError{"config", "must be a JSON object"}
			}
			if err := ValidateConfig(a.Kind, merged); err != nil {
				return err
			}
			a.Config = merged
		}
		if len(in.Secrets) > 0 {
			if err := validSecrets(a.Kind, in.Secrets); err != nil {
				return err
			}
			cur := map[string]string{}
			if len(a.SecretCT) > 0 {
				if cur, err = s.Box.Open(tid, a.ID, a.SecretKeyID, a.SecretCT); err != nil {
					return err
				}
			}
			if err := s.sealSecrets(&a, cur, in.Secrets); err != nil {
				return err
			}
		}
		if err := tx.UpdateAccount(ctx, a); err != nil {
			return err
		}
		a, err = tx.Account(ctx, id)
		return err
	})
	return a, err
}

// mergeJSON applies an RFC 7396 merge patch (objects merge, null deletes).
func mergeJSON(base, patch json.RawMessage) (json.RawMessage, error) {
	var b, p map[string]any
	if err := json.Unmarshal(base, &b); err != nil || b == nil {
		b = map[string]any{}
	}
	if err := json.Unmarshal(patch, &p); err != nil || p == nil {
		return nil, fmt.Errorf("patch must be an object")
	}
	mergeMap(b, p)
	return json.Marshal(b)
}

func mergeMap(b, p map[string]any) {
	for k, v := range p {
		if v == nil {
			delete(b, k)
			continue
		}
		if pm, ok := v.(map[string]any); ok {
			if bm, ok := b[k].(map[string]any); ok {
				mergeMap(bm, pm)
				continue
			}
		}
		b[k] = v
	}
}

// AccountSecrets returns the decrypted secrets of an account (adapters only, never the API).
func (s *Service) AccountSecrets(a model.Account) (map[string]string, error) {
	if len(a.SecretCT) == 0 {
		return map[string]string{}, nil
	}
	return s.Box.Open(a.TenantID, a.ID, a.SecretKeyID, a.SecretCT)
}

// SetHealth records an account's health and publishes conversation.channel_health on change.
func (s *Service) SetHealth(ctx context.Context, tid, accountID, kind, status, detail string) {
	var changed bool
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		changed, err = tx.SetAccountStatus(ctx, accountID, status, detail)
		return err
	})
	if err != nil {
		s.log().Warn("account health", "account_id", accountID, "err", err)
		return
	}
	if changed {
		s.Bus.Publish(ctx, tid, "conversation.channel_health", accountID, "account/"+accountID, map[string]any{
			"channel": kind, "account_id": accountID, "status": status, "detail": nullable(detail),
		})
	}
}

// ConversationView loads a conversation with its customer and reply window.
func (s *Service) ConversationView(ctx context.Context, tx *store.Tx, c model.Conversation) (model.Conversation, error) {
	cust, err := tx.Customer(ctx, c.CustomerID)
	if err != nil {
		return c, err
	}
	c.Customer = &cust
	if c.Channel == model.ChannelWhatsApp {
		open := WindowOpen(c, s.now())
		c.ReplyWindowOpen = &open
	}
	return c, nil
}

func apiBase(b string) error {
	if b == "" {
		return nil
	}
	u, err := url.Parse(b)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return &FieldError{"config.api_base", "URL"}
	}
	return nil
}
