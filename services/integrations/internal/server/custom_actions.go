package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/netip"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/customaction"
	"github.com/khuram2025/zenconnect/services/integrations/internal/netguard"
	"github.com/khuram2025/zenconnect/services/integrations/internal/store"
)

// ---- no-code REST actions (build plan P3-10, ADR 0023 section 11) ---------------------------------------
//
// Administrators define actions on any REST system in the console (custom_actions routes); AI agents
// run them through two tools whose arguments name the action and carry its input:
//   custom_action_read  {action, input}  default allow   (kind read)
//   custom_action_write {action, input}  default confirm (kind write)
// The tool checks the action's own input fields, calls the system through the company's guarded client
// (egress allow-list) with credentials decrypted for this call only, and returns the mapped output fields.

func init() {
	args := func(kind string) map[string]any {
		return obj([]string{"action", "input"}, map[string]any{
			"action": map[string]any{"type": "string", "pattern": `^[a-z][a-z0-9_]{2,40}$`,
				"description": "The " + kind + " action's name, from this company's custom actions"},
			"input": map[string]any{"type": "object", "description": "The action's input fields"},
		})
	}
	actions = append(actions,
		Action{
			Name:        "custom_action_read",
			Description: "Run one of the company's custom read actions (for example a courier status) by name, with its input fields.",
			InputSchema: args("read"), Kind: "read", Risk: "low", Reversible: false, Idempotency: "none",
			Capability: connector.CapCustomAction, DefaultEffect: "allow", SideEffects: "none", run: runCustomRead,
		},
		Action{
			Name:        "custom_action_write",
			Description: "Run one of the company's custom write actions (for example a payment link) by name, with its input fields.",
			InputSchema: args("write"), Kind: "write", Risk: "medium", Reversible: false, Idempotency: "tool_call",
			Capability: connector.CapCustomAction, DefaultEffect: "confirm", SideEffects: "changes data in the company's system",
			run: runCustomWrite,
		},
	)
}

func runCustomRead(s *Server, ctx context.Context, tid string, raw json.RawMessage, ic invocation) (outcome, error) {
	return s.runCustom(ctx, tid, raw, ic, "read")
}

func runCustomWrite(s *Server, ctx context.Context, tid string, raw json.RawMessage, ic invocation) (outcome, error) {
	return s.runCustom(ctx, tid, raw, ic, "write")
}

var errNoCustomAction = errors.New("no enabled custom action with this name and kind")

func (s *Server) runCustom(ctx context.Context, tid string, raw json.RawMessage, ic invocation, kind string) (outcome, error) {
	var a struct {
		Action string          `json:"action"`
		Input  json.RawMessage `json:"input"`
	}
	if err := strictArgs(raw, &a); err != nil || !reCustomName.MatchString(a.Action) {
		return outcome{}, errArgs
	}
	d, err := s.Store.CustomActionByName(ctx, tid, a.Action)
	if errors.Is(err, store.ErrNotFound) || (err == nil && (!d.Enabled || d.Kind != kind)) {
		return outcome{}, errNoCustomAction
	}
	if err != nil {
		return outcome{}, err
	}
	input, err := customaction.CheckInput(d, a.Input)
	if err != nil {
		return outcome{}, err
	}
	o := outcome{Ref: map[string]any{"custom_action": d.Name, "custom_action_id": d.ID, "custom_action_version": d.Version}}
	if ic.DryRun {
		sec := map[string]string{}
		for _, n := range d.SecretFields {
			sec[n] = "•••"
		}
		_, shown, berr := customaction.Build(d, input, sec, "")
		if berr != nil {
			return o, berr
		}
		o.Result = map[string]any{"dry_run": true, "would": map[string]any{"call": d.Label, "method": shown.Method, "url": shown.URL}}
		return o, nil
	}
	key := "custom:" + d.ID
	label := d.Label
	queue := func(err error) error {
		if d.Kind == "write" && d.QueueWhenDown && !ic.Queued {
			return mayQueue(err, "custom:"+d.Name, label, d.UnavailableMessage)
		}
		return err
	}
	if ok, until := s.cb().allow(key, time.Now()); !ok {
		return o, queue(connector.Errf(connector.KindUnreachable, "%s skipped until %s after repeated failures", d.Label, until.UTC().Format(time.RFC3339)))
	}
	sec, err := s.openActionSecrets(d)
	if err != nil {
		return o, err
	}
	client, err := s.egressClient(ctx, tid)
	if err != nil {
		return o, err
	}
	var res customaction.Result
	safe := writeSafeRetry
	if d.Kind == "read" || ic.Queued {
		safe = nil
	}
	if ic.Queued {
		res, err = customaction.Run(ctx, client, d, input, sec, ic.IdempotencyKey)
		s.cb().done(key, err, time.Now())
	} else {
		err = retry(ctx, safe, func() error {
			var e error
			res, e = customaction.Run(ctx, client, d, input, sec, ic.IdempotencyKey)
			s.cb().done(key, e, time.Now())
			return e
		})
	}
	o.Ref["status"], o.Ref["latency_ms"] = res.Status, res.LatencyMS
	if err != nil {
		return o, queue(err)
	}
	if d.Kind == "read" {
		o.Result = map[string]any{"action": d.Name, "found": res.Found, "fields": res.Fields}
	} else {
		o.Result = map[string]any{"action": d.Name, "done": res.Found, "fields": res.Fields}
	}
	return o, nil
}

