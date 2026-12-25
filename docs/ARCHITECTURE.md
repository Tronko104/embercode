# EmberCode: architecture and flows

## Why it exists

OpenCode free models are served through the `opencode.ai/inference` gateway. The free limit is tied to an egress IP block (a `/32` IPv4 or a `/64` IPv6) and to the Cloudflare worker. The gateway accepts anonymous requests (no API key) and refuses them with HTTP 429 and `FreeUsageLimitError`.

EmberCode keeps three points that make similar projects work or fail:

1. **the real IP must never leave**;
2. **when the limit is hit, it re-registers at transport level**, rotating the egress and repeating the request, instead of asking the user to type "continue";
3. **the codebase stays small and ours**, so it can be fixed when the gateway changes.

## Components

```
bin/embercode              launcher (bash): hands everything to lib/launcher.mjs
lib/launcher.mjs           decides the command; checks the root helper, asks sudo, starts the helper
lib/launcher-env.mjs       helper checks, trusted node, wgcf download and dependency checks
lib/launcher-doctor.mjs    `embercode doctor` output
lib/root-helper.mjs        (root, via sudo) validates, starts the tunnel, launches the CLI
lib/guard-sec.mjs          security checks: trusted binaries, trusted temp dirs, private folder, static inner script, staged wgcf copy
lib/root-net.mjs           (root) namespace, tunnel install, egress verification and rotation
lib/root-control.mjs       (root) environment for the guarded CLI and control socket for rotations, OAuth and pairing forwarding
lib/oauth-forward.mjs      (root) host-side listener for an OAuth callback port, piped into the namespace
lib/oauth-relay.mjs        (root, run as the user inside the namespace) stdio <-> 127.0.0.1 relay per connection
lib/egress-check.mjs       IPv4 + IPv6 egress check run inside the namespace
lib/warp.mjs               wgcf (WARP registration), profile, IP measurement and leak comparison
lib/vpngate.mjs            VPN Gate public server list, OpenVPN config cleaning, server picker
lib/wgcf.mjs               pinned wgcf version and SHA-256 checksums
lib/guard-ctx.mjs          CLI side: talks to the root helper for /hop and automatic rotations
lib/cli.mjs                commands: fork TUI launcher, run, models, hop, --guard-self-test
lib/agent.mjs              agent loop, tool calls, rotation/fallback
lib/provider.mjs           OpenAI-compatible client: SSE streaming, tool calls, errors
lib/tools.mjs              read_file, write_file, edit_file, list_dir, grep
lib/tool-defs.mjs          tool schema definitions
lib/tool-run.mjs           bash tool, tool dispatch and descriptions
lib/paths.mjs              confined path resolver for the file tools
fork/patches/0001-embercode-fork.patch  EmberCode patch on official OpenCode v2.6.4 TUI
fork/patches/0014-embercode-notify.patch  native EmberCode notifications (events, channels, /notify)
docs/EMBERCODE-IDENTITY.md         system prompt identity block (also AGENTS.md)
scripts/build-fork.sh      builds the fork binary from official OpenCode v2.6.4 + patch
lib/addons.mjs             preinstalled oh-my-opencode-slim config, Superpowers skill sync, notify.json
lib/identity-prompt.mjs    EmberCode identity block loaded from docs/EMBERCODE-IDENTITY.md
lib/gateway-proxy.mjs      local OpenAI-compatible proxy for the fork: headers, env, identity, retries, rotation
lib/tui.mjs                legacy Node TUI clone (kept for the old tests, not started anymore)
lib/themes.mjs             OpenCode theme palettes and truecolor helpers
lib/title.mjs              /title: build the title request and clean the model answer
lib/updater.mjs            legacy Node TUI updater (EmberCode only, never OpenCode)
lib/guard-update.mjs       host-network EmberCode update engine for the root guard helper
lib/update-host.mjs        user-side control-socket client used by the fork /update and checks
scripts/install.sh         installation into ~/.local
scripts/install-root-helper.sh  (sudo) root-owned copy of the helper in /usr/local/libexec/embercode
bin/wgcf                   downloaded on first run (not in the archive)
```

