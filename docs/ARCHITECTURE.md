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
lib/root-control.mjs       (root) environment for the guarded CLI and control socket for rotations
lib/egress-check.mjs       IPv4 + IPv6 egress check run inside the namespace
lib/warp.mjs               wgcf (WARP registration), profile, IP measurement and leak comparison
lib/vpngate.mjs            VPN Gate public server list, OpenVPN config cleaning, server picker
lib/wgcf.mjs               pinned wgcf version and SHA-256 checksums
lib/guard-ctx.mjs          CLI side: talks to the root helper for /hop and automatic rotations
lib/cli.mjs                commands: TUI, run, models, hop, --guard-self-test
lib/agent.mjs              agent loop, tool calls, rotation/fallback
lib/provider.mjs           OpenAI-compatible client: SSE streaming, tool calls, errors
lib/tools.mjs              read_file, write_file, edit_file, list_dir, grep
lib/tool-defs.mjs          tool schema definitions
lib/tool-run.mjs           bash tool, tool dispatch and descriptions
lib/paths.mjs              confined path resolver for the file tools
lib/tui.mjs                terminal interface: clone of the official OpenCode 2.6.4 TUI
lib/themes.mjs             OpenCode theme palettes and truecolor helpers
lib/title.mjs              /title: build the title request and clean the model answer
lib/updater.mjs            /update and the startup version check (EmberCode only, never OpenCode)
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

The TUI (`lib/tui.mjs`) is a faithful clone of the official OpenCode 2.6.4
TUI (`packages/tui` in `anomalyco/opencode`, formerly `sst/opencode`),
checked against the official binary at 120x32:

- Full black background (`#080808`) with a monochrome palette: white/grey
  text, blue `#8787ff` for the active agent and the composer border, orange
  `#f5a742` for the effort. No sidebar and no panels.
- Home screen: the official OpenCode block wordmark (`logo.ts`, 19+1+19
  columns, left half muted grey, right half white bold, `_ ^ ~ ,` painted as
  shadow cells with 25% tint), centred; composer below it: width
  `min(75, cols-4)` centred, interior `#1c1c1c`, left border `┃` blue,
  bottom-left `╹` and `▀` in the panel colour, placeholder
  `Ask anything… "Fix a TODO in the codebase"`, metadata line
  `Build · model · high`; under the box `~` on the left and
  `shift+tab agents  ctrl+p commands` right-aligned to the box edge; version
  at the bottom right on row `rows-2`.
- Tab bar at the top when more than one session exists: active tab on a
  slightly lighter background (`+ New session` on an empty active session),
  inactive tabs grey.
- Session view: transcript on the black background with padding 2 (max 110
  columns, centred on wide terminals), blue `┃` bar and white text on user
  messages, plain markdown answers, reasoning in grey with a faint left bar,
  compact tool rows (spinner running, `●` ok, `✗` error) with one result
  line, muted `·` notices, error `✗` lines; the same composer and shortcut
  row at the bottom. Permission prompts use the composer panel (`[y] once
  [a] always [n] no`).
- Guard lines (IP, exit) are one muted line in the bottom-left corner
  (`● WARP <ip>` or `○ guard off`); rotation and auto JB details are in
  `/status` and appear as transcript notices. The only EmberCode name in the
  UI is the terminal title (`EmberCode`) and the small version label
  (`embercode 0.4.2`).
- Command palette on `ctrl+p`: centred `Search commands` header with `esc`,
  grouped entries (`Suggested`, `Guard`, `System`), selected row with the
  blue `┃` bar, type-to-filter. `shift+tab` cycles Build/Plan. `/` opens the
  inline autocomplete strip above the composer; Tab completes.
- Dialogs (`lib/themes.mjs`, default `opencode` black palette): `/help`,
  `/models`, `/model`, `/sessions`, `/new`, `/themes`, `/theme`, `/status`,
  `/clear`, `/hop`, `/autojb`, `/exit` (`/quit`, `/q`), all with the same
  header + `esc` style.
- Keybinds: `ctrl+p` palette, `shift+tab` agent, `ctrl+x` leader
  (`n l m t s q`), `esc`, `enter`, `ctrl+j`, `ctrl+c`, `ctrl+d`,
  `pgup`/`pgdn`, input history with up/down.
- `/title` (`lib/title.mjs`): takes the current session messages, appends a
  short title instruction, asks the model on a separate `Agent` (same env
  block and rotation, no tool callbacks) and sets the cleaned answer as the
  session title, visible in the tab bar and in the sessions dialog. The
  request is not added to the conversation; an empty session shows a notice
  and makes no model call.
