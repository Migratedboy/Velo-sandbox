package engine

import (
	"io/fs"
	"os"
	"path/filepath"
	"time"
)

// forceRemoveAll makes session trees writable before removal.
// Overlayfs creates an internal work subdirectory with restrictive permissions.
func forceRemoveAll(path string) error {
	_ = filepath.WalkDir(path, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			_ = os.Chmod(p, 0o700)
		} else {
			_ = os.Chmod(p, 0o600)
		}
		return nil
	})
	return os.RemoveAll(path)
}

// cleanStaleSessions removes session directories older than maxAgeHours.
func cleanStaleSessions(sessionsDir string, maxAgeHours int) {
	entries, err := os.ReadDir(sessionsDir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-time.Duration(maxAgeHours) * time.Hour)
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		if info.ModTime().Before(cutoff) {
			_ = forceRemoveAll(filepath.Join(sessionsDir, entry.Name()))
		}
	}
}
