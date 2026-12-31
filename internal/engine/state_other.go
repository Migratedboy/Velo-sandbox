//go:build !linux && !darwin

package engine

import (
	"os"
	"path/filepath"
)

func defaultStateDir() string {
	if cache, err := os.UserCacheDir(); err == nil {
		return filepath.Join(cache, "sandbox-engine")
	}
	return filepath.Join(os.TempDir(), "sandbox-engine")
}