// openActionSecrets decrypts an action's credentials for one call.
func (s *Server) openActionSecrets(d customaction.Definition) (map[string]string, error) {
	if len(d.SecretCipher) == 0 {
		return map[string]string{}, nil
	}
	sec, err := s.Engine.Secrets().Open(d.TenantID, "custom_action/"+d.ID, d.SecretKeyID, d.SecretCipher)
	if err != nil {
		return nil, connector.Errf(connector.KindConfig, "cannot decrypt the action's credentials: %v", err)
	}
	return sec, nil
}

// ---- egress allow-list ---------------------------------------------------------------------------------

type allowCached struct {
	list netguard.AllowList
	at   time.Time
}

// allowList returns the company's listed internal ranges (cached for 10 s).
func (s *Server) allowList(ctx context.Context, tid string) (netguard.AllowList, error) {
	s.allowMu.Lock()
	if c, ok := s.allowCache[tid]; ok && time.Since(c.at) < 10*time.Second {
		s.allowMu.Unlock()
		return c.list, nil
	}
	s.allowMu.Unlock()
	entries, err := s.Store.ListEgressAllow(ctx, tid)
	if err != nil {
		return nil, err
	}
	l := make(netguard.AllowList, 0, len(entries))
	for _, e := range entries {
		l = append(l, e.CIDR)
	}
	s.allowMu.Lock()
	if s.allowCache == nil {
		s.allowCache = map[string]allowCached{}
	}
	s.allowCache[tid] = allowCached{list: l, at: time.Now()}
	s.allowMu.Unlock()
	return l, nil
}

func (s *Server) forgetAllow(tid string) {
	s.allowMu.Lock()
	delete(s.allowCache, tid)
	s.allowMu.Unlock()
}

func (s *Server) egressClient(ctx context.Context, tid string) (*http.Client, error) {
	l, err := s.allowList(ctx, tid)
	if err != nil {
		return nil, err
	}
	s.allowMu.Lock()
	if s.Egress == nil {
		s.Egress = &netguard.Egress{UseProxy: true}
	}
	eg := s.Egress
	s.allowMu.Unlock()
	return eg.Client(l), nil
}

// EgressClient is the guarded client for a company (the webhook dispatcher uses it).
func (s *Server) EgressClient(ctx context.Context, tid string) (*http.Client, error) {
	return s.egressClient(ctx, tid)
}

func (s *Server) listEgressAllow(w http.ResponseWriter, r *http.Request) {
	items, err := s.Store.ListEgressAllow(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.internal(w, r, err)
		return
	}
	if items == nil {
		items = []store.AllowEntry{}
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nil})
}

