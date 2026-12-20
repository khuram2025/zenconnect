// Package crm writes the result of every completed campaign attempt to the company's CRM or ERP through the
// action framework (build plan P4-14, ADR 0012 section 12, ADR 0023): the AI gateway's binding check gives a
// single-use grant for the action log_call_outcome with exactly these arguments, and services/integrations
// runs it on the company's connection (the sandbox connector in tests). The attempt id is the tool-call id,
// so the integrations run log makes a retry return the first record instead of writing a second one: one
// completed attempt, one record in the source system.
package crm

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/campaign"
	"github.com/khuram2025/zenconnect/services/dialer/internal/store"
)

// Tool is the action the writer runs.
const Tool = "log_call_outcome"

// MaxTries is how often one attempt's write is tried before it is marked failed.
const MaxTries = 8

// Signer mints the dialer's own short-lived service tokens (ADR 0025): iss zenconnect, sub service:dialer.
type Signer struct {
	Key ed25519.PrivateKey
	KID string
}

// LoadSigner reads a hex Ed25519 seed from a file.
func LoadSigner(path, kid string) (*Signer, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	seed, err := hex.DecodeString(strings.TrimSpace(string(b)))
	if err != nil || len(seed) != ed25519.SeedSize {
		return nil, errors.New("signing key: want a hex Ed25519 seed (64 hex characters)")
	}
	return &Signer{Key: ed25519.NewKeyFromSeed(seed), KID: kid}, nil
}

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// Token returns a 60 s token for an audience and tenant.
func (s *Signer) Token(aud, tid string, now time.Time) string {
	h, _ := json.Marshal(map[string]string{"alg": "EdDSA", "typ": "JWT", "kid": s.KID})
	var jti [16]byte
	_, _ = rand.Read(jti[:])
	c, _ := json.Marshal(map[string]any{"iss": "zenconnect", "sub": "service:dialer", "aud": aud, "tid": tid,
		"iat": now.Unix(), "exp": now.Add(60 * time.Second).Unix(), "jti": hex.EncodeToString(jti[:])})
	in := b64(h) + "." + b64(c)
	return in + "." + b64(ed25519.Sign(s.Key, []byte(in)))
}

// Store is what the writer needs from the database.
type Store interface {
	CRMDueTenants(ctx context.Context, now time.Time) ([]string, error)
	DueCRM(ctx context.Context, tid string, now time.Time, limit int) ([]store.CRMItem, error)
	MarkCRM(ctx context.Context, tid, attemptID, status, ref, runID, errText string, next *time.Time) error
}

// Writer is the background loop.
type Writer struct {
	Store          Store
	Signer         *Signer
	GatewayURL     string // http://ai-gateway:8091
	IntegrationURL string // http://integrations:8095
	HTTP           *http.Client
	Log            *slog.Logger
	Now            func() time.Time
	Publish        func(tid string, e campaign.Event)
}

func (w *Writer) now() time.Time {
	if w.Now != nil {
		return w.Now().UTC()
	}
	return time.Now().UTC()
}

// Run writes due results every interval until ctx ends.
func (w *Writer) Run(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			w.Pass(ctx)
		}
	}
}

// Pass writes what is due now, for every tenant. It returns how many were written.
func (w *Writer) Pass(ctx context.Context) int {
	tids, err := w.Store.CRMDueTenants(ctx, w.now())
	if err != nil {
		w.Log.Error("crm: due tenants", "err", err)
		return 0
	}
	n := 0
	for _, tid := range tids {
		items, err := w.Store.DueCRM(ctx, tid, w.now(), 50)
		if err != nil {
			w.Log.Error("crm: due attempts", "tenant", tid, "err", err)
			continue
		}
		for _, it := range items {
			if ctx.Err() != nil {
				return n
			}
			if w.one(ctx, tid, it) {
				n++
			}
		}
	}
	return n
}

