// Package customaction runs no-code REST actions (build plan P3-10, ADR 0023 section 11): an
// administrator describes one call to any REST system (method, URL, query, headers, body) with
// placeholders, the input fields the caller (an AI agent or a person) must supply, the credentials it
// needs, and which parts of the JSON answer come back. Nothing here is code a company writes.
//
// Templates use {{input.<field>}} and {{secret.<name>}}. Inputs never reach the scheme, host or port of
// the URL (so the model cannot choose where the call goes), and secrets only reach headers, the query
// and the auth scheme (never the URL path or the body, which a remote system may echo back). Answers
// are read as JSON, capped at 256 KB, and only the mapped output fields are returned.
package customaction

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/netguard"
)

// Field types an input can have.
const (
	TString  = "string"
	TInteger = "integer"
	TNumber  = "number"
	TBoolean = "boolean"
	TEnum    = "enum"
	TPhone   = "phone"
	TDate    = "date"
)

// InputField is one value the caller supplies.
type InputField struct {
	Name        string   `json:"name"`
	Label       string   `json:"label,omitempty"`
	Type        string   `json:"type"`
	Required    bool     `json:"required,omitempty"`
	Description string   `json:"description,omitempty"`
	Enum        []string `json:"enum,omitempty"`
	Pattern     string   `json:"pattern,omitempty"`
	MaxLength   int      `json:"max_length,omitempty"`
	Min         *float64 `json:"min,omitempty"`
	Max         *float64 `json:"max,omitempty"`
}

// OutputField is one value taken from the JSON answer.
type OutputField struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	Label string `json:"label,omitempty"`
}

// Auth says how credentials are sent.
type Auth struct {
	// Type: none, bearer (secret token), basic (secrets username, password), header or query
	// (secret api_key under Name).
	Type string `json:"type"`
	Name string `json:"name,omitempty"`
}

// Definition is one custom action.
type Definition struct {
	ID                 string            `json:"id"`
	TenantID           string            `json:"-"`
	Name               string            `json:"name"`
	Label              string            `json:"label"`
	Description        string            `json:"description"`
	Kind               string            `json:"kind"`
	Risk               string            `json:"risk"`
	Method             string            `json:"method"`
	URL                string            `json:"url"`
	Query              map[string]string `json:"query"`
	Headers            map[string]string `json:"headers"`
	Body               json.RawMessage   `json:"body,omitempty"`
	Auth               Auth              `json:"auth"`
	InputFields        []InputField      `json:"input_fields"`
	OutputFields       []OutputField     `json:"output_fields"`
	NotFoundStatus     []int             `json:"not_found_status"`
	TimeoutMS          int               `json:"timeout_ms"`
	QueueWhenDown      bool              `json:"queue_when_down"`
	UnavailableMessage string            `json:"unavailable_message,omitempty"`
	Enabled            bool              `json:"enabled"`
	SecretKeyID        string            `json:"-"`
	SecretCipher       []byte            `json:"-"`
	SecretFields       []string          `json:"secrets_set"`
	Version            int               `json:"version"`
	LastTestAt         *time.Time        `json:"last_test_at"`
	LastTestStatus     string            `json:"last_test_status,omitempty"`
	LastTestDetail     string            `json:"last_test_detail,omitempty"`
	CreatedBy          string            `json:"created_by,omitempty"`
	UpdatedBy          string            `json:"updated_by,omitempty"`
	CreatedAt          time.Time         `json:"created_at"`
	UpdatedAt          time.Time         `json:"updated_at"`
}

// SecretsNeeded lists the secrets the auth scheme and templates refer to.
func (d Definition) SecretsNeeded() []string {
	set := map[string]bool{}
	switch d.Auth.Type {
	case "bearer":
		set["token"] = true
	case "basic":
		set["username"], set["password"] = true, true
	case "header", "query":
		set["api_key"] = true
	}
	for _, t := range d.templates() {
		for _, m := range placeholder.FindAllStringSubmatch(t.text, -1) {
			if m[1] == "secret" {
				set[m[2]] = true
			}
		}
	}
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}

