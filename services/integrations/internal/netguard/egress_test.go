package netguard

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

type fakeResolver map[string][]netip.Addr

func (f fakeResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	if a, ok := f[host]; ok {
		return a, nil
	}
	return nil, errors.New("no such host")
}

func TestPermit(t *testing.T) {
	l := AllowList{netip.MustParsePrefix("10.20.0.0/16"), netip.MustParsePrefix("169.254.0.0/16")}
	cases := []struct {
		ip    string
		plain bool
		ok    bool
	}{
		{"10.20.3.4", true, true},         // listed internal, plain http allowed
		{"10.21.0.1", false, false},       // internal, not listed
		{"127.0.0.1", false, false},       // loopback
		{"100.64.1.1", false, false},      // carrier-grade NAT
		{"169.254.169.254", false, false}, // metadata, even inside a listed range
		{"::ffff:127.0.0.1", false, false},
		{"8.8.8.8", false, true}, // public https
		{"8.8.8.8", true, false}, // public plain http
	}
	for _, c := range cases {
		if ok, _ := l.Permit(netip.MustParseAddr(c.ip), c.plain); ok != c.ok {
			t.Errorf("%s plain=%v: %v", c.ip, c.plain, ok)
		}
	}
}

func TestEgressDialsOnlyCheckedAddresses(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer srv.Close()
	port := srv.URL[strings.LastIndex(srv.URL, ":"):]
	// A public-looking name that resolves (or is rebound) to loopback is refused.
	e := &Egress{Resolver: fakeResolver{"courier.example.com": {netip.MustParseAddr("127.0.0.1")}}}
	get := func(c *http.Client, url string) error {
		req, _ := http.NewRequestWithContext(WithPlain(context.Background(), url), "GET", url, nil)
		resp, err := c.Do(req)
		if err == nil {
			resp.Body.Close()
		}
		return err
	}
	var blocked *connector.BlockedError
	if err := get(e.Client(nil), "http://courier.example.com"+port+"/x"); !errors.As(err, &blocked) {
		t.Fatalf("rebinding to loopback: %v", err)
	}
	// Listed: allowed, also over plain http.
	l := AllowList{netip.MustParsePrefix("127.0.0.1/32")}
	if err := get(e.Client(l), "http://courier.example.com"+port+"/x"); err != nil {
		t.Fatalf("listed: %v", err)
	}
	// Redirects are not followed.
	red := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://169.254.169.254/latest", http.StatusFound)
	}))
	defer red.Close()
	req, _ := http.NewRequestWithContext(WithPlain(context.Background(), red.URL), "GET", red.URL, nil)
	resp, err := e.Client(l).Do(req)
	if err != nil || resp.StatusCode != 302 {
		t.Fatalf("redirect: %v %v", resp, err)
	}
	resp.Body.Close()
	if p, err := ParseAllow("10.0.4.20"); err != nil || p.String() != "10.0.4.20/32" {
		t.Errorf("parse single: %v %v", p, err)
	}
}