func (s *Server) addEgressAllow(w http.ResponseWriter, r *http.Request) {
	tid := r.PathValue("tenant_id")
	var req struct {
		CIDR string `json:"cidr"`
		Note string `json:"note"`
	}
	if !decode(w, r, &req) {
		return
	}
	p, err := netguard.ParseAllow(req.CIDR)
	switch {
	case err != nil:
		problem(w, 422, "validation_failed", "Not an address or range", "", connector.FieldError{Field: "cidr", Message: "an address such as 10.0.4.20 or a range such as 10.0.4.0/24"})
		return
	case (p.Addr().Is4() && p.Bits() < 8) || (!p.Addr().Is4() && p.Bits() < 32):
		problem(w, 422, "validation_failed", "Range too wide", "", connector.FieldError{Field: "cidr", Message: "at most a /8 (IPv4) or /32 (IPv6)"})
		return
	case netguard.Metadata(p.Addr()) || p.Contains(netip.MustParseAddr("169.254.169.254")):
		problem(w, 422, "validation_failed", "Cloud metadata addresses cannot be allowed", "", connector.FieldError{Field: "cidr", Message: "cloud metadata addresses are always refused"})
		return
	case len(req.Note) > 200:
		problem(w, 422, "validation_failed", "Note too long", "", connector.FieldError{Field: "note", Message: "at most 200 characters"})
		return
	}
	e, err := s.Store.AddEgressAllow(r.Context(), tid, store.AllowEntry{CIDR: p, Note: strings.TrimSpace(req.Note), CreatedBy: actorID(r)})
	if errors.Is(err, store.ErrConflict) {
		problem(w, 409, "exists", "This range is already allowed", "")
		return
	}
	if err != nil {
		s.internal(w, r, err)
		return
	}
	s.forgetAllow(tid)
	s.auditConfig(r, tid, "integration.egress_allow.added", "egress_allow/"+e.ID, map[string]any{"cidr": p.String()})
	writeJSON(w, 201, e)
}

func (s *Server) deleteEgressAllow(w http.ResponseWriter, r *http.Request) {
	tid, id := r.PathValue("tenant_id"), r.PathValue("entry_id")
	if !uuidRe.MatchString(id) {
		problem(w, 404, "not_found", "No such entry", "")
		return
	}
	err := s.Store.DeleteEgressAllow(r.Context(), tid, id)
	if errors.Is(err, store.ErrNotFound) {
		problem(w, 404, "not_found", "No such entry", "")
		return
	}
	if err != nil {
		s.internal(w, r, err)
		return
	}
	s.forgetAllow(tid)
	s.auditConfig(r, tid, "integration.egress_allow.removed", "egress_allow/"+id, nil)
	w.WriteHeader(204)
}

// actorID is the signed-in person's user id, or "" for a service.
func actorID(r *http.Request) string {
	if c := claimsOf(r); c != nil && uuidRe.MatchString(c.Subject) {
		return c.Subject
	}
	return ""
}

// auditConfig writes a configuration change to the audit log (no secrets, no customer data).
func (s *Server) auditConfig(r *http.Request, tid, action, target string, detail map[string]any) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer cancel()
	if detail == nil {
		detail = map[string]any{}
	}
	if c := claimsOf(r); c != nil {
		detail["by"] = c.Subject
	}
	if err := s.Store.AppendAudit(ctx, tid, store.AuditEntry{ActorUserID: actorID(r), Action: action, Target: target, Detail: detail}); err != nil {
		s.Log.Error("audit", "action", action, "err", err)
	}
	s.Engine.Bus().Publish(ctx, tid, strings.Replace(action, "integration.", "integration.config.", 1), correlationID(r), target, detail)
}

// ---- custom action admin API ---------------------------------------------------------------------------

var reCustomName = regexp.MustCompile(`^[a-z][a-z0-9_]{2,40}$`)

type customReq struct {
	customaction.Definition
	// Enabled shadows the definition's field so a create without it means enabled.
	Enabled *bool `json:"enabled"`
	// Secrets: a value sets it, "" removes it, a missing name keeps it.
	Secrets map[string]*string `json:"secrets"`
}

func customJSON(s *Server, d customaction.Definition) map[string]any {
	b, _ := json.Marshal(d)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	missing := []string{}
	for _, n := range d.SecretsNeeded() {
		if !slices.Contains(d.SecretFields, n) {
			missing = append(missing, n)
		}
	}
	m["secrets_needed"] = d.SecretsNeeded()
	m["secrets_missing"] = missing
	m["input_schema"] = customaction.InputSchema(d)
	m["tool"] = "custom_action_" + d.Kind
	until, fails := s.cb().state("custom:"+d.ID, time.Now())
	br := map[string]any{"state": "closed", "failures_in_a_row": fails}
	if !until.IsZero() {
		br["state"], br["open_until"] = "open", until.UTC().Format(time.RFC3339)
	}
	m["breaker"] = br
	return m
}

