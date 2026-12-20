package core

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/khuram2025/zenconnect/services/channels/internal/events"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

// Satisfaction surveys (build plan P1-03, migration 078).
//
// When a messaging conversation closes and its account has survey.enabled, the customer gets one question:
// a 1-5 score. A reply that is only a score (also Arabic digits or stars) is the answer and does not reopen the
// conversation; STOP / توقف opts the customer out of every survey on every channel. Any other reply reopens
// the conversation as before. The voice agent reports AI-handled calls through RecordVoiceSurvey.

const (
	defaultQuestion   = "How happy are you with the help you got today? Reply with a number from 1 (not happy) to 5 (very happy). Reply STOP to get no more surveys."
	defaultQuestionAR = "ما مدى رضاك عن المساعدة التي حصلت عليها اليوم؟ أرسل رقماً من 1 (غير راضٍ) إلى 5 (راضٍ جداً). أرسل «توقف» لإيقاف الاستبيانات."
	defaultThanks     = "Thank you for your feedback."
	defaultThanksAR   = "شكراً لتقييمك."
	optOutText        = "You will not get any more surveys from us."
	optOutTextAR      = "لن تصلك استبيانات منا بعد الآن."
)

// Channels that get the question in the conversation itself.
var surveyChannels = map[string]bool{
	model.ChannelChat: true, model.ChannelWhatsApp: true, model.ChannelSMS: true,
	model.ChannelMessenger: true, model.ChannelInstagram: true, model.ChannelTelegram: true,
}

var (
	scoreRe  = regexp.MustCompile(`^([1-5])(?:\s*(?:/|من|out of)\s*5)?\s*(?:stars?|نجوم|نجمة|points?)?$`)
	optOutRe = regexp.MustCompile(`^(stop|stop surveys?|unsubscribe|no more surveys?|opt ?out|توقف|توقف عن الاستبيانات?|إيقاف|ايقاف|الغاء|إلغاء|لا اريد|لا أريد)$`)
)

// ParseSurveyReply reads a reply to the survey question: a score 1-5, or an opt-out. ok=false for anything
// else (the reply is then an ordinary message).
func ParseSurveyReply(text string) (score int, optOut, ok bool) {
	t := strings.TrimSpace(strings.ToLower(text))
	t = strings.Map(func(r rune) rune {
		switch {
		case r >= '٠' && r <= '٩':
			return '0' + (r - '٠')
		case r >= '۰' && r <= '۹':
			return '0' + (r - '۰')
		case r >= '０' && r <= '９':
			return '0' + (r - '０')
		case r == '‏' || r == '‎' || r == 'ـ':
			return -1
		}
		return r
	}, t)
	t = strings.TrimFunc(t, func(r rune) bool { return unicode.IsPunct(r) || unicode.IsSpace(r) })
	t = strings.Join(strings.Fields(t), " ")
	if t == "" {
		return 0, false, false
	}
	if n := strings.Count(t, "⭐"); n > 0 && strings.Trim(t, "⭐ ️") == "" {
		if n <= 5 {
			return n, false, true
		}
		return 0, false, false
	}
	if m := scoreRe.FindStringSubmatch(t); m != nil {
		return int(m[1][0] - '0'), false, true
	}
	if optOutRe.MatchString(t) {
		return 0, true, true
	}
	return 0, false, false
}

func surveyConfig(r model.Routing) (model.SurveyConfig, bool) {
	if r.Survey == nil || !r.Survey.Enabled {
		return model.SurveyConfig{}, false
	}
	c := *r.Survey
	if c.AnswerHours <= 0 {
		c.AnswerHours = 24
	}
	return c, true
}

func pickText(lang, en, ar, defEN, defAR string) string {
	if strings.HasPrefix(lang, "ar") {
		if ar != "" {
			return ar
		}
		if en == "" {
			return defAR
		}
		return en
	}
	if en != "" {
		return en
	}
	return defEN
}

// handledBy says who a closed conversation was rated for: the last person, else the chat bot.
func handledBy(c model.Conversation) (string, bool) {
	switch {
	case c.AgentID != "" || c.UserID != "":
		return "agent", true
	case c.BotTurns > 0:
		return "chat_bot", true
	}
	return "", false
}

