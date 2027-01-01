package engine

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"

	"sandboxengine/internal/protocol"
)

const (
	kindFile      = "file"
	kindSymlink   = "symlink"
	kindDirectory = "directory"
)

type treeEntry struct {
	Kind   string
	Mode   fs.FileMode
	Hash   string
	Target string
	Src    string
	Size   int64
	Mtime  int64
}

type rawChange struct {
	Path     string
	Change   string
	Kind     string
	PrevKind string
	Src      string
	Mode     fs.FileMode
	Target   string
}

func sha256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// skippedDirNames lists directory basenames that are never snapshotted.
// These hold dependencies, VCS metadata, or build output that should not be
// diffed or committed, and skipping them keeps large roots fast.
var skippedDirNames = map[string]bool{
	"node_modules": true,
	".git":        true,
	".svn":        true,
	".hg":         true,
	"__pycache__": true,
	".cache":      true,
	".next":       true,
	".nuxt":       true,
}

// snapshotTree records regular files, symlinks, and directories. FIFOs,
// sockets, and device nodes are ignored.
//
// Traversal and stat are split into two phases so that the (slow, often
// network-bridged) stat calls can run in parallel. This keeps wake-up time
// low on large or remote filesystems.
func snapshotTree(root string) (map[string]treeEntry, error) {
	type pending struct {
		path     string
		relSlash string
	}
	var pendingList []pending
	walkErr := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if p == root {
			return nil
		}
		if d.IsDir() && skippedDirNames[d.Name()] {
			return filepath.SkipDir
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		pendingList = append(pendingList, pending{path: p, relSlash: filepath.ToSlash(rel)})
		return nil
	})
	if walkErr != nil {
		return nil, walkErr
	}

	entries := make(map[string]treeEntry, len(pendingList))
	var mu sync.Mutex
	var firstErr error
	recordErr := func(e error) {
		mu.Lock()
		if firstErr == nil {
			firstErr = e
		}
		mu.Unlock()
	}

	// Worker pool for parallel Lstat/Readlink. Size tuned for I/O-bound walks.
	const workers = 16
	jobs := make(chan pending, len(pendingList))
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for job := range jobs {
				info, err := os.Lstat(job.path)
				if err != nil {
					recordErr(err)
					continue
				}
				mode := info.Mode()
				var entry treeEntry
				switch {
				case mode.IsDir():
					entry = treeEntry{Kind: kindDirectory, Mode: mode.Perm()}
				case mode&os.ModeSymlink != 0:
					target, err := os.Readlink(job.path)
					if err != nil {
						recordErr(err)
						continue
					}
					entry = treeEntry{Kind: kindSymlink, Target: target}
				case mode.IsRegular():
					entry = treeEntry{Kind: kindFile, Mode: mode.Perm(), Hash: "", Src: job.path, Size: info.Size(), Mtime: info.ModTime().UnixNano()}
				default:
					continue
				}
				mu.Lock()
				entries[job.relSlash] = entry
				mu.Unlock()
			}
		}()
	}
	for _, j := range pendingList {
		jobs <- j
	}
	close(jobs)
	wg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}
	return entries, nil
}

func hasDescendant(entries map[string]treeEntry, dir string) bool {
	prefix := dir + "/"
	for p := range entries {
		if strings.HasPrefix(p, prefix) {
			return true
		}
	}
	return false
}

