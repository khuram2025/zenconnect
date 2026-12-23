package ha

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

const (
	configFormat = "zenconnect-ha/v1"
	DefaultPort  = "8120"
)

// Member is one of the three machines.
type Member struct {
	Name    string `json:"name"`
	Address string `json:"address"` // host:port of its own address, never the floating one
	Witness bool   `json:"witness,omitempty"`
}

// Config is <root>/ha/config.json. Everything but Name and Interface is the same on all machines.
type Config struct {
	Format  string   `json:"format"`
	Name    string   `json:"name"`
	Members []Member `json:"members"`
	// Floating is the address phones, carriers and browsers use, with its prefix length. The
	// server at work has it.
	Floating string `json:"floating_address"`
	// Interface carries the floating address on this machine.
	Interface string `json:"interface,omitempty"`
	// AddressHook replaces adding the address by hand: a program called with "up" or "down" and
	// the address. For networks where a server cannot take an address by itself, as in a cloud.
	AddressHook string `json:"address_hook,omitempty"`
	// Stack, Project and Files name a compose project that zenctl did not install. Empty: the
	// installed appliance.
	Stack   string   `json:"stack,omitempty"`
	Project string   `json:"project,omitempty"`
	Files   []string `json:"files,omitempty"`

	TTLSeconds int `json:"lease_seconds,omitempty"`
	// MaxDataAge: a standby whose copy is older than this does not take over by itself.
	MaxDataAgeSeconds int `json:"max_data_age_seconds,omitempty"`
}

// joinFile carries a machine's part of the setup, with its private key.
type joinFile struct {
	Config Config `json:"config"`
	CA     string `json:"ca"`
	Cert   string `json:"cert"`
	Key    string `json:"key"`
}

func Dir(root string) string        { return filepath.Join(root, "ha") }
func configPath(root string) string { return filepath.Join(Dir(root), "config.json") }

// ComposeFile adds the pair's settings to the stack's compose files. The agent writes it.
func ComposeFile(root string) string { return filepath.Join(Dir(root), "compose.json") }

// Configured reports whether this machine is part of a pair.
func Configured(root string) bool {
	_, err := os.Stat(configPath(root))
	return err == nil
}

func LoadConfig(root string) (*Config, error) {
	b, err := os.ReadFile(configPath(root))
	if os.IsNotExist(err) {
		return nil, errors.New("this machine is not part of a pair yet: run `zenctl ha init` or `zenctl ha join`")
	}
	if err != nil {
		return nil, err
	}
	return parseConfig(b)
}

func parseConfig(b []byte) (*Config, error) {
	c := &Config{}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(c); err != nil {
		return nil, fmt.Errorf("ha configuration: %w", err)
	}
	return c, c.validate()
}

var nameRE = regexp.MustCompile(`^[a-z][a-z0-9-]{0,30}$`)

func (c *Config) validate() error {
	if c.Format != configFormat {
		return fmt.Errorf("ha configuration: format %q is not %s", c.Format, configFormat)
	}
	names, servers, witnesses := map[string]bool{}, 0, 0
	for _, m := range c.Members {
		if !nameRE.MatchString(m.Name) || names[m.Name] {
			return fmt.Errorf("ha configuration: bad or repeated name %q", m.Name)
		}
		names[m.Name] = true
		if _, _, err := net.SplitHostPort(m.Address); err != nil {
			return fmt.Errorf("ha configuration: address of %s: %w", m.Name, err)
		}
		if m.Witness {
			witnesses++
		} else {
			servers++
		}
	}
	if servers != 2 || witnesses != 1 {
		return errors.New("ha configuration: a pair is two servers and one witness")
	}
	if !names[c.Name] {
		return fmt.Errorf("ha configuration: %q is not one of the members", c.Name)
	}
	p, err := netip.ParsePrefix(c.Floating)
	if err != nil || !p.Addr().Is4() {
		return fmt.Errorf("ha configuration: floating address %q: want an IPv4 address with its prefix length, such as 10.0.0.10/24", c.Floating)
	}
	for _, m := range c.Members {
		if h, _, _ := net.SplitHostPort(m.Address); h == p.Addr().String() {
			return fmt.Errorf("ha configuration: %s must have an address of its own besides the floating one", m.Name)
		}
	}
	if !c.self().Witness && c.Interface == "" && c.AddressHook == "" {
		return errors.New("ha configuration: name the network interface for the floating address, or an address hook")
	}
	if t := c.ttl(); t < 3*time.Second || t > time.Minute {
		return errors.New("ha configuration: lease_seconds must be 3 to 60")
	}
	return nil
}

func (c *Config) self() Member { return c.member(c.Name) }

func (c *Config) member(name string) Member {
	for _, m := range c.Members {
		if m.Name == name {
			return m
		}
	}
	return Member{}
}

// other is the other server.
func (c *Config) other() Member {
	for _, m := range c.Members {
		if m.Name != c.Name && !m.Witness {
			return m
		}
	}
	return Member{}
}

func (c *Config) witness() Member {
	for _, m := range c.Members {
		if m.Witness {
			return m
		}
	}
	return Member{}
}

