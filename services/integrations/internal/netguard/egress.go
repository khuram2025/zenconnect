package netguard

import (
	"context"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
)

// ---- per-company egress (build plan P3-10) ----------------------------------------------------------
//
// Custom actions and webhook subscriptions call addresses a company administrator types. They do not
// follow INTEGRATIONS_ALLOW_PRIVATE_NETWORKS: public addresses are allowed, internal ones (private,
// loopback, link-local, carrier-grade NAT, unspecified, multicast) only when the company lists them, and
// cloud metadata addresses never. Plain http is allowed only to a listed address. The check runs on the
// address actually dialled, after DNS, and the dial goes to that checked address, so a name that
// resolves (or is rebound) to an internal address is refused. Redirects are not followed.

// Internal reports whether ip is an internal (non-public) address.
func Internal(ip netip.Addr) bool {
	ip = ip.Unmap()
	return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsUnspecified() || ip.IsMulticast() || ip.IsInterfaceLocalMulticast() ||
		netip.MustParsePrefix("100.64.0.0/10").Contains(ip)
}

// Metadata reports whether ip is a cloud metadata address (always refused).
func Metadata(ip netip.Addr) bool {
	ip = ip.Unmap()
	for _, p := range metadata {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

// AllowList is a company's listed internal ranges.
type AllowList []netip.Prefix

// Listed reports whether ip is in the list.
func (l AllowList) Listed(ip netip.Addr) bool {
	ip = ip.Unmap()
	for _, p := range l {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

// Permit decides one dialled address. plain is true for an http:// (not https) target.
func (l AllowList) Permit(ip netip.Addr, plain bool) (bool, string) {
	switch {
	case Metadata(ip):
		return false, "is a cloud metadata address and is always refused"
	case l.Listed(ip):
		return true, ""
	case Internal(ip):
		return false, "is an internal address that is not on this company's allowed list"
	case plain:
		return false, "is a public address: use https, or add the address to the allowed list"
	}
	return true, ""
}

type plainKey struct{}

// Egress builds and caches one guarded client per company allow-list.
type Egress struct {
	// Resolver looks names up (tests replace it); nil uses net.DefaultResolver.
	Resolver interface {
		LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
	}
	// UseProxy sends public targets through HTTPS_PROXY / HTTP_PROXY when set.
	UseProxy bool

	mu      sync.Mutex
	clients map[string]*http.Client
}

func (e *Egress) resolver() interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
} {
	if e.Resolver != nil {
		return e.Resolver
	}
	return net.DefaultResolver
}

func listKey(l AllowList) string {
	s := make([]string, len(l))
	for i, p := range l {
		s[i] = p.String()
	}
	slices.Sort(s)
	return strings.Join(s, ",")
}

// Client returns the guarded client for this allow-list. Requests must be made with Do of this
// package (or carry WithPlain when the URL is http://).
func (e *Egress) Client(l AllowList) *http.Client {
	key := listKey(l)
	e.mu.Lock()
	defer e.mu.Unlock()
	if c, ok := e.clients[key]; ok {
		return c
	}
	if e.clients == nil {
		e.clients = map[string]*http.Client{}
	}
	if len(e.clients) > 500 {
		clear(e.clients)
	}
	c := e.build(slices.Clone(l))
	e.clients[key] = c
	return c
}

func (e *Egress) build(l AllowList) *http.Client {
	d := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}
	var proxyHosts sync.Map
	tr := &http.Transport{
		Proxy: func(req *http.Request) (*url.URL, error) {
			if !e.UseProxy {
				return nil, nil
			}
			p, err := http.ProxyFromEnvironment(req)
			if err != nil || p == nil {
				return p, err
			}
			addrs, err := e.resolver().LookupNetIP(req.Context(), "ip", req.URL.Hostname())
			if err != nil {
				return nil, err
			}
			for _, a := range addrs {
				if l.Listed(a) {
					return nil, nil // a listed internal target is reached directly, never through the proxy
				}
				if ok, why := l.Permit(a, req.URL.Scheme == "http"); !ok {
					return nil, &connector.BlockedError{Addr: a.String(), Reason: why}
				}
			}
			port := p.Port()
			if port == "" {
				port = map[string]string{"https": "443", "http": "80"}[p.Scheme]
			}
			proxyHosts.Store(net.JoinHostPort(p.Hostname(), port), true)
			return p, nil
		},
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			if _, ok := proxyHosts.Load(address); ok {
				return d.DialContext(ctx, network, address)
			}
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, &connector.BlockedError{Addr: address, Reason: "is not a host and port"}
			}
			var addrs []netip.Addr
			if ip, err := netip.ParseAddr(host); err == nil {
				addrs = []netip.Addr{ip}
			} else if addrs, err = e.resolver().LookupNetIP(ctx, "ip", host); err != nil {
				return nil, err
			}
			plain, _ := ctx.Value(plainKey{}).(bool)
			var lastErr error
			for _, a := range addrs {
				if ok, why := l.Permit(a, plain); !ok {
					lastErr = &connector.BlockedError{Addr: a.String(), Reason: why}
					continue
				}
				pn, _ := strconv.Atoi(port)
				conn, err := d.DialContext(ctx, network, netip.AddrPortFrom(a.Unmap(), uint16(pn)).String())
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			if lastErr == nil {
				lastErr = &net.DNSError{Err: "no addresses", Name: host, IsNotFound: true}
			}
			return nil, lastErr
		},
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          50,
		MaxIdleConnsPerHost:   5,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: 15 * time.Second,
	}
	return &http.Client{
		Transport:     tr,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// WithPlain marks a request context as going to an http:// URL (only listed addresses may be dialled).
func WithPlain(ctx context.Context, rawURL string) context.Context {
	return context.WithValue(ctx, plainKey{}, strings.HasPrefix(strings.ToLower(rawURL), "http://"))
}

// ParseAllow reads one allow-list entry: a CIDR or a single address.
func ParseAllow(s string) (netip.Prefix, error) {
	s = strings.TrimSpace(s)
	if !strings.Contains(s, "/") {
		a, err := netip.ParseAddr(s)
		if err != nil {
			return netip.Prefix{}, err
		}
		return netip.PrefixFrom(a.Unmap(), a.Unmap().BitLen()), nil
	}
	p, err := netip.ParsePrefix(s)
	if err != nil {
		return netip.Prefix{}, err
	}
	return p.Masked(), nil
}
