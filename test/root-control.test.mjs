import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import net from "node:net"
import path from "node:path"
import { createControlServer, makeChildEnv } from "../lib/root-control.mjs"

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

test("the guarded child env uses the real egress backend and country from state", () => {
  const base = {
    user: "tester",
    userHome: "/home/tester",
    home: "/home/tester/.embercode",
    root: "/repo",
    term: "xterm",
    lang: "C.UTF-8",
    socketPath: "/tmp/guard.sock",
    token: "t",
    gateAvailable: true,
    state: { via: "Tor", country: "IT", server: { host: "exit" } }
  }
  const env = makeChildEnv(base, "198.51.100.1", ["192.0.2.1"])
  assert.equal(env.EMBERCODE_EGRESS_VIA, "Tor")
  assert.equal(env.EMBERCODE_EGRESS_COUNTRY, "IT")
  assert.equal(env.EMBERCODE_EGRESS_SERVER, JSON.stringify({ host: "exit" }))
  const fallback = makeChildEnv({ ...base, state: {} }, "198.51.100.2", [])
  assert.equal(fallback.EMBERCODE_EGRESS_VIA, "WARP")
  assert.equal(fallback.EMBERCODE_EGRESS_COUNTRY, "")
})

test("the control server enforces the token and handles rotate/check", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-ctl-test-"))
  const socketPath = path.join(dir, "guard.sock")
  const state = { ip: null, via: "WARP" }
  let gateCalls = 0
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
    state,
    gateAvailable: true,
    socketOwnerUid: me,
    freshTunnel: async () => ({ ip: "198.51.100.7" }),
    freshGateTunnel: async () => {
      gateCalls++
      return { ip: "198.51.100.8" }
    },
    checkTunnel: async () => "198.51.100.7"
  })
  try {
    const bad = await request(socketPath, { cmd: "check", token: "wrong" })
    assert.equal(bad.ok, false)
    assert.match(bad.error, /authentication failed/)
    const unknown = await request(socketPath, { cmd: "nope", token: "secret-token" })
    assert.equal(unknown.ok, false)
    assert.match(unknown.error, /unknown command/)
    const warp = await request(socketPath, { cmd: "rotate", mode: "warp", token: "secret-token" })
    assert.equal(warp.ok, true)
    assert.equal(warp.ip, "198.51.100.7")
    assert.equal(warp.via, "WARP")
    assert.equal(state.ip, "198.51.100.7")
    const gate = await request(socketPath, { cmd: "rotate", mode: "gate", token: "secret-token" })
    assert.equal(gate.ok, true)
    assert.equal(gate.ip, "198.51.100.8")
    assert.equal(gate.via, "VPN Gate")
    assert.equal(gateCalls, 1)
    const check = await request(socketPath, { cmd: "check", token: "secret-token" })
    assert.equal(check.ok, true)
    assert.equal(check.ip, "198.51.100.7")
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the control server routes host update, version check and readiness commands", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-ctl-test-"))
  const socketPath = path.join(dir, "guard.sock")
  const calls = []
  const control = await createControlServer({
    socketPath,
    token: "t",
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
    freshTunnel: async () => ({ ip: "198.51.100.9" }),
    checkTunnel: async () => "198.51.100.9",
    update: async (version) => {
      calls.push(["update", version])
      return { version, helperUpdated: true }
    },
    checkUpdate: async () => "0.5.36",
    checkReady: async (version) => {
      calls.push(["ready", version])
      return version === "0.5.36"
    }
  })
  try {
    const latest = await request(socketPath, { cmd: "update-check", token: "t" })
    assert.deepEqual(latest, { ok: true, latest: "0.5.36" })
    const ready = await request(socketPath, { cmd: "update-ready", version: "0.5.36", token: "t" })
    assert.deepEqual(ready, { ok: true, ready: true })
    const notReady = await request(socketPath, { cmd: "update-ready", version: "0.5.35", token: "t" })
    assert.deepEqual(notReady, { ok: true, ready: false })
    const applied = await request(socketPath, { cmd: "update", version: "0.5.36", token: "t" })
    assert.deepEqual(applied, { ok: true, version: "0.5.36", helperUpdated: true })
    assert.deepEqual(calls, [["ready", "0.5.36"], ["ready", "0.5.35"], ["update", "0.5.36"]])
    const badToken = await request(socketPath, { cmd: "update", version: "0.5.36", token: "wrong" })
    assert.equal(badToken.ok, false)
    assert.match(badToken.error, /authentication failed/)
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the control server reports VPN Gate as unavailable when openvpn is missing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-ctl-test-"))
  const socketPath = path.join(dir, "guard.sock")
  const control = await createControlServer({
    socketPath,
    token: "t",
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
    freshTunnel: async () => ({ ip: "198.51.100.9" }),
    freshGateTunnel: async () => ({ ip: "198.51.100.10" }),
    checkTunnel: async () => "198.51.100.9"
  })
  try {
    const res = await request(socketPath, { cmd: "rotate", mode: "gate", token: "t" })
    assert.equal(res.ok, false)
    assert.match(res.error, /not available/i)
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("auto rotation tries VPN Gate and Tor before a Riseup gateway", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-ctl-test-"))
  const socketPath = path.join(dir, "guard.sock")
  let riseupCalls = 0
  let gateCalls = 0
  let torCalls = 0
  const control = await createControlServer({
    socketPath,
    token: "t",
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
    gateAvailable: true,
    torAvailable: true,
    riseupAvailable: true,
    socketOwnerUid: me,
    freshTunnel: async () => ({ ip: "198.51.100.9" }),
    freshGateTunnel: async () => {
      gateCalls++
      throw new Error("all gate exits limited")
    },
    freshTorTunnel: async () => {
      torCalls++
      throw new Error("all tor exits limited")
    },
    freshRiseupTunnel: async (baseline, opts) => {
      riseupCalls++
      assert.equal(opts.probe.model, "deepseek-v4.1-flash-free")
      return { ip: "198.51.100.11", server: { country: "Paris", countryCode: "" }, via: "Riseup", probe: { ok: true } }
    },
    checkTunnel: async () => "198.51.100.11"
  })
  try {
    const res = await request(socketPath, {
      cmd: "rotate",
      mode: "auto",
      probe: { model: "deepseek-v4.1-flash-free", sessionID: "s", projectID: "p", cwd: "/tmp", timeoutMs: 20000 },
      token: "t"
    })
    assert.equal(res.ok, true)
    assert.equal(res.via, "Riseup")
    assert.equal(res.ip, "198.51.100.11")
    assert.equal(gateCalls, 1)
    assert.equal(torCalls, 1)
    assert.equal(riseupCalls, 1)
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("OAuth callback forwarding does not wait for a pending rotation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-ctl-test-"))
  const socketPath = path.join(dir, "guard.sock")
  const opened = []
  const closed = []
  const control = await createControlServer({
    socketPath,
    token: "t",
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
    oauthForward: {
      open: async (port) => {
        opened.push(port)
        if (Number(port) === 41235) throw new Error("host port 41235 is already in use")
        return { port }
      },
      close: (port) => {
        closed.push(port)
        return true
      }
    },
    freshTunnel: async () => {
      await new Promise((r) => setTimeout(r, 400))
      return { ip: "198.51.100.12" }
    },
    freshGateTunnel: async () => ({ ip: "198.51.100.13" }),
    checkTunnel: async () => "198.51.100.12"
  })
  try {
    const rotatePromise = request(socketPath, { cmd: "rotate", mode: "warp", token: "t" })
    const started = Date.now()
    const openedRes = await request(socketPath, { cmd: "oauth-forward", port: 41234, token: "t" })
    const elapsed = Date.now() - started
    assert.equal(openedRes.ok, true)
    assert.equal(openedRes.port, 41234)
    assert.deepEqual(opened, [41234])
    assert.ok(elapsed < 300, `oauth-forward waited ${elapsed}ms behind a rotation`)
    const closedRes = await request(socketPath, { cmd: "oauth-close", port: 41234, token: "t" })
    assert.equal(closedRes.ok, true)
    assert.equal(closedRes.closed, true)
    assert.deepEqual(closed, [41234])
    const busy = await request(socketPath, { cmd: "oauth-forward", port: 41235, token: "t" })
    assert.equal(busy.ok, false)
    assert.match(busy.error, /already in use/)
    const bad = await request(socketPath, { cmd: "oauth-forward", port: 41234, token: "wrong" })
    assert.equal(bad.ok, false)
    assert.match(bad.error, /authentication failed/)
    const rotate = await rotatePromise
    assert.equal(rotate.ok, true)
    assert.equal(rotate.ip, "198.51.100.12")
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the control server reports OAuth forwarding as unavailable without the forwarder", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-ctl-test-"))
  const socketPath = path.join(dir, "guard.sock")
  const control = await createControlServer({
    socketPath,
    token: "t",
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
    freshTunnel: async () => ({ ip: "198.51.100.9" }),
    checkTunnel: async () => "198.51.100.9"
  })
  try {
    const res = await request(socketPath, { cmd: "oauth-forward", port: 41234, token: "t" })
    assert.equal(res.ok, false)
    assert.match(res.error, /not available/)
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("auto rotation marks the exhausted current IP as burned and returns server metadata", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-ctl-burn-"))
  const socketPath = path.join(dir, "guard.sock")
  const burned = []
  const state = { ip: "198.51.100.30", via: "VPN Gate", server: { ip: "203.0.113.30", countryCode: "IT" } }
  const control = await createControlServer({
    socketPath,
    token: "t",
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
    state,
    gateAvailable: true,
    socketOwnerUid: me,
    markBurned: (...values) => burned.push(...values.filter(Boolean)),
    freshGateTunnel: async () => ({
      ip: "198.51.100.31",
      server: { ip: "203.0.113.31", countryCode: "DE", country: "Germany" },
      probe: { ok: true }
    }),
    checkTunnel: async () => "198.51.100.31"
  })
  try {
    const res = await request(socketPath, { cmd: "rotate", mode: "auto", burnCurrent: true, token: "t" })
    assert.equal(res.ok, true)
    assert.equal(res.ip, "198.51.100.31")
    assert.equal(res.server.ip, "203.0.113.31")
    assert.deepEqual(burned, ["198.51.100.30", "203.0.113.30"])
    assert.equal(state.server.ip, "203.0.113.31")
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