// sendSurvey asks the closed conversation's customer for a score when the account wants it. Nothing is sent
// when the conversation had no answer from a person or the bot, the customer opted out, it already has a
// survey, or the channel cannot carry the message now (WhatsApp outside 24 hours).
func (s *Service) sendSurvey(ctx context.Context, c model.Conversation, acct model.Account) {
	cfg, on := surveyConfig(Routing(acct))
	if !on || !surveyChannels[c.Channel] {
		return
	}
	who, ok := handledBy(c)
	if !ok {
		return
	}
	now := s.now()
	exp := now.Add(time.Duration(cfg.AnswerHours) * time.Hour)
	var created bool
	err := s.Store.InTenant(ctx, c.TenantID, func(tx *store.Tx) error {
		if out, err := tx.SurveysOptedOut(ctx, c.CustomerID); err != nil || out {
			return err
		}
		sv := model.Survey{Channel: c.Channel, ConversationID: c.ID, CustomerID: c.CustomerID, HandledBy: who,
			AgentID: c.AgentID, UserID: c.UserID, QueueID: c.QueueID, QueueName: c.QueueName, Language: c.Language,
			Status: model.SurveySent, SentAt: now, ExpiresAt: &exp}
		_, ok, err := tx.InsertSurvey(ctx, sv)
		created = ok
		return err
	})
	if err != nil {
		s.Log.Warn("survey: store", "conversation", c.ID, "err", err)
		return
	}
	if !created {
		return
	}
	q := pickText(c.Language, cfg.Question, cfg.QuestionAR, defaultQuestion, defaultQuestionAR)
	if _, err := s.systemMessage(ctx, c.TenantID, c.ID, "system", q); err != nil {
		// Not deliverable (e.g. WhatsApp's 24-hour window): the survey never reached the customer.
		_ = s.Store.InTenant(ctx, c.TenantID, func(tx *store.Tx) error {
			sv, err := tx.SurveyFor(ctx, c.Channel, c.ID)
			if err != nil {
				return err
			}
			return tx.SetSurveyStatus(ctx, sv.ID, model.SurveyExpired)
		})
		return
	}
	s.publish(ctx, c.TenantID, "survey_sent", c, map[string]any{
		"conversation_id": c.ID, "channel": c.Channel, "handled_by": who, "agent_id": nullable(c.AgentID),
		"queue_id": nullable(c.QueueID), "queue_name": nullable(c.QueueName),
	})
}

// surveyReply is an inbound message that answers an open survey.
type surveyReply struct {
	survey model.Survey
	score  int
	optOut bool
}

// matchSurveyReply checks, inside Receive's transaction, whether a message to a closed conversation answers
// its open survey.
func (s *Service) matchSurveyReply(ctx context.Context, tx *store.Tx, c model.Conversation, text string, now time.Time) (*surveyReply, error) {
	score, optOut, ok := ParseSurveyReply(text)
	if !ok {
		return nil, nil
	}
	sv, err := tx.OpenSurvey(ctx, c.Channel, c.ID, now)
	if errors.Is(err, store.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if optOut {
		at := now
		if err := tx.SetSurveysOptOut(ctx, c.CustomerID, &at); err != nil {
			return nil, err
		}
		if err := tx.SetSurveyStatus(ctx, sv.ID, model.SurveyDeclined); err != nil {
			return nil, err
		}
	} else if err := tx.AnswerSurvey(ctx, sv.ID, score, now); err != nil {
		return nil, err
	}
	return &surveyReply{survey: sv, score: score, optOut: optOut}, nil
}

// afterSurveyReply thanks the customer and publishes the answer.
func (s *Service) afterSurveyReply(ctx context.Context, c model.Conversation, acct model.Account, r surveyReply) {
	cfg, _ := surveyConfig(Routing(acct))
	text := pickText(c.Language, cfg.Thanks, cfg.ThanksAR, defaultThanks, defaultThanksAR)
	if r.optOut {
		text = pickText(c.Language, "", "", optOutText, optOutTextAR)
		s.publish(ctx, c.TenantID, "survey_opted_out", c, map[string]any{"conversation_id": c.ID, "channel": c.Channel, "customer_id": c.CustomerID})
	} else {
		s.publish(ctx, c.TenantID, "survey_answered", c, map[string]any{
			"conversation_id": c.ID, "channel": c.Channel, "score": r.score, "handled_by": r.survey.HandledBy,
			"agent_id": nullable(r.survey.AgentID), "user_id": nullable(r.survey.UserID), "ai_agent_id": nullable(r.survey.AIAgentID),
			"queue_id": nullable(r.survey.QueueID), "queue_name": nullable(r.survey.QueueName),
		})
	}
	_, _ = s.systemMessage(ctx, c.TenantID, c.ID, "system", text)
}

// VoiceSurvey is what the voice agent reports for an AI-handled call.
type VoiceSurvey struct {
	CallID    string `json:"call_id"`
	Caller    string `json:"caller"` // E.164 caller number, to find the customer and their opt-out
	AIAgentID string `json:"ai_agent_id"`
	QueueID   string `json:"queue_id"`
	QueueName string `json:"queue_name"`
	Language  string `json:"language"`
	// Score 1-5, or Declined (the caller said no or did not answer), or OptOut (never ask again).
	Score    *int `json:"score"`
	Declined bool `json:"declined"`
	OptOut   bool `json:"opt_out"`
}

// MayAskCaller says whether the voice agent may ask this caller (not opted out, call not surveyed yet).
func (s *Service) MayAskCaller(ctx context.Context, tid, caller, callID string) (bool, error) {
	ok := true
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		if callID != "" {
			if _, err := tx.SurveyFor(ctx, "voice", callID); err == nil {
				ok = false
				return nil
			} else if !errors.Is(err, store.ErrNotFound) {
				return err
			}
		}
		id, err := NormalizeIdentity(model.Identity{Kind: model.IdentPhone, Value: caller})
		if err != nil {
			return nil // a withheld or internal number: nobody to look up, nobody opted out
		}
		cust, err := tx.CustomerByIdentity(ctx, id)
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		out, err := tx.SurveysOptedOut(ctx, cust)
		ok = !out
		return err
	})
	return ok, err
}

