package engine

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
)

// SecretsProvider resolves secret names to values.
type SecretsProvider interface {
	GetSecret(name string) (string, error)
}

// EnvSecretsProvider reads secrets from host environment variables
// with the prefix SANDBOX_SECRET_.
type EnvSecretsProvider struct{}

func (EnvSecretsProvider) GetSecret(name string) (string, error) {
	key := "SANDBOX_SECRET_" + name
	v := os.Getenv(key)
	if v == "" {
		return "", fmt.Errorf("secret %q not found in environment (looked for %s)", name, key)
	}
	return v, nil
}

// FileSecretsProvider reads secrets from a JSON file.
type FileSecretsProvider struct {
	Path string
}

func (f *FileSecretsProvider) GetSecret(name string) (string, error) {
	data, err := os.ReadFile(f.Path)
	if err != nil {
		return "", fmt.Errorf("read secrets file: %w", err)
	}
	var m map[string]string
	if err := json.Unmarshal(data, &m); err != nil {
		return "", fmt.Errorf("parse secrets file: %w", err)
	}
	v, ok := m[name]
	if !ok {
		return "", fmt.Errorf("secret %q not found in %s", name, f.Path)
	}
	return v, nil
}

// resolveSecretEnv builds env entries for the given secret names.
func resolveSecretEnv(names []string, provider SecretsProvider, file string) map[string]string {
	if len(names) == 0 {
		return nil
	}
	if provider == nil {
		if file != "" {
			provider = &FileSecretsProvider{Path: file}
		} else {
			provider = EnvSecretsProvider{}
		}
	}
	out := make(map[string]string, len(names))
	for _, name := range names {
		v, err := provider.GetSecret(name)
		if err != nil {
			continue
		}
		out["SANDBOX_SECRET_"+name] = v
	}
	return out
}

// redactSecretsInOutcome redacts secret values in a worker outcome's stdout/stderr.
func redactSecretsInOutcome(outcome *workerOutcome, secrets []string, provider SecretsProvider, secretsFile string) {
	if len(secrets) == 0 {
		return
	}
	if provider == nil {
		if secretsFile != "" {
			provider = &FileSecretsProvider{Path: secretsFile}
		} else {
			provider = EnvSecretsProvider{}
		}
	}
	vals := make([]string, 0, len(secrets))
	for _, n := range secrets {
		if v, err := provider.GetSecret(n); err == nil {
			vals = append(vals, v)
		}
	}
	outcome.stdout = redactSecrets(outcome.stdout, vals)
	outcome.stderr = redactSecrets(outcome.stderr, vals)
}

// redactSecrets replaces known secret values in text with ***.
func redactSecrets(text string, secrets []string) string {
	for _, s := range secrets {
		if s != "" {
			text = strings.ReplaceAll(text, s, "***")
		}
	}
	return text
}
