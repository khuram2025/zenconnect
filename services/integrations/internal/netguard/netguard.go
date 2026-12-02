// Package netguard builds the outbound HTTP client connectors use. Tenant
// admins type the URLs connectors call, so in a shared (hosted) deployment
// they must not reach the platform's own network. The guard checks the IP
// actually dialled, after DNS, so a hostname that resolves to a private
// address (or is rebound to one) is refused too.
//
// On an on-site appliance the CRM or webhook target is often on the
// customer's LAN, so the installer sets INTEGRATIONS_ALLOW_PRIVATE_NETWORKS.
// Cloud metadata addresses stay blocked either way.
package netguard

import (
	"context"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"sync"
	"syscall"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

// Options configure the client.
type Options struct {
	AllowPrivate bool
	Timeout      time.Duration
}

var metadata = []netip.Prefix{
	netip.MustParsePrefix("169.254.169.254/32"),
	netip.MustParsePrefix("fd00:ec2::254/128"),
}

// Allowed reports whether a connection to ip is permitted.
func Allowed(ip netip.Addr, allowPrivate bool) bool {
	ip = ip.Unmap()
	for _, p := range metadata {
		if p.Contains(ip) {
			return false
		}
	}
	if allowPrivate {
		return true
	}
	return !(ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsUnspecified() || ip.IsMulticast() || ip.IsInterfaceLocalMulticast() ||
		netip.MustParsePrefix("100.64.0.0/10").Contains(ip))
}

// Client returns an HTTP client with the guard, proxy from the environment
// (HTTPS_PROXY, for appliances behind a corporate proxy) and a timeout.
func Client(o Options) *http.Client {
	if o.Timeout == 0 {
		o.Timeout = 15 * time.Second
	}
	d := &net.Dialer{
		Timeout:   5 * time.Second,
		KeepAlive: 30 * time.Second,
		Control: func(_, address string, _ syscall.RawConn) error {
			ap, err := netip.ParseAddrPort(address)
			if err != nil {
				return &connector.BlockedError{Addr: address}
			}
			if !Allowed(ap.Addr(), o.AllowPrivate) {
				return &connector.BlockedError{Addr: ap.Addr().String()}
			}
			return nil
		},
	}
	plain := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}
	var proxyHosts sync.Map // "host:port" of proxies in use: dialled without the guard
	tr := &http.Transport{
		// With a proxy the guard cannot see the dialled target, so the
		// target's resolved addresses are checked here instead.
		Proxy: func(req *http.Request) (*url.URL, error) {
			p, err := http.ProxyFromEnvironment(req)
			if err != nil || p == nil {
				return p, err
			}
			if !o.AllowPrivate {
				addrs, err := net.DefaultResolver.LookupNetIP(req.Context(), "ip", req.URL.Hostname())
				if err != nil {
					return nil, err
				}
				for _, a := range addrs {
					if !Allowed(a, false) {
						return nil, &connector.BlockedError{Addr: a.String()}
					}
				}
			}
			port := p.Port()
			if port == "" {
				port = map[string]string{"https": "443", "http": "80"}[p.Scheme]
			}
			proxyHosts.Store(net.JoinHostPort(p.Hostname(), port), true)
			return p, nil
		},
		DialContext: func(ctx context.Context, n, a string) (net.Conn, error) {
			if _, ok := proxyHosts.Load(a); ok {
				return plain.DialContext(ctx, n, a)
			}
			return d.DialContext(ctx, n, a)
		},
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          100,
		MaxIdleConnsPerHost:   10,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: 10 * time.Second,
	}
	return &http.Client{
		Transport: tr,
		Timeout:   o.Timeout,
		// Do not follow redirects to other hosts with our Authorization
		// header; Go already strips it cross-host, and we cap the count.
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 3 {
				return http.ErrUseLastResponse
			}
			return nil
		},
	}
}
