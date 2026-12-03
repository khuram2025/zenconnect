package core

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"time"

	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

// ---------------------------------------------------------------------------
// Bot
// ---------------------------------------------------------------------------

// handoverRe matches a request for a person, as whole words so that "personal"
// or "شخصي" do not hand over. Arabic words may carry the common prefixes and plural.
var handoverRe = regexp.MustCompile(`(?i)(?:^|[^\p{L}])(?:` +
	`agents?|human|person|representative|operator|someone real|real person|live chat|` +
	`(?:و|ال|لل|بال|وال)?(?:موظف|ممثل|انسان|إنسان)(?:ين|ة)?|خدمة العملاء|شخص حقيقي` +
	`)(?:[^\p{L}]|$)`)

// WantsHuman reports whether the customer asked for a person (the bot hands over at once).
func WantsHuman(text string) bool { return handoverRe.MatchString(text) }

// botTurn answers the latest customer message with the AI bot, or hands over.
func (s *Service) botTurn(ctx context.Context, tid, convID string) {
	unlock := s.locks.lock(convID)
	defer unlock()
	var c model.Conversation
	var acct model.Account
	var history []model.Message
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		if c, err = tx.Conversation(ctx, convID); err != nil {
			return err
		}
		if acct, err = tx.Account(ctx, c.AccountID); err != nil {
			return err
		}
		history, err = tx.RecentMessages(ctx, convID, 20)
		return err
	})
	if err != nil || c.Status != model.StatusBot {
		return
	}
	// Only answer when the newest message is the customer's.
	if len(history) == 0 || history[len(history)-1].Author != "customer" {
		return
	}
	r := Routing(acct)
	cfg := model.BotConfig{}
	if r.Bot != nil {
		cfg = *r.Bot
	}
	if cfg.MaxTurns <= 0 {
		cfg.MaxTurns = 6
	}
	last := history[len(history)-1].Text
	res := BotResult{Handover: true, Reason: "customer_asked"}
	switch {
	case s.Bot == nil || !cfg.Enabled:
		res.Reason = "bot_disabled"
	case WantsHuman(last):
	case c.BotTurns >= cfg.MaxTurns:
		res.Reason = "max_turns"
	default:
		bctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		res, err = s.Bot.Reply(bctx, tid, cfg, c, history)
		cancel()
		if err != nil {
			s.log().Warn("bot unavailable, handing over", "conversation_id", convID, "err", err)
			res = BotResult{Handover: true, Reason: "bot_error"}
		}
	}
	if res.Text != "" {
		if _, err := s.systemMessage(ctx, tid, convID, "bot", res.Text); err != nil {
			s.log().Warn("bot reply", "conversation_id", convID, "err", err)
		}
	}
	var prev string
	err = s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		cc, err := tx.LockConversation(ctx, convID)
		if err != nil {
			return err
		}
		if cc.Status != model.StatusBot {
			return ErrState
		}
		prev = cc.Status
		cc.BotTurns++
		if res.Handover {
			cc.Status = model.StatusQueued
		}
		c = cc
		return tx.SaveConversation(ctx, cc)
	})
	if err != nil {
		return
	}
	if res.Handover {
		s.log().Info("bot handed over", "conversation_id", convID, "reason", res.Reason)
		s.statusChanged(ctx, c, prev)
		s.enqueue(ctx, tid, convID, enqueueOpts{announce: true})
	}
}

// ---------------------------------------------------------------------------
// Outbound delivery
// ---------------------------------------------------------------------------

func (s *Service) deliveryTTL() time.Duration {
	if s.DeliveryTTL > 0 {
		return s.DeliveryTTL
	}
	return 24 * time.Hour
}

// Backoff is the delay before attempt n+1 (n >= 1): 5 s doubling to at most 15 minutes.
func Backoff(n int) time.Duration {
	d := 5 * time.Second
	for i := 1; i < n && d < 15*time.Minute; i++ {
		d *= 2
	}
	if d > 15*time.Minute {
		d = 15 * time.Minute
	}
	return d
}

// Deliver tries to send one queued outbound message now.
func (s *Service) Deliver(ctx context.Context, tid, msgID string) {
	var c model.Conversation
	var m model.Message
	changed := false
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		m, err = tx.LockMessage(ctx, msgID)
		if err != nil {
			return err
		}
		if m.Status != model.MsgQueued {
			return nil
		}
		if c, err = tx.Conversation(ctx, m.ConversationID); err != nil {
			return err
		}
		acct, err := tx.Account(ctx, m.AccountID)
		if err != nil {
			return err
		}
		cust, err := tx.Customer(ctx, c.CustomerID)
		if err != nil {
			return err
		}
		ad := s.Adapters[c.Channel]
		var ext string
		var sendErr error
		if ad == nil {
			sendErr = Permanent(errors.New("no adapter for channel " + c.Channel))
		} else if !acct.Enabled {
			sendErr = errors.New("account is disabled")
		} else {
			sec := map[string]string{}
			if len(acct.SecretCT) > 0 {
				if sec, err = s.Box.Open(tid, acct.ID, acct.SecretKeyID, acct.SecretCT); err != nil {
					sendErr = Permanent(err)
				}
			}
			if sendErr == nil {
				var threadIDs []string
				var replyTo string
				if c.Channel == model.ChannelEmail {
					threadIDs, replyTo = s.threadIDs(ctx, tx, c.ID, m.ID)
				}
				sctx, cancel := context.WithTimeout(ctx, 30*time.Second)
				ext, sendErr = ad.Send(sctx, Delivery{Account: acct, Secrets: sec, Conversation: c, Customer: cust, Message: m, ThreadIDs: threadIDs, ReplyTo: replyTo})
				cancel()
			}
		}
		now := s.now()
		m.Attempts++
		switch {
		case sendErr == nil:
			m.Status, m.Error, m.ExternalID, m.NextAttemptAt = model.MsgSent, "", ext, nil
		case isPermanent(sendErr) || now.Sub(m.CreatedAt) > s.deliveryTTL():
			m.Status, m.Error, m.NextAttemptAt = model.MsgFailed, sendErr.Error(), nil
		default:
			m.Error, m.NextAttemptAt = sendErr.Error(), tp(now.Add(Backoff(m.Attempts)))
		}
		if sendErr != nil {
			s.log().Warn("delivery failed", "message_id", m.ID, "channel", c.Channel, "attempt", m.Attempts,
				"final", m.Status == model.MsgFailed, "err", sendErr)
		}
		changed = m.Status != model.MsgQueued
		return tx.SetMessageDelivery(ctx, m.ID, m.Status, m.ExternalID, m.Error, m.Attempts, m.NextAttemptAt)
	})
	if err != nil {
		if !errors.Is(err, store.ErrNotFound) {
			s.log().Warn("deliver", "message_id", msgID, "err", err)
		}
		return
	}
	if changed {
		s.messageStatusEvent(ctx, c, m)
	}
}

