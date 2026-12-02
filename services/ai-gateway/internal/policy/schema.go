package policy

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"
)

// Schema is a compiled subset of JSON Schema (draft 2020-12) for tool
// arguments. Compile rejects keywords it does not implement, so a policy
// author never believes a constraint is enforced when it is not.
type Schema struct {
	Types                []string
	Properties           map[string]*Schema
	Required             []string
	AdditionalProperties *bool
	Items                *Schema
	Enum                 []any
	Const                any
	hasConst             bool
	Minimum, Maximum     *float64
	ExclusiveMinimum     *float64
	ExclusiveMaximum     *float64
	MinLength, MaxLength *int
	Pattern              *regexp.Regexp
	MinItems, MaxItems   *int
	MultipleOf           *float64
}

var supported = map[string]bool{
	"type": true, "properties": true, "required": true, "additionalProperties": true,
	"items": true, "enum": true, "const": true, "minimum": true, "maximum": true,
	"exclusiveMinimum": true, "exclusiveMaximum": true, "minLength": true, "maxLength": true,
	"pattern": true, "minItems": true, "maxItems": true, "multipleOf": true,
	// annotations, ignored
	"description": true, "title": true, "examples": true, "default": true, "$comment": true,
	"$schema": true, "format": true,
}

// CompileSchema parses raw JSON Schema.
func CompileSchema(raw json.RawMessage) (*Schema, error) {
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("schema: %w", err)
	}
	return compile(m, "$")
}

func compile(m map[string]any, path string) (*Schema, error) {
	s := &Schema{}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if !supported[k] {
			return nil, fmt.Errorf("schema %s: keyword %q is not supported by the policy engine", path, k)
		}
	}
	num := func(k string) (*float64, error) {
		v, ok := m[k]
		if !ok {
			return nil, nil
		}
		f, ok := v.(float64)
		if !ok {
			return nil, fmt.Errorf("schema %s: %s must be a number", path, k)
		}
		return &f, nil
	}
	integer := func(k string) (*int, error) {
		f, err := num(k)
		if err != nil || f == nil {
			return nil, err
		}
		i := int(*f)
		return &i, nil
	}
	var err error
	switch t := m["type"].(type) {
	case string:
		s.Types = []string{t}
	case []any:
		for _, x := range t {
			if xs, ok := x.(string); ok {
				s.Types = append(s.Types, xs)
			}
		}
	case nil:
	default:
		return nil, fmt.Errorf("schema %s: type must be a string or array", path)
	}
	if props, ok := m["properties"].(map[string]any); ok {
		s.Properties = map[string]*Schema{}
		for name, sub := range props {
			sm, ok := sub.(map[string]any)
			if !ok {
				return nil, fmt.Errorf("schema %s.%s: must be an object", path, name)
			}
			if s.Properties[name], err = compile(sm, path+"."+name); err != nil {
				return nil, err
			}
		}
	}
	if req, ok := m["required"].([]any); ok {
		for _, r := range req {
			if rs, ok := r.(string); ok {
				s.Required = append(s.Required, rs)
			}
		}
	}
	if ap, ok := m["additionalProperties"]; ok {
		b, ok := ap.(bool)
		if !ok {
			return nil, fmt.Errorf("schema %s: additionalProperties must be true or false", path)
		}
		s.AdditionalProperties = &b
	}
	if it, ok := m["items"].(map[string]any); ok {
		if s.Items, err = compile(it, path+"[]"); err != nil {
			return nil, err
		}
	}
	if e, ok := m["enum"].([]any); ok {
		s.Enum = e
	}
	if c, ok := m["const"]; ok {
		s.Const, s.hasConst = c, true
	}
	for _, f := range []struct {
		k string
		p **float64
	}{{"minimum", &s.Minimum}, {"maximum", &s.Maximum}, {"exclusiveMinimum", &s.ExclusiveMinimum}, {"exclusiveMaximum", &s.ExclusiveMaximum}, {"multipleOf", &s.MultipleOf}} {
		if *f.p, err = num(f.k); err != nil {
			return nil, err
		}
	}
	for _, f := range []struct {
		k string
		p **int
	}{{"minLength", &s.MinLength}, {"maxLength", &s.MaxLength}, {"minItems", &s.MinItems}, {"maxItems", &s.MaxItems}} {
		if *f.p, err = integer(f.k); err != nil {
			return nil, err
		}
	}
	if p, ok := m["pattern"].(string); ok {
		if s.Pattern, err = regexp.Compile(p); err != nil {
			return nil, fmt.Errorf("schema %s: pattern: %w", path, err)
		}
	}
	return s, nil
}