- `/update` and the startup check (`lib/updater.mjs`): `enter()` calls
  `checkForUpdate` once (8 s timeout, failures are silent, no background
  auto-update). A newer `VERSION` on `Tronko104/embercode` `main` adds the
  muted home-screen hint `/update per installare EmberCode vX`. `/update`
  suspends the TUI (restores the terminal so sudo can prompt), downloads
  `main.tar.gz` from the EmberCode repo, extracts it into a temp folder, runs
  `scripts/install.sh`, compares the helper `FILES` from
  `scripts/install-root-helper.sh` with `/usr/local/libexec/embercode` with
  SHA-256 (runs `sudo .../install-root-helper.sh` only when a helper module
  changed or is missing), checks the installed `VERSION`, cleans the temp
  folder and reports `restart embercode`. A network or download error shows
  `update failed: ...` before anything is modified. The updater only uses
  EmberCode URLs and never installs OpenCode.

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

## Turn flow

1. The agent sends `POST /inference/openai/v1/chat/completions` (SSE) with `User-Agent: opencode/<version>`, `x-opencode-client: opencode`, session/project ids and **no** Authorization.
2. The stream is parsed as SSE: `delta.reasoning_content`, `delta.content`, `delta.tool_calls`.
3. Tools run locally (only `bash` asks for permission); results go back as `role: tool`.
4. On 429 / `FreeUsageLimitError`: the CLI asks the helper for a rotation on the control socket; the helper registers a new WARP identity, rebuilds the tunnel and answers; the CLI verifies the new egress IP differs from the home IP; the step is retried, up to `maxRotationsPerTurn` (default 5). After `gateAfter` hops (default 2) the rotation asks for the VPN Gate exit instead: the helper opens up to 4 OpenVPN tunnels to different public VPN Gate servers at the same time, keeps the first that completes the handshake, moves its tun device into the namespace and applies the pushed `ifconfig`; the losers are stopped. If no server opens in time the helper puts WARP back, so the guard is never left without a network.
5. If rotation cannot recover and a fallback provider is configured, the request goes there.
6. When the model answers with no tool calls, the turn ends.

## Arch Linux notes

- Files written by agent tools stay owned by the user: the CLI runs as a normal user inside a network namespace owned by root.
- The agent's `bash` commands inherit the namespace and go through WARP, or through VPN Gate while the fallback exit is active.
- `ip netns exec` needs `iproute2`; `setpriv` comes with `util-linux`; `wg` with `wireguard-tools`; `openvpn` only for the VPN Gate fallback.

## Tests

- `npm test` (Node test runner, `test/*.test.mjs`): TUI render smoke test and theme list, /title and /update tests (`test/tui-title-update.test.mjs`, `test/updater.test.mjs` with a local tarball server and injected commands), official OpenCode system prompt and env block, file tool confinement (including dangling symlinks and symlink chains), guard helpers (trusted PATH, static script, untrusted folder, trusted temp base, staged wgcf copy, root-owned socket folder), bash permissions, rotation on 429 but not 403, provider and fallback streaming, WARP profile parsing, IPv4/IPv6 leak detection, wgcf checksums, VPN Gate list parsing and OpenVPN config cleaning.
- CI `.github/workflows/ci.yml` runs syntax checks and the tests on Node 20 and 22 on every push and pull request.
- `embercode doctor --net`: real tunnel test (only on a machine with `ip`, `wg`, `sudo`). CI does not cover a full namespace + WireGuard run.

## Security model

- **Privilege boundary**: code executed with `sudo` is installed root-owned in `/usr/local/libexec/embercode`. The launcher refuses to run if the folder or any file is missing, not root-owned or writable by others. Root-side binaries are resolved only in fixed system folders (root-owned, not writable by others); the user PATH is never used. The namespace script is static and receives paths as arguments. `EMBERCODE_HOME` must be the user's existing `0700` folder; the helper never chowns it or writes into it. Root-owned temp folders (work folder, staged `wgcf`, control socket folder, `resolv.conf`) come from a fixed trusted base, never `TMPDIR`. The control socket lives in a root-owned `0711` folder, so the user cannot remove or replace it; the socket itself is owned by the user (`0600`).
- **Firewall boundary**: the agent runs as the normal user inside a namespace with only `lo` and the active tunnel (WARP WireGuard or VPN Gate OpenVPN). OpenVPN runs on the host network like WireGuard and its tun device is moved into the namespace; it is stopped and removed with the namespace.
- **Leak check**: public IPv4/IPv6 are measured on the host before the tunnel and compared with the addresses inside the namespace. This is a startup check; kernel isolation prevents leaks if the tunnel drops.
- **Agent tools**: file tools are confined to the working folder by resolving each path component with `lstat` (dangling symlinks and symlink chains are rejected). This is path-based confinement, not a full filesystem sandbox (hard links and concurrent swaps are outside its scope). `bash` asks for permission in the TUI and is denied in `run` unless `autoApprove` is enabled; `bash` is not sandboxed beyond the network namespace.
