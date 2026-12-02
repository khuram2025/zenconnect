// Package phonesim imitates how Yealink, Poly and Cisco MPP phones fetch
// their configuration: the User-Agent, the file names and order, HTTP Basic
// retries on 401, switching to the provisioning URL and credentials the
// config gives them, and presenting a client certificate.
//
// It is a test double built from the vendors' documented behaviour, not a
// substitute for a real phone; see the service README for what remains to be
// checked on hardware.
package phonesim

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// Phone is one simulated phone.
type Phone struct {
	Vendor   string // yealink, poly, cisco
	Model    string // UA model token: "T54W", "VVX_450", "8845"
	MAC      string // 12 lower-case hex digits
	Firmware string

	RootCAs    *x509.CertPool   // trusted CAs (nil: trust nothing for HTTPS)
	FactoryCrt *tls.Certificate // factory certificate to present, if any
	Log        func(string, ...any)

	// Learned from configs.
	ProvURL    string
	User, Pass string
	DeviceCert *tls.Certificate
	Config     map[string]string // flattened parameters of the main config file
	Fetched    []Fetch
}

// Fetch is one request the phone made.
type Fetch struct {
	URL    string
	Status int
	Auth   bool
}

// UA is the User-Agent this phone sends.
func (p *Phone) UA() string {
	switch p.Vendor {
	case "yealink":
		mac := ""
		for i := 0; i < 12; i += 2 {
			if i > 0 {
				mac += ":"
			}
			mac += p.MAC[i : i+2]
		}
		return fmt.Sprintf("Yealink SIP-%s %s %s", p.Model, p.Firmware, mac)
	case "poly":
		family := "PolycomVVX"
		if strings.HasPrefix(p.Model, "Edge") {
			family = "PolyEdge"
		}
		return fmt.Sprintf("FileTransport %s-%s-UA/%s Type/Application", family, p.Model, p.Firmware)
	case "cisco":
		return fmt.Sprintf("Cisco-CP-%s-3PCC/%s (%s)", p.Model, p.Firmware, p.MAC)
	}
	return "unknown"
}

func (p *Phone) logf(f string, a ...any) {
	if p.Log != nil {
		p.Log(f, a...)
	}
}

func (p *Phone) client() *http.Client {
	cfg := &tls.Config{RootCAs: p.RootCAs, MinVersion: tls.VersionTLS12}
	cfg.GetClientCertificate = func(*tls.CertificateRequestInfo) (*tls.Certificate, error) {
		if p.DeviceCert != nil {
			return p.DeviceCert, nil
		}
		if p.FactoryCrt != nil {
			return p.FactoryCrt, nil
		}
		return &tls.Certificate{}, nil
	}
	return &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{TLSClientConfig: cfg}}
}

