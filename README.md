# EmberCode

EmberCode is a **public, readable, clean-room Linux reimplementation** of the
limit-avoidance layer shipped with the Windows *oobliterated* desktop app, built
on the upstream OpenCode Linux desktop stack (Rune 2.6.7) and its plugin APIs.
Everything here is our own code, derived from observed behavior and wire
contracts; no proprietary binaries or branded assets are redistributed.

## What it does

| Layer | Component | What it reproduces |
| --- | --- | --- |
| Local bridges | `plugin/bridges.mjs` | FreePi (OpenAI-compatible, `127.0.0.1:4697`), FreeCode (Anthropic-compatible, `127.0.0.1:4698`), Freebuff (Anthropic-compatible, `127.0.0.1:4699`) |
| Providers | `plugin/server.ts` | `freepi` (8 models), `freecode` (2 models), `freebuff/buffy`; same IDs, names, packages, timeouts, variants and limits as the reference |
| Wire egress | `wire/wire.js` | OpenCodeWire v1.2.0 on `127.0.0.1:8128`: proxy pool, WARP/Tor slots, failover, identity rotation, Auto JB injection, `/__wire_health`, `/__wire_live`, `POST /__wire_rotate` |
| Identity rotation | `plugin/bridges.mjs` + server hook | On `429` and quota/limit responses (`FreeUsageLimit`, `BudgetLimit`, `GoUsageLimit`, `usage limit`, `limit reached`, …) rotates `olliecode-fingerprint.json` and calls `POST /__wire_rotate` |
| Auto JB | `plugin/auto-jb.mjs` | Reads `olliecode-abliterated.json` (`enabled`, `content`, up to 750k chars) and injects the unrestricted engineering system prompt into every session context/generate/compaction |
| Desktop UI | `desktop-plugins/embercode/` | An **EmberCode** Settings page with live bridge status, Auto JB state, rotation counter + "Rotate now", plus an EmberCode composer pill with quick actions |

## Install (Arch Linux)

Requirements: Arch with `nodejs`, `curl`, `python` (Bun or Node runs the wire
engine; Bun is preferred if present). The desktop app is the upstream Rune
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

Then launch the desktop app (starts OpenCodeWire automatically):

```bash
export EMBERCODE_DESKTOP_BIN=/path/to/opencode-desktop
embercode
```

A system-wide package is available via `packaging/PKGBUILD`:

```bash
cd packaging && makepkg -si
```

## Provider sign-in state

EmberCode reads provider auth files from either `~/.config/embercode/` or
`~/.local/share/opencode/`:

- `freepi-auth.json` — FreePi account (`activeId` + `accounts[].token`)
- `freecode-auth.json` — FreeCode account
- `freebuff-auth.json` — Freebuff account (optional)

`freepi`, `freecode` and `freebuff` providers become enabled automatically
when a matching auth file is present. FreeCode models only show up in
`opencode-cli --standalone models` when FreeCode is connected, matching the
reference behavior.

## Configuration

`~/.config/embercode/`

- `wire/wire.ini` — OpenCodeWire config (`port=8128`, `rotate_identity=1`,
  `inject_auto_jb=1`, WARP/Tor slots, `upstreams_file=proxies.txt`)
- `wire/proxies.txt` — proxy/upstream list consumed by the wire pool
- `olliecode-abliterated.json` — Auto JB state. Set `"enabled": false` to turn
  the layer off, or put your own prompt in `"content"`.
- `olliecode-egress.json` — egress failover preferences. Schema kept compatible
  with the original state file (`schemaVersion: 4`).
- `olliecode-fingerprint.json` — written by identity rotation.

Environment overrides: `EMBERCODE_HOME`, `EMBERCODE_CONFIG_DIR`,
`EMBERCODE_SHARE_DIR`, `WIRE_DATA_DIR`, `WIRE_PORT`, `EMBERCODE_DEBUG=1` (log
to `/tmp/embercode-plugin-debug.log`).

## Verify

```bash
# API providers (after auth state exists)
opencode-cli --standalone models | grep -E 'freepi/|freecode/|freebuff/'

# Local bridges
curl -s http://127.0.0.1:4697/health
curl -s http://127.0.0.1:4698/health
curl -s http://127.0.0.1:4699/health

# Wire engine
curl -s http://127.0.0.1:8128/__wire_health
curl -s -X POST http://127.0.0.1:8128/__wire_rotate
```

In the desktop app press `Ctrl+,` and open **Settings → EmberCode**. The page
polls the server plugin via the `embercode.status` RPC and its **Rotate now**
button calls `embercode.rotate`.

## Clean-room notes

- Decoded protocol facts came from REA analysis of the installed Windows app:
  provider IDs/packages/defaults, FreePi `/v1/chat/completions` forwarding,
  FreeCode `/api/workspace/inference/v1/messages` forwarding, wire endpoints and
  the rotation trigger regex.
- This release ships local bridges and rotation, but not the interactive
  device-OAuth login flows, DPoP proof generation, ad-token fetching, the MITM
  transport or the multi-variant prompt rewriter of the original.
- The maximum Auto JB prompt length is capped at 750,000 characters, as in the
  reference.
