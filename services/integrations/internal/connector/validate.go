package connector

import (
	"fmt"
	"math"
	"sort"
	"strings"
)

// FieldError is one invalid field.
type FieldError struct {
	Field   string `json:"field"`
	Message string `json:"message"`
}

// ValidationError lists invalid fields.
type ValidationError struct{ Errors []FieldError }

func (v *ValidationError) Error() string {
	var parts []string
	for _, e := range v.Errors {
		parts = append(parts, e.Field+": "+e.Message)
	}
	return strings.Join(parts, "; ")
}

const maxValueLen = 16 << 10

// ValidateConfig checks plain config values and secret values against the
// manifest. cfg holds only non-secret fields; secrets the secret fields that
// are set (values non-empty). It returns cfg with types normalised.
func ValidateConfig(m Manifest, cfg map[string]any, secrets map[string]string) (map[string]any, error) {
	var errs []FieldError
	out := map[string]any{}
	for k, v := range cfg {
		f, ok := m.Field(k)
		switch {
		case !ok:
			errs = append(errs, FieldError{"config." + k, "unknown field"})
			continue
		case f.Secret:
			errs = append(errs, FieldError{"config." + k, "is a secret; send it in secrets"})
			continue
		case v == nil:
			continue // null clears the field
		}
		nv, err := checkValue(f, v)
		if err != nil {
			errs = append(errs, FieldError{"config." + k, err.Error()})
			continue
		}
		out[k] = nv
	}
	for k, v := range secrets {
		f, ok := m.Field(k)
		switch {
		case !ok:
			errs = append(errs, FieldError{"secrets." + k, "unknown field"})
		case !f.Secret:
			errs = append(errs, FieldError{"secrets." + k, "is not a secret; send it in config"})
		default:
			if _, err := checkValue(f, v); err != nil {
				errs = append(errs, FieldError{"secrets." + k, err.Error()})
			}
		}
	}
	withDefaults := WithDefaults(m, out)
	for _, f := range m.Fields {
		if !required(f, withDefaults) {
			continue
		}
		if f.Secret {
			if secrets[f.Name] == "" {
				errs = append(errs, FieldError{"secrets." + f.Name, "is required"})
			}
		} else if s, isStr := withDefaults[f.Name].(string); withDefaults[f.Name] == nil || (isStr && s == "") {
			errs = append(errs, FieldError{"config." + f.Name, "is required"})
		}
	}
	if len(errs) > 0 {
		sort.Slice(errs, func(i, j int) bool { return errs[i].Field < errs[j].Field })
		return nil, &ValidationError{errs}
	}
	return out, nil
}

func required(f Field, values map[string]any) bool {
	if f.Required {
		return true
	}
	if len(f.RequiredWhen) == 0 {
		return false
	}
	for k, want := range f.RequiredWhen {
		if fmt.Sprint(values[k]) != want {
			return false
		}
	}
	return true
}

func checkValue(f Field, v any) (any, error) {
	switch f.Type {
	case FieldBool:
		b, ok := v.(bool)
		if !ok {
			return nil, fmt.Errorf("must be true or false")
		}
		return b, nil
	case FieldInt:
		n, ok := v.(float64)
		if !ok || n != math.Trunc(n) || math.Abs(n) > 1e9 {
			return nil, fmt.Errorf("must be an integer")
		}
		return n, nil
	}
	s, ok := v.(string)
	if !ok {
		return nil, fmt.Errorf("must be a string")
	}
	if len(s) > maxValueLen {
		return nil, fmt.Errorf("is too long")
	}
	if f.Type != FieldText {
		s = strings.TrimSpace(s)
		if strings.ContainsAny(s, "\r\n") {
			return nil, fmt.Errorf("must be one line")
		}
	}
	switch f.Type {
	case FieldEnum:
		for _, e := range f.Enum {
			if s == e {
				return s, nil
			}
		}
		return nil, fmt.Errorf("must be one of %s", strings.Join(f.Enum, ", "))
	case FieldURL:
		if s == "" {
			return s, nil
		}
		if _, err := CheckURL(s, f.HTTPSOnly); err != nil {
			return nil, err
		}
	}
	return s, nil
}

// WithDefaults returns cfg with manifest defaults filled in.
func WithDefaults(m Manifest, cfg map[string]any) map[string]any {
	out := map[string]any{}
	for _, f := range m.Fields {
		if !f.Secret && f.Default != nil {
			out[f.Name] = f.Default
		}
	}
	for k, v := range cfg {
		out[k] = v
	}
	return out
}
