package providers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/ai"
	"github.com/khuram2025/zenconnect/services/ai-gateway/internal/catalog"
)

// Spec is a decrypted credential (tenant or platform key from the admin
// console) with its catalog provider entry.
type Spec struct {
	CredentialID string
	Provider     catalog.Provider
	BaseURL      string // overrides Provider.BaseURL (required for azure-openai, openai-compatible)
	APIKey       string
	Locality     ai.Locality // local only for self-hosted servers; default cloud
}

func (s Spec) baseURL() string {
	if s.BaseURL != "" {
		return strings.TrimRight(s.BaseURL, "/")
	}
	return strings.TrimRight(s.Provider.BaseURL, "/")
}

// ErrBlockedAddress is returned when a credential's server resolves to an
// address the gateway may not call (loopback, private, link-local).
var ErrBlockedAddress = errors.New("this address is not allowed for AI providers: it is on a private or local network")

// NewGuardedClient returns an HTTP client for credential-based providers.
// Unless allowPrivate is set it refuses to connect to loopback, private,
// link-local and other non-public addresses (checked on the resolved IP at
// connect time, so DNS tricks do not get around it), which stops a tenant
// admin from pointing the gateway, with a key attached, at internal services.
// Redirects are never followed, so a key is never re-sent to another host.
func NewGuardedClient(allowPrivate bool, timeout time.Duration) *http.Client {
	d := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}
	tr := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           d.DialContext,
		MaxIdleConnsPerHost:   16,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: 60 * time.Second,
		ForceAttemptHTTP2:     true,
	}
	if !allowPrivate {
		checked := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second, Control: func(_, address string, _ syscall.RawConn) error {
			host, _, err := net.SplitHostPort(address)
			if err != nil {
				return err
			}
			if ip := net.ParseIP(host); ip == nil || !publicIP(ip) {
				return ErrBlockedAddress
			}
			return nil
		}}
		// Through an outbound proxy the dial goes to the proxy (often on a private
		// network), so the target host is checked when the proxy is chosen instead.
		proxies := map[string]bool{}
		tr.Proxy = func(r *http.Request) (*url.URL, error) {
			p, err := http.ProxyFromEnvironment(r)
			if err != nil || p == nil {
				return p, err
			}
			if err := checkHost(r.Context(), r.URL.Hostname()); err != nil {
				return nil, err
			}
			return p, nil
		}
		for _, k := range []string{"HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"} {
			if u, err := url.Parse(os.Getenv(k)); err == nil && u.Host != "" {
				port := u.Port()
				if port == "" {
					port = map[string]string{"https": "443"}[u.Scheme]
					if port == "" {
						port = "80"
					}
				}
				proxies[net.JoinHostPort(u.Hostname(), port)] = true
			}
		}
		tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			if proxies[addr] {
				return d.DialContext(ctx, network, addr)
			}
			return checked.DialContext(ctx, network, addr)
		}
	}
	return &http.Client{
		Timeout:       timeout,
		Transport:     tr,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func checkHost(ctx context.Context, host string) error {
	if ip := net.ParseIP(host); ip != nil {
		if !publicIP(ip) {
			return ErrBlockedAddress
		}
		return nil
	}
	ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		// Let the proxy report unknown hosts.
		return nil
	}
	for _, a := range ips {
		if !publicIP(a.IP) {
			return ErrBlockedAddress
		}
	}
	return nil
}

func publicIP(ip net.IP) bool {
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsUnspecified() || ip.IsMulticast() || ip.IsInterfaceLocalMulticast() {
		return false
	}
	// Carrier-grade NAT 100.64.0.0/10 and the IPv4-mapped forms of the above.
	if v4 := ip.To4(); v4 != nil && v4[0] == 100 && v4[1]&0xc0 == 64 {
		return false
	}
	return true
}