// get fetches a URL, retrying once with Basic credentials on a 401 as phones do.
func (p *Phone) get(url string) (int, []byte, error) {
	c := p.client()
	do := func(auth bool) (*http.Response, error) {
		req, _ := http.NewRequest(http.MethodGet, url, nil)
		req.Header.Set("User-Agent", p.UA())
		if auth {
			req.SetBasicAuth(p.User, p.Pass)
		}
		return c.Do(req)
	}
	resp, err := do(false)
	if err != nil {
		return 0, nil, err
	}
	authed := false
	if resp.StatusCode == http.StatusUnauthorized && p.User != "" {
		resp.Body.Close()
		if resp, err = do(true); err != nil {
			return 0, nil, err
		}
		authed = true
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	p.Fetched = append(p.Fetched, Fetch{URL: url, Status: resp.StatusCode, Auth: authed})
	p.logf("%s GET %s -> %d", p.MAC, url, resp.StatusCode)
	return resp.StatusCode, b, nil
}

// Boot runs one provisioning cycle against base (a URL ending in "/"), the
// way the phone would at power-on. It follows a bootstrap file to HTTPS.
func (p *Phone) Boot(base string) error {
	for hop := 0; hop < 3; hop++ {
		next, err := p.cycle(base)
		if err != nil {
			return err
		}
		if next == "" || next == base {
			return nil
		}
		base = next
	}
	return nil
}

// Resync runs a cycle against the URL the phone was configured with.
func (p *Phone) Resync() error {
	if p.ProvURL == "" {
		return fmt.Errorf("phone has no provisioning URL yet")
	}
	_, err := p.cycle(p.ProvURL)
	return err
}

// StatusError is a non-200 answer to the main config file.
type StatusError struct {
	URL    string
	Status int
	Body   string
}

func (e *StatusError) Error() string { return fmt.Sprintf("GET %s: %d %s", e.URL, e.Status, e.Body) }

func (p *Phone) cycle(base string) (string, error) {
	switch p.Vendor {
	case "yealink":
		return p.yealink(base)
	case "poly":
		return p.poly(base)
	case "cisco":
		return p.cisco(base)
	}
	return "", fmt.Errorf("unknown vendor %q", p.Vendor)
}

func (p *Phone) mainFile(url string) ([]byte, error) {
	code, body, err := p.get(url)
	if err != nil {
		return nil, err
	}
	if code != http.StatusOK {
		return nil, &StatusError{URL: url, Status: code, Body: strings.TrimSpace(string(body))}
	}
	return body, nil
}

func (p *Phone) yealink(base string) (string, error) {
	_, _, _ = p.get(base + "y000000000096.cfg")
	body, err := p.mainFile(base + p.MAC + ".cfg")
	if err != nil {
		return "", err
	}
	cfg := map[string]string{}
	sc := bufio.NewScanner(bytes.NewReader(body))
	for sc.Scan() {
		if k, v, ok := strings.Cut(sc.Text(), " = "); ok && !strings.HasPrefix(k, "#") {
			cfg[k] = v
		}
	}
	p.Config = cfg
	p.trustURL(cfg["static.trusted_certificates.url"])
	if u := cfg["static.auto_provision.server.username"]; u != "" {
		p.User, p.Pass = u, cfg["static.auto_provision.server.password"]
	}
	next := cfg["static.auto_provision.server.url"]
	if next != "" {
		p.ProvURL = next
	}
	if cu := cfg["static.server_certificates.url"]; cu != "" && strings.HasPrefix(cu, "https://") {
		if err := p.fetchDeviceCert(cu); err != nil {
			return "", err
		}
	}
	return next, nil
}

func (p *Phone) fetchDeviceCert(url string) error {
	code, body, err := p.get(url)
	if err != nil {
		return err
	}
	if code != http.StatusOK {
		return &StatusError{URL: url, Status: code}
	}
	pair, err := tls.X509KeyPair(body, body)
	if err != nil {
		return fmt.Errorf("device certificate: %w", err)
	}
	p.DeviceCert = &pair
	return nil
}

var appAttr = regexp.MustCompile(`CONFIG_FILES="([^"]*)"`)

func (p *Phone) poly(base string) (string, error) {
	master, err := p.mainFile(base + p.MAC + ".cfg")
	if err != nil {
		return "", err
	}
	m := appAttr.FindSubmatch(master)
	if m == nil {
		return "", fmt.Errorf("master file names no CONFIG_FILES")
	}
	cfg := map[string]string{}
	for _, name := range strings.Split(string(m[1]), ",") {
		name = strings.ReplaceAll(strings.TrimSpace(name), "[PHONE_MAC_ADDRESS]", p.MAC)
		if name == "" {
			continue
		}
		body, err := p.mainFile(base + name)
		if err != nil {
			return "", err
		}
		var doc struct {
			Elems []struct {
				Attrs []xml.Attr `xml:",any,attr"`
			} `xml:",any"`
		}
		if err := xml.Unmarshal(body, &doc); err != nil {
			return "", fmt.Errorf("%s: %w", name, err)
		}
		for _, e := range doc.Elems {
			for _, a := range e.Attrs {
				cfg[a.Name.Local] = a.Value
			}
		}
	}
	p.Config = cfg
	p.trust([]byte(cfg["device.sec.TLS.customCaCert1"]))
	if u := cfg["device.prov.user"]; u != "" {
		p.User, p.Pass = u, cfg["device.prov.password"]
	}
	_, _, _ = p.get(base + p.MAC + "-directory.xml")
	if crt, key := cfg["device.sec.TLS.customDeviceCert1.publicCert"], cfg["device.sec.TLS.customDeviceCert1.privateKey"]; crt != "" && key != "" {
		pair, err := tls.X509KeyPair([]byte(crt), []byte(key))
		if err != nil {
			return "", fmt.Errorf("device certificate: %w", err)
		}
		p.DeviceCert = &pair
	}
	next := cfg["device.prov.serverName"]
	if next != "" {
		p.ProvURL = next
	}
	return next, nil
}

var ciscoRule = regexp.MustCompile(`^(?:\[--uid (\S+) --pwd (\S+)\])?(\S+)\$MA\.xml$`)

func (p *Phone) cisco(base string) (string, error) {
	name := "CP-" + p.Model + "-3PCC.xml"
	if p.ProvURL != "" && base == p.ProvURL {
		name = p.MAC + ".xml"
	}
	body, err := p.mainFile(base + name)
	if err != nil {
		return "", err
	}
	var doc struct {
		Elems []struct {
			XMLName xml.Name
			Value   string `xml:",chardata"`
		} `xml:",any"`
	}
	if err := xml.Unmarshal(body, &doc); err != nil {
		return "", err
	}
	cfg := map[string]string{}
	for _, e := range doc.Elems {
		cfg[e.XMLName.Local] = e.Value
	}
	p.Config = cfg
	p.trustURL(cfg["Custom_CA_Rule"])
	next := ""
	if m := ciscoRule.FindStringSubmatch(cfg["Profile_Rule"]); m != nil {
		if m[1] != "" {
			p.User, p.Pass = m[1], m[2]
		}
		next = m[3]
		p.ProvURL = next
	}
	return next, nil
}

// trust adds CA certificates the config told the phone to trust.
func (p *Phone) trust(pemData []byte) {
	if len(pemData) == 0 {
		return
	}
	if p.RootCAs == nil {
		p.RootCAs = x509.NewCertPool()
	}
	p.RootCAs.AppendCertsFromPEM(pemData)
}

func (p *Phone) trustURL(url string) {
	if url == "" {
		return
	}
	if code, body, err := p.get(url); err == nil && code == http.StatusOK {
		p.trust(body)
	}
}

// SIPAccount returns line 1's registration settings from the last config.
func (p *Phone) SIPAccount() (user, password, domain, proxy string) {
	c := p.Config
	switch p.Vendor {
	case "yealink":
		return c["account.1.user_name"], c["account.1.password"], c["account.1.sip_server.1.address"],
			c["account.1.outbound_proxy.1.address"] + ":" + c["account.1.outbound_proxy.1.port"]
	case "poly":
		return c["reg.1.auth.userId"], c["reg.1.auth.password"], c["reg.1.server.1.address"],
			c["reg.1.outboundProxy.address"] + ":" + c["reg.1.outboundProxy.port"]
	case "cisco":
		return c["User_ID_1_"], c["Password_1_"], c["Proxy_1_"], c["Outbound_Proxy_1_"]
	}
	return
}
