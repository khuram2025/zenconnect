package store

import (
	"fmt"
	"strings"
)

// Settings is a tenant's conversation-intelligence configuration
// (insight_settings.settings). Missing fields take defaults.
type Settings struct {
	// Mode: "live" (transcribe calls while they happen; copilot on),
	// "post_call" (transcribe the recording after the call; no copilot),
	// "off".
	Mode          string   `json:"mode"`
	Languages     []string `json:"languages"`
	RetentionDays int      `json:"retention_days"`
	// OnPremOnly keeps audio and text away from cloud speech providers
	// (the AI gateway enforces the same for models with its own setting).
	OnPremOnly        bool               `json:"on_prem_only"`
	ModelSuggestions  bool               `json:"model_suggestions"`
	Dispositions      []Disposition      `json:"dispositions"`
	EscalationPhrases []string           `json:"escalation_phrases"`
	CompliancePrompts []CompliancePrompt `json:"compliance_prompts"`
	// QARequiresReview keeps AI evaluations provisional until a person
	// reviews them (recommended for EU tenants).
	QARequiresReview    bool    `json:"qa_requires_review"`
	NegativeSentimentAt float64 `json:"negative_sentiment_at"`
	SilenceAlertSeconds int     `json:"silence_alert_seconds"`
}

// Disposition is a wrap-up code.
type Disposition struct {
	Code     string   `json:"code"`
	Label    string   `json:"label"`
	Keywords []string `json:"keywords,omitempty"`
}

// CompliancePrompt reminds the agent to say something (a recording
// disclosure, identity check) within a time limit.
type CompliancePrompt struct {
	ID            string   `json:"id"`
	Label         string   `json:"label"`
	Phrases       []string `json:"phrases"`
	WithinSeconds int      `json:"within_seconds"`
}

// DefaultSettings are used for tenants without a row.
func DefaultSettings() Settings {
	return Settings{
		Mode:             "live",
		Languages:        []string{"en", "ar"},
		RetentionDays:    90,
		ModelSuggestions: true,
		Dispositions: []Disposition{
			{Code: "resolved", Label: "Resolved", Keywords: []string{"resolved", "fixed", "sorted", "working now", "تم الحل", "انحلت", "اشتغل"}},
			{Code: "follow_up", Label: "Follow-up needed", Keywords: []string{"call you back", "engineer", "technician", "visit", "follow up", "within 24 hours", "نتصل فيك", "فني", "زيارة"}},
			{Code: "escalated", Label: "Escalated", Keywords: []string{"escalate", "supervisor", "manager", "retention", "تصعيد", "المدير", "المشرف"}},
			{Code: "information", Label: "Information given", Keywords: []string{"balance", "opening hours", "price", "how to", "رصيد", "سعر", "دوام"}},
			{Code: "sale", Label: "Sale", Keywords: []string{"upgrade", "new plan", "subscribe", "order placed", "ترقية", "اشتراك"}},
			{Code: "other", Label: "Other"},
		},
		EscalationPhrases: []string{"cancel my contract", "cancel the contract", "cancel my account", "cancel my subscription",
			"speak to a manager", "speak to your manager", "speak to a supervisor", "make a complaint", "file a complaint",
			"lawyer", "legal action", "court", "regulator", "social media", "switch provider", "leave you",
			"ابغى الغي", "أبغى ألغي", "الغاء العقد", "إلغاء الاشتراك", "ابي المدير", "أبي المدير", "المشرف", "شكوى", "محامي", "المحكمة", "هيئة الاتصالات"},
		CompliancePrompts: []CompliancePrompt{
			{ID: "recording_disclosure", Label: "Tell the customer the call is recorded",
				Phrases:       []string{"call is recorded", "call may be recorded", "being recorded", "recorded for quality", "المكالمة مسجلة", "يتم تسجيل المكالمة", "المكالمة قد تكون مسجلة"},
				WithinSeconds: 60},
		},
		NegativeSentimentAt: -0.5,
		SilenceAlertSeconds: 30,
	}
}

// Fill puts defaults into zero fields.
func (s *Settings) Fill() {
	d := DefaultSettings()
	if s.Mode == "" {
		s.Mode = d.Mode
	}
	if len(s.Languages) == 0 {
		s.Languages = d.Languages
	}
	if s.RetentionDays == 0 {
		s.RetentionDays = d.RetentionDays
	}
	if s.Dispositions == nil {
		s.Dispositions = d.Dispositions
	}
	if s.EscalationPhrases == nil {
		s.EscalationPhrases = d.EscalationPhrases
	}
	if s.CompliancePrompts == nil {
		s.CompliancePrompts = d.CompliancePrompts
	}
	if s.NegativeSentimentAt == 0 {
		s.NegativeSentimentAt = d.NegativeSentimentAt
	}
	if s.SilenceAlertSeconds == 0 {
		s.SilenceAlertSeconds = d.SilenceAlertSeconds
	}
}

// Validate checks settings after Fill.
func (s *Settings) Validate() error {
	var errs []string
	switch s.Mode {
	case "live", "post_call", "off":
	default:
		errs = append(errs, "mode: live, post_call or off")
	}
	if len(s.Languages) > 10 {
		errs = append(errs, "languages: at most 10")
	}
	if s.RetentionDays < 1 || s.RetentionDays > 3650 {
		errs = append(errs, "retention_days: 1-3650")
	}
	if len(s.Dispositions) > 100 {
		errs = append(errs, "dispositions: at most 100")
	}
	seen := map[string]bool{}
	for i, d := range s.Dispositions {
		if d.Code == "" || len(d.Code) > 60 || seen[d.Code] {
			errs = append(errs, fmt.Sprintf("dispositions[%d].code: unique, 1-60 characters", i))
		}
		seen[d.Code] = true
	}
	if len(s.EscalationPhrases) > 200 {
		errs = append(errs, "escalation_phrases: at most 200")
	}
	for i, p := range s.CompliancePrompts {
		if p.ID == "" || len(p.Phrases) == 0 || p.WithinSeconds <= 0 {
			errs = append(errs, fmt.Sprintf("compliance_prompts[%d]: id, phrases and within_seconds are required", i))
		}
	}
	if s.NegativeSentimentAt < -1 || s.NegativeSentimentAt > 0 {
		errs = append(errs, "negative_sentiment_at: -1 to 0")
	}
	if s.SilenceAlertSeconds < 5 || s.SilenceAlertSeconds > 600 {
		errs = append(errs, "silence_alert_seconds: 5-600")
	}
	if len(errs) > 0 {
		return fmt.Errorf("%s", strings.Join(errs, "; "))
	}
	return nil
}
