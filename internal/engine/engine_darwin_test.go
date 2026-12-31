//go:build darwin

package engine

import (
	"strings"
	"testing"
)

func TestDarwinProfileNetworkAllowNormalization(t *testing.T) {
	profile, warnings := darwinProfile("/work", "/scratch", "/runtime", "", nil, []string{
		"*:80",
		"localhost:443",
		"127.0.0.1:80",
		"10.0.0.1:80",
		"example.com:443",
		"bad",
	})
	if !strings.Contains(profile, `(remote tcp "*:80")`) {
		t.Errorf("profile missing *:80: %s", profile)
	}
	if !strings.Contains(profile, `(remote tcp "localhost:443")`) {
		t.Errorf("profile missing localhost:443")
	}
	if !strings.Contains(profile, `(remote tcp "localhost:80")`) {
		t.Errorf("profile missing normalized localhost:80")
	}
	// invalid entries must not appear
	if strings.Contains(profile, "10.0.0.1") || strings.Contains(profile, "example.com") {
		t.Errorf("profile contains unsupported host: %s", profile)
	}
	if len(warnings) < 3 {
		t.Errorf("expected at least 3 warnings, got %d: %v", len(warnings), warnings)
	}
}

func TestDarwinProfileEmptyNetworkDeniesAll(t *testing.T) {
	profile, _ := darwinProfile("/work", "/scratch", "/runtime", "", nil, []string{"10.0.0.1:80"})
	if !strings.Contains(profile, "(deny network*)") {
		t.Errorf("expected deny network*: %s", profile)
	}
}