// Arguments builds log_call_outcome's arguments for one attempt.
func Arguments(it store.CRMItem) map[string]any {
	a := it.Attempt
	handled := "none"
	switch {
	case a.AIOutcome == "handoff" && a.AgentExtension != "":
		handled = "ai_agent_then_person"
	case a.AIAgentID != "" && a.AIStartedAt != nil:
		handled = "ai_agent"
	case a.AgentExtension != "" || a.PreviewAgent != "":
		handled = "person"
	}
	args := map[string]any{
		"campaign":       it.CampaignName,
		"attempt_id":     a.ID,
		"attempt_no":     a.AttemptNo,
		"customer_phone": a.Phone,
		"outcome":        a.Outcome,
		"handled_by":     handled,
	}
	if it.ExternalRef != "" {
		args["customer_ref"] = it.ExternalRef
	}
	if it.CustomerName != "" && len(it.CustomerName) <= 80 {
		args["customer_name"] = it.CustomerName
	}
	if a.AIAgentID != "" && a.AIStartedAt != nil {
		args["ai_agent"] = a.AIAgentID
	}
	if a.AIOutcome != "" {
		args["ai_outcome"] = a.AIOutcome
	}
	if a.Disposition != "" {
		args["disposition"] = a.Disposition
	}
	if a.AgentExtension != "" {
		args["agent_extension"] = a.AgentExtension
	}
	summary := a.AISummary
	if summary == "" {
		summary = ruleSummary(a)
	}
	if len(summary) > 500 {
		summary = summary[:497] + "..."
	}
	args["summary"] = summary
	if a.EndedAt != nil {
		args["ended_at"] = a.EndedAt.UTC().Format(time.RFC3339)
	}
	if a.TalkSeconds != nil {
		args["talk_seconds"] = *a.TalkSeconds
	}
	return args
}

// ruleSummary is the summary when no AI wrote one: what happened, in a sentence.
func ruleSummary(a campaign.Attempt) string {
	what := map[string]string{
		"connected": "Reached the customer", "abandoned": "The customer answered but nobody took the call in time",
		"caller_hung_up": "The customer answered and hung up before an agent joined", "no_answer": "No answer",
		"busy": "The line was busy", "machine": "An answering machine picked up", "invalid_number": "The number does not exist",
		"failed": "The call failed on the network", "lost": "The call's result was not reported", "preview_ended": "The agent called the customer",
	}[a.Outcome]
	if what == "" {
		what = "Outcome " + a.Outcome
	}
	s := fmt.Sprintf("%s (campaign attempt %d).", what, a.AttemptNo)
	if a.Disposition != "" {
		s += " Result: " + strings.ReplaceAll(a.Disposition, "_", " ") + "."
	}
	return s
}

type problem struct {
	Code   string `json:"code"`
	Title  string `json:"title"`
	Detail string `json:"detail"`
}

func (w *Writer) post(ctx context.Context, url, token string, body any, out any) (int, http.Header, error) {
	b, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(b))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	c := w.HTTP
	if c == nil {
		c = &http.Client{Timeout: 10 * time.Second}
	}
	resp, err := c.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if out != nil {
		_ = json.Unmarshal(raw, out)
	}
	return resp.StatusCode, resp.Header, nil
}