func (s *Server) listCustomActions(w http.ResponseWriter, r *http.Request) {
	list, err := s.Store.ListCustomActions(r.Context(), r.PathValue("tenant_id"))
	if err != nil {
		s.internal(w, r, err)
		return
	}
	items := make([]map[string]any, 0, len(list))
	for _, d := range list {
		items = append(items, customJSON(s, d))
	}
	writeJSON(w, 200, map[string]any{"items": items, "next_cursor": nil})
}

func (s *Server) loadCustom(w http.ResponseWriter, r *http.Request) (customaction.Definition, bool) {
	id := r.PathValue("action_id")
	if !uuidRe.MatchString(id) {
		problem(w, 404, "not_found", "No such custom action", "")
		return customaction.Definition{}, false
	}
	d, err := s.Store.GetCustomAction(r.Context(), r.PathValue("tenant_id"), id)
	if errors.Is(err, store.ErrNotFound) {
		problem(w, 404, "not_found", "No such custom action", "")
		return d, false
	}
	if err != nil {
		s.internal(w, r, err)
		return d, false
	}
	return d, true
}

func (s *Server) getCustomAction(w http.ResponseWriter, r *http.Request) {
	if d, ok := s.loadCustom(w, r); ok {
		writeJSON(w, 200, customJSON(s, d))
	}
}

// applySecrets merges the request's secrets into d (re-encrypting the set).
func (s *Server) applySecrets(w http.ResponseWriter, d *customaction.Definition, in map[string]*string) bool {
	if len(in) == 0 {
		return true
	}
	cur, err := s.openActionSecrets(*d)
	if err != nil {
		problem(w, 409, "secrets_unreadable", "The stored credentials cannot be read; set them again", err.Error())
		return false
	}
	for k, v := range in {
		if !customaction.ValidSecretName(k) {
			problem(w, 422, "validation_failed", "Invalid secret name", "", connector.FieldError{Field: "secrets." + k, Message: "lower-case letters, digits or _"})
			return false
		}
		switch {
		case v == nil || *v == "":
			delete(cur, k)
		case len(*v) > 4000:
			problem(w, 422, "validation_failed", "Secret too long", "", connector.FieldError{Field: "secrets." + k, Message: "at most 4000 characters"})
			return false
		default:
			cur[k] = *v
		}
	}
	if len(cur) > 10 {
		problem(w, 422, "validation_failed", "Too many secrets", "", connector.FieldError{Field: "secrets", Message: "at most 10"})
		return false
	}
	d.SecretFields = make([]string, 0, len(cur))
	for k := range cur {
		d.SecretFields = append(d.SecretFields, k)
	}
	slices.Sort(d.SecretFields)
	if len(cur) == 0 {
		d.SecretKeyID, d.SecretCipher = "", nil
		return true
	}
	kid, ct, err := s.Engine.Secrets().Seal(d.TenantID, "custom_action/"+d.ID, cur)
	if err != nil {
		problem(w, 503, "secrets_unavailable", "Credentials cannot be stored: no encryption key is configured", "Set INTEGRATIONS_SECRET_KEYS")
		return false
	}
	d.SecretKeyID, d.SecretCipher = kid, ct
	return true
}

func (s *Server) createCustomAction(w http.ResponseWriter, r *http.Request) {
	var req customReq
	if !decode(w, r, &req) {
		return
	}
	d := req.Definition
	d.ID, d.TenantID, d.UpdatedBy = newUUID(), r.PathValue("tenant_id"), actorID(r)
	d.SecretFields, d.SecretCipher, d.SecretKeyID = nil, nil, ""
	d.Enabled = req.Enabled == nil || *req.Enabled
	if fe := customaction.Validate(&d); len(fe) > 0 {
		problem(w, 422, "validation_failed", "The action is not complete", "", fe...)
		return
	}
	if !s.applySecrets(w, &d, req.Secrets) {
		return
	}
	out, err := s.Store.CreateCustomAction(r.Context(), d)
	if errors.Is(err, store.ErrConflict) {
		problem(w, 409, "exists", "An action with this name already exists", "", connector.FieldError{Field: "name", Message: "already used"})
		return
	}
	if errors.Is(err, store.ErrNotFound) {
		problem(w, 404, "not_found", "Unknown tenant", "")
		return
	}
	if err != nil {
		s.internal(w, r, err)
		return
	}
	s.auditConfig(r, out.TenantID, "integration.custom_action.created", "custom_action/"+out.ID, map[string]any{"name": out.Name, "kind": out.Kind, "version": out.Version})
	writeJSON(w, 201, customJSON(s, out))
}