func (c *Config) ttl() time.Duration {
	if c.TTLSeconds == 0 {
		return DefaultTTL
	}
	return time.Duration(c.TTLSeconds) * time.Second
}

func (c *Config) maxDataAge() time.Duration {
	if c.MaxDataAgeSeconds == 0 {
		return time.Minute
	}
	return time.Duration(c.MaxDataAgeSeconds) * time.Second
}

// Init sets this machine up as the first server and writes a join file for each other machine.
func Init(root string, c Config) (files []string, err error) {
	if Configured(root) {
		return nil, fmt.Errorf("%s exists already", configPath(root))
	}
	c.Format = configFormat
	if err := c.validate(); err != nil {
		return nil, err
	}
	if err := c.address().checkOwn(); err != nil {
		return nil, err
	}
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	ca := &x509.Certificate{SerialNumber: serial(), Subject: pkix.Name{CommonName: "ZenConnect pair"},
		NotBefore: now.Add(-24 * time.Hour), NotAfter: now.AddDate(20, 0, 0), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageCertSign}
	caDER, err := x509.CreateCertificate(rand.Reader, ca, ca, &caKey.PublicKey, caKey)
	if err != nil {
		return nil, err
	}
	caPEM := pemOf("CERTIFICATE", caDER)
	for _, m := range c.Members {
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			return nil, err
		}
		t := &x509.Certificate{SerialNumber: serial(), Subject: pkix.Name{CommonName: m.Name}, DNSNames: []string{tlsName(m.Name)},
			NotBefore: ca.NotBefore, NotAfter: ca.NotAfter, KeyUsage: x509.KeyUsageDigitalSignature,
			ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth}}
		der, err := x509.CreateCertificate(rand.Reader, t, ca, &key.PublicKey, caKey)
		if err != nil {
			return nil, err
		}
		keyDER, err := x509.MarshalECPrivateKey(key)
		if err != nil {
			return nil, err
		}
		j := joinFile{Config: c, CA: caPEM, Cert: pemOf("CERTIFICATE", der), Key: pemOf("EC PRIVATE KEY", keyDER)}
		j.Config.Name = m.Name
		if m.Name == c.Name {
			defer func() {
				if err == nil {
					err = j.write(root)
				}
			}()
			continue
		}
		if m.Witness {
			j.Config.Interface, j.Config.AddressHook, j.Config.Stack, j.Config.Project, j.Config.Files = "", "", "", "", nil
		}
		b, err := json.MarshalIndent(j, "", "  ")
		if err != nil {
			return nil, err
		}
		p := filepath.Join(Dir(root), "join-"+m.Name+".json")
		if err := writeFile(p, b); err != nil {
			return nil, err
		}
		files = append(files, p)
	}
	return files, nil // the authority's key is not kept: a machine that is replaced needs a new init
}

// Join sets this machine up from a join file. iface overrides the interface name.
func Join(root, file, iface string) (*Config, error) {
	if Configured(root) {
		return nil, fmt.Errorf("%s exists already", configPath(root))
	}
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	j := joinFile{}
	if err := json.Unmarshal(b, &j); err != nil {
		return nil, fmt.Errorf("%s: %w", file, err)
	}
	if iface != "" {
		j.Config.Interface = iface
	}
	if err := j.Config.validate(); err != nil {
		return nil, err
	}
	if !j.Config.self().Witness {
		if err := j.Config.address().checkOwn(); err != nil {
			return nil, err
		}
	}
	return &j.Config, j.write(root)
}

func (j joinFile) write(root string) error {
	b, err := json.MarshalIndent(j.Config, "", "  ")
	if err != nil {
		return err
	}
	for _, f := range []struct{ name, body string }{
		{"ca.crt", j.CA}, {"node.crt", j.Cert}, {"node.key", j.Key}, {"config.json", string(b) + "\n"},
	} {
		if err := writeFile(filepath.Join(Dir(root), f.name), []byte(f.body)); err != nil {
			return err
		}
	}
	return nil
}

func serial() *big.Int {
	n, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	if err != nil {
		panic(err)
	}
	return n
}

func pemOf(kind string, der []byte) string {
	return string(pem.EncodeToMemory(&pem.Block{Type: kind, Bytes: der}))
}

func tlsName(member string) string { return member + ".pair.zenconnect" }

// tlsConfigs returns the server's side and a function for the client's side: both ends must show
// a certificate of this pair, and a client checks that it reached the machine it meant.
func tlsConfigs(root string) (*tls.Config, func(member string) *tls.Config, error) {
	d := Dir(root)
	cert, err := tls.LoadX509KeyPair(filepath.Join(d, "node.crt"), filepath.Join(d, "node.key"))
	if err != nil {
		return nil, nil, err
	}
	caPEM, err := os.ReadFile(filepath.Join(d, "ca.crt"))
	if err != nil {
		return nil, nil, err
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caPEM) {
		return nil, nil, errors.New("ha: ca.crt holds no certificate")
	}
	server := &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{cert},
		ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: pool, NextProtos: []string{"http/1.1"}}
	client := func(member string) *tls.Config {
		return &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{cert}, RootCAs: pool,
			ServerName: tlsName(member), NextProtos: []string{"http/1.1"}}
	}
	return server, client, nil
}
