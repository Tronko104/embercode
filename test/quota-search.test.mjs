import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import net from "node:net"
import path from "node:path"
import { probeGatewayQuota } from "../lib/provider.mjs"
import { createControlServer } from "../lib/root-control.mjs"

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