// RecordVoiceSurvey stores the answer the voice agent collected at the end of an AI-handled call.
func (s *Service) RecordVoiceSurvey(ctx context.Context, tid string, v VoiceSurvey) (model.Survey, bool, error) {
	if v.CallID == "" || len(v.CallID) > 100 {
		return model.Survey{}, false, &FieldError{"call_id", "required, at most 100 characters"}
	}
	if v.AIAgentID == "" || len(v.AIAgentID) > 100 {
		return model.Survey{}, false, &FieldError{"ai_agent_id", "required, at most 100 characters"}
	}
	n := 0
	if v.Score != nil {
		n++
		if *v.Score < 1 || *v.Score > 5 {
			return model.Survey{}, false, &FieldError{"score", "1 to 5"}
		}
	}
	if v.Declined {
		n++
	}
	if v.OptOut {
		n++
	}
	if n != 1 {
		return model.Survey{}, false, &FieldError{"score", "exactly one of score, declined or opt_out"}
	}
	if len(v.QueueID) > 100 || len(v.QueueName) > 200 || len(v.Language) > 20 {
		return model.Survey{}, false, &FieldError{"queue_name", "too long"}
	}
	now := s.now()
	var out model.Survey
	var created bool
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		custID := ""
		if id, err := NormalizeIdentity(model.Identity{Kind: model.IdentPhone, Value: v.Caller}); err == nil {
			if c, err := tx.CustomerByIdentity(ctx, id); err == nil {
				custID = c
			} else if !errors.Is(err, store.ErrNotFound) {
				return err
			} else if v.OptOut {
				// Keep the opt-out: the caller becomes a customer with this number.
				if custID, _, err = tx.FindOrCreateCustomer(ctx, events.UUIDv7(), id, "", v.Language); err != nil {
					return err
				}
			}
		}
		if custID != "" && !v.OptOut {
			if opted, err := tx.SurveysOptedOut(ctx, custID); err != nil {
				return err
			} else if opted {
				return &FieldError{"caller", "this caller opted out of surveys"}
			}
		}
		sv := model.Survey{Channel: "voice", ConversationID: v.CallID, CustomerID: custID, HandledBy: "ai_agent",
			AIAgentID: v.AIAgentID, QueueID: v.QueueID, QueueName: v.QueueName, Language: v.Language, SentAt: now}
		switch {
		case v.Score != nil:
			sv.Status, sv.Score, sv.AnsweredAt = model.SurveyAnswered, v.Score, &now
		default:
			sv.Status = model.SurveyDeclined
		}
		var err error
		out, created, err = tx.InsertSurvey(ctx, sv)
		if err != nil {
			return err
		}
		if v.OptOut && custID != "" {
			return tx.SetSurveysOptOut(ctx, custID, &now)
		}
		return nil
	})
	if err == nil && created && out.Status == model.SurveyAnswered {
		s.Bus.Publish(ctx, tid, "conversation.survey_answered", v.CallID, "call/"+v.CallID, map[string]any{
			"call_id": v.CallID, "channel": "voice", "score": *out.Score, "handled_by": "ai_agent", "ai_agent_id": v.AIAgentID,
			"queue_id": nullable(v.QueueID), "queue_name": nullable(v.QueueName),
		})
	}
	return out, created, err
}
