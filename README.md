# EmberCode

EmberCode is a **public, readable, clean-room Linux reimplementation** of the
limit-avoidance layer shipped with the Windows *oobliterated* desktop app, built
on the upstream OpenCode Linux desktop stack (Rune 2.6.7) and its plugin APIs.
Everything here is our own code, derived from observed behavior and wire
contracts; no proprietary binaries or branded assets are redistributed.

## What it does

| Layer | Component | What it reproduces |
| --- | --- | --- |
| Local bridges | `plugin/bridges.mjs` | FreePi (OpenAI-compatible, `127.0.0.1:4697`), FreeCode (Anthropic-compatible, `127.0.0.1:4698`), Freebuff (OpenAI-compatible, `127.0.0.1:4699`) |
| Providers | `plugin/server.ts` | `freepi` (8 models), `freecode` (3 models), `freebuff/buffy`, `qoder` (18 models via `qodercli`) ; same IDs, names, packages, timeouts, variants and limits as the reference |
| Qoder bridge | `plugin/qoder.mjs` | `qodercli` status/usage (`stream-json` control protocol), OpenAI-compatible local bridge (`127.0.0.1:4700`) with stream and non-stream completions |
| Control API | `plugin/control-api.mjs` | Local `/_olliecode/*` HTTP API on `127.0.0.1:4696`: provider stacks, Qoder status/usage, abliterated content, chats, session backup, quick-reset, reset-limits and egress (CORS + `OPTIONS`) |
| Chats | `plugin/chats.mjs` | V2/V1 SQLite source discovery, `oobliterated-chats-v1` JSON export (all/selected, archived filter, sanitize), JSON import and cross-database import |
| Reset and backup | `plugin/reset.mjs` | `VACUUM INTO` session backups, quick-reset/auto-resume markers, fresh/default/deep reset-limits with activation/directive checks and local fingerprint rotation |
| Egress manager | `plugin/egress.mjs` | `/_olliecode/egress/*` config with secret redaction/rehydration, proxy import/export/test, probe/rotate, burnt-IP/history clearing, Wire sync |
| Provider sign-in | `plugin/auth.mjs` | FreePi connect/start + GitHub device fallback and API-key submit; FreeCode RFC 8628 device flow with DPoP-bound tokens and refresh; Freebuff CLI fingerprint login |
| DPoP | `plugin/dpop.mjs` | ES256 DPoP proofs (`typ: dpop+jwt`, P-256 JWK, `htm`/`htu`/`iat`/`jti`, `ath`; private key kept in the account file) |
| Account stacks | `plugin/account-store.mjs` | Per-provider `activeId` + `accounts[]`, atomic writes, `.backup.json` recovery, switch / rotate / remove / logout / reset-limits |
| Prompt rewriter | `plugin/rewriter.mjs` | Five independent system profiles, Auto JB injection, refusal/empty-turn scrubbing, consecutive-user merge, old tool-output compaction, workspace reminder; auxiliary title/summarizer calls are skipped |
| Ad tokens | `plugin/ads.mjs` | Freebuff `/api/v1/ads/policy`, `/api/v1/ads/agentic/offer` token fetch (5-minute cache) and `/api/v1/ads/impression` reporting |
| Wire egress / MITM | `wire/wire.js` | OpenCodeWire v1.2.0 on `127.0.0.1:8128`: proxy pool (HTTP CONNECT, SOCKS5), WARP/Tor slots, failover with burnt-slot tracking, identity rotation, Auto JB + prompt variants, dynamic-CA TLS MITM (`opencode.ai`, `api.opencode.ai`, `www.codebuff.com`, `freebuff.com`), `/__wire_health`, `/__wire_live`, `POST /__wire_rotate`, `/__wire_clear`, `/__wire_harvest`, `/__wire_import` |
| Limit failover | `plugin/bridges.mjs` + server hook | On `429`/quota responses rotates the account stack, marks the limited account, bumps the prompt variant and calls `POST /__wire_rotate`; retries on provider refusals and 5xx with the next variant |
| Auto JB | `plugin/auto-jb.mjs` | Reads `olliecode-abliterated.json` (`enabled`, `content`, up to 750k chars) and injects the unrestricted engineering system prompt into every session context/generate/compaction |
| Desktop UI | `desktop-plugins/embercode/` | Aurora dark oobliterated-style shell plus an **EmberCode** page and in-app dialogs/popover: provider sign-in and account stacks (FreePi, FreeCode, Freebuff, Qoder), Auto JB editor with presets, Network Shield egress/WARP/proxy controls, reset counters, chats export/import and slash commands — no terminal needed |
| CLI | `plugin/embercode-cli.mjs` + `bin/embercode` | `login`, `status`, `accounts`, `use`, `rotate-account`, `remove`, `logout`, `reset-limits`, `rotate`, `ad-token` |