// FromSpec builds a chat provider for a credential. The provider's name is
// the catalog provider id (e.g. "openrouter"), which is what responses report
// and what the meter prices by.
func FromSpec(s Spec, hc *http.Client) (ai.Provider, error) {
	loc := s.Locality
	if loc == "" {
		loc = ai.Cloud
	}
	switch s.Provider.Type {
	case "anthropic":
		return NewAnthropic(s.Provider.ID, s.BaseURL, s.APIKey, hc), nil
	case "gemini":
		return NewGemini(s.Provider.ID, s.BaseURL, s.APIKey, hc), nil
	case "openai":
		if s.baseURL() == "" {
			return nil, fmt.Errorf("%s needs a base URL", s.Provider.Label)
		}
		return NewOpenAICompat(OpenAICompatConfig{
			Name: s.Provider.ID, Locality: loc, BaseURL: s.baseURL(), APIKey: s.APIKey,
			AuthHeader: s.Provider.AuthHeader, MaxTokensField: s.Provider.MaxTokensField, HTTPClient: hc,
		}), nil
	case "mock":
		return NewMock(s.Provider.ID, loc), nil
	}
	return nil, fmt.Errorf("%s cannot answer chat requests", s.Provider.Label)
}

// ProbeResult is the outcome of a connection test.
type ProbeResult struct {
	OK        bool     `json:"ok"`
	Detail    string   `json:"detail"`
	Models    []string `json:"models"`
	LatencyMS int64    `json:"latency_ms"`
}

const maxModels = 2000

// Probe checks that a credential works with a free, read-only call (the
// provider's model list or key endpoint), and returns the models it offers.
// It never spends tokens. Errors are returned as a failed result; the caller
// must scrub Detail of the key before storing or showing it.
func Probe(ctx context.Context, s Spec, hc *http.Client) ProbeResult {
	start := time.Now()
	res := probe(ctx, s, hc)
	res.LatencyMS = time.Since(start).Milliseconds()
	if len(res.Models) > maxModels {
		res.Models = res.Models[:maxModels]
	}
	sort.Strings(res.Models)
	return res
}

