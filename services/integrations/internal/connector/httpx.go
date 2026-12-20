package connector

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// maxResponse caps how much of a remote response is read.
const maxResponse = 4 << 20

// Request is one outbound HTTP call.
type Request struct {
	Method  string
	URL     string
	Header  http.Header
	JSON    any        // marshalled as the body when set
	Form    url.Values // form-encoded body when set
	Raw     []byte     // raw body when set (with Header Content-Type)
	Out     any        // decoded from a 2xx JSON response when set
	Accept2 []int      // extra statuses treated as success (e.g. 404 for "not found")
}

// Do sends r with c and classifies failures into *Error. It returns the
// HTTP status for callers that accept extra statuses.
func Do(ctx context.Context, c *http.Client, r Request) (int, error) {
	var body io.Reader
	hdr := http.Header{}
	for k, v := range r.Header {
		hdr[k] = v
	}
	switch {
	case r.JSON != nil:
		b, err := json.Marshal(r.JSON)
		if err != nil {
			return 0, Errf(KindInvalid, "encode request: %v", err)
		}
		body = bytes.NewReader(b)
		hdr.Set("Content-Type", "application/json")
	case r.Form != nil:
		body = strings.NewReader(r.Form.Encode())
		hdr.Set("Content-Type", "application/x-www-form-urlencoded")
	case r.Raw != nil:
		body = bytes.NewReader(r.Raw)
	}
	if hdr.Get("Accept") == "" {
		hdr.Set("Accept", "application/json")
	}
	if hdr.Get("User-Agent") == "" {
		hdr.Set("User-Agent", "ZenConnect-Integrations/1")
	}
	req, err := http.NewRequestWithContext(ctx, r.Method, r.URL, body)
	if err != nil {
		return 0, Errf(KindConfig, "bad request URL: %v", err)
	}
	req.Header = hdr
	resp, err := c.Do(req)
	if err != nil {
		return 0, classifyTransport(ctx, err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse))
	if err != nil {
		return resp.StatusCode, &Error{Kind: KindUnreachable, Msg: "reading response: " + err.Error()}
	}
	ok := resp.StatusCode >= 200 && resp.StatusCode < 300
	for _, s := range r.Accept2 {
		if resp.StatusCode == s {
			return resp.StatusCode, nil
		}
	}
	if !ok {
		return resp.StatusCode, statusError(resp, b)
	}
	if r.Out != nil && len(bytes.TrimSpace(b)) > 0 {
		if err := json.Unmarshal(b, r.Out); err != nil {
			return resp.StatusCode, &Error{Kind: KindUpstream, Status: resp.StatusCode, Msg: "decode response: " + err.Error()}
		}
	}
	return resp.StatusCode, nil
}

func classifyTransport(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return &Error{Kind: KindUnreachable, Msg: "timed out"}
	}
	var blocked *BlockedError
	if errors.As(err, &blocked) {
		return &Error{Kind: KindConfig, Msg: blocked.Error()}
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return &Error{Kind: KindUnreachable, Msg: "DNS lookup failed for " + dnsErr.Name}
	}
	return &Error{Kind: KindUnreachable, Msg: sanitize(err.Error())}
}

// BlockedError is returned by the egress guard when a destination is not
// allowed (see internal/netguard). It is declared here so connectors can
// classify it without importing the guard.
type BlockedError struct {
	Addr string
	// Reason replaces the default hint (the per-company allow-list of custom actions and webhooks).
	Reason string
}

func (e *BlockedError) Error() string {
	if e.Reason != "" {
		return "destination " + e.Addr + " " + e.Reason
	}
	return "destination " + e.Addr + " is on a private network; set INTEGRATIONS_ALLOW_PRIVATE_NETWORKS=true to allow it"
}

