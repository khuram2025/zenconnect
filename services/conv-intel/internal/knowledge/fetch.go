package knowledge

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
	"time"
)

// FetchPolicy limits what "add a web page" may reach. By default only public addresses: an appliance
// sits inside the company network, so a page address must not become a way to read internal
// systems (SSRF). Hosts in AllowHosts (exact names, or ".example.com" for a domain and its
// subdomains) may resolve to private addresses, for an intranet help centre; AllowPrivate opens all
// of them and any port (tests).
type FetchPolicy struct {
	AllowHosts   []string
	AllowPrivate bool
	MaxBytes     int64
	Timeout      time.Duration
}

// ErrBlockedAddress is returned for an address the policy does not allow.
var ErrBlockedAddress = errors.New("this address is not allowed: only public web pages, or hosts an administrator added to KB_WEB_ALLOW_HOSTS")

func (p FetchPolicy) hostAllowed(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	for _, h := range p.AllowHosts {
		h = strings.ToLower(strings.TrimSpace(h))
		if h == "" {
			continue
		}
		if h == host || strings.HasPrefix(h, ".") && (strings.HasSuffix(host, h) || host == h[1:]) {
			return true
		}
	}
	return false
}

func publicAddr(a netip.Addr) bool {
	a = a.Unmap()
	if !a.IsValid() || a.IsLoopback() || a.IsPrivate() || a.IsLinkLocalUnicast() || a.IsLinkLocalMulticast() ||
		a.IsMulticast() || a.IsUnspecified() || a.IsInterfaceLocalMulticast() {
		return false
	}
	for _, p := range blockedPrefixes {
		if p.Contains(a) {
			return false
		}
	}
	return true
}

var blockedPrefixes = func() []netip.Prefix {
	var out []netip.Prefix
	for _, s := range []string{"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "198.18.0.0/15", "198.51.100.0/24",
		"203.0.113.0/24", "240.0.0.0/4", "255.255.255.255/32", "64:ff9b::/96", "100::/64", "2001:db8::/32", "fc00::/7"} {
		out = append(out, netip.MustParsePrefix(s))
	}
	return out
}()

// Fetch downloads a page (HTML, text, PDF or .docx) for the knowledge base: http(s) only, at most 5
// redirects, every connection checked against the policy after DNS (so a name cannot be re-pointed
// at an internal address), size and time limited, no cookies, no credentials in the URL.
func Fetch(ctx context.Context, raw string, p FetchPolicy) (data []byte, contentType, finalURL string, err error) {
	if p.MaxBytes <= 0 {
		p.MaxBytes = 10 << 20
	}
	if p.Timeout <= 0 {
		p.Timeout = 20 * time.Second
	}
	u, err := checkURL(raw, p.AllowPrivate)
	if err != nil {
		return nil, "", "", err
	}
	allowedHost := func(host string) bool { return p.AllowPrivate || p.hostAllowed(host) }
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	tr := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, _, _ := net.SplitHostPort(addr)
			d := *dialer
			d.Control = func(_, address string, _ syscall.RawConn) error {
				ap, err := netip.ParseAddrPort(address)
				if err != nil {
					return ErrBlockedAddress
				}
				if !publicAddr(ap.Addr()) && !allowedHost(host) {
					return ErrBlockedAddress
				}
				return nil
			}
			return d.DialContext(ctx, network, addr)
		},
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 15 * time.Second,
		MaxIdleConns:          1,
	}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr, Timeout: p.Timeout, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return errors.New("too many redirects")
		}
		_, err := checkURL(req.URL.String(), p.AllowPrivate)
		return err
	}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, "", "", err
	}
	req.Header.Set("User-Agent", "ZenConnect-KnowledgeBase/1.0")
	req.Header.Set("Accept", "text/html,application/xhtml+xml,text/plain,text/markdown,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document;q=0.9,*/*;q=0.1")
	res, err := client.Do(req)
	if err != nil {
		if errors.Is(err, ErrBlockedAddress) {
			return nil, "", "", ErrBlockedAddress
		}
		return nil, "", "", fmt.Errorf("the page could not be fetched: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, "", "", fmt.Errorf("the page answered HTTP %d", res.StatusCode)
	}
	data, err = io.ReadAll(io.LimitReader(res.Body, p.MaxBytes+1))
	if err != nil {
		return nil, "", "", fmt.Errorf("the page could not be read: %w", err)
	}
	if int64(len(data)) > p.MaxBytes {
		return nil, "", "", fmt.Errorf("the page is larger than %d MB", p.MaxBytes>>20)
	}
	return data, res.Header.Get("Content-Type"), res.Request.URL.String(), nil
}

func checkURL(raw string, anyPort bool) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, errors.New("give an http:// or https:// address")
	}
	if u.User != nil {
		return nil, errors.New("addresses with a user name or password are not allowed")
	}
	if port := u.Port(); !anyPort && port != "" && port != "80" && port != "443" && port != "8080" && port != "8443" {
		return nil, errors.New("only ports 80, 443, 8080 and 8443 are allowed")
	}
	u.Fragment = ""
	return u, nil
}