// Validate returns every violation of v (a value decoded by encoding/json).
func (s *Schema) Validate(v any) []string {
	var errs []string
	s.validate(v, "args", &errs)
	return errs
}

func typeOf(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case float64:
		if x == math.Trunc(x) && !math.IsInf(x, 0) {
			return "integer"
		}
		return "number"
	case string:
		return "string"
	case []any:
		return "array"
	case map[string]any:
		return "object"
	}
	return "unknown"
}

func (s *Schema) validate(v any, path string, errs *[]string) {
	add := func(format string, a ...any) { *errs = append(*errs, path+": "+fmt.Sprintf(format, a...)) }
	if len(s.Types) > 0 {
		t, ok := typeOf(v), false
		for _, want := range s.Types {
			if want == t || (want == "number" && t == "integer") {
				ok = true
			}
		}
		if !ok {
			add("must be %s, got %s", strings.Join(s.Types, " or "), t)
			return
		}
	}
	if s.hasConst && !equalJSON(v, s.Const) {
		add("must equal %v", s.Const)
	}
	if len(s.Enum) > 0 {
		found := false
		for _, e := range s.Enum {
			if equalJSON(v, e) {
				found = true
			}
		}
		if !found {
			add("must be one of %v", s.Enum)
		}
	}
	switch x := v.(type) {
	case float64:
		if s.Minimum != nil && x < *s.Minimum {
			add("must be >= %v", *s.Minimum)
		}
		if s.Maximum != nil && x > *s.Maximum {
			add("must be <= %v", *s.Maximum)
		}
		if s.ExclusiveMinimum != nil && x <= *s.ExclusiveMinimum {
			add("must be > %v", *s.ExclusiveMinimum)
		}
		if s.ExclusiveMaximum != nil && x >= *s.ExclusiveMaximum {
			add("must be < %v", *s.ExclusiveMaximum)
		}
		if s.MultipleOf != nil && *s.MultipleOf > 0 {
			q := x / *s.MultipleOf
			if math.Abs(q-math.Round(q)) > 1e-9 {
				add("must be a multiple of %v", *s.MultipleOf)
			}
		}
	case string:
		n := utf8.RuneCountInString(x)
		if s.MinLength != nil && n < *s.MinLength {
			add("must be at least %d characters", *s.MinLength)
		}
		if s.MaxLength != nil && n > *s.MaxLength {
			add("must be at most %d characters", *s.MaxLength)
		}
		if s.Pattern != nil && !s.Pattern.MatchString(x) {
			add("must match %s", s.Pattern.String())
		}
	case []any:
		if s.MinItems != nil && len(x) < *s.MinItems {
			add("must have at least %d items", *s.MinItems)
		}
		if s.MaxItems != nil && len(x) > *s.MaxItems {
			add("must have at most %d items", *s.MaxItems)
		}
		if s.Items != nil {
			for i, it := range x {
				s.Items.validate(it, fmt.Sprintf("%s[%d]", path, i), errs)
			}
		}
	case map[string]any:
		for _, r := range s.Required {
			if _, ok := x[r]; !ok {
				add("missing required field %q", r)
			}
		}
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			if sub, ok := s.Properties[k]; ok {
				sub.validate(x[k], path+"."+k, errs)
			} else if s.AdditionalProperties != nil && !*s.AdditionalProperties {
				add("field %q is not allowed", k)
			}
		}
	}
}

func equalJSON(a, b any) bool {
	ab, _ := json.Marshal(a)
	bb, _ := json.Marshal(b)
	return string(ab) == string(bb)
}
