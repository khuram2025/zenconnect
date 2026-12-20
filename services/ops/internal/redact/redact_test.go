package redact

import (
	"strings"
	"testing"
)

// Planted values: none may survive Line.
var planted = []string{
	"hunter2-Secret!", "s3cr3tPassw0rd", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1In0.c2lnbmF0dXJlc2ln",
	"sk-ant-api03AbCdEfGhIjKlMnOpQrSt", "AKIAABCDEFGHIJKLMNOP", "whsec_AbCdEfGhIjKlMn",
	"AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQ", "dbpass99", "alice.customer@example.com",
	"+999 555 0100", "00999555010012", "99955501001", "sip:+99955501001@carrier.example",
	"Please refund my order", "Jane Caller",
}

func TestLineRemovesSecretsAndContent(t *testing.T) {
	lines := []string{
		`level=info msg="login ok" password=hunter2-Secret! user=admin`,
		`{"level":"warn","api_key":"s3cr3tPassw0rd","provider":"mock"}`,
		`Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1In0.c2lnbmF0dXJlc2ln`,
		`using key sk-ant-api03AbCdEfGhIjKlMnOpQrSt for model`,
		`aws AKIAABCDEFGHIJKLMNOP whsec_AbCdEfGhIjKlMn AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQ`,
		`dial postgres://zen_app:dbpass99@postgres:5432/zenconnect failed`,
		`mail to alice.customer@example.com bounced`,
		`call from +999 555 0100 to 00999555010012 (ani 99955501001)`,
		`INVITE sip:+99955501001@carrier.example SIP/2.0`,
		`{"level":"info","transcript":"Please refund my order","caller_name":"Jane Caller"}`,
	}
	out := Line(strings.Join(lines, "\n"))
	for _, l := range lines {
		out += "\n" + Line(l)
	}
	for _, p := range planted {
		if strings.Contains(out, p) {
			t.Errorf("%q survived:\n%s", p, out)
		}
	}
	// The shape stays readable.
	for _, want := range []string{"password=[redacted]", "[email]", "[phone]", "sip:[address]", `"transcript":"[content]"`, "Bearer [redacted]", "postgres://[redacted]@postgres"} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q in\n%s", want, out)
		}
	}
}

func TestSecretsKeepsOrdinaryText(t *testing.T) {
	in := `GET /api/v1/tenants/11111111-1111-1111-1111-111111111111/queues 200 12ms`
	if got := Secrets(in); got != in {
		t.Errorf("changed ordinary line: %s", got)
	}
	if got := Secrets(`token=abc123def`); got != "token=[redacted]" {
		t.Errorf("token: %s", got)
	}
	// Secrets keeps contact details (the store on the appliance is the customer's own); Line removes them.
	if got := Secrets("call +999 555 0100"); !strings.Contains(got, "+999 555 0100") {
		t.Errorf("Secrets removed a number: %s", got)
	}
}

func TestTextHandlesPEMAcrossLines(t *testing.T) {
	in := "cert:\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nabc\n-----END PRIVATE KEY-----\nzen_ops_ready 1"
	got := Text(in)
	if strings.Contains(got, "MIIEvQ") || !strings.Contains(got, "[pem]") || !strings.Contains(got, "zen_ops_ready 1") {
		t.Errorf("text: %s", got)
	}
}
