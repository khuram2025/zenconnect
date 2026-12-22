package semantic

// ToolSchema is the JSON Schema of a Spec, for the AI gateway's report_query
// tool. It uses only keywords the gateway's policy engine enforces (type,
// properties, required, additionalProperties, items, enum, min/max), so the
// gateway checks the model's arguments before this service sees them.
func (c *Catalog) ToolSchema() map[string]any {
	var metrics, dims, filterDims []string
	for _, m := range c.MetricOrder {
		if !c.Metrics[m].NotForAI {
			metrics = append(metrics, m)
		}
	}
	for _, d := range c.DimOrder {
		dims = append(dims, d)
		if c.Dimensions[d].Kind == DimAttribute {
			filterDims = append(filterDims, d)
		}
	}
	return map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"required":             []any{"metrics", "period"},
		"properties": map[string]any{
			"metrics": map[string]any{"type": "array", "minItems": 1, "maxItems": MaxMetrics,
				"items": map[string]any{"type": "string", "enum": toAny(metrics)}},
			"dimensions": map[string]any{"type": "array", "maxItems": MaxDimensions,
				"items": map[string]any{"type": "string", "enum": toAny(dims)}},
			"filters": map[string]any{"type": "array", "maxItems": MaxFilters,
				"items": map[string]any{"type": "object", "additionalProperties": false, "required": []any{"dimension", "values"},
					"properties": map[string]any{
						"dimension": map[string]any{"type": "string", "enum": toAny(filterDims)},
						"op":        map[string]any{"type": "string", "enum": []any{"in", "not_in"}},
						"values": map[string]any{"type": "array", "minItems": 1, "maxItems": MaxValues,
							"items": map[string]any{"type": "string", "maxLength": 200}},
					}}},
			"period": map[string]any{"type": "object", "additionalProperties": false,
				"properties": map[string]any{
					"preset": map[string]any{"type": "string", "enum": toAny(PresetOrder)},
					"from":   map[string]any{"type": "string", "maxLength": 40},
					"to":     map[string]any{"type": "string", "maxLength": 40},
				}},
			"compare": map[string]any{"type": "string", "enum": []any{"", "previous_period"}},
			"sort": map[string]any{"type": "array", "maxItems": 3,
				"items": map[string]any{"type": "object", "additionalProperties": false, "required": []any{"field"},
					"properties": map[string]any{
						"field": map[string]any{"type": "string", "maxLength": 60},
						"desc":  map[string]any{"type": "boolean"},
					}}},
			"limit":     map[string]any{"type": "integer", "minimum": 1, "maximum": MaxLimit},
			"time_zone": map[string]any{"type": "string", "maxLength": 64},
		},
	}
}

func toAny(s []string) []any {
	out := make([]any, len(s))
	for i, v := range s {
		out[i] = v
	}
	return out
}
