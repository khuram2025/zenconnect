// Package actions calls services/integrations for copilot actions (build plan
// P2-11, ADR 0023): the action catalogue, and running one action with the AI
// gateway's single-use grant. conv-intel signs these calls with its own key
// (sub service:conv-intel, aud integrations).
package actions

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/gateway"
)

// Action is one catalogue entry, as integrations declares it.
type Action struct {
	Name          string          `json:"name"`
	Description   string          `json:"description"`
	InputSchema   json.RawMessage `json:"input_schema"`
	Kind          string          `json:"kind"`
	Risk          string          `json:"risk"`
	Reversible    bool            `json:"reversible"`
	DefaultEffect string          `json:"default_effect"`
}

// Result is a finished run.
type Result struct {
	Result    json.RawMessage `json:"result"`
	RunID     string          `json:"run_id"`
	GrantID   string          `json:"grant_id"`
	UndoUntil string          `json:"undo_until"`
}

// Problem is integrations' RFC 9457 error.
type Problem struct {
	Status int    `json:"status"`
	Code   string `json:"code"`
	Title  string `json:"title"`
	Detail string `json:"detail"`
}

func (p *Problem) Error() string {
	if p.Title != "" {
		return p.Title
	}
	return fmt.Sprintf("integrations %d %s", p.Status, p.Code)
}

// ErrDisabled means no integrations service is configured.
var ErrDisabled = errors.New("integrations not configured")

// Client calls integrations.
type Client struct {
	BaseURL string
	Token   gateway.TokenSource
	HTTP    *http.Client
	// CacheFor is how long the catalogue is kept (default one minute).
	CacheFor time.Duration

	mu    sync.Mutex
	cache map[string]cached
}

type cached struct {
	at    time.Time
	items []Action
}

// Catalogue lists the actions integrations offers the company.
func (c *Client) Catalogue(ctx context.Context, tid string) ([]Action, error) {
	if c == nil || c.BaseURL == "" {
		return nil, ErrDisabled
	}
	ttl := c.CacheFor
	if ttl == 0 {
		ttl = time.Minute
	}
	c.mu.Lock()
	if e, ok := c.cache[tid]; ok && time.Since(e.at) < ttl {
		c.mu.Unlock()
		return e.items, nil
	}
	c.mu.Unlock()
	var out struct {
		Items []Action `json:"items"`
	}
	if err := c.do(ctx, tid, http.MethodGet, "/integrations/tools", nil, &out); err != nil {
		return nil, err
	}
	c.mu.Lock()
	if c.cache == nil {
		c.cache = map[string]cached{}
	}
	c.cache[tid] = cached{at: time.Now(), items: out.Items}
	c.mu.Unlock()
	return out.Items, nil
}

// Find returns one catalogue action.
func (c *Client) Find(ctx context.Context, tid, name string) (Action, bool, error) {
	items, err := c.Catalogue(ctx, tid)
	if err != nil {
		return Action{}, false, err
	}
	for _, a := range items {
		if a.Name == name {
			return a, true, nil
		}
	}
	return Action{}, false, nil
}

// Invoke runs one action with the gateway's grant for exactly these arguments.
func (c *Client) Invoke(ctx context.Context, tid, tool string, args json.RawMessage, grant, conversationID, toolCallID string) (Result, error) {
	if c == nil || c.BaseURL == "" {
		return Result{}, ErrDisabled
	}
	var out Result
	err := c.do(ctx, tid, http.MethodPost, "/integrations/tools/"+tool+"/invoke", map[string]any{
		"arguments": args, "grant": grant, "conversation_id": conversationID, "tool_call_id": toolCallID,
	}, &out)
	return out, err
}

func (c *Client) do(ctx context.Context, tid, method, path string, body any, out any) error {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(c.BaseURL, "/")+"/api/v1/tenants/"+tid+path, rd)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.Token != nil {
		tok, err := c.Token(tid)
		if err != nil {
			return fmt.Errorf("integrations token: %w", err)
		}
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
	hc := c.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: 15 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return fmt.Errorf("integrations: %w", err)
	}
	defer resp.Body.Close()
	rb, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		p := &Problem{Status: resp.StatusCode}
		_ = json.Unmarshal(rb, p)
		return p
	}
	if err := json.Unmarshal(rb, out); err != nil {
		return fmt.Errorf("integrations: bad answer")
	}
	return nil
}