// diffSnapshots compares base and work snapshots. Added directories are reported
// only when empty; parents of changed files are created during commit.
func diffSnapshots(base, work map[string]treeEntry) []rawChange {
	var out []rawChange
	for rel, we := range work {
		be, exists := base[rel]
		if !exists {
			switch we.Kind {
			case kindDirectory:
				if !hasDescendant(work, rel) {
					out = append(out, rawChange{Path: rel, Change: "added", Kind: kindDirectory, Mode: we.Mode})
				}
			case kindSymlink:
				out = append(out, rawChange{Path: rel, Change: "added", Kind: kindSymlink, Target: we.Target})
			default:
				out = append(out, rawChange{Path: rel, Change: "added", Kind: kindFile, Src: we.Src, Mode: we.Mode})
			}
			continue
		}
		if be.Kind != we.Kind {
			out = append(out, rawChange{
				Path: rel, Change: "modified", Kind: we.Kind, PrevKind: be.Kind,
				Src: we.Src, Mode: we.Mode, Target: we.Target,
			})
			continue
		}
		switch we.Kind {
		case kindDirectory:
			if be.Mode != we.Mode {
				out = append(out, rawChange{Path: rel, Change: "modified", Kind: kindDirectory, Mode: we.Mode})
			}
		case kindSymlink:
			if be.Target != we.Target {
				out = append(out, rawChange{Path: rel, Change: "modified", Kind: kindSymlink, Target: we.Target})
			}
		default:
			// Fast path: identical size, mtime, and mode means unchanged, but
			// only for entries that did not come through the overlay upper layer.
			// Upper-layer files (Src != "") are always hashed so a tampered
			// mtime cannot hide a content change.
			if be.Size == we.Size && be.Mtime == we.Mtime && be.Mode == we.Mode && we.Src == "" {
				break
			}
			// Fall back to content hashing when metadata differs.
			bh, wh := be.Hash, we.Hash
			if bh == "" && be.Src != "" {
				bh, _ = sha256File(be.Src)
			}
			if wh == "" && we.Src != "" {
				wh, _ = sha256File(we.Src)
			}
			if bh != "" && wh != "" && bh == wh && be.Mode == we.Mode {
				break
			}
			if be.Mode != we.Mode || bh != wh {
				out = append(out, rawChange{Path: rel, Change: "modified", Kind: kindFile, Src: we.Src, Mode: we.Mode})
			}
		}
	}
	for rel, be := range base {
		if _, ok := work[rel]; ok {
			continue
		}
		switch be.Kind {
		case kindDirectory:
			out = append(out, rawChange{Path: rel, Change: "deleted", Kind: kindDirectory})
		case kindSymlink:
			out = append(out, rawChange{Path: rel, Change: "deleted", Kind: kindSymlink, Target: be.Target})
		default:
			out = append(out, rawChange{Path: rel, Change: "deleted", Kind: kindFile})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Path != out[j].Path {
			return out[i].Path < out[j].Path
		}
		return out[i].Change < out[j].Change
	})
	return out
}

// diffTrees compares two directory trees directly (used by the macOS backend and tests).
func diffTrees(base, work string, baseTree map[string]treeEntry) ([]rawChange, error) {
	if baseTree == nil {
		bt, err := snapshotTree(base)
		if err != nil {
			return nil, err
		}
		baseTree = bt
	}
	workTree, err := snapshotTree(work)
	if err != nil {
		return nil, err
	}
	return diffSnapshots(baseTree, workTree), nil
}

func formatMode(mode fs.FileMode) string {
	return fmt.Sprintf("%04o", mode.Perm())
}

// materializeDiffs attaches modes, link targets, and bounded content.
func materializeDiffs(changes []rawChange) []protocol.FileDiff {
	diffs := make([]protocol.FileDiff, 0, len(changes))
	total := 0
	for _, ch := range changes {
		kind := ch.Kind
		if kind == "" {
			kind = kindFile
		}
		fd := protocol.FileDiff{Path: ch.Path, Change: ch.Change, Kind: kind}
		switch kind {
		case kindDirectory:
			if ch.Change != "deleted" {
				fd.Mode = formatMode(ch.Mode)
			}
		case kindSymlink:
			fd.Target = ch.Target
		default:
			if ch.Change != "deleted" && ch.Src != "" {
				info, err := os.Lstat(ch.Src)
				if err != nil {
					fd.ContentOmitted = true
				} else {
					fd.Size = info.Size()
					fd.Mode = formatMode(info.Mode().Perm())
					if info.Size() > MaxDiffContentBytes || total+int(info.Size()) > MaxDiffTotalBytes {
						fd.ContentOmitted = true
					} else if data, err := os.ReadFile(ch.Src); err != nil {
						fd.ContentOmitted = true
					} else if bytes.IndexByte(data, 0) >= 0 || !utf8.Valid(data) {
						fd.ContentBase64 = base64.StdEncoding.EncodeToString(data)
						total += len(data)
					} else {
						fd.Content = string(data)
						total += len(data)
					}
				}
			}
		}
		diffs = append(diffs, fd)
	}
	return diffs
}

func safeRelPath(p string) (string, error) {
	if p == "" || strings.ContainsRune(p, 0) || filepath.IsAbs(p) {
		return "", fmt.Errorf("unsafe relative path %q", p)
	}
	clean := filepath.Clean(filepath.FromSlash(p))
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) || filepath.IsAbs(clean) {
		return "", fmt.Errorf("unsafe relative path %q", p)
	}
	return clean, nil
}

