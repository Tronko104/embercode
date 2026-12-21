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
lib/launcher.mjs           decides the command; downloads wgcf, asks sudo, starts the root helper
lib/root-helper.mjs        (root, via sudo) creates namespace + WARP tunnel, handles rotation, launches the CLI
lib/egress-check.mjs       egress IP check run inside the namespace
lib/warp.mjs               wgcf (WARP registration), profile, IP verification
lib/guard-ctx.mjs          CLI side: talks to the root helper for /hop and automatic rotations
lib/cli.mjs                commands: TUI, run, models, hop, --guard-self-test
lib/agent.mjs              agent loop, tool calls, rotation/fallback
lib/provider.mjs           OpenAI-compatible client: SSE streaming, tool calls, errors
lib/tools.mjs              read_file, write_file, edit_file, list_dir, grep, bash
lib/tui.mjs                terminal interface
scripts/install.sh         installation into ~/.local
bin/wgcf                   downloaded on first run (not in the archive)
```

## Startup flow

1. `embercode` → `bin/embercode` → `lib/launcher.mjs`.
2. Local commands (`--version`, `help`, `doctor`) do not open a tunnel and do not talk to OpenCode.
3. For TUI, `run`, `models`, `hop`:
   - check system commands (`ip`, `wg`, `sudo`), download `wgcf` if missing;
   - `sudo -v` asks for the password (once), then launches `sudo -n env ... node lib/root-helper.mjs ...`.
4. `root-helper.mjs`, as root:
   - reads the local IP from routing (baseline, no traffic in the network);
   - creates the network namespace `embercode-<pid>-<rand>` with `ip netns add`;
   - registers a **new WARP identity** with `wgcf`, resolves the endpoint and creates the WireGuard interface on the **host network** (init namespace) with `ip link add ... type wireguard` + `wg setconf`;
   - moves the interface into the isolated namespace (`ip link set ... netns NS`): from this moment the tunnel's encrypted UDP socket lives on the host network (where it has connectivity), while the interface and the plaintext packets are only in the namespace;
   - configures WARP addresses, MTU, `up`, default route and `lo` inside the namespace; no other interface;
   - verifies the egress IP by running `egress-check.mjs` inside the namespace as a normal user: if it matches the home IP the attempt fails and is retried (up to 3);
   - starts a control socket for rotation requests, reachable by the user running the CLI;
   - launches the CLI inside the namespace: `ip netns exec NS unshare --mount bash -c '... mount --bind resolv.conf /etc/resolv.conf; exec setpriv --reuid UID --regid GID --init-groups node lib/cli.mjs ...'`;
   - waits for the CLI to end, then deletes the namespace and removes the socket.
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

- No automated test suite is shipped in this repository yet; `npm test` runs `node --test` and currently finds no test files.
- `embercode doctor --net`: real tunnel check (only on a machine with `ip`/`wg`/`sudo`).
- TUI and agent were tested in a pty against a mock server.
