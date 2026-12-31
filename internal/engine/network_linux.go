//go:build linux

package engine

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"strings"
	"time"
)

func setupLinuxNetwork(allow []string) error {
	// Wait for pasta to create the interface.
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		out, err := exec.Command("/sbin/ip", "link", "show", "eth0").Output()
	if err != nil {
		out, err = exec.Command("/usr/sbin/ip", "link", "show", "eth0").Output()
	}
		if err == nil && len(out) > 0 {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}

	f, _ := os.OpenFile("/tmp/netdebug.log", os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if f != nil {
		fmt.Fprintf(f, "=== setupLinuxNetwork ===\n")
		// Configure interface statically (pasta provides NAT at 10.0.2.2).
		cmds := [][]string{
			{"/sbin/ip", "link", "set", "eth0", "up"},
			{"/sbin/ip", "addr", "add", "10.0.2.100/24", "dev", "eth0"},
			{"/sbin/ip", "route", "add", "default", "via", "10.0.2.2"},
		}
		for _, c := range cmds {
			out, err := exec.Command(c[0], c[1:]...).CombinedOutput()
			fmt.Fprintf(f, "%v: err=%v out=%s\n", c, err, string(out))
		}
		// Write resolv.conf (before Landlock).
		if err := os.WriteFile("/etc/resolv.conf", []byte("nameserver 10.0.2.3\n"), 0o644); err != nil {
			fmt.Fprintf(f, "resolv write err: %v\n", err)
		} else {
			fmt.Fprintf(f, "resolv.conf written\n")
		}
		f.Close()
	}

	// Build allowed targets.
	type rule struct {
		ip   string
		port string
		v6   bool
	}
	var rules []rule
	for _, entry := range allow {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		host, port := entry, "*"
		if h, p, err := net.SplitHostPort(entry); err == nil {
			host, port = h, p
		} else if strings.Contains(entry, ":") {
			parts := strings.SplitN(entry, ":", 2)
			host, port = parts[0], parts[1]
		}
		if host == "*" {
			rules = append(rules, rule{ip: "", port: port})
			continue
		}
		ips, err := net.LookupHost(host)
		if err != nil {
			ips = []string{host}
		}
		for _, ip := range ips {
			parsed := net.ParseIP(ip)
			v6 := parsed != nil && parsed.To4() == nil
			rules = append(rules, rule{ip: ip, port: port, v6: v6})
		}
	}

	var b strings.Builder
	b.WriteString("flush ruleset\n")
	b.WriteString("table inet sandbox_filter {\n")
	b.WriteString("  chain output {\n")
	b.WriteString("    type filter hook output priority 0; policy drop;\n")
	b.WriteString("    oifname \"lo\" accept\n")
	b.WriteString("    ct state established,related accept\n")
	b.WriteString("    udp dport 53 accept\n")
	b.WriteString("    tcp dport 53 accept\n")
	for _, r := range rules {
		if r.ip == "" {
			if r.port == "*" {
				b.WriteString("    accept\n")
			} else {
				b.WriteString(fmt.Sprintf("    tcp dport %s accept\n", r.port))
				b.WriteString(fmt.Sprintf("    udp dport %s accept\n", r.port))
			}
			continue
		}
		proto := "ip"
		if r.v6 {
			proto = "ip6"
		}
		if r.port == "*" {
			b.WriteString(fmt.Sprintf("    %s daddr %s accept\n", proto, r.ip))
		} else {
			b.WriteString(fmt.Sprintf("    %s daddr %s tcp dport %s accept\n", proto, r.ip, r.port))
			b.WriteString(fmt.Sprintf("    %s daddr %s udp dport %s accept\n", proto, r.ip, r.port))
		}
	}
	b.WriteString("  }\n")
	b.WriteString("}\n")

	cmd := exec.Command("/usr/sbin/nft", "-f", "-")
	cmd.Stdin = strings.NewReader(b.String())
	out, err := cmd.CombinedOutput()
	if f2, e := os.OpenFile("/tmp/netdebug.log", os.O_APPEND|os.O_WRONLY, 0o644); e == nil {
		fmt.Fprintf(f2, "nft: err=%v out=%s\n", err, string(out))
		f2.Close()
	}
	if err != nil {
		return fmt.Errorf("nft apply: %w: %s", err, string(out))
	}
	return nil
}
