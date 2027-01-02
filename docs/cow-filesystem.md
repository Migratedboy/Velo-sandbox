# Copy-on-write filesystem

This document describes the copy-on-write workflow. See also [diff behavior](#) and [commit scope](security-model.md).

## Flow

```
Host workspace (read-only lowerdir)
        |
        +-- overlay mount inside sandbox mount namespace
        |       lowerdir = host workspace  (never written)
        |       upperdir = <state>/sessions/<id>/upper  (tmpfs by default)
        |       workdir  = <state>/sessions/<id>/work
        |
        +-- RUN code in merged workspace, cwd = project subdirectory
        |
        +-- diff: overlay-aware snapshot vs host workspace
        |       files (SHA-256 + mode), symlinks, directories, whiteouts, opaque dirs
        |       modified / added / deleted  -> FileDiff[]
        |
        +-- COMMIT: atomic file/symlink writes, directory create/remove, chmod
        |           deletes removed entries, then removes session
        +-- KILL:   kill workers, remove upper/merged/scratch -> writes gone
```

On macOS the lower/upper pair is replaced by one APFS clone directory (`sessions/<id>/work`). Diff compares the clone with the original tree with the same snapshot logic. Commit writes files and symlinks atomically, updates modes, and creates/removes directories.

## Supported entries

- Regular files (text or base64 binary, bounded).
- Symlinks.
- Permission modes (`0777` bits).
- Directories.

Overlayfs whiteouts and opaque directories are handled.

## Not supported

- Setuid, setgid, and sticky bits are stripped.
- Ownership, groups, ACLs, xattrs, timestamps, and submodules are not preserved.
- FIFOs, sockets, and device nodes are ignored (not diffed or committed).

## Commit safety

Commit refuses absolute symlink targets, targets that escape the workspace, symlinked parent paths, path traversal, and non-regular sources. Host changes during a sandbox are not locked; commit can fail partway on conflicts.

## Bounds

- Diff content: 256 KiB per file, 4 MiB total.
- Binary files use `contentBase64`.
- Larger content sets `contentOmitted: true`.