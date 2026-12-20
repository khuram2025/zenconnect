package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"github.com/khuram2025/zenconnect/services/conv-intel/internal/actions"
	"github.com/khuram2025/zenconnect/services/conv-intel/internal/store"
)

// Copilot action proposals (build plan P2-11). The copilot proposes actions only from the action
// catalogue (services/integrations): rules on what the customer said, and the model when a real
// one is configured. A proposal is a suggestion of kind "action" with draft arguments; nothing
// runs until the agent presses Run (POST .../conversations/{call_id}/actions).

var (
	// Word edges written out: \b is ASCII-only in Go, so it never matches next to Arabic letters.
	reOrderRef = regexp.MustCompile(`(?i)(?:^|[^\p{L}\p{N}])(?:order|طلب|الطلب)(?:\s+(?:number|no\.?|id|رقم))?\s*[#:]?\s*([A-Z]{0,4}-?[0-9]{3,12})(?:$|[^\p{L}\p{N}])`)
	reCaseRef  = regexp.MustCompile(`(?i)(?:^|[^\p{L}\p{N}])(?:case|ticket|الحالة|حالة|تذكرة)(?:\s+(?:number|no\.?|id|رقم))?\s*[#:]?\s*([A-Z]{0,4}-?[0-9]{3,12})(?:$|[^\p{L}\p{N}])`)
	ticketAsk  = []string{"complaint", "complain", "open a ticket", "raise a ticket", "log a ticket", "not working", "still broken",
		"شكوى", "اشتكي", "لا يعمل"}
)

// proposal is one rule's draft action.
type proposal struct {
	tool, title, text, key string
	args                   map[string]any
}

// ruleProposals finds catalogue actions the customer's line asks for.
func ruleProposals(text string, have map[string]bool) []proposal {
	var out []proposal
	if m := reOrderRef.FindStringSubmatch(text); m != nil && have["get_record"] {
		id := strings.ToUpper(m[1])
		out = append(out, proposal{tool: "get_record", key: "order:" + id, title: "Look up order " + id,
			text: "The customer gave an order number. Run to read the order from the connected system.",
			args: map[string]any{"object": "order", "id": id}})
	}
	if m := reCaseRef.FindStringSubmatch(text); m != nil && have["get_record"] {
		id := strings.ToUpper(m[1])
		out = append(out, proposal{tool: "get_record", key: "case:" + id, title: "Look up case " + id,
			text: "The customer gave a case number. Run to read the case.", args: map[string]any{"object": "case", "id": id}})
	} else if _, ok := matchPhrase(text, ticketAsk); ok && have["create_ticket"] {
		subject := strings.TrimSpace(clip(text, 120))
		if len([]rune(subject)) < 3 {
			subject = "Customer complaint"
		}
		out = append(out, proposal{tool: "create_ticket", key: "ticket", title: "Open a ticket",
			text: "The customer reports a problem. Check the subject, then Run to open a ticket.",
			args: map[string]any{"subject": subject, "priority": "normal"}})
	}
	return out
}

// proposeActions turns what the customer said into action proposals.
func (e *Engine) proposeActions(ctx context.Context, lc *liveConv, seg store.Segment) {
	if e.Actions == nil {
		return
	}
	have, _ := e.catalogueNames(ctx, lc.tid)
	if len(have) == 0 {
		return
	}
	for _, p := range ruleProposals(seg.Text, have) {
		e.suggestAction(ctx, lc, "rule", p)
	}
}

func (e *Engine) catalogueNames(ctx context.Context, tid string) (map[string]bool, []actions.Action) {
	cat, err := e.Actions.Catalogue(ctx, tid)
	if err != nil {
		e.Log.Debug("action catalogue", "err", err)
		return nil, nil
	}
	have := map[string]bool{}
	for _, a := range cat {
		have[a.Name] = true
	}
	return have, cat
}

func (e *Engine) suggestAction(ctx context.Context, lc *liveConv, source string, p proposal) {
	args, _ := json.Marshal(p.args)
	e.suggest(ctx, lc, store.Suggestion{Kind: "action", Source: source, DedupeKey: clip("action:"+p.tool+":"+p.key, 200),
		Title: clip(p.title, 120), Text: clip(p.text, 600), Action: &store.ProposedAction{Tool: p.tool, Arguments: args}})
}

// catalogueForModel describes the actions the model may propose.
func catalogueForModel(cat []actions.Action) string {
	if len(cat) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("<actions>\n")
	for _, a := range cat {
		fmt.Fprintf(&b, "<action name=%q kind=%q>%s Arguments schema: %s</action>\n", a.Name, a.Kind, a.Description, string(a.InputSchema))
	}
	b.WriteString("</actions>\n")
	return b.String()
}