## Startup flow

1. `embercode` → `bin/embercode` → `lib/launcher.mjs`.
2. Local commands (`--version`, `help`, `doctor`) do not open a tunnel and do not talk to OpenCode.
3. For TUI, `run`, `models`, `hop`:
   - check `ip`, `wg`, `sudo`; check that `/usr/local/libexec/embercode` exists, is root-owned, not writable by others, and contains every helper file;
   - download `wgcf` 2.3.1 if missing and verify its pinned SHA-256 (the existing binary is verified too);
   - ensure `~/.embercode` is mode 0700, ask sudo once, then launch `sudo -n env ... node /usr/local/libexec/embercode/root-helper.mjs ...` with a random control token. The user PATH is not passed.
4. `root-helper.mjs`, as root:
   - resolves `ip`, `wg`, `mount`, `setpriv`, `unshare`, `bash` and `node` only in fixed system folders (root-owned, not writable by others);
   - picks a trusted temp base (`/run`, `/var/tmp` or `/tmp`, never `TMPDIR`) and creates root-owned folders there (`0700` work folder, `0711` socket folder);
   - copies `wgcf` into a root-only folder, verifies the copy and runs that copy;
   - `root-net.mjs` measures the real public IPv4/IPv6 (baseline), creates the namespace, registers a new WARP identity, creates the WireGuard interface on the host network and moves it into the namespace;
   - verifies egress with the root-owned `egress-check.mjs` and a root-owned node inside the namespace as the normal user; a leak fails the attempt (up to 3 tries);
   - if WARP does not come up at all and `openvpn` is installed, tries a VPN Gate server before giving up (see below);
   - `root-control.mjs` starts the control socket in the root-owned `0711` folder; the socket is owned by the user (`0600`) and every request carries the per-run token;
   - launches the CLI with a static `bash -c` script: mount binary, resolv path, ids and binaries are positional arguments, never interpolated. The script writes `resolv.conf` (`0600`) in the root-owned work folder (not in `~/.embercode`), bind-mounts it and drops to the user with `setpriv`;
   - waits for the CLI, then deletes namespace, temp folders and socket.
5. On exit the kernel destroys namespace, interface and tunnel. No system VPN to turn off.

### Why not a simple `unshare --net`

A fresh network namespace has only `lo`. A WireGuard tunnel created inside it would open its UDP socket with no network to send it through. So the interface is created on the host network and moved into the namespace afterwards (the same method used for VPNs inside containers). It needs root, so `sudo` is asked once per session.

## TUI and system prompt

The TUI is the official OpenCode v2.6.4 TUI (`packages/tui` and the CLI/server
packages in `anomalyco/opencode`, tag v2.6.4; TypeScript/Solid on OpenTUI),
compiled from source to one binary. `fork/patches/0001-embercode-fork.patch`
is the only delta on upstream:

- `/title` (`session.title`): regenerates the session title from the current
  conversation with the official title generator. On an empty session it
  shows `session is empty: send a message first` and calls no model.
