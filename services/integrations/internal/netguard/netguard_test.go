package netguard

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

func TestAllowed(t *testing.T) {
	cases := map[string][2]bool{ // ip: {allowed when private blocked, allowed when private allowed}
		"8.8.8.8":         {true, true},
		"10.1.2.3":        {false, true},
		"192.168.1.10":    {false, true},
		"127.0.0.1":       {false, true},
		"100.64.1.1":      {false, true},
		"169.254.169.254": {false, false},
		"::1":             {false, true},
		"fd00:ec2::254":   {false, false},
	}
	for ip, want := range cases {
		a := netip.MustParseAddr(ip)
		if Allowed(a, false) != want[0] || Allowed(a, true) != want[1] {
			t.Errorf("%s: got %v/%v want %v", ip, Allowed(a, false), Allowed(a, true), want)
		}
	}
}

func TestClientBlocksPrivateTargets(t *testing.T) {
	t.Setenv("HTTPS_PROXY", "")
	t.Setenv("HTTP_PROXY", "")
	t.Setenv("NO_PROXY", "*")
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer ts.Close()
	_, err := connector.Do(context.Background(), Client(Options{}), connector.Request{Method: "GET", URL: ts.URL})
	if connector.KindOf(err) != connector.KindConfig {
		t.Fatalf("loopback reached with private networks blocked: %v", err)
	}
	if _, err := connector.Do(context.Background(), Client(Options{AllowPrivate: true}), connector.Request{Method: "GET", URL: ts.URL}); err != nil {
		t.Fatalf("on-site mode: %v", err)
	}
}
