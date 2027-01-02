# Phase 6 — Security posture and defense-in-depth

This plan addresses the documented security limitation: nimpbox is not a VM boundary. A host kernel bug could allow escape. macOS Seatbelt is weaker (no hard RAM/CPU caps). Fallback modes such as `--allow-degraded-fs` have trade-offs. Traditional VMs offer stronger defense-in-depth at higher operational cost.

This document is a plan only. It does not change code.

## Goal

Raise the security posture so that untrusted code runs behind a stronger boundary than namespaces + Landlock + seccomp, while keeping the fast local path as the default.

## Starting point

- Linux backend uses user/mount/PID/net/IPC/UTS namespaces, overlayfs, Landlock, seccomp-BPF, rlimits, and optional cgroup v2.
- macOS backend uses `sandbox-exec` Seatbelt + APFS clone. RAM/CPU caps are not hard-enforced.
- Windows runs the Linux backend inside WSL2.
- `--allow-degraded-fs` provides a weaker mask-based fallback when Landlock is absent.
- Warm pool reuses idle workers; first run is always cold.

## Proposed work packages

### 6.1 Threat model document
- Write `docs/threat-model.md` listing assets, actors, trust boundaries, and out-of-scope attacks.
- Map each existing layer (namespace, Landlock, seccomp, cgroup, clean env) to threats it covers.
- State explicitly what is not protected: kernel bugs, side channels, host swap, and TOCTOU on symlinks.

### 6.2 MicroVM backend (Linux)
- Add an optional backend that runs each sandbox in a microVM (for example Firecracker or Cloud Hypervisor) instead of namespaces.
- Keep the same daemon protocol and SDK surface. Select backend by flag (`--backend=namespace|microvm`).
- Reuse the existing diff/commit logic by mounting the workspace into the VM.
- Gate on host support: KVM availability, `/dev/kvm` access, and a prebuilt guest image.

### 6.3 macOS hardening
- Evaluate replacing Seatbelt with a stronger mechanism: a virtualization-based backend using Apple Virtualization.framework (macOS 13+).
- Add hard CPU and memory caps when running under the VM backend.
- Keep Seatbelt as the default fast path; VM backend is opt-in.
- Document the trade-off: slower start, stronger isolation.

### 6.4 Degraded-mode improvements
- Make `--allow-degraded-fs` safer: extend the mask list, block more credential paths, and require an explicit acknowledgement flag.
- Add a `--fail-closed` default and print a clear warning when degraded mode is active.
- Consider removing degraded mode entirely in a future major release, failing closed instead.

### 6.5 Kernel and seccomp tuning
- Review the seccomp allowlist for each runtime (Node, Python, etc.) and tighten where possible.
- Add a per-runtime syscall profile option.
- Document the residual syscall surface.

### 6.6 Verification and testing
- Build an escape-test matrix: attempt namespace escape, Landlock bypass, seccomp bypass, and cgroup escape.
- Run the matrix in CI on a privileged Linux runner.
- Add a `sb doctor` security section that reports backend, Landlock availability, seccomp support, cgroup delegation, and degraded mode.

### 6.7 Documentation
- Update `docs/security-model.md` to describe the new backends and their trade-offs.
- Add a comparison table: namespace backend vs microVM backend vs macOS Seatbelt vs macOS VM.
- State clearly which backend is default and which is recommended for hostile code.

## Acceptance gates

- A documented threat model exists.
- At least one opt-in stronger backend (microVM on Linux or VM on macOS) is implemented and tested.
- `sb doctor` reports the active security backend and its limits.
- Escape-test matrix runs in CI and passes.
- Docs state the default backend and the recommendation for hostile code.

## Risks

- MicroVM backend adds operational cost: KVM, guest image, slower start.
- macOS VM backend requires recent macOS and entitlements.
- Tightening seccomp may break runtimes; needs per-runtime profiles.
- Removing degraded mode breaks environments without Landlock.

## Handoff

Start with 6.1 (threat model) and 6.7 (docs). Then 6.2 (Linux microVM) behind a flag. Keep the namespace backend as the default throughout.<|end|><|start|>write_file to=assistant<|channel|>analysis<|message|>{"file":"docs\\plan\\phase-6-security-defense-in-depth.md","message":"Created file successfully."}<|end|><|start|>advisor to=str_replace<|channel|>analysis <|constrain|>xml<|message|><rfl:parameter name="path">
docs/plan/README.md