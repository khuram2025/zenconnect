// Command phone-sim pretends to be a Yealink, Poly or Cisco MPP desk phone
// and runs a provisioning cycle against a URL, the way the phone would at
// power-on. Use it to check a running service before real phones arrive.
//
//	go run ./cmd/phone-sim -vendor yealink -model T54W -mac 805ec0aabbcc -url http://10.0.0.5:8097/p/<token>/
//	go run ./cmd/phone-sim -vendor poly -model VVX_450 -mac 0004f2aabbcc -ca ca.pem -url https://10.0.0.5:8096/p/<token>/
//	go run ./cmd/phone-sim -vendor cisco -model 8845 -mac 00562b043615 -ca ca.pem -url https://... -resync 2
package main

import (
	"crypto/x509"
	"flag"
	"fmt"
	"os"
	"strings"

	"github.com/khuram2025/zenconnect/services/device-provisioning/internal/phonesim"
)

func main() {
	vendor := flag.String("vendor", "yealink", "yealink, poly or cisco")
	model := flag.String("model", "T54W", "model as the phone's User-Agent spells it: T54W, T46U, VVX_450, Edge_E450, 8845, 7841 ...")
	mac := flag.String("mac", "", "MAC address, 12 hex digits")
	fw := flag.String("firmware", "1.0.0.1", "firmware version to report")
	url := flag.String("url", "", "provisioning URL ending in /p/<token>/ (http:// bootstrap or https://)")
	caFile := flag.String("ca", "", "PEM file of CAs to trust for HTTPS (not needed when starting from the http:// URL)")
	resync := flag.Int("resync", 0, "after booting, run this many more cycles against the phone's own URL")
	show := flag.Bool("show-secrets", false, "print the SIP password instead of masking it")
	flag.Parse()
	if *mac == "" || *url == "" {
		flag.Usage()
		os.Exit(2)
	}
	p := &phonesim.Phone{Vendor: *vendor, Model: *model, MAC: strings.ToLower(*mac), Firmware: *fw,
		Log: func(f string, a ...any) { fmt.Printf(f+"\n", a...) }}
	if *caFile != "" {
		b, err := os.ReadFile(*caFile)
		check(err)
		p.RootCAs = x509.NewCertPool()
		if !p.RootCAs.AppendCertsFromPEM(b) {
			check(fmt.Errorf("%s: no certificates", *caFile))
		}
	}
	fmt.Println("User-Agent:", p.UA())
	check(p.Boot(*url))
	for i := 0; i < *resync; i++ {
		check(p.Resync())
	}
	user, pw, domain, proxy := p.SIPAccount()
	if !*show && len(pw) > 2 {
		pw = pw[:2] + strings.Repeat("*", len(pw)-2)
	}
	fmt.Printf("\nprovisioned: line 1 = %s@%s via %s, password %s\n", user, domain, proxy, pw)
	fmt.Printf("provisioning URL now: %s (user %s)\n", p.ProvURL, p.User)
	fmt.Printf("device certificate: %v\n", p.DeviceCert != nil)
}

func check(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}
