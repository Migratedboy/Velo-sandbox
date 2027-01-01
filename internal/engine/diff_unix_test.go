//go:build !windows

package engine

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"

	"sandboxengine/internal/protocol"
)

func writeTestFile(t *testing.T, root, rel, content string, mode os.FileMode) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, mode); err != nil {
		t.Fatal(err)
	}
}

func makeTestDir(t *testing.T, root, rel string, mode os.FileMode) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(p, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, mode); err != nil {
		t.Fatal(err)
	}
}

func makeTestSymlink(t *testing.T, root, rel, target string) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, p); err != nil {
		t.Fatal(err)
	}
}

func TestDiffTreesExtended(t *testing.T) {
	base := t.TempDir()
	work := t.TempDir()

	writeTestFile(t, base, "keep.txt", "one", 0o644)
	writeTestFile(t, base, "mode.sh", "echo hi", 0o600)
	writeTestFile(t, base, "bin.dat", string([]byte{0, 0xff, 1}), 0o644)
	makeTestSymlink(t, base, "link", "keep.txt")
	makeTestDir(t, base, "old-empty", 0o755)
	writeTestFile(t, base, "gone/inside.txt", "bye", 0o644)
	makeTestDir(t, base, "to-file", 0o755)
	writeTestFile(t, base, "to-dir", "old", 0o644)

	writeTestFile(t, work, "keep.txt", "one", 0o644)
	writeTestFile(t, work, "mode.sh", "echo hi", 0o755)
	writeTestFile(t, work, "bin.dat", string([]byte{0, 0xff, 2, 3}), 0o644)
	makeTestSymlink(t, work, "link", "mode.sh")
	makeTestSymlink(t, work, "new-link", "keep.txt")
	makeTestDir(t, work, "new-empty/nested", 0o750)
	writeTestFile(t, work, "to-file", "now", 0o644)
	writeTestFile(t, work, "to-dir/child.txt", "child", 0o644)

	changes, err := diffTrees(base, work, nil)
	if err != nil {
		t.Fatalf("diffTrees: %v", err)
	}
	raw := map[string]rawChange{}
	for _, ch := range changes {
		if _, dup := raw[ch.Path]; dup {
			t.Errorf("duplicate change for %q: %+v", ch.Path, changes)
		}
		raw[ch.Path] = ch
	}
	for _, p := range []string{"keep.txt", "new-empty", "new-empty/nested/child.txt"} {
		if _, ok := raw[p]; ok {
			t.Errorf("unexpected change for %q", p)
		}
	}
	if ch := raw["mode.sh"]; ch.Change != "modified" || ch.Kind != kindFile || ch.Mode.Perm() != 0o755 {
		t.Errorf("mode.sh change = %+v", ch)
	}
	if ch := raw["link"]; ch.Change != "modified" || ch.Kind != kindSymlink || ch.Target != "mode.sh" {
		t.Errorf("link change = %+v", ch)
	}
	if ch := raw["new-link"]; ch.Change != "added" || ch.Kind != kindSymlink || ch.Target != "keep.txt" {
		t.Errorf("new-link change = %+v", ch)
	}
	if ch := raw["new-empty/nested"]; ch.Change != "added" || ch.Kind != kindDirectory || ch.Mode.Perm() != 0o750 {
		t.Errorf("new-empty/nested change = %+v", ch)
	}
	if ch := raw["old-empty"]; ch.Change != "deleted" || ch.Kind != kindDirectory {
		t.Errorf("old-empty change = %+v", ch)
	}
	if ch := raw["gone"]; ch.Change != "deleted" || ch.Kind != kindDirectory {
		t.Errorf("gone change = %+v", ch)
	}
	if ch := raw["gone/inside.txt"]; ch.Change != "deleted" || ch.Kind != kindFile {
		t.Errorf("gone/inside.txt change = %+v", ch)
	}
	if ch := raw["to-file"]; ch.Change != "modified" || ch.Kind != kindFile || ch.PrevKind != kindDirectory {
		t.Errorf("to-file change = %+v", ch)
	}
	if ch := raw["to-dir"]; ch.Change != "modified" || ch.Kind != kindDirectory || ch.PrevKind != kindFile {
		t.Errorf("to-dir change = %+v", ch)
	}
	if ch := raw["to-dir/child.txt"]; ch.Change != "added" || ch.Kind != kindFile {
		t.Errorf("to-dir/child.txt change = %+v", ch)
	}

	diffs := materializeDiffs(changes)
	byPath := map[string]protocol.FileDiff{}
	for _, d := range diffs {
		byPath[d.Path] = d
	}
	wantBin := base64.StdEncoding.EncodeToString([]byte{0, 0xff, 2, 3})
	if d := byPath["bin.dat"]; d.ContentBase64 != wantBin || d.Content != "" || d.ContentOmitted || d.Kind != "file" || d.Mode != "0644" {
		t.Errorf("bin.dat diff = %+v", d)
	}
	if d := byPath["link"]; d.Kind != "symlink" || d.Target != "mode.sh" || d.Content != "" || d.Mode != "" {
		t.Errorf("link diff = %+v", d)
	}
	if d := byPath["new-empty/nested"]; d.Kind != "directory" || d.Mode != "0750" || d.Content != "" {
		t.Errorf("new-empty/nested diff = %+v", d)
	}
	if d := byPath["to-file"]; d.Kind != "file" || d.Content != "now" {
		t.Errorf("to-file diff = %+v", d)
	}
	if d := byPath["to-dir"]; d.Kind != "directory" || d.Mode == "" {
		t.Errorf("to-dir diff = %+v", d)
	}
}