func (s *Server) updateCustomAction(w http.ResponseWriter, r *http.Request) {
	cur, ok := s.loadCustom(w, r)
	if !ok {
		return
	}
	var req customReq
	if !decode(w, r, &req) {
		return
	}
	if req.Version == 0 {
		problem(w, 428, "version_required", "Send the version you edited", "", connector.FieldError{Field: "version", Message: "required"})
		return
	}
	d := req.Definition
	d.ID, d.TenantID, d.UpdatedBy = cur.ID, cur.TenantID, actorID(r)
	d.SecretKeyID, d.SecretCipher, d.SecretFields = cur.SecretKeyID, cur.SecretCipher, cur.SecretFields
	d.Enabled = cur.Enabled
	if req.Enabled != nil {
		d.Enabled = *req.Enabled
	}
	if fe := customaction.Validate(&d); len(fe) > 0 {
		problem(w, 422, "validation_failed", "The action is not complete", "", fe...)
		return
	}
	if !s.applySecrets(w, &d, req.Secrets) {
		return
	}
	out, err := s.Store.UpdateCustomAction(r.Context(), d, req.Version)
	switch {
	case errors.Is(err, store.ErrVersion):
		problem(w, 409, "version_conflict", "Someone else changed this action; reload it", "")
		return
	case errors.Is(err, store.ErrConflict):
		problem(w, 409, "exists", "An action with this name already exists", "", connector.FieldError{Field: "name", Message: "already used"})
		return
	case errors.Is(err, store.ErrNotFound):
		problem(w, 404, "not_found", "No such custom action", "")
		return
	case err != nil:
		s.internal(w, r, err)
		return
	}
	s.cb().reset("custom:" + out.ID)
	s.auditConfig(r, out.TenantID, "integration.custom_action.updated", "custom_action/"+out.ID, map[string]any{"name": out.Name, "kind": out.Kind, "version": out.Version, "enabled": out.Enabled})
	writeJSON(w, 200, customJSON(s, out))
}

func (s *Server) deleteCustomAction(w http.ResponseWriter, r *http.Request) {
	cur, ok := s.loadCustom(w, r)
	if !ok {
		return
	}
	if err := s.Store.DeleteCustomAction(r.Context(), cur.TenantID, cur.ID); err != nil && !errors.Is(err, store.ErrNotFound) {
		s.internal(w, r, err)
		return
	}
	s.cb().reset("custom:" + cur.ID)
	s.auditConfig(r, cur.TenantID, "integration.custom_action.deleted", "custom_action/"+cur.ID, map[string]any{"name": cur.Name})
	w.WriteHeader(204)
}