- `/update`: the CLI updater checks
  `https://raw.githubusercontent.com/Tronko104/embercode/main/VERSION`
  once at startup and only when the remote version is newer shows
  `/update per installare EmberCode vX` in the home screen when the release
  binary, its `.sha256` and the tag archive are all downloadable (the check uses
  `Effect.orElseSucceed`, which exists in Effect 4.1.0; the old `catchAll`
  call made `/update` fail with `k3.catchAll is not a function`). The banner
  gets its own width up to 56 columns (`0013-update-banner-width.patch`) instead
  of the compact 22-column logo width, so it stays on one line. The guard runs
  the CLI inside a WARP namespace whose DNS can fail on github.com. The fork
  updater (`0020-embercode-update-host.patch`) therefore asks the root guard
  helper, which runs on the host network, for the version check, release
  readiness and the update itself through `lib/update-host.mjs` over the
  control socket. The helper uses `lib/guard-update.mjs` to download the tag
  archive with retries and a codeload fallback, validate and extract it in a
  root-owned temp folder, run `scripts/install.sh` as the normal user, verify
  the installed`VERSION`, and atomically update its root-owned modules from the
  same verified archive (no sudo prompt). If the helper or client is not
  available, the updater falls back to a direct download with retries and a
  codeload fallback; any helper module change still needed there uses only
  non-interactive `sudo -n` and prints the manual command when sudo is not
  cached. Failure messages state the cause and suggestion and never leave a
  partial installation. Before calling the updater the TUI calls
  `renderer.suspend()` (leaves the alternate screen, restores cooked mode and
  cursor). The updater child runs with `detached: false` and inherits the guard
  environment (`extendEnv: true`), so it keeps the controlling terminal and the
  control socket credentials. When the update succeeds the TUI stays suspended
  and calls `exit()`: it closes once with exit code 0 and the epilogue prints
  the `embercode` wordmark plus the restart notice; there is no reopening and
  no Restart dialog. If any step fails, the TUI calls `renderer.resume()`,
  stays open and the dialog shows the error. It never installs OpenCode.
- Guard status in the home footer and in the prompt footer: `● WARP <ip>` (or `● VPN Gate <ip>`) when `EMBERCODE_IN_GUARD=1`, or `○ guard off` without the guard. `packages/tui/src/util/embercode-guard.ts` polls the JSON status file (`EMBERCODE_STATUS_FILE`, under `~/.embercode/logs/gateway-status.json`) every 250 ms, so `● rotating WARP...`, `● rotating VPN Gate...`, `● restoring WARP tunnel...`, a same-IP restart notice and the new exit IP appear live while a turn runs.
- Branding: EmberCode window title, update dialog texts and the home
  wordmark. `packages/tui/src/logo.ts` holds the 0.5.23 block wordmark
  `embercode`: left `ember` (grey, 46 columns) and right `code` (white,
  35 columns), same square block style and shadow glyphs, 82 columns in total
  with the gap. `component/logo.tsx` computes the width, uses the stacked
  fallback below 86 columns (46 + 1 gap + 35 + 4 padding) with at least 22
  rows and plain bold `embercode` below 22 columns. The epilogue wordmark in
  `util/presentation.ts` uses the same `logo` object, so it also shows the
  wordmark after exit; startup/continue strings use
  `embercode` (`Run embercode to use vX`, `Continue embercode -s <id>`,
  `embercode mini -s <id>`, `embercode models`), while internal identifiers,
  file names (`opencode.json`), provider IDs, event names and URLs stay as
  upstream.

`lib/cli.mjs` starts the fork only after the guard is up. Inside the
namespace it starts `lib/gateway-proxy.mjs` on `127.0.0.1` with the model list
from the EmberCode cache/bundled free models, then runs
`fork/bin/embercode <dir> --standalone` with `OPENCODE_CONFIG_CONTENT`
describing one `embercode` provider (`@opencode/ai/providers/openai-compatible`)
whose `settings.baseURL` is the local proxy and isolated XDG data folders
under `~/.embercode/tui`. The proxy rewrites the system message to keep the
EmberCode `<env>` block and optional Auto JB, forwards `/v1/chat/completions`
through `streamChatCompletion` (or the fallback provider) with the official
gateway headers, per-request identity, immediate WARP -> VPN Gate rotation on
429 and bounded tunnel recovery over the existing guard control socket, and
streams OpenAI SSE back to the fork. Each launch rotates the persisted request
identity. On 429 with an active guard the proxy rotates identity and IP right
away (`mode: "warp"` for the first hops, `mode: "gate"` after `gateAfter`),
updates the footer status file, and stops after `maxRotationsPerTurn` (default
4) or `limitBudgetMs` with a clear message. On ENETUNREACH and other tunnel
errors it calls the guard check/recreate path at most `maxNetworkRecoveries`
times (default 2), then stops with a clear message. Headers are sent
immediately with an initial `: embercode connected` comment and periodic
`: keepalive` comments (every 10 s) while a rotation or restore is pending;
every upstream text/reasoning delta is written and flushed as soon as it
arrives. Terminal gateway errors are sent as a non-retryable SSE error event
(`type: "invalid_request_error"`, `code: "embercode_gateway_failed"`) so the
fork shows the message instead of its own retry loop; a 429 or error after
content has started ends the stream the same way without duplicating the
partial answer. `/v1/models` returns the EmberCode free list. Relaunches
compare the new egress IP with `~/.embercode/last-egress.json`: if WARP reused
the same address, the CLI tries a rotation first and otherwise writes a clear
same-IP notice to the footer.