func TestCommitChangesExtended(t *testing.T) {
	ws := t.TempDir()
	work := t.TempDir()

	// Base workspace.
	writeTestFile(t, ws, "keep.txt", "one", 0o644)
	writeTestFile(t, ws, "modified.txt", "before", 0o644)
	writeTestFile(t, ws, "mode.sh", "echo hi", 0o600)
	writeTestFile(t, ws, "bin.dat", string([]byte{0, 0xff, 1}), 0o644)
	makeTestSymlink(t, ws, "link", "keep.txt")
	makeTestSymlink(t, ws, "old-link", "keep.txt")
	writeTestFile(t, ws, "file-to-link", "x", 0o644)
	makeTestSymlink(t, ws, "link-to-file", "keep.txt")
	makeTestDir(t, ws, "old-empty", 0o755)
	writeTestFile(t, ws, "gone/inside.txt", "bye", 0o644)
	makeTestDir(t, ws, "to-file", 0o755)
	writeTestFile(t, ws, "to-dir", "old", 0o644)
	makeTestSymlink(t, ws, "link-to-dir", "keep.txt")
	writeTestFile(t, ws, "dir-to-link/inside.txt", "old", 0o644)
	makeTestDir(t, ws, "dir-mode", 0o755)
	writeTestFile(t, ws, "dir-mode/child.txt", "c", 0o644)

	// Desired workspace after commit.
	writeTestFile(t, work, "keep.txt", "one", 0o644)
	writeTestFile(t, work, "modified.txt", "after", 0o644)
	writeTestFile(t, work, "mode.sh", "echo hi", 0o755)
	writeTestFile(t, work, "bin.dat", string([]byte{0, 0xff, 2, 3}), 0o644)
	makeTestSymlink(t, work, "link", "mode.sh")
	makeTestSymlink(t, work, "new-link", "keep.txt")
	makeTestSymlink(t, work, "file-to-link", "keep.txt")
	writeTestFile(t, work, "link-to-file", "now", 0o644)
	makeTestDir(t, work, "new-empty/nested", 0o750)
	makeTestSymlink(t, work, "new-abs-link", "keep.txt")
	writeTestFile(t, work, "to-file", "now", 0o644)
	makeTestDir(t, work, "to-dir/empty", 0o700)
	writeTestFile(t, work, "to-dir/child.txt", "child", 0o640)
	makeTestDir(t, work, "link-to-dir", 0o755)
	makeTestSymlink(t, work, "dir-to-link", "keep.txt")
	makeTestDir(t, work, "dir-mode", 0o750)
	writeTestFile(t, work, "dir-mode/child.txt", "c", 0o644)
	writeTestFile(t, work, "nested/new/file.txt", "new", 0o600)

	changes, err := diffTrees(ws, work, nil)
	if err != nil {
		t.Fatalf("diffTrees: %v", err)
	}
	if err := commitChanges(ws, changes); err != nil {
		t.Fatalf("commitChanges: %v", err)
	}
	after, err := diffTrees(ws, work, nil)
	if err != nil {
		t.Fatalf("diff after commit: %v", err)
	}
	if len(after) != 0 {
		t.Fatalf("workspace differs from work after commit: %+v", after)
	}

	if data, err := os.ReadFile(filepath.Join(ws, "mode.sh")); err != nil || string(data) != "echo hi" {
		t.Fatalf("mode.sh content = %q, %v", data, err)
	}
	if info, err := os.Lstat(filepath.Join(ws, "mode.sh")); err != nil || info.Mode().Perm() != 0o755 {
		t.Errorf("mode.sh mode = %v, %v", info.Mode(), err)
	}
	if data, err := os.ReadFile(filepath.Join(ws, "bin.dat")); err != nil || string(data) != string([]byte{0, 0xff, 2, 3}) {
		t.Errorf("bin.dat content = %v, %v", data, err)
	}
	if target, err := os.Readlink(filepath.Join(ws, "link")); err != nil || target != "mode.sh" {
		t.Errorf("link target = %q, %v", target, err)
	}
	if info, err := os.Lstat(filepath.Join(ws, "bin.dat")); err != nil || info.Mode().Perm() != 0o644 {
		t.Errorf("bin.dat mode = %v, %v", info.Mode(), err)
	}
	if info, err := os.Lstat(filepath.Join(ws, "dir-mode")); err != nil || info.Mode().Perm() != 0o750 {
		t.Errorf("dir-mode mode = %v, %v", info.Mode(), err)
	}

	// Unsafe symlink targets must be refused.
	for _, tc := range []struct{ rel, target string }{
		{"bad-abs", "/etc/passwd"},
		{"bad-rel", "../outside"},
		{"sub/bad-rel", "../../outside"},
	} {
		err := commitChanges(ws, []rawChange{{Path: tc.rel, Change: "added", Kind: kindSymlink, Target: tc.target}})
		if err == nil {
			t.Errorf("commit accepted unsafe symlink %q -> %q", tc.rel, tc.target)
		}
	}

	// Paths through a host symlink must be refused.
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(ws, "linked-dir")); err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(work, "modified.txt")
	if err := commitChanges(ws, []rawChange{{Path: "linked-dir/escape.txt", Change: "added", Kind: kindFile, Src: src}}); err == nil {
		t.Error("commit wrote through a symlinked parent directory")
	}
	if err := commitChanges(ws, []rawChange{{Path: "linked-dir/keep.txt", Change: "deleted", Kind: kindFile}}); err == nil {
		t.Error("commit deleted through a symlinked parent directory")
	}
}