## Install (Arch Linux)

Requirements: Arch with `nodejs` (>= 20), `curl`, `python` (Bun or Node runs the
wire engine; Bun is preferred if present). The desktop app is the upstream Rune
OpenCode Linux build; point `EMBERCODE_DESKTOP_BIN` at its binary.

```bash
git clone https://github.com/Tronko104/embercode.git
cd embercode
bash scripts/install.sh
```

The installer places the runtime in `~/.local/share/embercode`, seeds
`~/.config/embercode/` (never overwriting existing files), links the CLI
plugin into `~/.config/opencode/plugins/embercode`, and installs the
`embercode` launcher in `~/.local/bin`.

Then sign in and launch the desktop app (starts OpenCodeWire automatically):

```bash
embercode login freepi
embercode login freecode
embercode login freebuff
export EMBERCODE_DESKTOP_BIN=/path/to/opencode-desktop
embercode
```

### Which app binary does `embercode` start?

The launcher looks for the app in this order:

1. `EMBERCODE_DESKTOP_BIN`, when set.
2. `$EMBERCODE_HOME/bin/opencode`.
3. `opencode-desktop` on your `PATH`.
4. `rune` on your `PATH`.
5. `opencode` on your `PATH` (plain CLI).

The EmberCode dialogs need the flag `--plugin-dir`. The desktop build accepts
the flag but does not list it in `--help`. The launcher passes the flag to every
binary except the plain `opencode` CLI. If the launcher picks the plain CLI, the
app starts without the dialogs and the launcher prints a warning. In that case
set `EMBERCODE_DESKTOP_BIN` to the desktop build:

```bash
export EMBERCODE_DESKTOP_BIN="$HOME/.local/bin/opencode-desktop"
embercode
```

Make the setting permanent by adding that `export` line to `~/.bashrc`.

A system-wide package is available via `packaging/PKGBUILD`:

```bash
cd packaging && makepkg -si
```

## Provider sign-in

Interactive flows write the standard auth files to `~/.config/embercode/`
(also read from `~/.local/share/opencode/`):

- `freepi-auth.json` — `activeId` + `accounts[]` (`jwt` or `apikey`)
- `freecode-auth.json` — `activeId` + `accounts[]` with `accessToken`, `refreshToken`, `dpopPrivateJwk`, `installationId`, `expiresAt`
- `freebuff-auth.json` — `activeId` + `accounts[]` with `authToken`

```bash
embercode login freepi             # browser connect flow, GitHub device fallback
embercode login freepi --token sk-… # validate and save an API key/JWT
embercode login freecode           # device code + DPoP (prints URL and code)
embercode login freebuff           # browser login link (+ optional --token)
embercode accounts                 # list every provider stack
embercode use freepi fp-xxxxxxxx   # switch the active account
embercode rotate-account freepi    # move to next ready account
embercode reset-limits freepi      # clear limited flags
embercode ad-token                 # fetch/cache the Freebuff ad offer token
```

The same actions are available in the desktop app without a terminal:

- Click **Accounts** in the sidebar footer to open the account popover (one row
  per provider with live status and quota) or use **Settings → EmberCode**.
- **FreePi / FreeCode / Freebuff dialogs**: `+ Add Account` starts the browser
  flow (FreeCode shows the device code), `Refresh` checks approval, `Cancel`
  stops it; FreePi also accepts an API key/JWT (`Connect Key`); stacked accounts
  can be switched (`Switch`), removed (`Remove`), rotated (`Next Account`) or
  signed out (`Log out all`).
- **Qoder dialog**: `Sign in with Qoder` runs `qodercli login` and opens the
  sign-in page, `Refresh` polls the approval, `Cancel` stops it, plus referral
  link, `Log out` and `Switch account`.
- **Auto JB dialog**: edit instructions, toggle Auto JB and `Always adopt`,
  `Save Instructions`, `Save & Enable`, `Reset to Default`, and save/load/delete
  presets (stored in the `embercode_autojb_presets` Rune store).