The launcher and guard use Ctrl+C carefully: the launcher ignores SIGINT while
waiting for the helper, the helper aborts startup on SIGINT only before the CLI
starts (exit 130) and ignores it afterwards, and the CLI ignores SIGINT and
forwards only SIGTERM to the TUI. The TUI in the same foreground process group
receives exactly one SIGINT, and exit code 130 after a normal TUI quit is not
reported as a guard failure. Real guard startup failures print a clear message
before the TUI starts and exit with code 10.

The system prompt is the official OpenCode v2 prompt: the base text from
`packages/core/src/session/runner/prompt/system.txt` with the tool guidance
from `system-prompt.ts`, followed by the official environment block from
`packages/core/src/instructions/builtins.ts` (`Today's date`, `<env>` with
working directory, workspace root, git repo flag, platform, `/tmp/opencode`
note, and the worktree/session-move note). `buildSystemPrompt` adds no own
identity or language rule; optional auto JB text sits between the base prompt
and the env block. `withOpencodeEnvelope` in `lib/opencode-envelope.mjs` adds
the same block to any request whose system prompt lacks it, and never adds it
twice. The guard, provider and tool layers are unchanged.

Pairing (`embercode pair [--remote] [--yes] [--url <url>]`) is handled by
`lib/cli.mjs` inside the guard: it forwards the exact arguments to the fork
binary, which starts its background service in the namespace and prints the
normal upstream pairing links/QR. For a local `pair` the wrapper asks the root
helper over the control socket (`pair-forward`, same relay as OAuth but without
the 15-minute timer) to listen on the host loopback and forward to the service
port in the namespace. After the fork prints the links, the wrapper stays alive
while the service process runs, so the guard tunnel (and the `--remote`
OpenTunnel connection) keeps using the tunnel exit; Ctrl+C or service exit
stops the service and closes the forward. On cleanup the root helper kills any
remaining process inside the namespace (`ip netns pids`) before deleting it.

## Turn flow

1. The agent sends `POST /inference/openai/v1/chat/completions` (SSE) with `User-Agent: opencode/<version>`, `x-opencode-client: opencode`, session/project ids and **no** Authorization.
2. The stream is parsed as SSE: `delta.reasoning_content`, `delta.content`, `delta.tool_calls`.
3. Tools run locally (only `bash` asks for permission); results go back as `role: tool`.
4. On 429 / `FreeUsageLimitError`: the gateway proxy rotates identity and asks the helper for a new exit IP on the control socket; in the direct auto-recovery path the helper classifies every exit as limit, transient network error or success (`lib/quota-search.mjs`), retries transient failures with backoff, reloads the VPN Gate list with retries across many servers, and probes the exit stream until real content before returning it. "All IPs exhausted" is reported only when every probed exit answered the limit with no network failures; the helper registers a new WARP identity, waits for link+route, probes egress and answers; the CLI verifies the new egress IP differs from the home IP and from the old IP. Steps retry up to `maxRotationsPerTurn` (default 4) or the time budget, then the turn stops with a clear error. After `gateAfter` hops (default 2) the rotation asks for the VPN Gate exit instead: the helper opens up to 4 OpenVPN tunnels to different public VPN Gate servers at the same time, keeps the first that completes the handshake, moves its tun device into the namespace, applies the pushed `ifconfig` and waits for connectivity before answering. If no server opens in time the helper puts WARP back. Same-IP WARP answers switch to VPN Gate early; persistent 429s never loop silently.
5. On ENETUNREACH or another tunnel failure: the proxy asks the helper's `check` command to verify interface, route and a short connectivity probe; if missing, the helper recreates the tunnel. The proxy retries at most `maxNetworkRecoveries` times (default 2), then ends with a readable error. If rotation cannot recover and a fallback provider is configured, the request goes there.
6. When the model answers with no tool calls, the turn ends.

