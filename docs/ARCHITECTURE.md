# EmberCode: architecture and flows

## Why it exists

OpenCode free models are served through the `opencode.ai/inference` gateway. The free limit is not per account: it is tied to an egress IP block (a `/32` IPv4 or a `/64` IPv6) and to the Cloudflare worker. The gateway accepts anonymous requests (no API key) and refuses them with HTTP 429 and `FreeUsageLimitError`.

EmberCode takes the three points that make other projects (OpenHop, LarpCode, opencode-bypass, opencode-hop) work or fail:

1. **the real IP must never leave**;
2. **when the limit is hit, it re-registers at transport level**, rotating the egress and repeating the request, instead of hoping the TUI accepts a typed "continue";
3. **the codebase stays small and ours**, so it can be fixed when the gateway changes.

## Components

```
bin/embercode              launcher (bash): hands everything to lib/launcher.mjs
lib/launcher.mjs           decides the command; checks the root helper, asks sudo, starts the helper
lib/launcher-env.mjs       helper checks, trusted node, wgcf download and dependency checks
lib/launcher-doctor.mjs    `embercode doctor` output
lib/root-helper.mjs        (root, via sudo, from /usr/local/libexec/embercode) validates, starts tunnel, launches the CLI
lib/guard-sec.mjs          security checks for the root helper: trusted binaries, private folder, static inner script, staged wgcf copy
lib/root-net.mjs           (root) namespace, tunnel install, egress verification and rotation
lib/root-control.mjs       (root) environment for the guarded CLI and control socket for rotations
lib/egress-check.mjs       IPv4 + IPv6 egress check run inside the namespace
lib/warp.mjs               wgcf (WARP registration), profile, IP measurement and leak comparison
lib/wgcf.mjs               pinned wgcf version and SHA-256 checksums
lib/guard-ctx.mjs          CLI side: talks to the root helper for /hop and automatic rotations
lib/cli.mjs                commands: TUI, run, models, hop, --guard-self-test
lib/agent.mjs              agent loop, tool calls, rotation/fallback
lib/provider.mjs           OpenAI-compatible client: SSE streaming, tool calls, errors
lib/tools.mjs              read_file, write_file, edit_file, list_dir, grep, bash
lib/tool-defs.mjs          tool schema definitions
lib/tool-run.mjs           bash tool, tool dispatch and descriptions
lib/paths.mjs              confined path resolver for the file tools
lib/tui.mjs                terminal interface
scripts/install.sh         installation into ~/.local
scripts/install-root-helper.sh  (sudo) root-owned copy of the helper in /usr/local/libexec/embercode
bin/wgcf                   downloaded on first run (not in the archive)
```

## Startup flow

1. `embercode` → `bin/embercode` → `lib/launcher.mjs`.
2. Local commands (`--version`, `help`, `doctor`) do not open a tunnel and do not talk to OpenCode.
3. For TUI, `run`, `models`, `hop`:
   - check system commands (`ip`, `wg`, `sudo`), check that `/usr/local/libexec/embercode` exists, is root-owned, not writable by others, and contains every helper file;
   - download `wgcf` 2.3.1 if missing and verify its pinned SHA-256 (the existing binary is verified too);
   - ensure `~/.embercode` is mode 0700, then `sudo -v` asks for the password (once) and launches `sudo -n env ... node /usr/local/libexec/embercode/root-helper.mjs ...` with a random control token. The user PATH is not passed.
4. `root-helper.mjs`, as root:
   - resolves `ip`, `wg`, `mount`, `setpriv`, `unshare`, `bash` and `node` only in fixed system folders, requiring root-owned files not writable by others;
   - validates `~/.embercode` (must already exist, be a real directory owned by the user, mode 0700); it never creates or chowns it;
   - copies `wgcf` into a root-only private temp folder and verifies the copy before running it;
   - `root-net.mjs` measures the real public IPv4 and IPv6 of the host network (baseline), creates the network namespace, registers a new WARP identity, creates the WireGuard interface on the host network and moves it into the namespace;
   - verifies egress by running the root-owned `/usr/local/libexec/embercode/egress-check.mjs` with a root-owned node inside the namespace as a normal user: if IPv4 or IPv6 matches the baseline home IP the attempt fails and is retried (up to 3);
   - `root-control.mjs` starts a control socket in the validated folder (the socket itself is owned by the user, 0600); every request must carry the per-run token;
   - launches the CLI inside the namespace with a static `bash -c` script: mount paths, user ids and binaries are passed as positional arguments, never interpolated; the script bind-mounts a private `resolv.conf` and drops to the user with `setpriv`;
   - waits for the CLI to end, then deletes the namespace, the temp folders and the socket.
