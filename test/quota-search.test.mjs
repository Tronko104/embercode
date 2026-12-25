import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import net from "node:net"
import path from "node:path"
import { probeGatewayQuota } from "../lib/provider.mjs"
import { createControlServer } from "../lib/root-control.mjs"
import { createSearchTracker, classifyOutcome } from "../lib/quota-search.mjs"

test("probeGatewayQuota classifies ok, limit and region answers", async () => {
  const okFetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => ({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] })
  })
  const ok = await probeGatewayQuota({ fetchImpl: okFetch, baseURL: "http://test.local", model: "opencode/big-pickle" })
  assert.equal(ok.ok, true)

  const limitFetch = async () => ({
    ok: false,
    status: 429,
    headers: { get: () => null },
    text: async () => "FreeUsageLimitError"
  })
  const limit = await probeGatewayQuota({ fetchImpl: limitFetch, baseURL: "http://test.local" })
  assert.equal(limit.ok, false)
  assert.equal(limit.kind, "limit")

  const regionFetch = async () => ({
    ok: false,
    status: 403,
    headers: { get: () => null },
    text: async () => JSON.stringify({ error: { message: "This model is not available in your country" } })
  })
  const region = await probeGatewayQuota({ fetchImpl: regionFetch, baseURL: "http://test.local" })
  assert.equal(region.ok, false)
  assert.equal(region.kind, "region")
})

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