func isPermanent(err error) bool {
	var p *PermanentError
	return errors.As(err, &p)
}

// threadIDs lists the provider ids (Message-IDs) of the conversation's earlier messages
// and the address of the customer's latest email.
func (s *Service) threadIDs(ctx context.Context, tx *store.Tx, convID, exclude string) ([]string, string) {
	msgs, err := tx.RecentMessages(ctx, convID, 50)
	if err != nil {
		return nil, ""
	}
	var out []string
	from := ""
	for _, m := range msgs {
		if m.ID != exclude && m.ExternalID != "" {
			out = append(out, m.ExternalID)
		}
		if m.Direction == "in" {
			var mc model.MessageContent
			if json.Unmarshal(m.Content, &mc) == nil && mc.From != "" {
				from = mc.From
			}
		}
	}
	return out, from
}

// MessageStatus applies a provider status report (WhatsApp sent/delivered/read/failed).
func (s *Service) MessageStatus(ctx context.Context, tid, accountID, externalID, status, errText string) error {
	var c model.Conversation
	var m model.Message
	var changed bool
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		m, changed, err = tx.MessageStatusByExternalID(ctx, accountID, externalID, status, errText)
		if err != nil || !changed {
			return err
		}
		c, err = tx.Conversation(ctx, m.ConversationID)
		return err
	})
	if err == nil && changed {
		s.messageStatusEvent(ctx, c, m)
	}
	if errors.Is(err, store.ErrNotFound) {
		return nil // a status for a message we did not send (another system on the same number)
	}
	return err
}

// ---------------------------------------------------------------------------
// Background loops
// ---------------------------------------------------------------------------

// RunOutbox delivers due messages until ctx ends.
func (s *Service) RunOutbox(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		s.OutboxOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// OutboxOnce delivers the messages that are due now.
func (s *Service) OutboxOnce(ctx context.Context) {
	refs, err := s.Store.DueOutbox(ctx, 100)
	if err != nil {
		if ctx.Err() == nil {
			s.log().Warn("outbox scan", "err", err)
		}
		return
	}
	for _, r := range refs {
		s.Deliver(ctx, r.TenantID, r.ID)
	}
}

// RunTimers handles expired offers, idle chats and backlog retries until ctx ends.
func (s *Service) RunTimers(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		s.TimersOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// BacklogRetry is how long a backlog conversation waits before the ACD is asked again.
var BacklogRetry = 60 * time.Second

// TimersOnce runs one pass of the timer work.
func (s *Service) TimersOnce(ctx context.Context) {
	now := s.now()
	refs, err := s.Store.DueConversations(ctx, now.Add(-5*time.Minute), now.Add(-BacklogRetry), 200)
	if err != nil {
		if ctx.Err() == nil {
			s.log().Warn("timer scan", "err", err)
		}
		return
	}
	for _, r := range refs {
		s.timer(ctx, r.TenantID, r.ID)
	}
}

func (s *Service) timer(ctx context.Context, tid, convID string) {
	var c model.Conversation
	var acct model.Account
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		if c, err = tx.Conversation(ctx, convID); err != nil {
			return err
		}
		acct, err = tx.Account(ctx, c.AccountID)
		return err
	})
	if err != nil {
		return
	}
	now := s.now()
	if c.Status == model.StatusOffered && c.OfferExpiresAt != nil && !c.OfferExpiresAt.After(now) {
		_ = s.declineOffer(ctx, tid, convID, c.OfferAttempt, "timeout", nil)
		return
	}
	r := Routing(acct)
	if c.Status != model.StatusClosed && c.Channel != model.ChannelEmail && c.LastMessageAt != nil &&
		now.Sub(*c.LastMessageAt) >= time.Duration(r.IdleCloseMins)*time.Minute {
		_, _ = s.closeConv(ctx, tid, convID, model.ClosedExpired, nil, CloseRequest{})
		return
	}
	if c.Status == model.StatusBacklog && now.Sub(c.UpdatedAt) >= BacklogRetry {
		s.touch(ctx, tid, convID)
		s.enqueue(ctx, tid, convID, enqueueOpts{})
	}
}

// touch bumps updated_at so a backlog retry is spaced out even if the ACD stays away.
func (s *Service) touch(ctx context.Context, tid, convID string) {
	_ = s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		c, err := tx.LockConversation(ctx, convID)
		if err != nil {
			return err
		}
		return tx.SaveConversation(ctx, c)
	})
}
