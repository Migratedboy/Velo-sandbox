// Package proxy implements a filtering HTTP/HTTPS CONNECT proxy.
package proxy

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
)

// AllowFile is read on every connection to get the current allow list.
const AllowFile = "/tmp/sandbox-allow.txt"

func readAllow() []string {
	data, err := os.ReadFile(AllowFile)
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

func allowed(target string, allow []string) bool {
	host, port, err := net.SplitHostPort(target)
	if err != nil {
		host = target
		port = ""
	}
	if port == "" {
		port = "80"
	}
	for _, a := range allow {
		aHost, aPort, _ := net.SplitHostPort(a)
		if aHost == "" {
			aHost = a
			aPort = ""
		}
		if aPort == "" {
			aPort = "80"
		}
		hostMatch := aHost == "*" || strings.EqualFold(aHost, host)
		portMatch := aPort == "" || aPort == "*" || aPort == port
		if hostMatch && portMatch {
			return true
		}
		// IP suffix match
		if strings.HasPrefix(aHost, "*.") {
			suffix := aHost[1:]
			if strings.HasSuffix(host, suffix) && (aPort == "" || aPort == "*" || aPort == port) {
				return true
			}
		}
	}
	return false
}

// Serve listens on the Unix socket at path and filters connections.
func Serve(socketPath string) error {
	_ = os.Remove(socketPath)
	ln, err := net.Listen("unix", socketPath)
	if err != nil {
		return err
	}
	defer ln.Close()
	os.Chmod(socketPath, 0o600)
	for {
		conn, err := ln.Accept()
		if err != nil {
			continue
		}
		go handle(conn)
	}
}

func handle(conn net.Conn) {
	defer conn.Close()
	r := bufio.NewReader(conn)
	req, err := httpReadRequest(r)
	if err != nil {
		return
	}
	allow := readAllow()

	if req.method == "CONNECT" {
		target := req.target
		if !allowed(target, allow) {
			fmt.Fprintf(conn, "HTTP/1.1 403 Forbidden\r\n\r\n")
			return
		}
		upstream, err := net.Dial("tcp", target)
		if err != nil {
			fmt.Fprintf(conn, "HTTP/1.1 502 Bad Gateway\r\n\r\n")
			return
		}
		defer upstream.Close()
		fmt.Fprintf(conn, "HTTP/1.1 200 Connection Established\r\n\r\n")
		go io.Copy(upstream, conn)
		io.Copy(conn, upstream)
		return
	}

	// HTTP request: forward
	host := req.headers["Host"]
	if host == "" {
		// parse from target
		u := req.target
		if strings.HasPrefix(u, "http://") {
			u = u[7:]
		}
		if i := strings.Index(u, "/"); i >= 0 {
			host = u[:i]
		} else {
			host = u
		}
	}
	if !allowed(host, allow) {
		fmt.Fprintf(conn, "HTTP/1.1 403 Forbidden\r\n\r\n")
		return
	}
	upstream, err := net.Dial("tcp", host)
	if err != nil {
		fmt.Fprintf(conn, "HTTP/1.1 502 Bad Gateway\r\n\r\n")
		return
	}
	defer upstream.Close()
	// forward request
	fmt.Fprintf(upstream, "%s %s %s\r\n", req.method, req.target, req.proto)
	for k, v := range req.headers {
		fmt.Fprintf(upstream, "%s: %s\r\n", k, v)
	}
	fmt.Fprintf(upstream, "\r\n")
	if req.body != nil {
		io.Copy(upstream, req.body)
	}
	go io.Copy(upstream, conn)
	io.Copy(conn, upstream)
}

type request struct {
	method  string
	target  string
	proto   string
	headers map[string]string
	body    io.Reader
}

func httpReadRequest(r *bufio.Reader) (*request, error) {
	line, err := r.ReadString('\n')
	if err != nil {
		return nil, err
	}
	line = strings.TrimRight(line, "\r\n")
	parts := strings.SplitN(line, " ", 3)
	if len(parts) < 3 {
		return nil, fmt.Errorf("bad request line")
	}
	req := &request{method: parts[0], target: parts[1], proto: parts[2], headers: map[string]string{}}
	for {
		hl, err := r.ReadString('\n')
		if err != nil {
			break
		}
		hl = strings.TrimRight(hl, "\r\n")
		if hl == "" {
			break
		}
		if i := strings.Index(hl, ":"); i >= 0 {
			req.headers[strings.TrimSpace(hl[:i])] = strings.TrimSpace(hl[i+1:])
		}
	}
	req.body = r
	return req, nil
}