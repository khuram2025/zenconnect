package webchat

import (
	_ "embed"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/khuram2025/zenconnect/services/channels/internal/store"
)

// Chat links (053, ADR 0009 section 12): a hosted chat page at /l/<alias> for one queue or
// department. The page is the same static file for every alias; it reads its branding from
// /public/v1/links/<alias>/config and talks only to its own origin. Unknown, unpublished
// and expired links, and links of a disabled account, all answer the same 404.

//go:embed link.html
var linkHTML []byte

//go:embed link.js
var linkJS []byte

//go:embed link.css
var linkCSS []byte

var linkAliasRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$`)

// linkCSP allows nothing but this origin's script, style and API. Colours are set through the
// CSSOM (not style attributes), which a strict style-src permits.
const linkCSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; " +
	"base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

func pageHeaders(w http.ResponseWriter) {
	w.Header().Set("Content-Security-Policy", linkCSP)
	w.Header().Set("X-Robots-Tag", "noindex, nofollow")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()")
}

func (h *Handler) registerLinks(mux *http.ServeMux) {
	const p = "/public/v1/links/{alias}"
	mux.HandleFunc("GET /l/{alias}", h.linkPage)
	mux.HandleFunc("GET /l/_/link.js", h.linkAsset(linkJS, "text/javascript; charset=utf-8"))
	mux.HandleFunc("GET /l/_/link.css", h.linkAsset(linkCSS, "text/css; charset=utf-8"))
	mux.HandleFunc("GET "+p+"/config", h.wrapLink(h.config, false))
	mux.HandleFunc("POST "+p+"/sessions", h.wrapLink(h.session, false))
	mux.HandleFunc("POST "+p+"/messages", h.wrapLink(h.postMessage, true))
	mux.HandleFunc("GET "+p+"/conversations/{cid}/messages", h.wrapLink(h.messages, true))
	mux.HandleFunc("GET "+p+"/conversations/{cid}/stream", h.wrapLink(h.stream, true))
	mux.HandleFunc("POST "+p+"/conversations/{cid}/typing", h.wrapLink(h.typing, true))
	mux.HandleFunc("POST "+p+"/conversations/{cid}/close", h.wrapLink(h.close, true))
}

func linkNotFound(w http.ResponseWriter) {
	pageHeaders(w)
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNotFound)
	_, _ = w.Write([]byte("Not found\n"))
}

func (h *Handler) linkAsset(b []byte, ctype string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		pageHeaders(w)
		w.Header().Set("Content-Type", ctype)
		w.Header().Set("Cache-Control", "public, max-age=300")
		_, _ = w.Write(b)
	}
}

// resolveLink finds a live link and its account; ok=false has already answered.
func (h *Handler) resolveLink(w http.ResponseWriter, r *http.Request, page bool) (reqCtx, bool) {
	notFound := func() {
		if page {
			linkNotFound(w)
		} else {
			jsonErr(w, 404, "not_found", "Chat not found")
		}
	}
	alias := r.PathValue("alias")
	if !linkAliasRe.MatchString(alias) {
		notFound()
		return reqCtx{}, false
	}
	if !h.ipLimit.Allow("ip:" + h.clientIP(r)) {
		jsonErr(w, 429, "rate_limited", "Too many requests")
		return reqCtx{}, false
	}
	ref, err := h.Svc.Store.LinkByAlias(r.Context(), alias)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			notFound()
		} else {
			h.Log.Error("chat link lookup", "err", err)
			jsonErr(w, 503, "unavailable", "Chat is unavailable")
		}
		return reqCtx{}, false
	}
	var rc reqCtx
	err = h.Svc.Store.InTenant(r.Context(), ref.TenantID, func(tx *store.Tx) error {
		l, err := tx.ChatLink(r.Context(), ref.ID)
		if err != nil {
			return err
		}
		a, err := tx.Account(r.Context(), ref.AccountID)
		if err != nil {
			return err
		}
		rc = reqCtx{acct: a, cfg: ParseConfig(a), link: &l}
		return nil
	})
	if errors.Is(err, store.ErrNotFound) {
		notFound()
		return reqCtx{}, false
	}
	if err != nil {
		jsonErr(w, 503, "unavailable", "Chat is unavailable")
		return reqCtx{}, false
	}
	return rc, true
}

func (h *Handler) linkPage(w http.ResponseWriter, r *http.Request) {
	if _, ok := h.resolveLink(w, r, true); !ok {
		return
	}
	pageHeaders(w)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(linkHTML)
}

// sameOrigin: the link page's API answers only its own page (no CORS). Requests without an
// Origin header (same-origin GETs, EventSource) pass.
func sameOrigin(r *http.Request) bool {
	o := r.Header.Get("Origin")
	if o == "" {
		return true
	}
	u, err := url.Parse(o)
	if err != nil || u.Host == "" {
		return false
	}
	return strings.EqualFold(u.Host, r.Host)
}

func (h *Handler) wrapLink(fn func(http.ResponseWriter, *http.Request, reqCtx), needToken bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !sameOrigin(r) {
			jsonErr(w, 403, "origin_not_allowed", "This chat can only be used on its own page")
			return
		}
		rc, ok := h.resolveLink(w, r, false)
		if !ok {
			return
		}
		h.finish(w, r, rc, fn, needToken)
	}
}
