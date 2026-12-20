package alerts

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/khuram2025/zenconnect/services/ops/internal/store"
)

// Channel is where alerts go (ops_notify_channels).
type Channel struct {
	ID          string    `json:"id"`
	TenantID    string    `json:"tenant_id,omitempty"`
	Kind        string    `json:"kind"` // email, teams, snmp, syslog
	Name        string    `json:"name"`
	Target      string    `json:"target,omitempty"`
	TargetHint  string    `json:"target_hint,omitempty"`
	MinSeverity string    `json:"min_severity"`
	Enabled     bool      `json:"enabled"`
	Configured  bool      `json:"configured"` // false: a Teams channel whose webhook URL is not entered yet
	CreatedAt   time.Time `json:"created_at"`
}

// Publisher sends an event on the bus (nil = no bus).
type Publisher interface {
	Publish(ctx context.Context, tenantID, typ, subject string, data any) error
}

// MockNotifier renders each alert for every matching channel and records it in ops_notifications with
// status 'mocked'. Nothing is sent: this release has no outbound mail, Teams, SNMP or syslog delivery.
type MockNotifier struct {
	DB         *store.DB
	Bus        Publisher
	Log        *slog.Logger
	Site       func(ctx context.Context) []string // companies that see site alerts on the bus
	Hostname   string
	ConsoleURL string
}

// Render is the message as it would be sent on one kind of channel.
func Render(kind string, a Alert, transition, host, consoleURL string) string {
	state := "FIRING"
	if transition == "resolved" {
		state = "RESOLVED"
	}
	sev := strings.ToUpper(a.Severity)
	switch kind {
	case "email":
		return fmt.Sprintf("Subject: [ZenConnect %s] %s %s\n\n%s\n\nRule: %s\nSubject: %s\nStarted: %s\nAppliance: %s\nSystem status: %s/system\n",
			sev, state, a.Summary, a.Summary, a.Rule, a.Subject, a.StartedAt.UTC().Format(time.RFC3339), host, consoleURL)
	case "teams":
		b, _ := json.Marshal(map[string]any{
			"type": "message",
			"attachments": []map[string]any{{
				"contentType": "application/vnd.microsoft.card.adaptive",
				"content": map[string]any{
					"type": "AdaptiveCard", "version": "1.4",
					"body": []map[string]any{
						{"type": "TextBlock", "weight": "Bolder", "text": fmt.Sprintf("%s %s: %s", sev, state, a.Summary), "wrap": true},
						{"type": "FactSet", "facts": []map[string]string{
							{"title": "Rule", "value": a.Rule}, {"title": "Subject", "value": a.Subject},
							{"title": "Started", "value": a.StartedAt.UTC().Format(time.RFC3339)}, {"title": "Appliance", "value": host},
						}},
					},
					"actions": []map[string]string{{"type": "Action.OpenUrl", "title": "System status", "url": consoleURL + "/system"}},
				},
			}},
		})
		return string(b)
	case "snmp":
		// SNMPv2c trap varbinds under the ZenConnect enterprise arc (MIB in docs/ops/alerts.md).
		return fmt.Sprintf("trap zenconnectAlert%s\n1.3.6.1.4.1.65535.1.1.1 s %q\n1.3.6.1.4.1.65535.1.1.2 s %q\n1.3.6.1.4.1.65535.1.1.3 s %q\n1.3.6.1.4.1.65535.1.1.4 s %q\n1.3.6.1.4.1.65535.1.1.5 s %q",
			map[bool]string{true: "Cleared", false: "Raised"}[transition == "resolved"], a.Rule, a.Severity, a.Subject, a.Summary, host)
	case "syslog":
		pri := 8*16 + map[string]int{"critical": 2, "warning": 4, "info": 6}[a.Severity] // facility local0
		return fmt.Sprintf("<%d>1 %s %s zenconnect-ops - alert [zc@65535 rule=%q severity=%q state=%q subject=%q] %s",
			pri, time.Now().UTC().Format(time.RFC3339), host, a.Rule, a.Severity, strings.ToLower(state), a.Subject, a.Summary)
	}
	return a.Summary
}

func atLeast(sev, min string) bool { return sevRank(sev) >= sevRank(min) }

// Channels lists the channels visible in a scope.
func Channels(ctx context.Context, db *store.DB, sc store.Scope) ([]Channel, error) {
	var out []Channel
	err := db.Tx(ctx, sc, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id::text, coalesce(tenant_id::text, ''), kind, name, coalesce(target, ''), coalesce(target_hint, ''), min_severity, enabled, (kind <> 'teams' OR secret_target IS NOT NULL), created_at
			FROM ops_notify_channels ORDER BY created_at`)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Channel, error) {
			var c Channel
			err := r.Scan(&c.ID, &c.TenantID, &c.Kind, &c.Name, &c.Target, &c.TargetHint, &c.MinSeverity, &c.Enabled, &c.Configured, &c.CreatedAt)
			return c, err
		})
		return err
	})
	return out, err
}

// Notify records the mocked notifications and publishes the transition on the bus.
func (n *MockNotifier) Notify(ctx context.Context, a Alert, transition string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	sc := scopeOf(a.TenantID)
	chans, err := Channels(ctx, n.DB, sc)
	if err != nil && n.Log != nil {
		n.Log.Warn("alert channels", "err", err)
	}
	err = n.DB.Tx(ctx, sc, func(tx pgx.Tx) error {
		sent := 0
		for _, c := range chans {
			if !c.Enabled || !c.Configured || c.TenantID != a.TenantID || !atLeast(a.Severity, c.MinSeverity) {
				continue
			}
			msg := Render(c.Kind, a, transition, n.Hostname, n.ConsoleURL)
			if _, err := tx.Exec(ctx, `INSERT INTO ops_notifications (tenant_id, alert_id, channel_id, kind, transition, status, rendered)
				VALUES ($1, $2, $3, $4, $5, 'mocked', $6)`, nullable(a.TenantID), a.ID, c.ID, c.Kind, transition, clip(msg, 4000)); err != nil {
				return err
			}
			sent++
		}
		if sent > 0 {
			d, _ := json.Marshal(map[string]any{"channels": sent, "transition": transition, "status": "mocked"})
			_, err := tx.Exec(ctx, "INSERT INTO ops_alert_events (alert_id, tenant_id, kind, detail) VALUES ($1, $2, 'notified', $3)", a.ID, nullable(a.TenantID), d)
			return err
		}
		return nil
	})
	if err != nil && n.Log != nil {
		n.Log.Warn("alert notifications", "alert", a.ID, "err", err)
	}
	if n.Bus == nil {
		return
	}
	data := map[string]any{"alert_id": a.ID, "rule": a.Rule, "severity": a.Severity, "subject": a.Subject, "summary": a.Summary,
		"state": map[string]string{"fired": "firing", "resolved": "resolved"}[transition], "started_at": a.StartedAt, "scope": map[bool]string{true: "site", false: "company"}[a.TenantID == ""]}
	tenants := []string{a.TenantID}
	if a.TenantID == "" && n.Site != nil {
		tenants = n.Site(ctx)
	}
	for _, t := range tenants {
		if t == "" {
			continue
		}
		if err := n.Bus.Publish(ctx, t, "ops.alert_"+transition, "alert/"+fmt.Sprint(a.ID), data); err != nil && n.Log != nil {
			n.Log.Warn("publish alert", "err", err)
		}
	}
}
