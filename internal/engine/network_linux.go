//go:build linux

package engine

import (
	"fmt"
	"net"
	"os/exec"
	"strings"
	"time"
)

// setupLinuxNetwork waits for pasta to bring up the sandbox network namespace,
// then installs nftables rules that allow only the configured targets.
func setupLinuxNetwork(allow []string) error {
	// Wait for pasta to create an interface with a default route.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		out, err := exec.Command("ip", "route", "show", "default").Output()
		if err == nil && len(strings.TrimSpace(string(out))) > 0 {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}

	// Build allowed IP/port list.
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
		host, port, err := net.SplitHostPort(entry)
		if err != nil {
			// support "host" or "*:port" or "*"
			if strings.Contains(entry, ":") {
				parts := strings.SplitN(entry, ":", 2)
				host, port = parts[0], parts[1]
			} else {
				host, port = entry, "*"
			}
		}
		if host == "*" {
			// cannot enumerate all IPs; skip host filter (port only)
			rules = append(rules, rule{ip: "", port: port, v6: false})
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

	// Build nft rules.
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
			// port only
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

	cmd := exec.Command("nft", "-f", "-")
	cmd.Stdin = strings.NewReader(b.String())
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("nft apply: %w: %s", err, string(out))
	}
	return nil
}