func ensureSafeParents(workspace, rel string) error {
	dir := filepath.Dir(rel)
	if dir == "." {
		return nil
	}
	cur := workspace
	for _, part := range strings.Split(dir, string(filepath.Separator)) {
		cur = filepath.Join(cur, part)
		info, err := os.Lstat(cur)
		if os.IsNotExist(err) {
			if err := os.Mkdir(cur, 0o755); err != nil {
				return err
			}
			continue
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("refusing to commit through non-directory or symlink %q", cur)
		}
	}
	return nil
}

func checkSafeParents(workspace, rel string) error {
	dir := filepath.Dir(rel)
	if dir == "." {
		return nil
	}
	cur := workspace
	for _, part := range strings.Split(dir, string(filepath.Separator)) {
		cur = filepath.Join(cur, part)
		info, err := os.Lstat(cur)
		if os.IsNotExist(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("refusing to commit through non-directory or symlink %q", cur)
		}
	}
	return nil
}

func validateSymlinkTarget(rel, target string) error {
	if target == "" || strings.ContainsRune(target, 0) {
		return fmt.Errorf("invalid symlink target for %q", rel)
	}
	if filepath.IsAbs(target) || strings.HasPrefix(target, "/") {
		return fmt.Errorf("refusing absolute symlink target %q at %q", target, rel)
	}
	resolved := filepath.Clean(filepath.Join(filepath.Dir(rel), filepath.FromSlash(target)))
	if resolved == ".." || strings.HasPrefix(resolved, ".."+string(filepath.Separator)) || filepath.IsAbs(resolved) {
		return fmt.Errorf("refusing symlink target %q at %q that escapes the workspace", target, rel)
	}
	return nil
}