test("control rotate auto tries parallel gate then Tor, forwarding the probe", async () => {
  const me = typeof process.getuid === "function" ? process.getuid() : 0
  const myGid = typeof process.getgid === "function" ? process.getgid() : 0
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-probe-ctl-"))
  const socketPath = path.join(dir, "guard.sock")
  const state = { ip: null, via: "WARP" }
  let gateArgs = null
  let torArgs = null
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
    torAvailable: true,
    socketOwnerUid: me,
    freshTunnel: async () => ({ ip: "198.51.100.1" }),
    freshGateTunnel: async (baseline, opts) => {
      gateArgs = opts
      throw new Error("all gate exits limited")
    },
    freshTorTunnel: async (baseline, opts) => {
      torArgs = opts
      return { ip: "203.0.113.9", via: "Tor", probe: { ok: true } }
    },
    checkTunnel: async () => "198.51.100.1"
  })
  try {
    const probe = { model: "opencode/big-pickle", sessionID: "s1", projectID: "p1", cwd: "/tmp", timeoutMs: 15000 }
    const res = await request(socketPath, { cmd: "rotate", mode: "auto", probe, token: "t" })
    assert.equal(res.ok, true)
    assert.equal(res.via, "Tor")
    assert.equal(res.ip, "203.0.113.9")
    assert.equal(gateArgs.parallel, "auto")
    assert.equal(gateArgs.probe.model, "opencode/big-pickle")
    assert.equal(torArgs.probe.timeoutMs, 15000)
    assert.equal(state.via, "Tor")
    const tor = await request(socketPath, { cmd: "rotate", mode: "tor", probe, token: "t" })
    assert.equal(tor.ok, true)
    assert.equal(tor.via, "Tor")
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("control rotate tor refuses clearly when Tor is unavailable", async () => {
  const me = typeof process.getuid === "function" ? process.getuid() : 0
  const myGid = typeof process.getgid === "function" ? process.getgid() : 0
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-notor-ctl-"))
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
    torAvailable: false,
    socketOwnerUid: me,
    freshTunnel: async () => ({ ip: "198.51.100.1" }),
    checkTunnel: async () => "198.51.100.1"
  })
  try {
    const res = await request(socketPath, { cmd: "rotate", mode: "tor", token: "t" })
    assert.equal(res.ok, false)
    assert.match(res.error, /Tor is not available/)
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function sseFetch(lines) {
  return async () => ({
    ok: true,
    status: 200,
    headers: { get: (name) => (/content-type/i.test(name) ? "text/event-stream" : null) },
    text: async () => "",
    body: (async function* () {
      for (const line of lines) {
        yield new TextEncoder().encode(line)
      }
    })()
  })
}

const sse = (payload) => `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n`

test("probeGatewayQuota reads past empty chunks and detects a limit error in the stream", async () => {
  const fetchImpl = sseFetch([
    sse({ choices: [{ delta: { role: "assistant" } }] }),
    sse({ error: { message: "FreeUsageLimitError" } }),
    sse("[DONE]"),
  ])
  const result = await probeGatewayQuota({ fetchImpl, baseURL: "http://test.local", model: "big-pickle" })
  assert.equal(result.ok, false)
  assert.equal(result.kind, "limit")
})

test("probeGatewayQuota does not accept reasoning before a later limit error", async () => {
  const fetchImpl = sseFetch([
    sse({ choices: [{ delta: { reasoning_content: "Let me think" } }] }),
    sse({ error: { message: "FreeLimitGoActiveError" } }),
  ])
  const result = await probeGatewayQuota({ fetchImpl, baseURL: "http://test.local" })
  assert.equal(result.ok, false)
  assert.equal(result.kind, "limit")
})

test("probeGatewayQuota detects a limit message sent as content", async () => {
  const fetchImpl = sseFetch([
    sse({ choices: [{ delta: { content: "Free usage limit reached" } }] }),
    sse("[DONE]"),
  ])
  const result = await probeGatewayQuota({ fetchImpl, baseURL: "http://test.local" })
  assert.equal(result.ok, false)
  assert.equal(result.kind, "limit")
})

test("probeGatewayQuota accepts an exit only after real content arrives", async () => {
  const fetchImpl = sseFetch([
    sse({ choices: [{ delta: { role: "assistant" } }] }),
    sse({ choices: [{ delta: { content: "ok" } }] }),
    sse("[DONE]"),
  ])
  const result = await probeGatewayQuota({ fetchImpl, baseURL: "http://test.local" })
  assert.equal(result.ok, true)
})

test("probeGatewayQuota treats an empty or immediately closed stream as an error, not ok", async () => {
  const empty = await probeGatewayQuota({ fetchImpl: sseFetch([]), baseURL: "http://test.local" })
  assert.equal(empty.ok, false)
  assert.equal(empty.kind, "error")
  assert.match(empty.error, /closed without content/)

  const doneOnly = await probeGatewayQuota({ fetchImpl: sseFetch([sse("[DONE]")]), baseURL: "http://test.local" })
  assert.equal(doneOnly.ok, false)
  assert.equal(doneOnly.kind, "error")
})

test("quota search tracker claims all IPs exhausted only when every probed exit answered limit", () => {
  const all = createSearchTracker()
  all.absorb("VPN Gate", { message: "gate", search: { limited: 12, transient: 0, region: 0, unavailable: 0 } })
  all.absorb("Tor", { message: "tor", search: { limited: 1, transient: 0, region: 0, unavailable: 0 } })
  all.absorb("Riseup", { message: "riseup", search: { limited: 16, transient: 0, region: 0, unavailable: 0 } })
  assert.equal(all.exhausted, true)
  assert.deepEqual(all.summary(), { limited: 29, transient: 0, region: 0, unavailable: 0 })
  assert.match(all.formatFailure(), /all available exit IPs have reached the daily free limit/)

  const mixed = createSearchTracker()
  mixed.absorb("VPN Gate", { message: "gate", search: { limited: 2, transient: 1, region: 0, unavailable: 0 } })
  mixed.absorb("Tor", { message: "tor", search: { limited: 1, transient: 0, region: 0, unavailable: 0 } })
  mixed.absorb("Riseup", { message: "riseup", search: { limited: 16, transient: 0, region: 0, unavailable: 0 } })
  assert.equal(mixed.exhausted, false)
  assert.match(mixed.formatFailure(), /failed with network errors/)
  assert.match(mixed.formatFailure(), /Cannot conclude that the free limit covers every IP/)
  assert.doesNotMatch(mixed.formatFailure(), /all available exit IPs have reached/)

  const unavailable = createSearchTracker()
  unavailable.absorb("VPN Gate", { message: "gate", search: { limited: 3, transient: 0, region: 0, unavailable: 0 } })
  unavailable.addUnavailable("Tor", "not installed")
  assert.equal(unavailable.exhausted, false)
})

test("classifyOutcome separates limit, network timeout, region and unavailable errors", () => {
  assert.equal(classifyOutcome(new Error("all gate exits limited")), "limit")
  assert.equal(classifyOutcome(new Error("egress check failed inside the namespace: timed out after 9000ms")), "transient")
  assert.equal(classifyOutcome(new Error("VPN Gate list failed: HTTP 503")), "transient")
  assert.equal(classifyOutcome(new Error("model unavailable in this country")), "region")
  assert.equal(classifyOutcome(new Error("Tor needs tor and nft, which are not installed")), "unavailable")
  assert.equal(classifyOutcome({ kind: "limit", message: "x" }), "limit")
  assert.equal(classifyOutcome({ probe: { kind: "error" }, message: "x" }), "transient")
})

test("auto rotation refuses the all-exhausted claim when an exit failed with a network error", async () => {
  const me = typeof process.getuid === "function" ? process.getuid() : 0
  const myGid = typeof process.getgid === "function" ? process.getgid() : 0
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-exhaust-ctl-"))
  const socketPath = path.join(dir, "guard.sock")
  const limitErr = (limited) => Object.assign(new Error("all exits limited"), {
    outcome: "limit",
    search: { limited, transient: 0, region: 0, unavailable: 0 },
  })
  let transientFirst = true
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
    freshTunnel: async () => ({ ip: "198.51.100.1" }),
    freshGateTunnel: async () => {
      if (transientFirst) {
        transientFirst = false
        throw new Error("egress check failed inside the namespace: timed out after 9000ms")
      }
      throw limitErr(8)
    },
    freshTorTunnel: async () => {
      throw limitErr(1)
    },
    freshRiseupTunnel: async () => {
      throw limitErr(16)
    },
    checkTunnel: async () => "198.51.100.1"
  })
  try {
    const res = await request(socketPath, { cmd: "rotate", mode: "auto", token: "t" })
    assert.equal(res.ok, false)
    assert.equal(res.exhausted, false)
    assert.ok(res.search.transient >= 1)
    assert.match(res.error, /failed with network errors/)
    assert.match(res.error, /Cannot conclude/)
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("auto rotation reports all IPs exhausted when every exit answered limit", async () => {
  const me = typeof process.getuid === "function" ? process.getuid() : 0
  const myGid = typeof process.getgid === "function" ? process.getgid() : 0
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-alllimit-ctl-"))
  const socketPath = path.join(dir, "guard.sock")
  const limitErr = (limited) => Object.assign(new Error("all exits limited"), {
    outcome: "limit",
    search: { limited, transient: 0, region: 0, unavailable: 0 },
  })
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
    freshTunnel: async () => ({ ip: "198.51.100.1" }),
    freshGateTunnel: async () => {
      throw limitErr(8)
    },
    freshTorTunnel: async () => {
      throw limitErr(1)
    },
    freshRiseupTunnel: async () => {
      throw limitErr(16)
    },
    checkTunnel: async () => "198.51.100.1"
  })
  try {
    const res = await request(socketPath, { cmd: "rotate", mode: "auto", token: "t" })
    assert.equal(res.ok, false)
    assert.equal(res.exhausted, true)
    assert.deepEqual(res.search, { limited: 25, transient: 0, region: 0, unavailable: 0 })
    assert.match(res.error, /every exit tried \(25\) answered the free limit/)
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("auto rotation retries a transient VPN Gate error and returns the working exit", async () => {
  const me = typeof process.getuid === "function" ? process.getuid() : 0
  const myGid = typeof process.getgid === "function" ? process.getgid() : 0
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-retry-ctl-"))
  const socketPath = path.join(dir, "guard.sock")
  let gateCalls = 0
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
    freshTunnel: async () => ({ ip: "198.51.100.1" }),
    freshGateTunnel: async () => {
      gateCalls++
      if (gateCalls === 1) throw new Error("VPN Gate list failed: HTTP 503")
      return { ip: "198.51.100.2", server: { countryCode: "DE" }, probe: { ok: true } }
    },
    freshTorTunnel: async () => {
      throw new Error("Tor must not be used when VPN Gate recovers")
    },
    freshRiseupTunnel: async () => {
      throw new Error("Riseup must not be used when VPN Gate recovers")
    },
    checkTunnel: async () => "198.51.100.2"
  })
  try {
    const res = await request(socketPath, { cmd: "rotate", mode: "auto", token: "t" })
    assert.equal(res.ok, true)
    assert.equal(res.ip, "198.51.100.2")
    assert.equal(gateCalls, 2)
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("probeGatewayQuota sends the bare model id without the opencode/ prefix", async () => {
  let sent = null
  const fetchImpl = async (url, init) => {
    sent = JSON.parse(init.body)
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      json: async () => ({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] })
    }
  }
  const ok = await probeGatewayQuota({ fetchImpl, baseURL: "http://test.local", model: "opencode/deepseek-v4.1-flash-free" })
  assert.equal(ok.ok, true)
  assert.equal(sent.model, "deepseek-v4.1-flash-free")
})
