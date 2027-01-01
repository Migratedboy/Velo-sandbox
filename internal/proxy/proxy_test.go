package proxy

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAllowed(t *testing.T) {
	cases := []struct {
		name   string
		target string
		allow  []string
		want   bool
	}{
		{"empty allow blocks", "example.com:443", nil, false},
		{"exact host port allowed", "example.com:443", []string{"example.com:443"}, true},
		{"exact host wrong port blocked", "example.com:80", []string{"example.com:443"}, false},
		{"host without port means port 80", "example.com:80", []string{"example.com"}, true},
		{"host without port does not allow 443", "example.com:443", []string{"example.com"}, false},
		{"host any port allow star port", "example.com:443", []string{"example.com:*"}, true},
		{"wildcard host allowed", "foo.example.com:443", []string{"*.example.com:443"}, true},
		{"wildcard host blocked other", "evil.com:443", []string{"*.example.com:443"}, false},
		{"wildcard host blocked sibling suffix", "evilexample.com:443", []string{"*.example.com:443"}, false},
		{"wildcard host is case insensitive", "FOO.EXAMPLE.COM:443", []string{"*.example.com:443"}, true},
		{"global wildcard host any port not allowed by default", "anything:9999", []string{"*"}, false},
		{"global wildcard any port with star port", "anything:9999", []string{"*:*"}, true},
		{"case insensitive host", "EXAMPLE.com:443", []string{"example.com:443"}, true},
		{"blocked host", "google.com:443", []string{"example.com:443"}, false},
		{"wildcard needs matching port", "api.example.com:80", []string{"*.example.com:443"}, false},
		{"port default 80", "example.com", []string{"example.com:80"}, true},
		{"ipv6 host port", "[2001:db8::1]:443", []string{"[2001:db8::1]:443"}, true},
		{"ipv6 host default port", "[2001:db8::1]", []string{"[2001:db8::1]:80"}, true},
		{"ipv6 host wildcard port", "[2001:db8::1]:443", []string{"[2001:db8::1]:*"}, true},
		{"api.example.com matched by subdomain wildcard", "api.example.com:443", []string{"*.example.com:443"}, true},
		{"empty entries ignored", "example.com:443", []string{"", "  "}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := allowed(c.target, c.allow); got != c.want {
				t.Fatalf("allowed(%q, %v) = %v, want %v", c.target, c.allow, got, c.want)
			}
		})
	}
}

func startTestProxy(t *testing.T, allow string) (net.Listener, string) {
	t.Helper()
	allowFile := filepath.Join(t.TempDir(), "allow.txt")
	if err := os.WriteFile(allowFile, []byte(allow), 0o600); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := newServer(ln, allowFile)
	t.Cleanup(func() { _ = srv.Close() })
	return ln, allowFile
}

func dialProxy(t *testing.T, ln net.Listener) net.Conn {
	t.Helper()
	conn, err := net.DialTimeout("tcp", ln.Addr().String(), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

func TestPlainHTTPForwardDoesNotHang(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "hello "+r.URL.Path)
	}))
	defer upstream.Close()
	upstreamHost := strings.TrimPrefix(upstream.URL, "http://")

	ln, _ := startTestProxy(t, upstreamHost+"\n")
	conn := dialProxy(t, ln)
	// Keep-alive request with no body: the old proxy blocked forever waiting
	// for the client to close before it forwarded the request.
	_, _ = io.WriteString(conn, "GET "+upstream.URL+"/ok HTTP/1.1\r\nHost: "+upstreamHost+"\r\nConnection: keep-alive\r\n\r\n")
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	if resp.StatusCode != http.StatusOK || string(body) != "hello /ok" {
		t.Fatalf("response = %d %q, want 200 %q", resp.StatusCode, string(body), "hello /ok")
	}
}

func TestPlainHTTPBlocksUnlistedHost(t *testing.T) {
	ln, _ := startTestProxy(t, "example.com:80\n")
	conn := dialProxy(t, ln)
	_, _ = io.WriteString(conn, "GET http://blocked.test/ HTTP/1.1\r\nHost: blocked.test\r\n\r\n")
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("status = %d, want 403", resp.StatusCode)
	}
}

func TestConnectTunnelAndBlock(t *testing.T) {
	echoLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echoLn.Close()
	go func() {
		for {
			c, err := echoLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()
	target := echoLn.Addr().String()

	ln, allowFile := startTestProxy(t, target+"\n")

	// Allowed CONNECT tunnels bytes both ways.
	conn := dialProxy(t, ln)
	_, _ = io.WriteString(conn, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\n\r\n")
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
	if err != nil {
		t.Fatalf("CONNECT response: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("CONNECT status = %d, want 200", resp.StatusCode)
	}
	if _, err := io.WriteString(conn, "ping"); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 4)
	if _, err := io.ReadFull(br, buf); err != nil {
		t.Fatalf("read tunnel echo: %v", err)
	}
	if string(buf) != "ping" {
		t.Fatalf("tunnel echo = %q, want ping", string(buf))
	}
	_ = conn.Close()

	// Blocked CONNECT returns 403 even after the allow file changes.
	if err := os.WriteFile(allowFile, []byte("other.example:443\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	conn2 := dialProxy(t, ln)
	_, _ = io.WriteString(conn2, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\n\r\n")
	resp2, err := http.ReadResponse(bufio.NewReader(conn2), &http.Request{Method: http.MethodConnect})
	if err != nil {
		t.Fatalf("CONNECT response: %v", err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden {
		t.Fatalf("blocked CONNECT status = %d, want 403", resp2.StatusCode)
	}
}

func TestStartListensSynchronously(t *testing.T) {
	dir := t.TempDir()
	sock := filepath.Join(dir, "proxy.sock")
	allow := filepath.Join(dir, "allow.txt")
	if err := os.WriteFile(allow, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	srv, err := Start(sock, allow)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Close() }()
	// The socket must accept connections right after Start returns.
	conn, err := net.DialTimeout("unix", sock, 2*time.Second)
	if err != nil {
		t.Fatalf("dial after Start: %v", err)
	}
	_, _ = io.WriteString(conn, "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n")
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	_ = resp.Body.Close()
	_ = conn.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("status = %d, want 403 for empty allow list", resp.StatusCode)
	}
}
