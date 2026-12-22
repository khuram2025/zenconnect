package ha

import (
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Address puts the floating address on this machine and takes it away.
type Address struct {
	Prefix    netip.Prefix
	Interface string
	Hook      string
}

func (c *Config) address() Address {
	return Address{Prefix: netip.MustParsePrefix(c.Floating), Interface: c.Interface, Hook: c.AddressHook}
}

// NewAddress is the pair's floating address on this machine.
func NewAddress(c *Config) Address { return c.address() }

func (a Address) Held() bool {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return false
	}
	for _, x := range addrs {
		if n, ok := x.(*net.IPNet); ok && n.IP.Equal(net.IP(a.Prefix.Addr().AsSlice())) {
			return true
		}
	}
	return false
}

func run(ctx context.Context, name string, args ...string) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (a Address) Up(ctx context.Context) error {
	if a.Hook != "" {
		return run(ctx, a.Hook, "up", a.Prefix.String())
	}
	if !a.Held() {
		if err := run(ctx, "ip", "addr", "add", a.Prefix.String(), "dev", a.Interface); err != nil {
			return err
		}
	}
	// Tell the network where the address is now, a few times in case one is lost.
	go func() {
		for range 5 {
			announce(a.Interface, a.Prefix.Addr())
			time.Sleep(time.Second)
		}
	}()
	return nil
}

func (a Address) Down(ctx context.Context) error {
	if !a.Held() {
		return nil
	}
	if a.Hook != "" {
		return run(ctx, a.Hook, "down", a.Prefix.String())
	}
	return run(ctx, "ip", "addr", "del", a.Prefix.String(), "dev", a.Interface)
}

// checkOwn refuses a setup in which the floating address is the only one of the interface:
// taking it down would cut the machine off.
func (a Address) checkOwn() error {
	if a.Hook != "" {
		return nil
	}
	i, err := net.InterfaceByName(a.Interface)
	if err != nil {
		return fmt.Errorf("network interface %s: %w", a.Interface, err)
	}
	addrs, err := i.Addrs()
	if err != nil {
		return err
	}
	for _, x := range addrs {
		if n, ok := x.(*net.IPNet); ok && n.IP.To4() != nil && !n.IP.Equal(net.IP(a.Prefix.Addr().AsSlice())) {
			return nil
		}
	}
	return fmt.Errorf("%s has no address of its own besides the floating address %s: give this server its own address first", a.Interface, a.Prefix.Addr())
}

func htons(v uint16) uint16 { return v<<8 | v>>8 }

// announce sends a gratuitous ARP: "this address is at my network card".
func announce(iface string, ip netip.Addr) error {
	i, err := net.InterfaceByName(iface)
	if err != nil {
		return err
	}
	if len(i.HardwareAddr) != 6 {
		return nil // no Ethernet
	}
	fd, err := syscall.Socket(syscall.AF_PACKET, syscall.SOCK_RAW, int(htons(syscall.ETH_P_ARP)))
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	all := []byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff}
	f := append(append([]byte{}, all...), i.HardwareAddr...)
	f = binary.BigEndian.AppendUint16(f, syscall.ETH_P_ARP)
	f = append(f, 0, 1, 8, 0, 6, 4, 0, 1) // Ethernet, IPv4, request
	f = append(append(f, i.HardwareAddr...), ip.AsSlice()...)
	f = append(append(f, make([]byte, 6)...), ip.AsSlice()...)
	return syscall.Sendto(fd, f, 0, &syscall.SockaddrLinklayer{Protocol: htons(syscall.ETH_P_ARP), Ifindex: i.Index, Halen: 6,
		Addr: [8]byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff}})
}

// Guard stops the work of this server when its lease ran out and the agent did not: because the
// agent crashed, hangs or was stopped. It runs as a service of its own.
func Guard(ctx context.Context, root string, sys System, logf func(string, ...any)) error {
	t := time.NewTicker(500 * time.Millisecond)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-t.C:
		}
		if !sys.AddressHeld() || leaseValid(root, bootTime()) {
			continue
		}
		logf("the lease ran out and the agent did nothing: taking down the floating address and the stack")
		if err := sys.AddressDown(ctx); err != nil {
			logf("taking down the address: %v", err)
		}
		if err := sys.Stop(ctx, false); err != nil {
			logf("stopping the stack: %v", err)
		}
	}
}

func leaseValid(root string, now time.Time) bool {
	b, err := os.ReadFile(leaseFile(root))
	if err != nil {
		return false
	}
	boot, until, _ := strings.Cut(strings.TrimSpace(string(b)), " ")
	ns, err := strconv.ParseInt(until, 10, 64)
	return err == nil && boot == bootID() && now.Before(time.Unix(0, ns))
}
