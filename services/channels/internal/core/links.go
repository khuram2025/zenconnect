package core

import (
	"context"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/khuram2025/zenconnect/services/channels/internal/events"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

// Chat links (053, ADR 0009 section 12): a branded hosted chat page at /l/<alias> for one
// queue or department. It asks for a name and an e-mail before the first message. A link is
// private until an admin publishes it.

var (
	aliasRe     = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$`)
	linkColorRe = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)
	linkLangRe  = regexp.MustCompile(`^[a-z]{2,3}$`)
	uuidRe      = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
)

// ReservedAliases cannot be used: they would read as part of the product, or are words a
// phishing page would want.
var ReservedAliases = map[string]bool{
	"admin": true, "api": true, "app": true, "assets": true, "auth": true, "console": true, "health": true,
	"healthz": true, "help": true, "l": true, "login": true, "logout": true, "metrics": true, "password": true,
	"public": true, "readyz": true, "reset": true, "root": true, "setup": true, "signin": true, "signup": true,
	"sso": true, "static": true, "system": true, "webhooks": true, "widget": true, "widgets": true, "www": true,
	"zenconnect": true,
}

// LinkInput creates or updates a chat link (absent fields keep their value on update).
type LinkInput struct {
	AccountID    *string    `json:"account_id"`
	Alias        *string    `json:"alias"`
	TargetType   *string    `json:"target_type"`
	QueueName    *string    `json:"queue_name"`
	DepartmentID *string    `json:"department_id"`
	Title        *string    `json:"title"`
	Subtitle     *string    `json:"subtitle"`
	GreetingText *string    `json:"greeting_text"`
	Color        *string    `json:"color"`
	Language     *string    `json:"language"`
	Published    *bool      `json:"published"`
	ExpiresAt    *time.Time `json:"expires_at"`
	// ClearExpiry removes expires_at (JSON null cannot be told apart from absent).
	ClearExpiry bool `json:"clear_expiry"`
}

// plainText refuses control characters and markup brackets in text shown on the public page.
func plainText(field, v string, min, max int) (string, error) {
	v = strings.TrimSpace(v)
	if n := len([]rune(v)); n < min || n > max {
		if min > 0 {
			return "", &FieldError{field, "1-" + itoa(max) + " characters"}
		}
		return "", &FieldError{field, "at most " + itoa(max) + " characters"}
	}
	for _, r := range v {
		if (unicode.IsControl(r) && r != '\n') || r == '<' || r == '>' {
			return "", &FieldError{field, "plain text only"}
		}
	}
	return v, nil
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for ; n > 0; n /= 10 {
		b = append([]byte{byte('0' + n%10)}, b...)
	}
	return string(b)
}

func (s *Service) applyLink(ctx context.Context, tx *store.Tx, l *model.ChatLink, in LinkInput) error {
	if in.AccountID != nil {
		if !uuidRe.MatchString(*in.AccountID) {
			return &FieldError{"account_id", "a web chat account id"}
		}
		a, err := tx.Account(ctx, *in.AccountID)
		if err != nil || a.Kind != model.ChannelChat {
			return &FieldError{"account_id", "a web chat account id"}
		}
		l.AccountID = a.ID
	}
	if in.Alias != nil {
		v := strings.ToLower(strings.TrimSpace(*in.Alias))
		if !aliasRe.MatchString(v) || strings.Contains(v, "--") {
			return &FieldError{"alias", "3-48 lowercase letters, digits and single inner hyphens"}
		}
		if ReservedAliases[v] {
			return &FieldError{"alias", "this alias is reserved"}
		}
		l.Alias = v
	}
	if in.TargetType != nil {
		if *in.TargetType != "queue" && *in.TargetType != "department" {
			return &FieldError{"target_type", "queue or department"}
		}
		l.TargetType = *in.TargetType
	}
	if in.QueueName != nil {
		if !queueNameRe.MatchString(*in.QueueName) {
			return &FieldError{"queue_name", "an ACD queue name (lowercase letters, digits, _)"}
		}
		l.QueueName = *in.QueueName
	}
	if in.DepartmentID != nil {
		l.DepartmentID = *in.DepartmentID
	}
	if l.TargetType == "queue" {
		l.DepartmentID = ""
	} else if l.TargetType == "department" {
		if !uuidRe.MatchString(l.DepartmentID) {
			return &FieldError{"department_id", "required for a department link"}
		}
		if ok, err := tx.DepartmentExists(ctx, l.DepartmentID); err != nil {
			return err
		} else if !ok {
			return &FieldError{"department_id", "no such department"}
		}
	}
	var err error
	if in.Title != nil {
		if l.Title, err = plainText("title", *in.Title, 1, 80); err != nil {
			return err
		}
	}
	if in.Subtitle != nil {
		if l.Subtitle, err = plainText("subtitle", *in.Subtitle, 0, 160); err != nil {
			return err
		}
	}
	if in.GreetingText != nil {
		if l.GreetingText, err = plainText("greeting_text", *in.GreetingText, 0, 500); err != nil {
			return err
		}
	}
	if in.Color != nil {
		if !linkColorRe.MatchString(*in.Color) {
			return &FieldError{"color", "a #rrggbb colour"}
		}
		l.Color = strings.ToLower(*in.Color)
	}
	if in.Language != nil {
		if *in.Language != "" && !linkLangRe.MatchString(*in.Language) {
			return &FieldError{"language", "a two or three letter language code"}
		}
		l.Language = *in.Language
	}
	if in.ClearExpiry {
		l.ExpiresAt = nil
	} else if in.ExpiresAt != nil {
		t := in.ExpiresAt.UTC()
		l.ExpiresAt = &t
	}
	if in.Published != nil {
		if *in.Published && !l.Published {
			l.PublishedAt = tp(s.now())
		}
		if !*in.Published {
			l.PublishedAt = nil
		}
		l.Published = *in.Published
	}
	switch {
	case l.AccountID == "":
		return &FieldError{"account_id", "required"}
	case l.Alias == "":
		return &FieldError{"alias", "required"}
	case l.TargetType == "":
		return &FieldError{"target_type", "required"}
	case l.QueueName == "":
		return &FieldError{"queue_name", "required"}
	case l.Title == "":
		return &FieldError{"title", "required"}
	case l.Published && l.ExpiresAt != nil && !l.ExpiresAt.After(s.now()):
		return &FieldError{"expires_at", "a published link must expire in the future"}
	}
	return nil
}

// CreateLink adds a chat link. It is never published unless the request says so.
func (s *Service) CreateLink(ctx context.Context, tid, createdBy string, in LinkInput) (model.ChatLink, error) {
	l := model.ChatLink{ID: events.UUIDv7(), TenantID: tid, Color: "#2563eb", CreatedBy: createdBy}
	if in.TargetType == nil {
		q := "queue"
		in.TargetType = &q
	}
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		if err := s.applyLink(ctx, tx, &l, in); err != nil {
			return err
		}
		if err := tx.InsertChatLink(ctx, l); err != nil {
			return err
		}
		var err error
		l, err = tx.ChatLink(ctx, l.ID)
		return err
	})
	return l, err
}

// UpdateLink changes a chat link.
func (s *Service) UpdateLink(ctx context.Context, tid, id string, in LinkInput) (model.ChatLink, error) {
	var l model.ChatLink
	err := s.Store.InTenant(ctx, tid, func(tx *store.Tx) error {
		var err error
		if l, err = tx.ChatLink(ctx, id); err != nil {
			return err
		}
		if err := s.applyLink(ctx, tx, &l, in); err != nil {
			return err
		}
		if err := tx.SaveChatLink(ctx, l); err != nil {
			return err
		}
		l, err = tx.ChatLink(ctx, id)
		return err
	})
	return l, err
}