var (
	reName      = regexp.MustCompile(`^[a-z][a-z0-9_]{2,40}$`)
	reField     = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)
	reSecret    = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)
	reHeader    = regexp.MustCompile(`^[A-Za-z0-9-]{1,60}$`)
	rePath      = regexp.MustCompile(`^\$?(\.?[A-Za-z0-9_-]+|\[[0-9]{1,4}\])+$`)
	placeholder = regexp.MustCompile(`\{\{\s*(input|secret)\.([a-z][a-z0-9_]{0,39})\s*\}\}`)
	anyBraces   = regexp.MustCompile(`\{\{[^}]*\}\}`)
	rePhone     = regexp.MustCompile(`^\+?[0-9]{6,15}$`)
	reDate      = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`)
	forbiddenH  = map[string]bool{"host": true, "content-length": true, "transfer-encoding": true, "connection": true,
		"te": true, "upgrade": true, "proxy-authorization": true, "cookie": true}
)

type tmpl struct {
	where string // url_path, query, header, body
	text  string
}

func (d Definition) templates() []tmpl {
	var out []tmpl
	out = append(out, tmpl{"url", d.URL})
	for _, v := range d.Query {
		out = append(out, tmpl{"query", v})
	}
	for _, v := range d.Headers {
		out = append(out, tmpl{"header", v})
	}
	if len(d.Body) > 0 {
		out = append(out, tmpl{"body", string(d.Body)})
	}
	return out
}

// FieldError is one problem with a definition or an input.
type FieldError = connector.FieldError

// Validate checks a definition and fills defaults. secretsSet lists secrets that are stored (or about
// to be).
func Validate(d *Definition) []FieldError {
	var errs []FieldError
	add := func(f, m string) { errs = append(errs, FieldError{Field: f, Message: m}) }
	if !reName.MatchString(d.Name) {
		add("name", "3-41 lower-case letters, digits or _, starting with a letter")
	}
	d.Label = strings.TrimSpace(d.Label)
	if d.Label == "" || len(d.Label) > 80 {
		add("label", "1-80 characters")
	}
	if len(d.Description) > 500 {
		add("description", "at most 500 characters")
	}
	if d.Kind != "read" && d.Kind != "write" {
		add("kind", "read or write")
	}
	if d.Risk == "" {
		d.Risk = map[string]string{"read": "low", "write": "medium"}[d.Kind]
	}
	if !slices.Contains([]string{"low", "medium", "high"}, d.Risk) {
		add("risk", "low, medium or high")
	}
	d.Method = strings.ToUpper(d.Method)
	if !slices.Contains([]string{"GET", "POST", "PUT", "PATCH", "DELETE"}, d.Method) {
		add("method", "GET, POST, PUT, PATCH or DELETE")
	}
	if d.Kind == "read" && d.Method != "GET" && d.Method != "POST" {
		add("method", "a read action uses GET or POST")
	}
	if d.TimeoutMS == 0 {
		d.TimeoutMS = 8000
	}
	if d.TimeoutMS < 500 || d.TimeoutMS > 15000 {
		add("timeout_ms", "500-15000")
	}
	if d.QueueWhenDown && d.Kind != "write" {
		add("queue_when_down", "only write actions can wait in the write queue")
	}
	if len(d.UnavailableMessage) > 300 {
		add("unavailable_message", "at most 300 characters")
	}
	if len(d.NotFoundStatus) == 0 {
		d.NotFoundStatus = []int{404}
	}
	for _, s := range d.NotFoundStatus {
		if s < 400 || s > 499 || len(d.NotFoundStatus) > 5 {
			add("not_found_status", "up to five 4xx statuses")
			break
		}
	}
	if d.Query == nil {
		d.Query = map[string]string{}
	}
	if d.Headers == nil {
		d.Headers = map[string]string{}
	}

	// Inputs.
	inputs := map[string]InputField{}
	if len(d.InputFields) > 20 {
		add("input_fields", "at most 20 fields")
	}
	for i, f := range d.InputFields {
		p := fmt.Sprintf("input_fields[%d]", i)
		if !reField.MatchString(f.Name) {
			add(p+".name", "lower-case letters, digits or _, starting with a letter")
		}
		if _, dup := inputs[f.Name]; dup {
			add(p+".name", "used twice")
		}
		if !slices.Contains([]string{TString, TInteger, TNumber, TBoolean, TEnum, TPhone, TDate}, f.Type) {
			add(p+".type", "string, integer, number, boolean, enum, phone or date")
		}
		if f.Type == TEnum && (len(f.Enum) == 0 || len(f.Enum) > 30) {
			add(p+".enum", "1-30 choices")
		}
		if f.Pattern != "" {
			if len(f.Pattern) > 200 {
				add(p+".pattern", "at most 200 characters")
			} else if _, err := regexp.Compile(f.Pattern); err != nil {
				add(p+".pattern", "not a valid pattern")
			}
		}
		if f.MaxLength < 0 || f.MaxLength > 2000 {
			add(p+".max_length", "0-2000")
		}
		if len(f.Description) > 300 || len(f.Label) > 80 {
			add(p+".description", "label up to 80, description up to 300 characters")
		}
		inputs[f.Name] = f
	}

	// URL: inputs and secrets stay out of the scheme, host and port.
	u, err := url.Parse(placeholder.ReplaceAllString(d.URL, "x"))
	switch {
	case err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "":
		add("url", "an http:// or https:// address")
	case u.User != nil:
		add("url", "put credentials in the auth settings, not in the address")
	case len(d.URL) > 1000:
		add("url", "at most 1000 characters")
	default:
		if i := strings.Index(d.URL, "://"); i >= 0 {
			rest := d.URL[i+3:]
			end := strings.IndexAny(rest, "/?#")
			if end < 0 {
				end = len(rest)
			}
			if anyBraces.MatchString(rest[:end]) {
				add("url", "the scheme, host and port cannot contain placeholders")
			}
		}
		if strings.Contains(d.URL, "#") {
			add("url", "no #fragment")
		}
	}
	for k := range d.Query {
		if k == "" || len(k) > 60 || strings.ContainsAny(k, "{}&=#") {
			add("query", "query names are 1-60 characters without {}&=#")
			break
		}
	}
	for k := range d.Headers {
		if !reHeader.MatchString(k) || forbiddenH[strings.ToLower(k)] || (d.Auth.Type != "none" && d.Auth.Type != "" && strings.EqualFold(k, "Authorization")) {
			add("headers", fmt.Sprintf("header %q is not allowed", k))
		}
	}
	if len(d.Body) > 0 {
		var v any
		if err := json.Unmarshal(d.Body, &v); err != nil {
			add("body", "the body template must be JSON")
		}
		if d.Method == "GET" || d.Method == "DELETE" {
			add("body", "GET and DELETE requests have no body")
		}
	}

	// Placeholders: inputs must exist; secrets only in the query and headers.
	for _, t := range d.templates() {
		for _, m := range anyBraces.FindAllString(t.text, -1) {
			pm := placeholder.FindStringSubmatch(m)
			switch {
			case pm == nil:
				add(t.where, fmt.Sprintf("%s is not a placeholder: use {{input.<field>}} or {{secret.<name>}}", m))
			case pm[1] == "input" && !hasInput(inputs, pm[2]):
				add(t.where, fmt.Sprintf("%s refers to an input field that is not defined", m))
			case pm[1] == "secret" && (t.where == "url" || t.where == "body"):
				add(t.where, "secrets can be used only in headers, the query or the auth settings")
			}
		}
	}

	switch d.Auth.Type {
	case "", "none":
		d.Auth = Auth{Type: "none"}
	case "bearer", "basic":
		d.Auth.Name = ""
	case "header":
		if !reHeader.MatchString(d.Auth.Name) || forbiddenH[strings.ToLower(d.Auth.Name)] {
			add("auth.name", "the header that carries the key, e.g. X-Api-Key")
		}
	case "query":
		if d.Auth.Name == "" || len(d.Auth.Name) > 60 || strings.ContainsAny(d.Auth.Name, "{}&=#") {
			add("auth.name", "the query parameter that carries the key")
		}
	default:
		add("auth.type", "none, bearer, basic, header or query")
	}

	// Outputs.
	if len(d.OutputFields) > 30 {
		add("output_fields", "at most 30 fields")
	}
	seen := map[string]bool{}
	for i, o := range d.OutputFields {
		p := fmt.Sprintf("output_fields[%d]", i)
		if !reField.MatchString(o.Name) || seen[o.Name] {
			add(p+".name", "a unique lower-case name")
		}
		seen[o.Name] = true
		if !rePath.MatchString(o.Path) || len(o.Path) > 200 {
			add(p+".path", "a JSON path such as $.shipment.status or items[0].name")
		}
	}
	return errs
}

func hasInput(m map[string]InputField, n string) bool { _, ok := m[n]; return ok }

// ValidSecretName reports whether n can name a secret.
func ValidSecretName(n string) bool { return reSecret.MatchString(n) }

// ---- inputs ---------------------------------------------------------------------------------------

// ErrInput is wrapped by input validation errors.
var ErrInput = errors.New("invalid input")

// InputError lists what is wrong with an input.
type InputError struct{ Errors []FieldError }

func (e *InputError) Error() string {
	parts := make([]string, len(e.Errors))
	for i, f := range e.Errors {
		parts[i] = f.Field + ": " + f.Message
	}
	return "invalid input: " + strings.Join(parts, "; ")
}
func (e *InputError) Is(t error) bool { return t == ErrInput }

// CheckInput validates raw (a JSON object) against the fields and returns typed values. Unknown
// fields are refused.
func CheckInput(d Definition, raw json.RawMessage) (map[string]any, error) {
	in := map[string]any{}
	if len(bytes.TrimSpace(raw)) > 0 && !bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		if err := dec.Decode(&in); err != nil {
			return nil, &InputError{[]FieldError{{Field: "input", Message: "must be a JSON object"}}}
		}
	}
	var errs []FieldError
	out := map[string]any{}
	known := map[string]bool{}
	for _, f := range d.InputFields {
		known[f.Name] = true
		v, ok := in[f.Name]
		if !ok || v == nil || v == "" {
			if f.Required {
				errs = append(errs, FieldError{Field: "input." + f.Name, Message: "required"})
			}
			continue
		}
		val, msg := coerce(f, v)
		if msg != "" {
			errs = append(errs, FieldError{Field: "input." + f.Name, Message: msg})
			continue
		}
		out[f.Name] = val
	}
	for k := range in {
		if !known[k] {
			errs = append(errs, FieldError{Field: "input." + k, Message: "not a field of this action"})
		}
	}
	if len(errs) > 0 {
		slices.SortFunc(errs, func(a, b FieldError) int { return strings.Compare(a.Field, b.Field) })
		return nil, &InputError{errs}
	}
	return out, nil
}

func coerce(f InputField, v any) (any, string) {
	switch f.Type {
	case TInteger, TNumber:
		var n float64
		switch t := v.(type) {
		case json.Number:
			x, err := t.Float64()
			if err != nil {
				return nil, "not a number"
			}
			n = x
		case float64:
			n = t
		case string:
			x, err := strconv.ParseFloat(strings.TrimSpace(t), 64)
			if err != nil {
				return nil, "not a number"
			}
			n = x
		default:
			return nil, "not a number"
		}
		if f.Type == TInteger && n != float64(int64(n)) {
			return nil, "not a whole number"
		}
		if f.Min != nil && n < *f.Min {
			return nil, fmt.Sprintf("at least %g", *f.Min)
		}
		if f.Max != nil && n > *f.Max {
			return nil, fmt.Sprintf("at most %g", *f.Max)
		}
		if f.Type == TInteger {
			return int64(n), ""
		}
		return n, ""
	case TBoolean:
		switch t := v.(type) {
		case bool:
			return t, ""
		case string:
			if b, err := strconv.ParseBool(t); err == nil {
				return b, ""
			}
		}
		return nil, "true or false"
	}
	s, ok := v.(string)
	if !ok {
		if n, isNum := v.(json.Number); isNum && f.Type != TEnum {
			s = n.String()
		} else {
			return nil, "must be text"
		}
	}
	s = strings.TrimSpace(s)
	max := f.MaxLength
	if max == 0 {
		max = 500
	}
	if len(s) > max {
		return nil, fmt.Sprintf("at most %d characters", max)
	}
	if strings.ContainsAny(s, "\r\n\x00") && f.Type != TString {
		return nil, "one line only"
	}
	switch f.Type {
	case TEnum:
		if !slices.Contains(f.Enum, s) {
			return nil, "one of " + strings.Join(f.Enum, ", ")
		}
	case TPhone:
		s = strings.NewReplacer(" ", "", "-", "", "(", "", ")", "").Replace(s)
		if !rePhone.MatchString(s) {
			return nil, "a phone number"
		}
	case TDate:
		if !reDate.MatchString(s) {
			return nil, "a date as YYYY-MM-DD"
		}
		if _, err := time.Parse("2006-01-02", s); err != nil {
			return nil, "a real date"
		}
	}
	if f.Pattern != "" {
		re, err := regexp.Compile("^(?:" + f.Pattern + ")$")
		if err != nil || !re.MatchString(s) {
			return nil, "does not match the expected format"
		}
	}
	return s, ""
}

// InputSchema is the JSON Schema of the inputs, for runtimes that show the action to a model.
func InputSchema(d Definition) map[string]any {
	props := map[string]any{}
	req := []string{}
	for _, f := range d.InputFields {
		p := map[string]any{}
		switch f.Type {
		case TInteger, TNumber, TBoolean:
			p["type"] = f.Type
		case TEnum:
			p["enum"] = f.Enum
		default:
			p["type"] = "string"
		}
		if f.Type == TDate {
			p["format"] = "date"
		}
		if f.Description != "" {
			p["description"] = f.Description
		}
		if f.Min != nil {
			p["minimum"] = *f.Min
		}
		if f.Max != nil {
			p["maximum"] = *f.Max
		}
		if f.MaxLength > 0 {
			p["maxLength"] = f.MaxLength
		}
		props[f.Name] = p
		if f.Required {
			req = append(req, f.Name)
		}
	}
	return map[string]any{"type": "object", "additionalProperties": false, "required": req, "properties": props}
}

// ---- running ----------------------------------------------------------------------------------------

// Result is one run's answer.
type Result struct {
	Status    int            `json:"status"`
	Found     bool           `json:"found"`
	Fields    map[string]any `json:"fields"`
	LatencyMS int64          `json:"latency_ms"`
	// Excerpt is the start of the raw answer with secrets masked (admin tests only).
	Excerpt string `json:"-"`
}

const maxAnswer = 256 << 10

// Request is a built request, for dry runs and tests.
type Request struct {
	Method string            `json:"method"`
	URL    string            `json:"url"`
	Header map[string]string `json:"headers"`
	Body   json.RawMessage   `json:"body,omitempty"`
}

func render(text string, input map[string]any, sec map[string]string, enc func(string) string) (string, bool, error) {
	empty := false
	var err error
	out := placeholder.ReplaceAllStringFunc(text, func(m string) string {
		pm := placeholder.FindStringSubmatch(m)
		var s string
		if pm[1] == "input" {
			v, ok := input[pm[2]]
			if !ok {
				empty = true
				return ""
			}
			s = fmt.Sprint(v)
		} else {
			v, ok := sec[pm[2]]
			if !ok {
				err = connector.Errf(connector.KindConfig, "secret %q is not set", pm[2])
				return ""
			}
			s = v
		}
		if enc != nil {
			return enc(s)
		}
		return s
	})
	return out, empty, err
}

func renderBody(v any, input map[string]any) any {
	switch t := v.(type) {
	case string:
		if pm := placeholder.FindStringSubmatch(t); pm != nil && pm[0] == strings.TrimSpace(t) && pm[1] == "input" {
			if x, ok := input[pm[2]]; ok {
				return x
			}
			return nil
		}
		s, _, _ := render(t, input, nil, nil)
		return s
	case []any:
		out := make([]any, 0, len(t))
		for _, x := range t {
			out = append(out, renderBody(x, input))
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, x := range t {
			r := renderBody(x, input)
			if r == nil {
				if _, wasNull := x.(string); wasNull {
					continue // optional input left out: drop the key
				}
			}
			out[k] = r
		}
		return out
	}
	return v
}

// Build renders the request. Secrets are placed in headers and the query only.
func Build(d Definition, input map[string]any, sec map[string]string, idempotencyKey string) (*http.Request, Request, error) {
	rawURL, _, err := render(d.URL, input, sec, url.PathEscape)
	if err != nil {
		return nil, Request{}, err
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, Request{}, connector.Errf(connector.KindConfig, "bad address: %v", err)
	}
	q := u.Query()
	shown := Request{Method: d.Method, Header: map[string]string{}}
	keys := make([]string, 0, len(d.Query))
	for k := range d.Query {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	for _, k := range keys {
		v, empty, err := render(d.Query[k], input, sec, nil)
		if err != nil {
			return nil, Request{}, err
		}
		if empty && v == "" {
			continue
		}
		q.Set(k, v)
	}
	hdr := http.Header{}
	for k, tv := range d.Headers {
		v, _, err := render(tv, input, sec, nil)
		if err != nil {
			return nil, Request{}, err
		}
		if strings.ContainsAny(v, "\r\n") {
			return nil, Request{}, connector.Errf(connector.KindInvalid, "header %s would contain a line break", k)
		}
		hdr.Set(k, v)
		shown.Header[k] = mask(tv)
	}
	need := func(n string) (string, error) {
		v, ok := sec[n]
		if !ok || v == "" {
			return "", connector.Errf(connector.KindConfig, "secret %q is not set", n)
		}
		return v, nil
	}
	switch d.Auth.Type {
	case "bearer":
		t, err := need("token")
		if err != nil {
			return nil, Request{}, err
		}
		hdr.Set("Authorization", "Bearer "+t)
		shown.Header["Authorization"] = "Bearer •••"
	case "basic":
		user, err := need("username")
		if err != nil {
			return nil, Request{}, err
		}
		pass, err := need("password")
		if err != nil {
			return nil, Request{}, err
		}
		r0, _ := http.NewRequest("GET", "http://x", nil)
		r0.SetBasicAuth(user, pass)
		hdr.Set("Authorization", r0.Header.Get("Authorization"))
		shown.Header["Authorization"] = "Basic •••"
	case "header":
		k, err := need("api_key")
		if err != nil {
			return nil, Request{}, err
		}
		hdr.Set(d.Auth.Name, k)
		shown.Header[d.Auth.Name] = "•••"
	case "query":
		k, err := need("api_key")
		if err != nil {
			return nil, Request{}, err
		}
		q.Set(d.Auth.Name, k)
	}
	u.RawQuery = q.Encode()
	var body []byte
	if len(d.Body) > 0 {
		var v any
		if err := json.Unmarshal(d.Body, &v); err != nil {
			return nil, Request{}, connector.Errf(connector.KindConfig, "body template is not JSON")
		}
		body, _ = json.Marshal(renderBody(v, input))
		hdr.Set("Content-Type", "application/json")
		shown.Body = body
	}
	if hdr.Get("Accept") == "" {
		hdr.Set("Accept", "application/json")
	}
	hdr.Set("User-Agent", "ZenConnect-Actions/1")
	if d.Kind == "write" && idempotencyKey != "" && hdr.Get("Idempotency-Key") == "" {
		hdr.Set("Idempotency-Key", idempotencyKey)
	}
	req, err := http.NewRequest(d.Method, u.String(), bytes.NewReader(body))
	if err != nil {
		return nil, Request{}, connector.Errf(connector.KindConfig, "bad request: %v", err)
	}
	if body == nil {
		req.Body = http.NoBody
	}
	req.Header = hdr
	shown.URL = maskQuery(u, d, sec)
	return req, shown, nil
}

func mask(t string) string {
	return placeholder.ReplaceAllStringFunc(t, func(m string) string {
		if strings.Contains(m, "secret.") {
			return "•••"
		}
		return m
	})
}

func maskQuery(u *url.URL, d Definition, sec map[string]string) string {
	c := *u
	q := c.Query()
	if d.Auth.Type == "query" {
		q.Set(d.Auth.Name, "•••")
	}
	for k, t := range d.Query {
		if strings.Contains(t, "secret.") {
			q.Set(k, "•••")
		}
	}
	c.RawQuery = q.Encode()
	s := c.String()
	for _, v := range sec {
		if len(v) >= 4 {
			s = strings.ReplaceAll(s, url.QueryEscape(v), "•••")
		}
	}
	return s
}

// Run sends the request with c (the company's guarded client) and maps the answer.
func Run(ctx context.Context, c *http.Client, d Definition, input map[string]any, sec map[string]string, idempotencyKey string) (Result, error) {
	req, _, err := Build(d, input, sec, idempotencyKey)
	if err != nil {
		return Result{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(d.TimeoutMS)*time.Millisecond)
	defer cancel()
	start := time.Now()
	resp, err := c.Do(req.WithContext(netguard.WithPlain(ctx, req.URL.String())))
	if err != nil {
		var blocked *connector.BlockedError
		if errors.As(err, &blocked) {
			return Result{}, connector.Errf(connector.KindConfig, "%s", blocked.Error())
		}
		if ctx.Err() != nil {
			return Result{}, connector.Errf(connector.KindUnreachable, "no answer within %d ms", d.TimeoutMS)
		}
		return Result{}, connector.Errf(connector.KindUnreachable, "%s", cleanErr(err, sec))
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxAnswer+1))
	res := Result{Status: resp.StatusCode, LatencyMS: time.Since(start).Milliseconds(), Fields: map[string]any{}}
	if err != nil {
		return res, connector.Errf(connector.KindUnreachable, "reading the answer: %s", cleanErr(err, sec))
	}
	res.Excerpt = excerpt(b, sec)
	if len(b) > maxAnswer {
		return res, connector.Errf(connector.KindUpstream, "the answer is larger than 256 KB")
	}
	switch {
	case slices.Contains(d.NotFoundStatus, resp.StatusCode):
		return res, nil
	case resp.StatusCode >= 300 && resp.StatusCode < 400:
		return res, &connector.Error{Kind: connector.KindInvalid, Status: resp.StatusCode, Msg: "the system answered with a redirect, which actions do not follow"}
	case resp.StatusCode < 200 || resp.StatusCode >= 300:
		e := &connector.Error{Status: resp.StatusCode, Msg: excerpt(b, sec)}
		switch {
		case resp.StatusCode == 401 || resp.StatusCode == 403:
			e.Kind = connector.KindAuth
		case resp.StatusCode == 429:
			e.Kind, e.RetryAfter = connector.KindRateLimited, retryAfter(resp.Header.Get("Retry-After"))
		case resp.StatusCode == 408 || resp.StatusCode >= 500:
			e.Kind, e.RetryAfter = connector.KindUpstream, retryAfter(resp.Header.Get("Retry-After"))
		default:
			e.Kind = connector.KindInvalid
		}
		return res, e
	}
	res.Found = true
	if len(bytes.TrimSpace(b)) == 0 {
		return res, nil
	}
	var doc any
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	if err := dec.Decode(&doc); err != nil {
		if len(d.OutputFields) == 0 {
			return res, nil
		}
		return res, &connector.Error{Kind: connector.KindUpstream, Status: resp.StatusCode, Msg: "the answer is not JSON"}
	}
	for _, o := range d.OutputFields {
		if v, ok := Lookup(doc, o.Path); ok {
			res.Fields[o.Name] = plain(v)
		} else {
			res.Fields[o.Name] = nil
		}
	}
	return res, nil
}

func retryAfter(v string) time.Duration {
	if s, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && s >= 0 {
		return time.Duration(s) * time.Second
	}
	return 0
}

func plain(v any) any {
	if n, ok := v.(json.Number); ok {
		if i, err := n.Int64(); err == nil {
			return i
		}
		f, _ := n.Float64()
		return f
	}
	switch t := v.(type) {
	case []any:
		out := make([]any, len(t))
		for i, x := range t {
			out[i] = plain(x)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, x := range t {
			out[k] = plain(x)
		}
		return out
	}
	return v
}

func cleanErr(err error, sec map[string]string) string {
	s := err.Error()
	if i := strings.Index(s, "?"); i >= 0 {
		if end := strings.IndexAny(s[i:], "\" :"); end > 0 {
			s = s[:i] + s[i+end:]
		} else {
			s = s[:i]
		}
	}
	for _, v := range sec {
		if len(v) >= 4 {
			s = strings.ReplaceAll(s, v, "•••")
		}
	}
	if len(s) > 300 {
		s = s[:300]
	}
	return s
}

func excerpt(b []byte, sec map[string]string) string {
	s := string(b)
	if len(s) > 2000 {
		s = s[:2000] + "…"
	}
	for _, v := range sec {
		if len(v) >= 4 {
			s = strings.ReplaceAll(s, v, "•••")
		}
	}
	return s
}

// Lookup reads a value by a path such as $.a.b[0].c or a.b.0.c.
func Lookup(doc any, path string) (any, bool) {
	path = strings.TrimPrefix(strings.TrimPrefix(path, "$"), ".")
	cur := doc
	for path != "" {
		var key string
		if strings.HasPrefix(path, "[") {
			end := strings.Index(path, "]")
			if end < 0 {
				return nil, false
			}
			key, path = path[1:end], path[end+1:]
		} else {
			end := strings.IndexAny(path, ".[")
			if end < 0 {
				end = len(path)
			}
			key, path = path[:end], path[end:]
		}
		path = strings.TrimPrefix(path, ".")
		switch t := cur.(type) {
		case map[string]any:
			v, ok := t[key]
			if !ok {
				return nil, false
			}
			cur = v
		case []any:
			i, err := strconv.Atoi(key)
			if err != nil || i < 0 || i >= len(t) {
				return nil, false
			}
			cur = t[i]
		default:
			return nil, false
		}
	}
	return cur, true
}
