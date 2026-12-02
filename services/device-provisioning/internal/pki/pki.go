// Package pki is the appliance's provisioning CA. It signs the certificate of
// the phone-facing HTTPS listener and one client certificate per phone, bound
// to the phone's MAC address and tenant, and verifies both those and vendor
// factory certificates presented by phones.
//
// RSA-2048 with SHA-256 is used throughout: older Yealink and Poly firmware
// does not accept ECDSA device certificates.
package pki

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/models"
)

// CA is a loaded certificate authority.
type CA struct {
	Cert    *x509.Certificate
	CertPEM string
	Key     crypto.Signer
}

// NewCA creates a self-signed CA valid for ten years.
func NewCA(commonName string) (*CA, []byte, error) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return nil, nil, err
	}
	serial, err := Serial()
	if err != nil {
		return nil, nil, err
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: commonName, Organization: []string{"ZenConnect"}},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.AddDate(10, 0, 0),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign | x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLenZero:        true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, nil, err
	}
	cert, _ := x509.ParseCertificate(der)
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})
	return &CA{Cert: cert, CertPEM: string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})), Key: key}, keyPEM, nil
}

// LoadCA parses a CA certificate and its PEM private key.
func LoadCA(certPEM string, keyPEM []byte) (*CA, error) {
	cert, err := ParseCertPEM(certPEM)
	if err != nil {
		return nil, err
	}
	kb, _ := pem.Decode(keyPEM)
	if kb == nil {
		return nil, errors.New("CA key: no PEM block")
	}
	var key crypto.Signer
	switch kb.Type {
	case "RSA PRIVATE KEY":
		key, err = x509.ParsePKCS1PrivateKey(kb.Bytes)
	default:
		var k any
		k, err = x509.ParsePKCS8PrivateKey(kb.Bytes)
		if err == nil {
			var ok bool
			if key, ok = k.(crypto.Signer); !ok {
				err = errors.New("CA key is not a signer")
			}
		}
	}
	if err != nil {
		return nil, fmt.Errorf("CA key: %w", err)
	}
	return &CA{Cert: cert, CertPEM: certPEM, Key: key}, nil
}

// ParseCertPEM parses the first certificate in a PEM string.
func ParseCertPEM(s string) (*x509.Certificate, error) {
	b, _ := pem.Decode([]byte(s))
	if b == nil || b.Type != "CERTIFICATE" {
		return nil, errors.New("no certificate PEM block")
	}
	return x509.ParseCertificate(b.Bytes)
}

// Serial returns a random positive 128-bit serial number.
func Serial() (*big.Int, error) {
	return rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
}

// ServerCert issues the phone-facing listener's certificate for host (a DNS
// name or IP address), valid for 397 days.
func (ca *CA) ServerCert(hosts ...string) (tls.Certificate, error) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, err := Serial()
	if err != nil {
		return tls.Certificate{}, err
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: hosts[0], Organization: []string{"ZenConnect"}},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.AddDate(0, 0, 397),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	for _, h := range hosts {
		if ip := net.ParseIP(h); ip != nil {
			tmpl.IPAddresses = append(tmpl.IPAddresses, ip)
		} else if h != "" {
			tmpl.DNSNames = append(tmpl.DNSNames, h)
		}
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca.Cert, &key.PublicKey, ca.Key)
	if err != nil {
		return tls.Certificate{}, err
	}
	leaf, _ := x509.ParseCertificate(der)
	return tls.Certificate{Certificate: [][]byte{der, ca.Cert.Raw}, PrivateKey: key, Leaf: leaf}, nil
}

// DeviceIdentity is what a ZenConnect device certificate asserts.
type DeviceIdentity struct {
	TenantID string
	MAC      string
	Serial   string // hex
}

// DeviceURI is the SAN URI that binds a certificate to a tenant and MAC.
func DeviceURI(tenantID, mac string) string {
	return "urn:zenconnect:tenant:" + tenantID + ":device:" + mac
}

var deviceURIRe = regexp.MustCompile(`^urn:zenconnect:tenant:([0-9a-f-]{36}):device:([0-9a-f]{12})$`)

// IssuedDevice is a new device certificate.
type IssuedDevice struct {
	CertPEM  string
	KeyPEM   string
	Serial   string // hex
	NotAfter time.Time
}

