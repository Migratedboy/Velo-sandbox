// Package proxy implements a filtering HTTP/HTTPS CONNECT proxy.
package proxy

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"time"
)

// SandboxSocketPath is the stable path where the host socket is bind-mounted
// inside each sandbox.
const SandboxSocketPath = "/tmp/sandbox-proxy.sock"

// BridgeAddr is the loopback address the in-sandbox bridge listens on.
const BridgeAddr = "127.0.0.1:8118"

const dialTimeout = 10 * time.Second

// Server is a filtering proxy listening on one socket with one allow file.
// The allow file is read on every connection so a session can change its
// allow list between runs.
type Server struct {
	ln        net.Listener
	allowFile string
}

// Start listens on socketPath and serves in the background.
func Start(socketPath, allowFile string) (*Server, error) {
	_ = os.Remove(socketPath)
	ln, err := net.Listen("unix", socketPath)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(socketPath, 0o600); err != nil {
		_ = ln.Close()
		_ = os.Remove(socketPath)
		return nil, err
	}
	return newServer(ln, allowFile), nil
}

func newServer(ln net.Listener, allowFile string) *Server {
	s := &Server{ln: ln, allowFile: allowFile}
	go s.serve()
	return s
}

func (s *Server) serve() {
	for {
		conn, err := s.ln.Accept()
		if err != nil {
			return
		}
		go s.handle(conn)
	}
}

// Close stops the server and closes the listener.
func (s *Server) Close() error {
	return s.ln.Close()
}

func readAllow(allowFile string) []string {
	data, err := os.ReadFile(allowFile)
	if err != nil {
		return nil
	}
	var out []string
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line != "" {
			out = append(out, line)
		}
	}
	return out
}

// allowed reports whether target matches one of the allow entries.
// Entries are host:port, host (port 80), *.domain[:port], *[:port], or *:*.
func allowed(target string, allow []string) bool {
	host, port := splitHostPort(target, "80")
	for _, entry := range allow {
		aHost, aPort := splitHostPort(entry, "80")
		if aHost == "" {
			continue
		}
		if aPort != "*" && aPort != port {
			continue
		}
		if aHost == "*" || aHost == host {
			return true
		}
		if strings.HasPrefix(aHost, "*.") && strings.HasSuffix(host, aHost[1:]) {
			return true
		}
	}
	return false
}

// splitHostPort parses host[:port], strips IPv6 brackets, lowercases the host,
// and uses defaultPort when the port is missing.
func splitHostPort(value, defaultPort string) (string, string) {
	value = strings.TrimSpace(value)
	host, port, err := net.SplitHostPort(value)
	if err != nil {
		host = strings.Trim(value, "[]")
	}
	if port == "" {
		port = defaultPort
	}
	return strings.ToLower(host), port
}

func (s *Server) handle(conn net.Conn) {
	defer conn.Close()
	br := bufio.NewReader(conn)
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}
	allow := readAllow(s.allowFile)

	if req.Method == http.MethodConnect {
		target := req.RequestURI
		if target == "" {
			target = req.Host
		}
		if !allowed(target, allow) {
			writeStatus(conn, http.StatusForbidden)
			return
		}
		upstream, err := net.DialTimeout("tcp", target, dialTimeout)
		if err != nil {
			writeStatus(conn, http.StatusBadGateway)
			return
		}
		defer upstream.Close()
		if _, err := io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
			return
		}
		tunnel(conn, br, upstream)
		return
	}

	host := req.URL.Host
	if host == "" {
		host = req.Host
	}
	if !allowed(host, allow) {
		writeStatus(conn, http.StatusForbidden)
		return
	}
	upstreamHost, port := splitHostPort(host, "80")
	target := net.JoinHostPort(upstreamHost, port)
	upstream, err := net.DialTimeout("tcp", target, dialTimeout)
	if err != nil {
		writeStatus(conn, http.StatusBadGateway)
		return
	}
	defer upstream.Close()

	req.Header.Del("Proxy-Connection")
	req.Header.Del("Proxy-Authorization")
	req.RequestURI = ""
	req.Close = true
	if err := req.Write(upstream); err != nil {
		writeStatus(conn, http.StatusBadGateway)
		return
	}
	resp, err := http.ReadResponse(bufio.NewReader(upstream), req)
	if err != nil {
		writeStatus(conn, http.StatusBadGateway)
		return
	}
	resp.Close = true
	_ = resp.Write(conn)
}

func writeStatus(conn net.Conn, code int) {
	_, _ = fmt.Fprintf(conn, "HTTP/1.1 %d %s\r\nConnection: close\r\n\r\n", code, http.StatusText(code))
}

type closeWriter interface {
	CloseWrite() error
}

// tunnel copies bytes in both directions for CONNECT. Half-close lets the
// other direction finish without dropping buffered data.
func tunnel(client net.Conn, clientReader io.Reader, upstream net.Conn) {
	go func() {
		_, _ = io.Copy(upstream, clientReader)
		if cw, ok := upstream.(closeWriter); ok {
			_ = cw.CloseWrite()
		}
	}()
	_, _ = io.Copy(client, upstream)
	if cw, ok := client.(closeWriter); ok {
		_ = cw.CloseWrite()
	}
}