// one writes one attempt; it reports whether a record exists in the source system afterwards.
func (w *Writer) one(ctx context.Context, tid string, it store.CRMItem) bool {
	a := it.Attempt
	args := Arguments(it)
	// One conversation per attempt: the gateway's per-conversation tool limits then apply to one attempt.
	conv := "dialer-attempt:" + a.ID
	now := w.now()
	retry := func(why string, after time.Duration) bool {
		tries := it.CRMAttempts + 1
		if tries >= MaxTries {
			w.mark(ctx, tid, a.ID, "failed", "", "", why, nil)
			w.event(tid, a, "failed", "", why)
			return false
		}
		if after <= 0 {
			after = time.Duration(1<<min(tries, 8)) * 15 * time.Second // 30 s, 1 min, 2 min ... about 1 h
		}
		next := now.Add(after)
		w.mark(ctx, tid, a.ID, "pending", "", "", why, &next)
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	// 1. binding check: the AI gateway's policy for log_call_outcome, and the grant.
	var auth struct {
		Policy struct {
			Decision  string          `json:"decision"`
			Reasons   []string        `json:"reasons"`
			Arguments json.RawMessage `json:"arguments"`
		} `json:"policy"`
		Grant string `json:"grant"`
		problem
	}
	st, hdr, err := w.post(ctx, strings.TrimRight(w.GatewayURL, "/")+"/api/v1/tenants/"+tid+"/ai/tool_authorizations",
		w.Signer.Token("ai-gateway", tid, now), map[string]any{
			"conversation_id": conv,
			"tool_call":       map[string]any{"id": a.ID, "name": Tool, "arguments": args},
			"context":         map[string]any{"facts": map[string]any{"source": "dialer", "campaign_id": a.CampaignID}},
		}, &auth)
	switch {
	case err != nil:
		return retry("ai gateway: "+err.Error(), 0)
	case st == 429 || st >= 500:
		return retry(fmt.Sprintf("ai gateway: HTTP %d %s", st, auth.Code), retryAfter(hdr))
	case st != 200:
		return retry(fmt.Sprintf("ai gateway: HTTP %d %s", st, auth.Code), 0)
	}
	if auth.Policy.Decision != "allow" || auth.Grant == "" {
		why := "not allowed by the AI policy: " + strings.Join(auth.Policy.Reasons, "; ")
		if auth.Policy.Decision == "allow" {
			why = "allowed but no action grant (AI gateway without a grant key)"
		}
		w.mark(ctx, tid, a.ID, "failed", "", "", why, nil)
		w.event(tid, a, "failed", "", why)
		return false
	}
	runArgs := json.RawMessage(nil)
	if len(auth.Policy.Arguments) > 0 && string(auth.Policy.Arguments) != "null" {
		runArgs = auth.Policy.Arguments
	} else {
		runArgs, _ = json.Marshal(args)
	}
	// 2. run it in services/integrations with the grant (idempotent on the attempt id).
	var res struct {
		Result   map[string]any `json:"result"`
		RunID    string         `json:"run_id"`
		Replayed bool           `json:"replayed"`
		problem
	}
	st, hdr, err = w.post(ctx, strings.TrimRight(w.IntegrationURL, "/")+"/api/v1/tenants/"+tid+"/integrations/tools/"+Tool+"/invoke",
		w.Signer.Token("integrations", tid, now), map[string]any{
			"arguments": runArgs, "grant": auth.Grant, "conversation_id": conv, "tool_call_id": a.ID,
		}, &res)
	switch {
	case err != nil:
		return retry("integrations: "+err.Error(), 0)
	case st == 429 || st >= 500 || st == 409:
		return retry(fmt.Sprintf("integrations: HTTP %d %s", st, res.Code), retryAfter(hdr))
	case st >= 300:
		return retry(fmt.Sprintf("integrations: HTTP %d %s %s", st, res.Code, res.Detail), 0)
	}
	ref, _ := res.Result["record_id"].(string)
	w.mark(ctx, tid, a.ID, "written", ref, res.RunID, "", nil)
	w.event(tid, a, "written", ref, "")
	return true
}

func retryAfter(h http.Header) time.Duration {
	if h == nil {
		return 0
	}
	if s, err := strconv.Atoi(h.Get("Retry-After")); err == nil && s > 0 && s < 3600 {
		return time.Duration(s) * time.Second
	}
	return 0
}

func (w *Writer) mark(ctx context.Context, tid, id, status, ref, runID, why string, next *time.Time) {
	if err := w.Store.MarkCRM(context.WithoutCancel(ctx), tid, id, status, ref, runID, why, next); err != nil {
		w.Log.Error("crm: mark", "attempt", id, "err", err)
	}
	if status == "failed" {
		w.Log.Warn("crm: result not written", "tenant", tid, "attempt", id, "why", why)
	}
}

func (w *Writer) event(tid string, a campaign.Attempt, status, ref, why string) {
	if w.Publish == nil {
		return
	}
	w.Publish(tid, campaign.Event{Type: "dialer.attempt.crm_" + status, Subject: "attempt/" + a.ID, Corr: a.CallID,
		Data: map[string]any{"attempt_id": a.ID, "campaign_id": a.CampaignID, "status": status, "crm_ref": ref, "error": why}})
}