// DeviceCert issues a client certificate for one phone, valid three years.
// The subject CN is the MAC so 802.1X/RADIUS logs show which phone it is.
func (ca *CA) DeviceCert(tenantID, mac, model string) (IssuedDevice, error) {
	if models.NormalizeMAC(mac) != mac {
		return IssuedDevice{}, errors.New("bad MAC")
	}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return IssuedDevice{}, err
	}
	serial, err := Serial()
	if err != nil {
		return IssuedDevice{}, err
	}
	u, _ := url.Parse(DeviceURI(tenantID, mac))
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: mac, Organization: []string{"ZenConnect"}, OrganizationalUnit: []string{model}},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.AddDate(3, 0, 0),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
		URIs:         []*url.URL{u},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca.Cert, &key.PublicKey, ca.Key)
	if err != nil {
		return IssuedDevice{}, err
	}
	return IssuedDevice{
		CertPEM:  string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})),
		KeyPEM:   string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})),
		Serial:   hex.EncodeToString(serial.Bytes()),
		NotAfter: tmpl.NotAfter,
	}, nil
}

// VerifyDevice checks a client certificate chain against this CA and returns
// the identity it asserts.
func (ca *CA) VerifyDevice(chain []*x509.Certificate, now time.Time) (DeviceIdentity, error) {
	if len(chain) == 0 {
		return DeviceIdentity{}, errors.New("no client certificate")
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca.Cert)
	leaf := chain[0]
	if _, err := leaf.Verify(x509.VerifyOptions{Roots: roots, CurrentTime: now, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}); err != nil {
		return DeviceIdentity{}, fmt.Errorf("not issued by this appliance: %w", err)
	}
	for _, u := range leaf.URIs {
		if m := deviceURIRe.FindStringSubmatch(u.String()); m != nil {
			return DeviceIdentity{TenantID: m[1], MAC: m[2], Serial: hex.EncodeToString(leaf.SerialNumber.Bytes())}, nil
		}
	}
	return DeviceIdentity{}, errors.New("certificate names no ZenConnect device")
}

// VendorPool verifies manufacturer certificates that phones carry from the
// factory (Yealink, Poly, Cisco MIC). The CA files are supplied by the
// operator; none ship with ZenConnect.
type VendorPool struct {
	roots *x509.CertPool
	n     int
}

// LoadVendorPool reads every *.pem / *.crt file in dir. An empty dir is fine.
func LoadVendorPool(dir string) (*VendorPool, error) {
	vp := &VendorPool{roots: x509.NewCertPool()}
	if dir == "" {
		return vp, nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		if e.IsDir() || !(strings.HasSuffix(e.Name(), ".pem") || strings.HasSuffix(e.Name(), ".crt")) {
			continue
		}
		b, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			return nil, err
		}
		if vp.roots.AppendCertsFromPEM(b) {
			vp.n++
		}
	}
	return vp, nil
}

// AddPEM adds CA certificates (tests).
func (vp *VendorPool) AddPEM(b []byte) {
	if vp.roots.AppendCertsFromPEM(b) {
		vp.n++
	}
}

// Len is the number of CA files loaded.
func (vp *VendorPool) Len() int { return vp.n }

var macInText = regexp.MustCompile(`(?i)(?:^|[^0-9a-f])((?:[0-9a-f]{2}[:\-]?){5}[0-9a-f]{2})(?:$|[^0-9a-f])`)

// VerifyFactory checks a factory certificate and returns the MAC it names
// (from the subject CN or a SAN), so first contact can be trusted without an
// activation code.
func (vp *VendorPool) VerifyFactory(chain []*x509.Certificate, now time.Time) (string, error) {
	if vp == nil || vp.n == 0 {
		return "", errors.New("no vendor CAs configured")
	}
	if len(chain) == 0 {
		return "", errors.New("no client certificate")
	}
	inter := x509.NewCertPool()
	for _, c := range chain[1:] {
		inter.AddCert(c)
	}
	leaf := chain[0]
	if _, err := leaf.Verify(x509.VerifyOptions{Roots: vp.roots, Intermediates: inter, CurrentTime: now,
		KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageAny}}); err != nil {
		return "", fmt.Errorf("factory certificate: %w", err)
	}
	cands := append([]string{leaf.Subject.CommonName}, leaf.DNSNames...)
	for _, c := range cands {
		if m := macInText.FindStringSubmatch(c); m != nil {
			if mac := models.NormalizeMAC(m[1]); mac != "" {
				return mac, nil
			}
		}
	}
	return "", errors.New("factory certificate names no MAC address")
}

// Fingerprint is the SHA-256 of a certificate, for logs and the API.
func Fingerprint(c *x509.Certificate) string {
	h := sha256.Sum256(c.Raw)
	return hex.EncodeToString(h[:])
}
