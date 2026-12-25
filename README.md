# EmberCode CLI

EmberCode is a terminal coding agent for Linux. You run `embercode` in a project folder and talk to an AI model that can read files, edit code, search the tree and run shell commands.

Its distinctive feature is a built-in network guard: every command that talks to the model runs inside an isolated network namespace behind a WireGuard tunnel to Cloudflare WARP, with a public VPN Gate server over OpenVPN as the fallback exit when WARP hands out addresses the free gateway already limits. Your real IP address never reaches the model gateway, and when you exit nothing stays behind: the namespace, the tunnels and the helper processes are destroyed by the kernel.

Current version: 0.5.35. Terminal only (CLI + full-screen TUI that is a fork of the official OpenCode v2.6.4 TUI), built for Arch Linux.

## What it does

- **Terminal UI**: chat with the agent, streamed text and reasoning, visible tool calls, permission prompts for shell commands, slash commands.
- **Network guard on startup**: `embercode` creates a new network namespace and starts the agent inside it only after a working tunnel is up. It tries Cloudflare WARP first, then VPN Gate, then Tor, and a free anonymous **RiseupVPN** OpenVPN gateway last (a reliable reserve of 16 gateways, each a fresh exit IP in a few seconds, no account needed).
- **WireGuard done properly**: the interface is created on the host network (where the tunnel's UDP socket has connectivity), configured, and then moved into the isolated namespace, which has only `lo` and the tunnel. The agent and its shell commands run in the namespace as a normal user, with no real network interface.
- **Isolated**: the namespace has only `lo` and the WARP interface. At startup the guard records the real public IPv4 and IPv6 addresses on the host network, then checks that both addresses inside the namespace are different. A leak fails the start. DNS inside the namespace points to 1.1.1.1 via a private bind mount of `resolv.conf`.
- **Automatic cleanup**: on exit the kernel destroys the namespace together with the tunnel, the mount and the guard process. No system VPN to turn off.
- **Rotation on limits**: when the free gateway answers `FreeUsageLimitError` / HTTP 429, the guard switches the exit IP right away (no same-IP retries). It tries public VPN Gate servers in parallel first, then Tor circuits, then the next **RiseupVPN** gateway as the last reserve (about 5 seconds, fresh quota). The quota probe reads the stream until real content arrives, so an exit that answers the limit after an empty chunk is rejected and never reopened with `continue`. Each exit is classified as limit, transient network error or success: transient errors (timeouts, list loading, tunnel errors) are retried with backoff and do not mark the IP as burned, while the VPN Gate list is loaded with retries and probed across many servers. The guard says that every IP is exhausted only when every exit actually probed answered the limit and nothing failed for a network reason; otherwise it says clearly that some exits failed with network errors and the limit is not proven for every IP. Exit IPs, VPN Gate servers and Riseup gateways that already answered the limit are saved in `~/.embercode/burned-ips.json` and skipped until the next daily reset (00:00 UTC, 01:00 Italian time). Searches run wide and load-aware (VPN Gate batches 20/50/200, 8-16 parallel probes, parallel Tor exits); other ok exits found in the same round are kept in `~/.embercode/exit-pool.json` (valid for the current UTC day) and tried first on the next limit. At startup the pool is filled in the background even if the active IP already works. When every tested exit truly answered the limit, both the TUI and `embercode run` wait for the 00:00 UTC reset and restart automatically with `continue`. The TUI footer shows `● rotating WARP...` or `● rotating VPN Gate...`, then the new exit IP. If the 429 persists after `maxRotationsPerTurn` rotations (default 4) or the time budget, the turn stops with a clear message instead of looping. If WARP hands back the same address, the guard tries VPN Gate; a relaunch rotates the request identity too and either gets a new exit IP or says in the footer why the same IP is reused.
- **OAuth logins**: integrations that sign in through a loopback callback (Composio, MCP OAuth servers) work inside the guard. The callback listener lives in the isolated namespace; the root helper forwards the same port on the host's 127.0.0.1 into the namespace only while the sign-in runs, then closes it.
- **Pairing**: `embercode pair` and `embercode pair --remote` (with the fork options `--yes` and `--url`) are forwarded to the fork binary inside the guard with the same arguments. The fork starts its background service inside the isolated namespace and prints the usual one-time links and QR (`/auth/connect/<code>`, QR JSON `{code, urls}`) for the EmberCode Android app 0.1.0. The wrapper keeps the guard and its tunnel open while that service runs, so the remote tunnel (OpenTunnel from the service) exits through WARP/VPN Gate/Tor/Riseup and never exposes the real IP. For a local `pair` link the root helper also forwards the service port on the host's 127.0.0.1 into the namespace, like the OAuth callback. Press Ctrl+C to stop the pairing server and close the tunnel and all its processes; when the guard exits nothing stays behind.
- **Tunnel recovery**: after a rotation or restart the helper waits for the link and IPv4 route, then probes connectivity with a short timeout before sending. On `ENETUNREACH` (or another tunnel error) the proxy asks the helper to check and recreate the tunnel, shows `● restoring WARP tunnel...` in the footer, and stops with a readable message after bounded recovery attempts instead of an endless retry.
- **OpenCode free models**: uses the anonymous OpenCode gateway (`https://opencode.ai/inference/openai/v1`), with no account and no API key. Requests carry the official CLI headers, environment block and tool definitions, and are sent through a bundled Bun runtime (the gateway refuses other HTTP stacks and incomplete requests with `FreeUsageLimitError`). The model list is fetched live and filtered to free models with tool support, with a bundled fallback list.
- **Fallback**: an optional OpenAI-compatible provider (base URL, API key, model) can be configured as a backup.
- **Auto JB**: an optional extra prompt appended to the system prompt.
- **Diagnostics**: `embercode doctor` and `embercode doctor --net`.

## Requirements

- Node.js 20 or newer
- Bun 1.4.4 (installed automatically into `~/.local/share/embercode/vendor/bun` by `scripts/install.sh`, pinned SHA-256 for x64 and arm64; an existing copy is verified by version and hash and downloaded again if it does not match; set `EMBERCODE_BUN` to use another copy)
- Arch Linux packages: `iproute2` (`ip`), `wireguard-tools` (`wg`), `sudo`, `util-linux` (`setpriv`), `curl` (downloads `wgcf` and Bun on first install), `unzip`
- `openvpn` (optional): enables the RiseupVPN and VPN Gate exits. Without it EmberCode only uses WARP and Tor (when nft is installed)
- `tor` and `nftables` (optional): enable the Tor exit. Without them EmberCode skips Tor and WARP/VPN Gate/Riseup still work
- `wgcf` (pinned to version 2.3.1) is downloaded automatically into `bin/wgcf` on first run and checked against its pinned SHA-256

```bash
sudo pacman -S nodejs npm iproute2 wireguard-tools sudo util-linux curl openvpn
```

On the first guarded command, `sudo` asks for your password: it is needed to create the network namespace and the WireGuard interface. It is asked once per session.

## Installation

### One command (Arch Linux)

Paste this in a terminal:

```bash
curl -fsSL https://raw.githubusercontent.com/Tronko104/embercode/main/scripts/install-online.sh | bash
```

It installs the system packages with `pacman`, downloads the latest code, installs EmberCode (downloading the prebuilt TUI fork `embercode-linux-x64` from the GitHub release and verifying its SHA-256), installs the root helper, and adds `~/.local/bin` to your PATH if needed. It asks for your sudo password twice: once for `pacman`, once for the helper. It does not compile OpenCode or download the 2.6 GB of build dependencies on your machine.

### From a checkout or source archive

```bash
./scripts/install.sh
```

The script copies everything into `~/.local/share/embercode` and creates the symlink `~/.local/bin/embercode` (no sudo).

The TUI is the official OpenCode v2.6.4 source (`anomalyco/opencode` tag v2.6.4) with the EmberCode patch (`fork/patches/0001-embercode-fork.patch`). `scripts/install.sh` downloads the prebuilt `embercode-linux-x64` binary from the GitHub release `v<VERSION>` (for example `https://github.com/Tronko104/embercode/releases/download/v0.5.9/embercode-linux-x64`), verifies its SHA-256 against `fork/SHA256SUMS` and the release `.sha256` asset, and installs it into `~/.local/share/embercode/fork/bin/embercode`. It also removes leftovers of failed local builds (`fork/src`, `fork/node_modules`, `fork/build`). The binary is built in the cloud by `.github/workflows/release-fork.yml`; your machine does not compile it. Set `EMBERCODE_FORK_BIN=/path/to/binary` to install a local binary, or `EMBERCODE_BUILD_FORK=1` to force a local source build with `scripts/build-fork.sh` (downloads the upstream source and Bun 1.4.4, installs about 2.6 GB of build dependencies).

Then install the privileged guard helper once. It goes into `/usr/local/libexec/embercode`, owned by root and read-only:

```bash
sudo ~/.local/share/embercode/scripts/install-root-helper.sh
```

The guard starts only from that root-owned copy and refuses to run if the folder is missing or writable by the user. Then check everything with `embercode doctor`.

## Usage

```bash
embercode                     # TUI in the current folder
embercode ~/projects/app      # TUI in a specific folder
embercode run "fix the bug in main.ts"   # single shot, prints the result (bash is denied unless autoApprove is true)
embercode models              # list free models (goes through the guard)
embercode hop                 # rotate the tunnel and change IP
embercode doctor              # check dependencies, config and permissions
embercode doctor --net        # full test: IP inside vs outside, gateway reachability
```

### TUI

EmberCode uses a fork of the official OpenCode v2.6.4 TUI (TypeScript/Solid on OpenTUI) compiled to one binary. All UI behaviour, keys, menus, autocomplete, tabs, themes, dialogs and commands come from the upstream source; the EmberCode patch only adds `/title` and `/update`, the EmberCode name and the home wordmark. The home wordmark is the same block wordmark as 0.5.23, a clone of the OpenCode pixel wordmark: `embercode` in square block cells (6 rows; left `ember` grey, 46 columns; right `code` white, 35 columns; 82 columns plus the gap in total), centred above the composer. It becomes plain bold `embercode` on terminals narrower than 22 columns, or when the terminal is too short for the stacked form, and stacks in two blocks (ember above code) on terminals narrower than 86 columns with at least 22 rows. The same wordmark is used in the TUI header, the exit epilogue and the mini splash; images are never required in the terminal. Everything else is official OpenCode: black minimal layout, blue composer border, `Build · model · effort` line, `ctrl+p` command palette, `ctrl+x` leader keys (`n` new session, `l` sessions, `m` models, `t` themes, `s` status, `q` exit), `/` slash completion, official `/help`, `/exit` and all other commands.

By default the fork binary talks directly to the EmberCode free gateway. With `EMBERCODE_GATEWAY_DIRECT=0`, `embercode` starts a local OpenAI-compatible gateway proxy in the guard namespace and runs the fork binary against it. The proxy sends each request to the EmberCode free gateway with the official headers, our `<env>` block, Auto JB when enabled, per-request identity, immediate VPN Gate -> Tor -> Riseup rotation on limits (burned addresses skipped until the daily reset) and bounded tunnel recovery. It streams every text/reasoning delta to the TUI immediately and sends SSE keepalive comments while a rotation or tunnel restore is in progress. The guard status is shown live in the TUI footer (`● WARP <ip>`, `● rotating WARP...`, `● rotating VPN Gate...`, `● restoring WARP tunnel...` or `○ guard off`), by `embercode doctor` and by `/status` (View status in the TUI). Gateway errors stop with a readable message in the transcript, not an endless retry spinner.

At startup the TUI checks `VERSION` on GitHub once (no background auto-update, no auto-install). The `Nuova versione di EmberCode vX disponibile, /update per installare` notice appears in the main menu only if a newer EmberCode version exists AND its release is really installable (the release binary, its `.sha256` and the tag archive all answer OK). A failed install does not hide the notice: it comes back on the next start. The network guard runs the CLI inside a WARP namespace whose DNS can fail on github.com, so the version check, release readiness and `/update` use the root guard helper on the host network (`lib/update-host.mjs` over the control socket, `lib/guard-update.mjs` on the host). The helper downloads the tag archive with retries and a codeload fallback, validates it, extracts it in a root-owned folder, runs `scripts/install.sh` as the normal user, verifies the installed `VERSION`, and atomically updates its own root-owned modules from the same verified archive. No sudo password prompt is needed during the update; if the host helper is not available, the updater falls back to a direct download with retries and a codeload fallback. Download or install failures show a clear cause and suggestion and never leave a partial install or a changed root helper. When the update succeeds the TUI does not reopen: it exits cleanly (code 0) and prints the `embercode` wordmark and the restart notice; start `embercode` again for the new version. If any step fails, the TUI resumes and the dialog shows a clear error. It never installs OpenCode.

EmberCode extras:
- `/title`: the agent reads the current conversation and renames the session from it. An empty session shows a notice and makes no model call. The title appears at once in the session tabs and in the session list.
- `/update`: install the latest EmberCode from `main`, then restart.
- `/notify`: toggle EmberCode native notifications on/off (global mute, stored in `~/.embercode/notify-state.json`).
- `/hop`, `/autojb` and `embercode doctor` work as before.
- Finish sound: when the agent finishes a turn the TUI plays OpenCode desktop's finish sound (`staplebops-01`); attention sounds are on by default.
- Auto-recovery: when OpenCode reports the free limit or that the model is not available in the exit country, the guard changes exit IP again (skipping refused countries and burning the current IP) and reopens the session with `continue` only after the new exit passes a real quota probe.

### Preinstalled addons and identity

- **oh-my-opencode-slim**: EmberCode registers the `oh-my-opencode-slim` plugin in its isolated OpenCode config and generates `~/.embercode/tui/config/opencode/oh-my-opencode-slim.json` with no bundled presets (the old `openai` and `opencode-go` presets are removed). No manual `npx oh-my-opencode-slim install` is needed. Existing `opencode.json`/`.jsonc` and `oh-my-opencode-slim.json`/`.jsonc` are preserved: the plugin entry is added if missing and an existing Slim configuration is never overwritten. The AI preset menu uses a wide dialog with wrapped rows, shows the current and proposed model for every agent, lets you pick the model of any agent from the complete available model list, and prefers Muse Ember, then DeepSeek, then any available model without errors when one is missing. `scripts/install.sh` preinstalls the pinned npm package 3.0.10 in `$DEST/vendor/oh-my-opencode-slim`.
- **Superpowers**: `scripts/install.sh` pulls the 15 skills from the pinned upstream commit `522986dabe61efd8bee711a6ffe30df679cf6195` (v7.1.0) into `vendor/superpowers/skills`; the wrapper syncs them into `~/.embercode/tui/config/opencode/skills/superpowers/` on startup and on update. User skills with the same name (in the EmberCode config or in the project `.opencode/skills`) are skipped, never overwritten; the managed Superpowers copy can be updated safely.
- **Native notifications**: `~/.embercode/notify.json` is created on first start and never overwritten. Events: `permission`, `complete`, `error`, `question`, `subagent_complete`, `user_cancelled`, `plan_exit`, `session_started`, `user_message`. Channels: `sound`, `notification` (desktop popup), `bell`, `command` (with `channels.commandPath` and placeholders `{event}`, `{title}`, `{message}`, `{sessionID}`, `{project}` in `channels.commandArgs`). Per-event switches and optional `minDuration`; global `minDuration` applies to quick completions, `suppressWhenFocused` skips alerts while the terminal is focused, `debounceMs` suppresses duplicates, `showProjectName` puts the project name in the title, `showIcon` uses the EmberCode icon (`docs/embercode-icon.svg`) with `notify-send` (`-a EmberCode -i`). Works on KDE/Wayland through the same `notify-send` path as the finish notification. `/notify` toggles global mute. No external notifier plugin is used.
- **Identity**: `docs/EMBERCODE-IDENTITY.md` and `AGENTS.md` instruct the model to identify as EmberCode (fork of official OpenCode CLI v2.6.4, faithful OpenCode TUI), with repo link and the EmberCode differences: isolated guard with WARP/VPN Gate/Tor/Riseup and automatic IP rotation, burned-IP cache, `embercode`, `embercode pair`, `pair --remote` with `/auth/connect/<code>` and QR for the Android app, `/update` only for EmberCode, native desktop notifications and EmberCode wordmark. The block is injected into the TUI instructions, gateway proxy system messages and standalone agent prompt.

For `bash` commands the agent asks for permission: `y` once, `a` always in this session, `n` no. In `embercode run` there is no prompt: bash is denied unless `autoApprove` is set to `true` in the config. File tools (`read_file`, `write_file`, `edit_file`, `list_dir`, `grep`) are confined to the working folder: paths outside it, `..` and symlinks that point outside (including dangling symlinks) are rejected.

## Configuration

`~/.embercode/config.json`:

```json
{
  "model": "deepseek-v4.1-flash-free",
  "theme": "opencode",        // TUI theme; default "opencode" is the faithful black OpenCode palette (extras: opencode-classic, catppuccin, dracula, gruvbox, nord, tokyonight, one-dark, solarized, monokai, matrix)
  "maxSteps": 40,
  "autoApprove": false,          // true allows bash without asking (also in `run`)
  "rotateOnLimit": true,
  "maxRotationsPerTurn": 4,   // hard cap on IP rotations per failed turn
  "rotateIdentity": true,     // new client identity on every limit hop and relaunch
  "quickRetries": 2,          // identity-only retries only when no guard is active
  "quickRetryMs": 400,        // pause between those retries
  "limitBudgetMs": 90000,     // total time budget for the limit hops
  "maxNetworkRecoveries": 2,  // tunnel check/recreate attempts on ENETUNREACH
  "hopTimeoutMs": 6000,       // timeout for each retry request (WARP)
  "gateHopTimeoutMs": 30000,  // timeout for a retry request through VPN Gate
  "gateAfter": 2,             // after this many hops VPN Gate takes over (0 = at the first limit)
  "autoJailbreak": { "enabled": false, "prompt": "" },
  "fallback": { "enabled": false, "baseURL": "", "apiKey": "", "model": "" }
}
```

## Network and privacy notes

- `embercode` talks to Cloudflare (`api.cloudflareclient.com`, `engage.cloudflareclient.com`) and to public echo services (`api.ipify.org`, `ipv4.icanhazip.com`, `api6.ipify.org`, `v6.ident.me`) to measure the real IP before the tunnel and the tunnel IP inside it; `wgcf` 2.3.1 is downloaded from GitHub on first run and verified with a pinned SHA-256.
- The root helper is installed root-owned in `/usr/local/libexec/embercode`; the user cannot change the code that runs with `sudo`. Root-side commands are looked up only in fixed system folders (root-owned, not writable by others), and paths reach the namespace script as arguments, never as shell code. `wgcf` is copied to a root-only temp folder and the copy is verified and run. The egress check uses the root-owned copy of `egress-check.mjs`.
- The control socket for rotation lives in a root-owned temp folder (`0711`: the helper creates it, you can connect but not add or replace files), is owned by you (`0600`), and requires a random token generated for each run. The namespace `resolv.conf` file and the staged `wgcf` copy are also created in root-owned folders, never in `~/.embercode`.
- WARP registration leaves with your real IP toward Cloudflare, never toward OpenCode. Once the tunnel is up, all agent traffic (OpenCode gateway, DNS, shell commands run by the agent) goes through WARP. The Riseup exit downloads the anonymous certificate and gateway list from `riseup.net` and opens OpenVPN to the chosen gateway with the host network; switching gateway gives a fresh exit IP and a fresh free quota. The VPN Gate fallback downloads the public server list from `vpngate.net` and opens OpenVPN to the chosen server with the host network; after that all agent traffic goes through that tunnel. If you do not want the fallback, do not install `openvpn` or set `gateAfter` higher than `maxRotationsPerTurn`.
- Everything the guard process does is visible and commented in `lib/root-helper.mjs`, `lib/root-net.mjs` and `lib/root-control.mjs`: create namespace and interface, configure the tunnel, handle rotation, destroy everything on exit.
- The OpenCode free gateway is anonymous and rate-limited per egress IP address: this is the reason for the guard and the rotation. On a limit error the agent also rotates its client identity (random fingerprint in `~/.embercode/fingerprint.json`, derived session/project headers, a fresh `#hop-N` seed per attempt). Use it for personal use only.
- Auto JB is just a prompt: it does not touch the network side.

## Development

```bash
npm test    # unit tests (Node test runner)
```

Manual run without the guard:

```bash
EMBERCODE_NO_GUARD=1 EMBERCODE_BASE_URL=http://127.0.0.1:8765/v1 ./bin/embercode run "hello"
```

`EMBERCODE_NO_GUARD=1` skips the guard: it is only for development and tests, and it prints a clear warning. The agent loop can be checked against a local OpenAI-compatible mock server.

## Uninstall

```bash
~/.local/share/embercode/scripts/uninstall.sh          # removes CLI and symlink, keeps ~/.embercode
~/.local/share/embercode/scripts/uninstall.sh --purge  # also removes ~/.embercode

# the privileged root helper is separate (asks for sudo):
~/.local/share/embercode/scripts/uninstall-root-helper.sh
```
