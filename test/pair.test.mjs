import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import net from "node:net"
import { spawn, spawnSync } from "node:child_process"
import { createNetOps } from "../lib/root-net.mjs"
import { createControlServer } from "../lib/root-control.mjs"
import { createOAuthForwarder } from "../lib/oauth-forward.mjs"
import { pairUsesRemote, pairServicePort, readServiceRegistration, PAIR_SERVICE_DEFAULT_PORT } from "../lib/cli.mjs"

const me = typeof process.getuid === "function" ? process.getuid() : 0
const myGid = typeof process.getgid === "function" ? process.getgid() : 0

function request(sock, payload) {
  return new Promise((resolve) => {
    const conn = net.createConnection(sock)
    let buffer = ""
    conn.on("connect", () => conn.write(JSON.stringify(payload) + "\n"))
    conn.on("data", (chunk) => {
      buffer += chunk.toString()
      if (buffer.includes("\n")) {
        conn.end()
        resolve(JSON.parse(buffer.split("\n")[0]))
      }
    })
    conn.on("error", (err) => resolve({ ok: false, error: err.message }))
  })
}

test("pair arguments are recognised and route to the fork binary unchanged", () => {
  assert.equal(pairUsesRemote(["pair", "--remote"]), true)
  assert.equal(pairUsesRemote(["pair", "--remote", "--yes"]), true)
  assert.equal(pairUsesRemote(["pair", "--yes"]), false)
  assert.equal(pairUsesRemote(["pair", "--url", "https://example.test"]), false)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-pair-"))
  const capture = path.join(tmp, "args.txt")
  const fake = path.join(tmp, "fake-fork")
  fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > "${capture}"\nexit 0\n`, { mode: 0o755 })
  try {
    const res = spawnSync(
      process.execPath,
      ["lib/launcher.mjs", "pair", "--remote", "--yes", "--url", "https://example.test"],
      {
        cwd: new URL("..", import.meta.url).pathname,
        encoding: "utf8",
        timeout: 20000,
        env: {
          ...process.env,
          HOME: tmp,
          EMBERCODE_NO_GUARD: "1",
          EMBERCODE_FORK_BIN: fake
        }
      }
    )
    assert.equal(res.status, 0, res.stderr || res.stdout)
    const args = fs.readFileSync(capture, "utf8").trim().split("\n")
    assert.deepEqual(args, ["pair", "--remote", "--yes", "--url", "https://example.test"])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("pair service port and registration are read from the fork XDG folders", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-pair-"))
  try {
    const env = {
      XDG_CONFIG_HOME: path.join(dir, "config"),
      XDG_STATE_HOME: path.join(dir, "state")
    }
    assert.equal(pairServicePort(env), PAIR_SERVICE_DEFAULT_PORT)
    fs.mkdirSync(path.join(env.XDG_CONFIG_HOME, "opencode"), { recursive: true })
    fs.writeFileSync(path.join(env.XDG_CONFIG_HOME, "opencode", "service.json"), JSON.stringify({ port: 51234 }))
    assert.equal(pairServicePort(env), 51234)
    fs.writeFileSync(path.join(env.XDG_CONFIG_HOME, "opencode", "service.json"), JSON.stringify({ port: 80 }))
    assert.equal(pairServicePort(env), PAIR_SERVICE_DEFAULT_PORT)
    assert.equal(readServiceRegistration(env), null)
    fs.mkdirSync(path.join(env.XDG_STATE_HOME, "opencode"), { recursive: true })
    fs.writeFileSync(
      path.join(env.XDG_STATE_HOME, "opencode", "service.json"),
      JSON.stringify({ pid: 4242, url: "http://127.0.0.1:51234", version: "0.5.24" })
    )
    assert.deepEqual(readServiceRegistration(env), { pid: 4242, url: "http://127.0.0.1:51234" })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the control socket forwards and closes the pairing port without the OAuth timer", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-pair-ctl-"))
  const socketPath = path.join(dir, "guard.sock")
  let opened = null
  let closed = null
  const fakeForward = {
    async open(port, options) {
      opened = { port, options }
      return { port }
    },
    close(port) {
      closed = port
      return true
    }
  }
  const control = await createControlServer({
    socketPath,
    token: "secret-token",
    uid: me,
    gid: myGid,
    user: "tester",
    userHome: dir,
    home: dir,
    root: dir,
    term: "xterm",
    lang: "C.UTF-8",
    xdg: "",
    baselineHostIps: [],
    state: { ip: null, via: "WARP" },
    gateAvailable: false,
    socketOwnerUid: me,
    oauthForward: fakeForward,
    freshTunnel: async () => ({ ip: "198.51.100.7" }),
    checkTunnel: async () => "198.51.100.7"
  })
  try {
    const fwd = await request(socketPath, { cmd: "pair-forward", port: 49374, token: "secret-token" })
    assert.deepEqual(fwd, { ok: true, port: 49374, host: "127.0.0.1" })
    assert.equal(opened.port, 49374)
    assert.equal(opened.options.ttlMs, 0)
    const oauth = await request(socketPath, { cmd: "oauth-forward", port: 49375, token: "secret-token" })
    assert.equal(oauth.ok, true)
    assert.equal(opened.port, 49375)
    assert.equal(opened.options, undefined)
    const closedRes = await request(socketPath, { cmd: "pair-close", port: 49374, token: "secret-token" })
    assert.deepEqual(closedRes, { ok: true, closed: true })
    assert.equal(closed, 49374)
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("OAuth forwarder accepts an explicit lifetime for pairing", async () => {
  const forwarder = createOAuthForwarder({
    BIN: { ip: "/bin/false", setpriv: "/bin/false" },
    NS: "none",
    NODE_BIN: "/usr/bin/node",
    HELPER_DIR: "/nonexistent",
    UID: 1000,
    GID: 1000
  })
  assert.equal(forwarder.size, 0)
  // Validation still protects privileged host ports before any context is needed.
  await assert.rejects(() => forwarder.open(80, { ttlMs: 0 }), /invalid OAuth callback port/)
})

test("guard cleanup kills processes left in the namespace before deleting it", async () => {
  const child = spawn("sleep", ["30"], { stdio: "ignore" })
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })))
  const calls = []
  const fakeSh = (cmd, args) => {
    calls.push({ cmd, args })
    if (cmd === "ip" && args[0] === "netns" && args[1] === "pids") {
      return { status: 0, stdout: `${child.pid}\n`, stderr: "" }
    }
    return { status: 0, stdout: "", stderr: "" }
  }
  const ops = createNetOps({
    sh: fakeSh,
    BIN: {},
    NS: "emb-test",
    IFACE: "embiface",
    UID: 1000,
    GID: 1000,
    NODE_BIN: "/usr/bin/node",
    EGRESS_CHECK: "/x/egress-check.mjs",
    WGCF: "/x/wgcf",
    WORK_BASE: "/tmp/embercode-test",
    TMP_BASE: "/tmp",
    OPENVPN: null
  })
  try {
    await ops.cleanupNamespace()
    const result = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve(null), 3000))])
    assert.ok(result, "namespace process was not killed")
    const pids = calls.findIndex((c) => c.cmd === "ip" && c.args[0] === "netns" && c.args[1] === "pids")
    const del = calls.findIndex((c) => c.cmd === "ip" && c.args[0] === "netns" && c.args[1] === "del")
    assert.ok(pids >= 0, "ip netns pids not called")
    assert.ok(del > pids, "processes must be killed before ip netns del")
  } finally {
    try {
      child.kill("SIGKILL")
    } catch {
      // already gone
    }
  }
})

test("wrapper, launcher and root helper wire pair inside the guard", () => {
  const cli = fs.readFileSync("lib/cli.mjs", "utf8")
  const launcher = fs.readFileSync("lib/launcher.mjs", "utf8")
  const control = fs.readFileSync("lib/root-control.mjs", "utf8")
  const net = fs.readFileSync("lib/root-net.mjs", "utf8")
  const guardCtx = fs.readFileSync("lib/guard-ctx.mjs", "utf8")
  const pairRoute = cli.indexOf('if (command === "pair") return await runPair')
  const folderError = cli.indexOf("folder not found")
  assert.ok(pairRoute > 0 && pairRoute < folderError, "pair must be handled before the folder check")
  assert.match(cli, /const child = spawn\(binary, args, \{ stdio: "inherit", cwd, env \}\)/)
  assert.match(cli, /cmd: "pair-forward", port/)
  assert.match(cli, /cmd: "pair-close", port/)
  assert.match(cli, /pairing server is running inside the guard/)
  assert.match(launcher, /if \(argv\[0\] === "pair"\) return await runGuarded\(argv\)/)
  assert.match(launcher, /embercode pair \[--remote\]/)
  assert.match(guardCtx, /control: \(payload, opts\) => requestControl\(payload, opts\)/)
  assert.match(control, /request\.cmd === "pair-forward"/)
  assert.match(control, /isPair \? \{ ttlMs: 0 \}/)
  assert.match(net, /"netns", "pids", NS/)
})

test("the CLI/TUI uses the 0.5.23 block wordmark and not the brackets logo", () => {
  const build = fs.readFileSync("scripts/build-fork.sh", "utf8")
  assert.doesNotMatch(build, /0012-embercode-brackets-logo\.patch/)
  assert.doesNotMatch(build, /▗█▖/)
  assert.ok(!fs.existsSync("fork/patches/0012-embercode-brackets-logo.patch"))
  assert.ok(!fs.existsSync("docs/logo.svg"))
  const polish = fs.readFileSync("fork/patches/0011-embercode-polish.patch", "utf8")
  assert.match(polish, /████████ ██████████ ████████ ████████ ████████/)
  assert.match(polish, /████████ ████████ ████████ ████████/)
  assert.doesNotMatch(polish, /▗█▖|▝█▘/)
  const layout = fs.readFileSync("lib/tui-layout.mjs", "utf8")
  assert.match(layout, /"                    ██                        "/)
  assert.match(layout, /export const LOGO_LEFT_WIDTH = 46/)
  assert.match(layout, /export const LOGO_RIGHT_WIDTH = 35/)
  assert.doesNotMatch(layout, /▗█▖|▝█▘/)
  const render = fs.readFileSync("lib/tui-render.mjs", "utf8")
  assert.match(render, /theme\.muted, theme\.background, false/)
  assert.doesNotMatch(render, /const word = LOGO_RIGHT\.filter/)
  const readme = fs.readFileSync("README.md", "utf8")
  assert.doesNotMatch(readme, /docs\/logo\.svg|▗█▖|▝█▘/)
  assert.match(readme, /0\.5\.23/)
  const arch = fs.readFileSync("docs/ARCHITECTURE.md", "utf8")
  assert.doesNotMatch(arch, /▗█▖|▝█▘|docs\/logo\.svg|bracket mark/)
  assert.match(arch, /46 columns/)
})
