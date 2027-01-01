//go:build linux

package engine

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// overlayOpaque reports whether an upper-layer directory hides all lower entries.
func overlayOpaque(path string) bool {
	for _, name := range []string{"user.overlay.opaque", "trusted.overlay.opaque"} {
		buf := make([]byte, 1)
		n, err := syscall.Getxattr(path, name, buf)
		if err == nil && n == 1 && (buf[0] == 'y' || buf[0] == 'x') {
			return true
		}
	}
	return false
}

func isOverlayWhiteout(info os.FileInfo) bool {
	if info.Mode()&os.ModeCharDevice == 0 {
		return false
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && st.Rdev == 0
}

// diffUpper builds the effective work tree from the base tree plus the overlayfs
// upper layer, then diffs it. It handles whiteouts (deleted entries), opaque
// directories (lower entries hidden), symlinks, directories, and regular files.
func diffUpper(base, upper string, baseTree map[string]treeEntry) ([]rawChange, error) {
	if baseTree == nil {
		bt, err := snapshotTree(base)
		if err != nil {
			return nil, err
		}
		baseTree = bt
	}
	work := make(map[string]treeEntry, len(baseTree))
	for rel, entry := range baseTree {
		if entry.Kind == kindFile {
			entry.Src = ""
		}
		work[rel] = entry
	}

	dirs := make(map[string]treeEntry)
	entries := make(map[string]treeEntry)
	var opaque []string
	var whiteouts []string
	err := filepath.WalkDir(upper, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if p == upper {
			return nil
		}
		rel, err := filepath.Rel(upper, p)
		if err != nil {
			return err
		}
		relSlash := filepath.ToSlash(rel)
		info, err := d.Info()
		if err != nil {
			return err
		}
		mode := info.Mode()
		switch {
		case mode.IsDir():
			dirs[relSlash] = treeEntry{Kind: kindDirectory, Mode: mode.Perm()}
			if overlayOpaque(p) {
				opaque = append(opaque, relSlash)
			}
		case isOverlayWhiteout(info):
			whiteouts = append(whiteouts, relSlash)
		case mode&os.ModeSymlink != 0:
			target, err := os.Readlink(p)
			if err != nil {
				return err
			}
			entries[relSlash] = treeEntry{Kind: kindSymlink, Target: target}
		case mode.IsRegular():
			entries[relSlash] = treeEntry{Kind: kindFile, Mode: mode.Perm(), Hash: "", Src: p, Size: info.Size(), Mtime: info.ModTime().UnixNano()}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	for _, dir := range opaque {
		prefix := dir + "/"
		for rel := range work {
			if strings.HasPrefix(rel, prefix) {
				delete(work, rel)
			}
		}
	}
	for _, whiteout := range whiteouts {
		delete(work, whiteout)
		prefix := whiteout + "/"
		for rel := range work {
			if strings.HasPrefix(rel, prefix) {
				delete(work, rel)
			}
		}
	}
	for rel, entry := range dirs {
		work[rel] = entry
	}
	for rel, entry := range entries {
		if existing, ok := work[rel]; ok && existing.Kind == kindDirectory {
			prefix := rel + "/"
			for p := range work {
				if strings.HasPrefix(p, prefix) {
					delete(work, p)
				}
			}
		}
		work[rel] = entry
	}
	return diffSnapshots(baseTree, work), nil
}
