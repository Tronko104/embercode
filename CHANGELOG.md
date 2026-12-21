# Changelog

## 0.2.0 - 2026-12-21

Security and reliability hardening. No user-facing feature changed.

- The root helper now runs only from a root-owned, read-only copy in
  `/usr/local/libexec/embercode` (installed with
  `sudo ./scripts/install-root-helper.sh`). The launcher refuses to start the
  guard if the helper folder is missing, not owned by root, or writable by
  other users.
- `wgcf` is pinned to version 2.3.1. Downloads are verified against the
  pinned SHA-256 for amd64 and arm64. The root helper verifies the binary again
  before it runs as root.
- Egress verification now compares the real public IPv4 and IPv6 addresses
  measured on the host before the tunnel starts (not the local routing
  interface address). A leak fails the attempt.
- `embercode run` no longer approves shell commands automatically: bash is
  denied unless `autoApprove` is enabled in the config.
- File tools are confined to the working folder: `..`, absolute paths outside
  the folder and symlinks that point outside are rejected.
- The control socket is created in the user's private data folder (`0700`),
  owned by the user (`0600`), and every request must carry a random per-run
  token.
- The fallback provider now streams SSE incrementally instead of buffering the
  whole response.
- A generic HTTP 403 no longer triggers WARP rotation; only rate limits do.
- Added unit tests (Node test runner) and a GitHub Actions CI workflow.
- Version bumped to 0.2.0.

## 0.1.0

- First public version: terminal coding agent, isolated network namespace with
  WARP, rotation on free limits, fallback provider, TUI and CLI.