// testCustomAction: POST .../custom_actions/{id}/test {input, send}. Without send it shows the request it
// would make (credentials masked); with send it makes the call and shows the status, time, mapped
// fields and the start of the answer (credentials masked). Write actions are only sent when asked.
func (s *Server) testCustomAction(w http.ResponseWriter, r *http.Request) {
	d, ok := s.loadCustom(w, r)
	if !ok {
		return
	}
	var req struct {
		Input json.RawMessage `json:"input"`
		Send  bool            `json:"send"`
	}
	if !decode(w, r, &req) {
		return
	}
	input, err := customaction.CheckInput(d, req.Input)
	var ie *customaction.InputError
	if errors.As(err, &ie) {
		problem(w, 422, "validation_failed", "Invalid input", "", ie.Errors...)
		return
	}
	sec, err := s.openActionSecrets(d)
	if err != nil {
		problem(w, 409, "secrets_unreadable", "The stored credentials cannot be read; set them again", err.Error())
		return
	}
	_, shown, err := customaction.Build(d, input, sec, "test-"+newUUID())
	if err != nil {
		writeJSON(w, 200, map[string]any{"ok": false, "sent": false, "error": err.Error()})
		return
	}
	if !req.Send {
		writeJSON(w, 200, map[string]any{"ok": true, "sent": false, "request": shown})
		return
	}
	client, err := s.egressClient(r.Context(), d.TenantID)
	if err != nil {
		s.internal(w, r, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	res, err := customaction.Run(ctx, client, d, input, sec, "test-"+newUUID())
	status, detail := "ok", "HTTP "+strconv.Itoa(res.Status)+" in "+strconv.FormatInt(res.LatencyMS, 10)+" ms"
	out := map[string]any{"ok": err == nil, "sent": true, "request": shown, "status": res.Status, "latency_ms": res.LatencyMS,
		"found": res.Found, "fields": res.Fields, "answer_excerpt": res.Excerpt}
	if err != nil {
		status, detail = "failed", err.Error()
		out["error"], out["error_kind"] = err.Error(), connector.KindOf(err)
	}
	if serr := s.Store.SetCustomActionTest(context.WithoutCancel(r.Context()), d.TenantID, d.ID, status, detail, time.Now()); serr != nil {
		s.Log.Warn("store custom action test", "err", serr)
	}
	writeJSON(w, 200, out)
}

// ---- templates for the wizard ----------------------------------------------------------------------

func ptrF(f float64) *float64 { return &f }

var customTemplates = []map[string]any{
	{
		"id": "courier_status", "title": "Courier: where is my parcel", "description": "Look up a shipment by its tracking number.",
		"action": customaction.Definition{
			Name: "courier_status", Label: "Courier shipment status", Kind: "read", Method: "GET",
			Description: "Status, expected delivery date and last scan of a shipment, by tracking number.",
			URL:         "https://courier.example.com/v1/shipments/{{input.tracking_number}}",
			Auth:        customaction.Auth{Type: "bearer"},
			InputFields: []customaction.InputField{{Name: "tracking_number", Label: "Tracking number", Type: customaction.TString, Required: true,
				Pattern: "[A-Za-z0-9-]{6,40}", Description: "The shipment's tracking number, e.g. ZC100001"}},
			OutputFields: []customaction.OutputField{{Name: "status", Path: "$.shipment.status", Label: "Status"},
				{Name: "eta", Path: "$.shipment.eta", Label: "Expected delivery"}, {Name: "last_city", Path: "$.shipment.last_scan.city", Label: "Last scan"}},
			UnavailableMessage: "I can't check the parcel right now because the courier system is not answering.",
		},
	},
	{
		"id": "payment_link", "title": "Payments: send a payment link", "description": "Create a payment link for an amount.",
		"action": customaction.Definition{
			Name: "payment_link", Label: "Create payment link", Kind: "write", Risk: "medium", Method: "POST",
			Description: "Creates a payment link for the amount and currency; returns the link.",
			URL:         "https://payments.example.com/v1/payment-links",
			Auth:        customaction.Auth{Type: "header", Name: "X-Api-Key"},
			Body:        json.RawMessage(`{"amount":"{{input.amount}}","currency":"{{input.currency}}","reference":"{{input.reference}}","customer_phone":"{{input.customer_phone}}"}`),
			InputFields: []customaction.InputField{
				{Name: "amount", Label: "Amount", Type: customaction.TNumber, Required: true, Min: ptrF(1), Max: ptrF(5000)},
				{Name: "currency", Label: "Currency", Type: customaction.TEnum, Required: true, Enum: []string{"SAR", "AED", "QAR", "BHD", "USD"}},
				{Name: "reference", Label: "Reference", Type: customaction.TString, MaxLength: 60},
				{Name: "customer_phone", Label: "Customer phone", Type: customaction.TPhone},
			},
			OutputFields:  []customaction.OutputField{{Name: "link_id", Path: "$.payment_link.id"}, {Name: "url", Path: "$.payment_link.url"}},
			QueueWhenDown: true,
		},
	},
	{
		"id": "delivery_slots", "title": "Calendar: free delivery slots", "description": "List free slots on a day.",
		"action": customaction.Definition{
			Name: "delivery_slots", Label: "Free delivery slots", Kind: "read", Method: "GET",
			Description: "Free delivery slots on a date.",
			URL:         "https://courier.example.com/v1/slots", Query: map[string]string{"date": "{{input.date}}"},
			InputFields:  []customaction.InputField{{Name: "date", Label: "Date", Type: customaction.TDate, Required: true}},
			OutputFields: []customaction.OutputField{{Name: "count", Path: "$.count"}, {Name: "slots", Path: "$.slots"}},
		},
	},
}

func (s *Server) customTemplates(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, 200, map[string]any{"items": customTemplates, "next_cursor": nil})
}