func statusError(resp *http.Response, body []byte) *Error {
	e := &Error{Status: resp.StatusCode, Msg: summarize(body)}
	switch {
	case resp.StatusCode == 401 || resp.StatusCode == 403:
		e.Kind = KindAuth
	case resp.StatusCode == 429:
		e.Kind = KindRateLimited
		e.RetryAfter = parseRetryAfter(resp.Header.Get("Retry-After"))
	case resp.StatusCode == 408 || resp.StatusCode >= 500:
		e.Kind = KindUpstream
		e.RetryAfter = parseRetryAfter(resp.Header.Get("Retry-After"))
	default:
		e.Kind = KindInvalid
	}
	return e
}

func parseRetryAfter(v string) time.Duration {
	if v == "" {
		return 0
	}
	if s, err := strconv.Atoi(v); err == nil && s >= 0 {
		return time.Duration(s) * time.Second
	}
	if t, err := http.ParseTime(v); err == nil {
		if d := time.Until(t); d > 0 {
			return d
		}
	}
	return 0
}

// summarize keeps error bodies short and single-line for logs and the admin
// UI. Remote error bodies do not contain our secrets.
func summarize(b []byte) string {
	s := strings.Join(strings.Fields(string(b)), " ")
	if len(s) > 300 {
		s = s[:300] + "..."
	}
	if s == "" {
		s = "empty response"
	}
	return s
}

// sanitize strips URLs' query strings from transport errors, which can hold
// tokens (e.g. a Teams Workflows URL signature).
func sanitize(s string) string {
	if i := strings.Index(s, "?"); i >= 0 {
		end := strings.IndexAny(s[i:], "\" ")
		if end < 0 {
			return s[:i]
		}
		return s[:i] + s[i+end:]
	}
	return s
}

// Token is a cached bearer token.
type Token struct {
	Value   string
	Expires time.Time
	// Extra carries values returned with the token (e.g. instance_url).
	Extra map[string]string
}

// TokenCache fetches a token once and reuses it until shortly before it
// expires. Invalidate after a 401 so the next call fetches a new one.
type TokenCache struct {
	Fetch func(ctx context.Context) (Token, error)
	Now   func() time.Time
	mu    sync.Mutex
	tok   *Token
}

// Get returns a valid token.
func (t *TokenCache) Get(ctx context.Context) (Token, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	if t.Now != nil {
		now = t.Now()
	}
	if t.tok != nil && now.Before(t.tok.Expires.Add(-time.Minute)) {
		return *t.tok, nil
	}
	tok, err := t.Fetch(ctx)
	if err != nil {
		return Token{}, err
	}
	if tok.Value == "" {
		return Token{}, Errf(KindAuth, "token endpoint returned no access token")
	}
	t.tok = &tok
	return tok, nil
}

// Invalidate drops the cached token.
func (t *TokenCache) Invalidate() {
	t.mu.Lock()
	t.tok = nil
	t.mu.Unlock()
}

// WithToken runs call with a bearer token and, if the remote answers 401,
// fetches a fresh token and tries once more.
func WithToken(ctx context.Context, tc *TokenCache, call func(tok Token) error) error {
	tok, err := tc.Get(ctx)
	if err != nil {
		return err
	}
	err = call(tok)
	var e *Error
	if errors.As(err, &e) && e.Status == 401 {
		tc.Invalidate()
		if tok, err = tc.Get(ctx); err != nil {
			return err
		}
		return call(tok)
	}
	return err
}

// Bearer returns an Authorization header.
func Bearer(v string) http.Header {
	return http.Header{"Authorization": {"Bearer " + v}}
}

// CheckURL validates a configured URL.
func CheckURL(raw string, httpsOnly bool) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("not an absolute URL")
	}
	if u.Scheme != "https" && (httpsOnly || u.Scheme != "http") {
		if httpsOnly {
			return nil, fmt.Errorf("must use https")
		}
		return nil, fmt.Errorf("must use http or https")
	}
	if u.User != nil {
		return nil, fmt.Errorf("must not contain credentials")
	}
	return u, nil
}

// JoinURL appends path to base (which may already have a path).
func JoinURL(base, path string) string {
	return strings.TrimRight(base, "/") + "/" + strings.TrimLeft(path, "/")
}