5. On exit the kernel destroys namespace, interface and tunnel. There is nothing to turn off and there is no system VPN.

### Why not a simple `unshare --net`

A fresh network namespace starts empty: only `lo`. A WireGuard tunnel created inside it would open its own UDP socket with no physical network to send it through (loop on itself). That is why the interface is created on the host network and moved afterwards: it is the same method used to put a VPN inside a container's namespace. It needs root, so `embercode` asks for `sudo` once per session.

## Turn flow

1. The agent receives the message and sends `POST /inference/openai/v1/chat/completions` (SSE stream) with headers `User-Agent: opencode/<version>`, `x-opencode-client: opencode`, session/project ids, and **no** Authorization.
2. The stream is read as SSE: `delta.reasoning_content` → reasoning, `delta.content` → text, `delta.tool_calls` → assembled calls.
3. Tools run locally (only `bash` asks for permission) and results go back as `role: tool` messages.
4. On 429 / `FreeUsageLimitError`:
   - the CLI asks the root helper for a rotation on the control socket;
   - the helper registers a new WARP identity, rebuilds the interface (created in the init ns, moved into the namespace) and answers;
   - the CLI verifies the egress IP itself: it must be new and different from the home IP;
   - the request is repeated from the start of the step, up to `maxRotationsPerTurn` per turn (default 5).
5. If rotation cannot recover and a fallback provider is configured, the request goes to the fallback OpenAI-compatible provider.
6. When the model answers with no tool calls, the turn ends.

## What the studied projects get right and wrong

| Project | Good side | Fragile side |
| --- | --- | --- |
| OpenHop | local proxy only for OpenCode + WARP rotation + fail-closed, hidden test chat | parses the log with regex, asks the user to type "continue" |
| OpenCode Unlimited / opencode-bypass | `/64` WARP rotation, Tor, auto-continue | Windows-first, simulated taskbar |
| opencode-hop | pool of free accounts/keys rotated per request | multi-account to maintain |
| LarpCode / ollieEcode | separate Auto JB prompt, fallback provider, local reset | frozen fork, Windows-only app, identity reset without IP change is not enough |
| opencode-free-bridge | wire identity derived from the OpenCode commit | does not rotate the IP |

EmberCode takes: **its own network guard at namespace level**, **rotation at request level**, **fallback**, **Auto JB as a separate option**. It leaves out: scraping the OpenCode log, fake taskbar, dependency on an abandoned fork.

## Arch Linux notes

- Files written by the agent tools stay owned by the real user: the CLI runs as a normal user inside a network namespace owned by root.
- The agent's `bash` commands inherit the network namespace: they go through WARP like the agent.
- `ip netns exec` needs `iproute2`; `setpriv` comes with `util-linux`.
- If `wireguard-tools` ever has problems, the Arch kernel already has WireGuard support built in: `embercode doctor` checks `ip` and `wg`.

## Tests

- `npm test` runs the Node test runner on `test/*.test.mjs`: file tool confinement (including dangling symlinks), root helper security checks (trusted PATH, static script, untrusted folder, staged wgcf copy), bash permission rules, rotation on 429 but not on 403, provider and fallback streaming, WARP profile parsing, IPv4/IPv6 leak detection, wgcf checksum verification.
- CI workflow `.github/workflows/ci.yml` runs syntax checks and the tests on Node 20 and 22 for every push and pull request.
- `embercode doctor --net`: real tunnel check (only on a machine with `ip`/`wg`/`sudo`).

## Security model

- **Privilege boundary**: code executed with `sudo` is installed root-owned in `/usr/local/libexec/embercode`. The launcher refuses to run if the folder or its files are missing, not owned by root or writable by group/others. Root-side binaries are resolved only in fixed system folders and must be root-owned and not writable by others; the user PATH is never used. The namespace script is static and receives paths as arguments. `EMBERCODE_HOME` must be the user's existing 0700 folder; the helper never chowns it. `wgcf` is copied to a root-only temp folder, verified against its pinned SHA-256 and run from that copy. The egress check runs the root-owned `egress-check.mjs` with a root-owned node.
- **Firewall boundary**: the agent runs as the normal user inside a network namespace that contains only `lo` and the WARP interface. The home network interfaces do not exist in that namespace.
- **Leak check**: public IPv4 and IPv6 are measured on the host before the tunnel and compared with the addresses inside the namespace. This is a startup check; the kernel namespace isolation is what prevents leaks if the tunnel drops.
- **Agent tools**: file tools are confined to the working folder (paths resolved component by component with `lstat`, so dangling symlinks and symlink chains are rejected too). `bash` asks for permission in the TUI and is denied in `run` unless `autoApprove` is enabled. `bash` itself is not sandboxed beyond the network namespace.
