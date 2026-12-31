//go:build windows

package main

import (
	"strings"
	"testing"
)

func TestWindowsPathToWsl(t *testing.T) {
	cases := map[string]string{
		`D:\new project\build`:        "/mnt/d/new project/build",
		`D:\`:                         "/mnt/d",
		`\\wsl.localhost\Ubuntu\home`: "/home",
		`\\wsl$\Ubuntu\srv\app`:       "/srv/app",
		`/tmp/already-wsl`:            "/tmp/already-wsl",
	}
	for input, want := range cases {
		got, err := windowsPathToWsl(input)
		if err != nil || got != want {
			t.Errorf("windowsPathToWsl(%q) = %q, %v; want %q", input, got, err, want)
		}
	}
}

func TestResolveWSLNodeInput(t *testing.T) {
	cases := map[string]string{
		"":                                "",
		`D:\tools\node\bin\node`:          "/mnt/d/tools/node/bin/node",
		`\\wsl.localhost\Ubuntu\bin\node`: "/bin/node",
		"/home/me/.nvm/versions/node/v22/bin/node": "/home/me/.nvm/versions/node/v22/bin/node",
	}
	for input, want := range cases {
		got, err := resolveWSLNodeInput(input)
		if err != nil || got != want {
			t.Errorf("resolveWSLNodeInput(%q) = %q, %v; want %q", input, got, err, want)
		}
	}
}

func TestAppendWSLEnv(t *testing.T) {
	env := appendWSLEnv([]string{"WSLENV=FOO/u"}, "BAR", "BAZ")
	env = appendWSLEnv(env, "BAR")
	var wslEnv string
	for _, kv := range env {
		if strings.HasPrefix(kv, "WSLENV=") {
			wslEnv = strings.TrimPrefix(kv, "WSLENV=")
		}
	}
	if wslEnv != "FOO/u:BAR:BAZ" {
		t.Fatalf("WSLENV = %q, want FOO/u:BAR:BAZ", wslEnv)
	}
}