## Arch Linux notes

- Files written by agent tools stay owned by the user: the CLI runs as a normal user inside a network namespace owned by root.
- The agent's `bash` commands inherit the namespace and go through WARP, or through VPN Gate while the fallback exit is active.
- `ip netns exec` needs `iproute2`; `setpriv` comes with `util-linux`; `wg` with `wireguard-tools`; `openvpn` only for the VPN Gate fallback.

## Tests

- `npm test` (Node test runner, `test/*.test.mjs`): addon setup (Slim config/presets merge without overwriting, Superpowers skill sync with collision skip, notify.json defaults), identity prompt, native notification patch checks, gateway proxy (env/Auto JB, 429 WARP->VPN Gate rotation and hard cap, ENETUNREACH bounded recovery, incremental SSE flush, keepalive during rotation, mid-stream 429 error, tool calls, fork config), fresh per-launch identity, fork patch checks (including live guard footer status), Ctrl+C signal semantics, guard helper exit codes, legacy TUI render tests, /title and /update tests (`test/tui-title-update.test.mjs`, `test/updater.test.mjs` with a local tarball server and injected commands), official OpenCode system prompt and env block, file tool confinement (including dangling symlinks and symlink chains), guard helpers (trusted PATH, static script, untrusted folder, trusted temp base, staged wgcf copy, root-owned socket folder), bash permissions, rotation on 429 but not 403, provider and fallback streaming, WARP profile parsing, IPv4/IPv6 leak detection, wgcf checksums, VPN Gate list parsing and OpenVPN config cleaning.
- CI `.github/workflows/ci.yml` runs syntax checks and the tests on Node 20 and 22 on every push and pull request.
- `embercode doctor --net`: real tunnel test (only on a machine with `ip`, `wg`, `sudo`). CI does not cover a full namespace + WireGuard run.

## Security model

- **Privilege boundary**: code executed with `sudo` is installed root-owned in `/usr/local/libexec/embercode`. The launcher refuses to run if the folder or any file is missing, not root-owned or writable by others. Root-side binaries are resolved only in fixed system folders (root-owned, not writable by others); the user PATH is never used. The namespace script is static and receives paths as arguments. `EMBERCODE_HOME` must be the user's existing `0700` folder; the helper never chowns it or writes into it. Root-owned temp folders (work folder, staged `wgcf`, control socket folder, `resolv.conf`) come from a fixed trusted base, never `TMPDIR`. The control socket lives in a root-owned `0711` folder, so the user cannot remove or replace it; the socket itself is owned by the user (`0600`).
- **Firewall boundary**: the agent runs as the normal user inside a namespace with only `lo` and the active tunnel (WARP WireGuard or VPN Gate OpenVPN). OpenVPN runs on the host network like WireGuard and its tun device is moved into the namespace; it is stopped and removed with the namespace.
- **Leak check**: public IPv4/IPv6 are measured on the host before the tunnel and compared with the addresses inside the namespace. This is a startup check; kernel isolation prevents leaks if the tunnel drops.
- **Agent tools**: file tools are confined to the working folder by resolving each path component with `lstat` (dangling symlinks and symlink chains are rejected). This is path-based confinement, not a full filesystem sandbox (hard links and concurrent swaps are outside its scope). `bash` asks for permission in the TUI and is denied in `run` unless `autoApprove` is enabled; `bash` is not sandboxed beyond the network namespace.