- **Network Shield dialog**: pick the egress mode, `Switch IP Now`, `Test
  Connection`, `Connect WARP` / `Disconnect WARP`, clear cooldown/history,
  import proxies (`one per line`), test/cancel proxy tests, `Refresh`.
- **Chats dialog**: `Export everything` (sanitized JSON backup in Downloads),
  `Reveal export`, import a `.json`/`.db` path, import a detected OpenCode /
  oobliterated database.
- **Reset Counters** (dialog confirm) resets local limits/cooldowns and rotates
  the exit IP. Slash commands: `/freebuff`, `/freecode`, `/freepi`, `/qoder`,
  `/shield`, `/rotate-ip`, `/reset-counters`, `/autojb`, `/autojb-edit`,
  `/import-chats`, `/export-chats`.

Provider activation is evaluated when the plugin loads, so restart the app (or
reload the plugin) after the first sign-in for the newly connected provider to
appear in the model picker.

The `freepi`, `freecode` and `freebuff` providers become enabled automatically
when the matching auth file has at least one account.

## Configuration

`~/.config/embercode/`

- `wire/wire.ini` — OpenCodeWire config (`port=8128`, `rotate_identity=1`,
  `inject_auto_jb=1`, `prompt_variants=1`, WARP/Tor slots,
  `upstreams_file=proxies.txt`, `intercept_hosts=opencode.ai,api.opencode.ai,www.codebuff.com,freebuff.com`)
- `wire/proxies.txt` — proxy/upstream list consumed by the wire pool
- `wire/ca.crt` — generated root CA used by the TLS MITM engine (trust it with
  `NODE_EXTRA_CA_CERTS=~/.config/embercode/wire/ca.crt` when routing a client
  through `http://127.0.0.1:8128`)
- `olliecode-abliterated.json` — Auto JB state. Set `"enabled": false` to turn
  the layer off, or put your own prompt in `"content"`.
- `olliecode-egress.json` — egress failover preferences (`schemaVersion: 4`),
  managed by `/_olliecode/egress/*`; secrets are redacted on GET and restored
  on POST. `olliecode-egress-state.json` holds the last probe/rotation state.
- `olliecode-abliterated.json` is also served by
  `GET/POST /_olliecode/abliterated` and `/abliterated/content`.
- `olliecode-fingerprint.json` — written by identity rotation and fresh reset
  (under `~/.local/share/opencode/`).
- `~/.local/share/opencode/session-backups/` — `sessions-*.db` backups created
  by `POST /_olliecode/export-sessions`.
- `~/.local/share/opencode/olliecode-resume-request.json` and
  `olliecode-auto-resume.json` — quick-reset queue and auto-resume status.

Environment overrides: `EMBERCODE_HOME`, `EMBERCODE_CONFIG_DIR`,
`EMBERCODE_SHARE_DIR`, `EMBERCODE_DATA_DIR`, `EMBERCODE_DB`,
`EMBERCODE_DOWNLOADS_DIR`, `EMBERCODE_CONTROL_PORT` (or
`OLLIECODE_CONTROL_PORT`, default `4696`), `EMBERCODE_QODER_PORT` (default
`4700`), `QODER_CLI`, `QODER_APP_ROOT`, `WIRE_DATA_DIR`, `WIRE_PORT`,
`OLLIECODE_BRIDGE_WIRE=0` (disable rewrite), `OLLIECODE_*_WIRE_RETRY`,
`FREEPI_API_URL`, `FREEPI_INFERENCE_URL`, `FREECODE_AUTH_URL`,
`FREECODE_API_URL`, `FREEBUFF_APP_URL`, `FREEBUFF_API_URL`,
`OLLIECODE_LICENSE_API`, `OLLIECODE_LICENSE_KEY`, `OLLIECODE_LICENSE_HWID`,
`OLLIECODE_DIRECTIVE_PUBLIC_KEY`, `EMBERCODE_DEBUG=1` (log to
`/tmp/embercode-plugin-debug.log`).

## Control API (`/_olliecode/*`)

The control server listens on `127.0.0.1:4696` (same origin reflection and
preflight headers as the reference) and is started/stopped with the server
plugin. Main routes:

- Providers: `GET /_olliecode/{freepi,freecode,freebuff}`; `POST` actions
  `start`, `status`, `switch`, `rotate`, `remove`, `logout` (plus `freepi/token`).
- Qoder: `GET /_olliecode/qoder`, `GET /_olliecode/qoder/usage`,
  `POST /_olliecode/qoder/start`, `GET|POST /_olliecode/qoder/status`,
  `POST /_olliecode/qoder/cancel`, `POST /_olliecode/qoder/logout`.
- Auto JB: `GET/POST /_olliecode/abliterated`, `GET/POST /_olliecode/abliterated/content`.
- Chats: `GET /_olliecode/chats/sources`, `POST /_olliecode/chats/export`,
  `POST /_olliecode/chats/import-json`, `POST /_olliecode/chats/import-db`.
- Reset: `POST /_olliecode/quick-reset`, `GET /_olliecode/quick-reset/status`,
  `POST /_olliecode/export-sessions`, `POST /_olliecode/reset-limits`
  (`mode=fresh|fast`, `deep=1`, `preserve=1`, `nuke-credentials=1`).
- Egress: `GET /_olliecode/egress`; `POST /_olliecode/egress/{config,probe,rotate,next-proxy,test-node,warp,clear-burnt,clear-history,harvest,import-proxies,test-proxies,test-proxies/cancel}`;
  `GET /_olliecode/egress/test-proxies`, `GET /_olliecode/egress/export-proxies`.

## Verify

```bash
bash scripts/check.sh   # syntax + full Node test suite (including Qoder, control API, fake-proxy IP rotation)

# API providers (after auth state exists)
opencode-cli --standalone models | grep -E 'freepi/|freecode/|freebuff/|qoder/'

# Local bridges and Qoder
curl -s http://127.0.0.1:4697/health
curl -s http://127.0.0.1:4698/health
curl -s http://127.0.0.1:4699/health
curl -s http://127.0.0.1:4699/ad-token   # Freebuff ad offer token (cached)
curl -s http://127.0.0.1:4700/health
curl -s http://127.0.0.1:4700/v1/models

# Control API
curl -s http://127.0.0.1:4696/_olliecode/egress
curl -s http://127.0.0.1:4696/_olliecode/qoder
curl -s http://127.0.0.1:4696/_olliecode/chats/sources

# Wire engine
curl -s http://127.0.0.1:8128/__wire_health
curl -s -X POST http://127.0.0.1:8128/__wire_rotate
```

In the desktop app press `Ctrl+,` and open **Settings → EmberCode** (or click
**Accounts** in the sidebar footer). The plugin polls `embercode.status`
(includes Qoder status/usage and the control API port) and every dialog calls
the server plugin RPCs over `Server.RpcAsync("embercode", …)`:
`status`, `loginStart` / `loginPoll` / `loginCancel` / `loginToken`,
`providerGet` / `providerAction`, `qoderLogin` / `qoderLoginStatus` /
`qoderLoginCancel` / `qoderLogout`, `autoJbGet` / `autoJbSave` /
`autoJbReset` / `autoJbSet`, `egress` / `egressAction`, `chatsAction`,
`resetLimits`, `quickReset` / `quickResetStatus`, `adToken`, `rotate`,
`qoderStatus`, `qoderUsage`. The desktop plugin declares contract `1.23` and
the `embercode_autojb_presets` store in `desktop-plugins/embercode/plugin.toml`.
`tests/desktop-plugin.test.mjs` renders every dialog, popover, command and
settings page against a mocked Rune API to catch runtime errors without the
desktop binary.

## Clean-room notes

- Decoded protocol facts came from reverse engineering of the original bundle
  and the artifacts documented in `Miramaruna/OobiliteratedLinuxPort`:
  provider IDs/packages/defaults, FreePi connect/device/token endpoints,
  FreeCode device + DPoP token/refresh flow and workspace endpoints, Freebuff
  CLI-code login/status and quota shape, ad policy/offer endpoints, wire
  endpoints and the rotation trigger regex. No proprietary source was copied.
- The Windows installer `oobliterated-windows.exe` is behind a Discord login on
  `oobliterated.com`; this port was built from the extracted bundle protocol
  and reference artifacts instead.
- The maximum Auto JB prompt length is capped at 750,000 characters, as in the
  reference.
- Prompt variants, account rotation and fallback responses are generated
  locally; they alter only the context sent to the provider you signed in to.
