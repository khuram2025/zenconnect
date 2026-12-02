package pki

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"testing"
	"time"
)

const tenant = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"

func TestDeviceCertRoundTrip(t *testing.T) {
	ca, keyPEM, err := NewCA("test CA")
	if err != nil {
		t.Fatal(err)
	}
	ca2, err := LoadCA(ca.CertPEM, keyPEM)
	if err != nil {
		t.Fatal(err)
	}
	d, err := ca2.DeviceCert(tenant, "805ec0aabbcc", "yealink-t54w")
	if err != nil {
		t.Fatal(err)
	}
	pair, err := tls.X509KeyPair([]byte(d.CertPEM), []byte(d.KeyPEM))
	if err != nil {
		t.Fatal(err)
	}
	leaf, _ := x509.ParseCertificate(pair.Certificate[0])
	id, err := ca.VerifyDevice([]*x509.Certificate{leaf}, time.Now())
	if err != nil || id.TenantID != tenant || id.MAC != "805ec0aabbcc" || id.Serial != d.Serial {
		t.Fatalf("%+v %v", id, err)
	}
	if leaf.Subject.CommonName != "805ec0aabbcc" {
		t.Fatal("CN must be the MAC")
	}
	// A certificate from another appliance is rejected.
	other, _, _ := NewCA("other")
	if _, err := other.VerifyDevice([]*x509.Certificate{leaf}, time.Now()); err == nil {
		t.Fatal("accepted a foreign certificate")
	}
	// Expired.
	if _, err := ca.VerifyDevice([]*x509.Certificate{leaf}, time.Now().AddDate(4, 0, 0)); err == nil {
		t.Fatal("accepted an expired certificate")
	}
	if _, err := ca.DeviceCert(tenant, "80:5e:c0:aa:bb:cc", "x"); err == nil {
		t.Fatal("MAC must be normalized")
	}
	srv, err := ca.ServerCert("192.0.2.10", "pbx.example")
	if err != nil || srv.Leaf.VerifyHostname("192.0.2.10") != nil || srv.Leaf.VerifyHostname("pbx.example") != nil {
		t.Fatalf("server cert: %v", err)
	}
}

// FactoryCert makes a vendor-style CA and a phone certificate whose CN carries
// the MAC, as Yealink/Poly/Cisco factory certificates do.
func FactoryCert(t testing.TB, cn string) (caPEM []byte, leaf *x509.Certificate, pair tls.Certificate) {
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	caT := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Vendor Manufacturing CA"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().AddDate(20, 0, 0), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageCertSign}
	caDER, _ := x509.CreateCertificate(rand.Reader, caT, caT, &key.PublicKey, key)
	caCert, _ := x509.ParseCertificate(caDER)
	lk, _ := rsa.GenerateKey(rand.Reader, 2048)
	lt := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: cn},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().AddDate(20, 0, 0),
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}, KeyUsage: x509.KeyUsageDigitalSignature}
	der, _ := x509.CreateCertificate(rand.Reader, lt, caCert, &lk.PublicKey, key)
	leaf, _ = x509.ParseCertificate(der)
	pair = tls.Certificate{Certificate: [][]byte{der}, PrivateKey: lk, Leaf: leaf}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}), leaf, pair
}

func TestFactoryCert(t *testing.T) {
	caPEM, leaf, _ := FactoryCert(t, "CP-8845-3PCC-SEP00562B043615")
	vp := &VendorPool{}
	if _, err := vp.VerifyFactory([]*x509.Certificate{leaf}, time.Now()); err == nil {
		t.Fatal("empty pool must refuse")
	}
	vp, _ = LoadVendorPool("")
	vp.AddPEM(caPEM)
	mac, err := vp.VerifyFactory([]*x509.Certificate{leaf}, time.Now())
	if err != nil || mac != "00562b043615" {
		t.Fatalf("%q %v", mac, err)
	}
	for cn, want := range map[string]string{"80:5E:C0:AA:BB:CC": "805ec0aabbcc", "0004f2aabbcc": "0004f2aabbcc"} {
		p, l, _ := FactoryCert(t, cn)
		v, _ := LoadVendorPool("")
		v.AddPEM(p)
		if got, err := v.VerifyFactory([]*x509.Certificate{l}, time.Now()); err != nil || got != want {
			t.Errorf("%s: %q %v", cn, got, err)
		}
	}
	// A leaf signed by an unknown CA is refused.
	_, stranger, _ := FactoryCert(t, "00562b043615")
	if _, err := vp.VerifyFactory([]*x509.Certificate{stranger}, time.Now()); err == nil {
		t.Fatal("accepted a certificate from an unconfigured CA")
	}
}