func probe(ctx context.Context, s Spec, hc *http.Client) ProbeResult {
	base := s.baseURL()
	bearer := map[string]string{}
	if s.APIKey != "" {
		bearer["Authorization"] = "Bearer " + s.APIKey
	}
	switch s.Provider.Type {
	case "mock":
		return ProbeResult{OK: true, Detail: "Mock provider (test only).", Models: []string{"mock"}}
	case "anthropic":
		b := s.BaseURL
		if b == "" {
			b = "https://api.anthropic.com"
		}
		var out struct {
			Data []struct {
				ID string `json:"id"`
			} `json:"data"`
		}
		if err := getJSON(ctx, hc, strings.TrimRight(b, "/")+"/v1/models?limit=1000", map[string]string{"x-api-key": s.APIKey, "anthropic-version": "2023-06-01"}, &out); err != nil {
			return failed(err)
		}
		r := ProbeResult{OK: true, Detail: "Key accepted by Anthropic."}
		for _, m := range out.Data {
			r.Models = append(r.Models, m.ID)
		}
		return r
	case "gemini":
		b := s.BaseURL
		if b == "" {
			b = "https://generativelanguage.googleapis.com/v1beta"
		}
		var out struct {
			Models []struct {
				Name    string   `json:"name"`
				Methods []string `json:"supportedGenerationMethods"`
			} `json:"models"`
		}
		if err := getJSON(ctx, hc, strings.TrimRight(b, "/")+"/models?pageSize=1000", map[string]string{"x-goog-api-key": s.APIKey}, &out); err != nil {
			return failed(err)
		}
		r := ProbeResult{OK: true, Detail: "Key accepted by Google."}
		for _, m := range out.Models {
			r.Models = append(r.Models, strings.TrimPrefix(m.Name, "models/"))
		}
		return r
	case "openai":
		if base == "" {
			return ProbeResult{Detail: "A base URL is required."}
		}
		headers := bearer
		if s.Provider.AuthHeader == "api-key" {
			headers = map[string]string{"api-key": s.APIKey}
		}
		if s.Provider.ID == "openrouter" {
			// The model list is public; /key is what proves the key is valid.
			var key struct {
				Data struct {
					Label string   `json:"label"`
					Limit *float64 `json:"limit"`
					Usage float64  `json:"usage"`
				} `json:"data"`
			}
			if err := getJSON(ctx, hc, base+"/key", headers, &key); err != nil {
				return failed(err)
			}
			r := ProbeResult{OK: true, Detail: fmt.Sprintf("Key accepted by OpenRouter (used $%.2f", key.Data.Usage)}
			if key.Data.Limit != nil {
				r.Detail += fmt.Sprintf(" of a $%.2f limit", *key.Data.Limit)
			}
			r.Detail += ")."
			r.Models = listOpenAIModels(ctx, hc, base, headers)
			return r
		}
		var out struct {
			Data []struct {
				ID string `json:"id"`
			} `json:"data"`
		}
		if err := getJSON(ctx, hc, base+"/models", headers, &out); err != nil {
			return failed(err)
		}
		r := ProbeResult{OK: true, Detail: "Connected to " + s.Provider.Label + "."}
		for _, m := range out.Data {
			r.Models = append(r.Models, m.ID)
		}
		return r
	case "speech":
		switch s.Provider.ID {
		case "deepgram":
			if err := getJSON(ctx, hc, base+"/v1/projects", map[string]string{"Authorization": "Token " + s.APIKey}, nil); err != nil {
				return failed(err)
			}
			return ProbeResult{OK: true, Detail: "Key accepted by Deepgram."}
		case "elevenlabs":
			var out []struct {
				ModelID string `json:"model_id"`
			}
			if err := getJSON(ctx, hc, base+"/v1/models", map[string]string{"xi-api-key": s.APIKey}, &out); err != nil {
				return failed(err)
			}
			r := ProbeResult{OK: true, Detail: "Key accepted by ElevenLabs."}
			for _, m := range out {
				r.Models = append(r.Models, m.ModelID)
			}
			return r
		}
	}
	return ProbeResult{Detail: "No connection test exists for this provider yet."}
}

func listOpenAIModels(ctx context.Context, hc *http.Client, base string, headers map[string]string) []string {
	var out struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := getJSON(ctx, hc, base+"/models", headers, &out); err != nil {
		return nil
	}
	ids := make([]string, 0, len(out.Data))
	for _, m := range out.Data {
		ids = append(ids, m.ID)
	}
	return ids
}

func failed(err error) ProbeResult {
	return ProbeResult{Detail: err.Error()}
}

func getJSON(ctx context.Context, hc *http.Client, rawURL string, headers map[string]string, out any) error {
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") {
		return errors.New("the base URL is not a valid http(s) URL")
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := hc.Do(req)
	if err != nil {
		if errors.Is(err, ErrBlockedAddress) {
			return ErrBlockedAddress
		}
		var ue *url.Error
		if errors.As(err, &ue) && ue.Timeout() {
			return errors.New("the provider did not answer within 15 seconds")
		}
		return fmt.Errorf("could not reach the provider: %v", errors.Unwrap(err))
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	switch {
	case resp.StatusCode == 401 || resp.StatusCode == 403:
		return fmt.Errorf("the provider rejected the key (HTTP %d): %s", resp.StatusCode, short(body))
	case resp.StatusCode >= 300 && resp.StatusCode < 400:
		return fmt.Errorf("the provider answered with a redirect (HTTP %d); check the base URL", resp.StatusCode)
	case resp.StatusCode >= 400:
		return fmt.Errorf("the provider answered HTTP %d: %s", resp.StatusCode, short(body))
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(body, out); err != nil {
		return errors.New("the provider's answer was not the expected JSON; check the base URL")
	}
	return nil
}

func short(b []byte) string {
	s := strings.Join(strings.Fields(string(b)), " ")
	if len(s) > 200 {
		s = s[:200] + "..."
	}
	return s
}