func copyFileAtomic(src, dst string, mode fs.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp, err := os.CreateTemp(filepath.Dir(dst), ".sandbox-commit-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := io.Copy(tmp, in); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, dst); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func symlinkAtomic(target, dst string) error {
	tmp, err := os.CreateTemp(filepath.Dir(dst), ".sandbox-symlink-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Remove(tmpName); err != nil {
		return err
	}
	if err := os.Symlink(target, tmpName); err != nil {
		return err
	}
	if err := os.Rename(tmpName, dst); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

type commitItem struct {
	rel  string
	kind string
	rawChange
}

func dirDepth(rel string) int {
	return strings.Count(rel, string(filepath.Separator))
}

// commitChanges writes files, symlinks, modes, and directories back to the
// workspace. It refuses unsafe paths, unsafe symlinks, special file types,
// and directory traversal through symlinks.
func commitChanges(workspace string, changes []rawChange) error {
	items := make([]commitItem, 0, len(changes))
	for _, ch := range changes {
		rel, err := safeRelPath(ch.Path)
		if err != nil {
			return err
		}
		kind := ch.Kind
		if kind == "" {
			kind = kindFile
		}
		if kind != kindFile && kind != kindSymlink && kind != kindDirectory {
			return fmt.Errorf("unknown entry kind %q for %q", kind, ch.Path)
		}
		switch ch.Change {
		case "added", "modified", "deleted":
		default:
			return fmt.Errorf("unknown change type %q", ch.Change)
		}
		if kind == kindSymlink && ch.Change != "deleted" {
			if err := validateSymlinkTarget(rel, ch.Target); err != nil {
				return err
			}
		}
		if (ch.Change == "added" || ch.Change == "modified") && kind == kindFile && ch.Src == "" {
			return fmt.Errorf("missing source for %s path %q", ch.Change, ch.Path)
		}
		items = append(items, commitItem{rel: rel, kind: kind, rawChange: ch})
	}

	var deleteFiles, deleteDirs, replaceWithDirs, removeOldDirs, writeItems, addDirs, chmodDirs []commitItem
	for _, it := range items {
		if it.Change == "deleted" {
			if it.kind == kindDirectory {
				deleteDirs = append(deleteDirs, it)
			} else {
				deleteFiles = append(deleteFiles, it)
			}
			continue
		}
		if it.Change == "modified" && it.PrevKind != "" && it.PrevKind != it.kind {
			if it.kind == kindDirectory {
				replaceWithDirs = append(replaceWithDirs, it)
				chmodDirs = append(chmodDirs, it)
				continue
			}
			if it.PrevKind == kindDirectory {
				removeOldDirs = append(removeOldDirs, it)
			}
			writeItems = append(writeItems, it)
			continue
		}
		if it.kind == kindDirectory {
			if it.Change == "added" {
				addDirs = append(addDirs, it)
			} else {
				chmodDirs = append(chmodDirs, it)
			}
			continue
		}
		writeItems = append(writeItems, it)
	}

	// 1. Remove deleted files and symlinks.
	for _, it := range deleteFiles {
		if err := checkSafeParents(workspace, it.rel); err != nil {
			return err
		}
		dst := filepath.Join(workspace, it.rel)
		info, err := os.Lstat(dst)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		switch it.kind {
		case kindSymlink:
			if info.Mode()&os.ModeSymlink == 0 {
				return fmt.Errorf("refusing to delete non-symlink %q", it.Path)
			}
		default:
			if !info.Mode().IsRegular() {
				return fmt.Errorf("refusing to delete non-regular path %q", it.Path)
			}
		}
		if err := os.Remove(dst); err != nil {
			return err
		}
	}

	// 2. Remove deleted directories deepest first.
	sort.Slice(deleteDirs, func(i, j int) bool {
		di, dj := dirDepth(deleteDirs[i].rel), dirDepth(deleteDirs[j].rel)
		if di != dj {
			return di > dj
		}
		return deleteDirs[i].rel > deleteDirs[j].rel
	})
	for _, it := range deleteDirs {
		if err := checkSafeParents(workspace, it.rel); err != nil {
			return err
		}
		dst := filepath.Join(workspace, it.rel)
		info, err := os.Lstat(dst)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("refusing to delete non-directory %q", it.Path)
		}
		if err := os.Remove(dst); err != nil {
			return err
		}
	}

	// 3. Replace files/symlinks with directories before writing children inside them.
	for _, it := range replaceWithDirs {
		if err := ensureSafeParents(workspace, it.rel); err != nil {
			return err
		}
		dst := filepath.Join(workspace, it.rel)
		info, err := os.Lstat(dst)
		if err == nil {
			if info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
				return fmt.Errorf("refusing to replace existing directory %q", it.Path)
			}
			if !info.Mode().IsRegular() && info.Mode()&os.ModeSymlink == 0 {
				return fmt.Errorf("refusing to replace non-regular path %q", it.Path)
			}
			if err := os.Remove(dst); err != nil {
				return err
			}
		} else if !os.IsNotExist(err) {
			return err
		}
		if err := os.Mkdir(dst, 0o700); err != nil {
			return err
		}
	}

	// 4. Remove base directories that were replaced by files or symlinks.
	for _, it := range removeOldDirs {
		if err := checkSafeParents(workspace, it.rel); err != nil {
			return err
		}
		dst := filepath.Join(workspace, it.rel)
		info, err := os.Lstat(dst)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("refusing to remove non-directory %q", it.Path)
		}
		if err := os.Remove(dst); err != nil {
			return err
		}
	}

	// 5. Write added/modified files and symlinks.
	for _, it := range writeItems {
		if err := ensureSafeParents(workspace, it.rel); err != nil {
			return err
		}
		dst := filepath.Join(workspace, it.rel)
		if info, err := os.Lstat(dst); err == nil {
			if info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
				return fmt.Errorf("refusing to overwrite directory %q with a %s", it.Path, it.kind)
			}
		} else if !os.IsNotExist(err) {
			return err
		}
		if it.kind == kindSymlink {
			if err := symlinkAtomic(it.Target, dst); err != nil {
				return err
			}
			continue
		}
		srcInfo, err := os.Lstat(it.Src)
		if err != nil {
			return err
		}
		if !srcInfo.Mode().IsRegular() {
			return fmt.Errorf("refusing to commit non-regular file %q", it.Path)
		}
		if err := copyFileAtomic(it.Src, dst, srcInfo.Mode().Perm()); err != nil {
			return err
		}
	}

	// 6. Create added empty directories.
	for _, it := range addDirs {
		if err := ensureSafeParents(workspace, it.rel); err != nil {
			return err
		}
		dst := filepath.Join(workspace, it.rel)
		if err := os.Mkdir(dst, 0o700); err != nil {
			return err
		}
		chmodDirs = append(chmodDirs, it)
	}

	// 7. Apply directory modes last so restrictive modes do not block writes.
	for _, it := range chmodDirs {
		if err := checkSafeParents(workspace, it.rel); err != nil {
			return err
		}
		dst := filepath.Join(workspace, it.rel)
		info, err := os.Lstat(dst)
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("refusing to chmod non-directory %q", it.Path)
		}
		if err := os.Chmod(dst, it.Mode.Perm()); err != nil {
			return err
		}
	}
	return nil
}
