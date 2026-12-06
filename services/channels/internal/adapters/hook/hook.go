// Package hook holds what every provider webhook needs: finding the account
// from the unguessable key in the URL, reading its secrets and the body.
package hook

import (
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"

	"github.com/khuram2025/zenconnect/services/channels/internal/core"
	"github.com/khuram2025/zenconnect/services/channels/internal/model"
	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

// MaxBody bounds a webhook delivery.
const MaxBody = 3 << 20

var keyRe = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

// Account resolves /webhooks/<kind>/{key} to the enabled account and its
// secrets, answering 404/503 itself when it can't.
func Account(svc *core.Service, log *slog.Logger, kind string, w http.ResponseWriter, r *http.Request) (model.Account, map[string]string, bool) {
	key := r.PathValue("key")
	if !keyRe.MatchString(key) {
		http.NotFound(w, r)
		return model.Account{}, nil, false
	}
	ref, err := svc.Store.AccountByPublicKey(r.Context(), kind, key)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			http.NotFound(w, r)
		} else {
			log.Error(kind+" webhook account lookup", "err", err)
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
		}
		return model.Account{}, nil, false
	}
	var acct model.Account
	if err := svc.Store.InTenant(r.Context(), ref.TenantID, func(tx *store.Tx) error {
		var err error
		acct, err = tx.Account(r.Context(), ref.ID)
		return err
	}); err != nil {
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
		return acct, nil, false
	}
	sec, err := svc.AccountSecrets(acct)
	if err != nil {
		log.Error(kind+" webhook secrets", "account_id", acct.ID, "err", err)
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
		return acct, nil, false
	}
	return acct, sec, true
}

// Body reads a bounded request body, answering 413 itself when too large.
func Body(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	b, err := io.ReadAll(io.LimitReader(r.Body, MaxBody+1))
	if err != nil || len(b) > MaxBody {
		http.Error(w, "too large", http.StatusRequestEntityTooLarge)
		return nil, false
	}
	return b, true
}
