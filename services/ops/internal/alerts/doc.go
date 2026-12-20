package alerts

import (
	"fmt"
	"strings"
)

// DocBegin and DocEnd mark the generated rule list in docs/ops/alerts.md.
const (
	DocBegin = "<!-- alert-rules:begin (generated from services/ops/internal/alerts/rules.go; UPDATE_DOCS=1 go test ./internal/alerts) -->"
	DocEnd   = "<!-- alert-rules:end -->"
)

// Markdown renders the catalogue for docs/ops/alerts.md.
func Markdown() string {
	var b strings.Builder
	b.WriteString(DocBegin + "\n\n")
	area := ""
	for i, r := range Catalogue() {
		if r.Area != area {
			area = r.Area
			fmt.Fprintf(&b, "### %s\n\n", area)
		}
		fmt.Fprintf(&b, "%d. **`%s`** (%s) %s\n", i+1, r.ID, r.Severity, r.Title+".")
		fmt.Fprintf(&b, "   - When: %s\n", r.When)
		fmt.Fprintf(&b, "   - Holds for: %s\n", r.ForText)
		fmt.Fprintf(&b, "   - What to do: %s\n\n", r.Action)
	}
	b.WriteString(DocEnd)
	return b.String()
}
