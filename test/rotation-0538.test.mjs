import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createExitPool, nextUtcReset, msUntilUtcReset, parsePool } from "../lib/exit-pool.mjs"
import { computeGateBatchSize, computeTestConcurrency, computeTorParallelCount, readHostLoad } from "../lib/load-budget.mjs"
import { createControlServer } from "../lib/root-control.mjs"
import { createVpnGate } from "../lib/vpngate.mjs"
import {
  buildRunContinueArgs,
  isLimitMessage,
  quotaRecoveryMessage,
  quotaResetWaitMessage,
  startPoolFill,
  waitForUtcReset
} from "../lib/cli.mjs"

import net from "node:net"

function ask(sock, payload) {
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

function controlOpts(dir, overrides = {}) {
  const me = typeof process.getuid === "function" ? process.getuid() : 0
  const myGid = typeof process.getgid === "function" ? process.getgid() : 0
  return {
    socketPath: path.join(dir, "guard.sock"),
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
    state: { ip: "198.51.100.1", via: "WARP" },
    gateAvailable: true,
    torAvailable: true,
    riseupAvailable: true,
    socketOwnerUid: me,
    freshTunnel: async () => ({ ip: "198.51.100.1" }),
    freshGateTunnel: async () => ({ ip: "198.51.100.2", server: { ip: "2.2.2.2", countryCode: "DE" }, probe: { ok: true } }),
    freshTorTunnel: async () => ({ ip: "203.0.113.9", server: { countryCode: "" }, via: "Tor", probe: { ok: true } }),
    freshRiseupTunnel: async () => ({ ip: "198.51.100.11", server: { country: "Paris", countryCode: "" }, via: "Riseup", probe: { ok: true } }),
    checkTunnel: async () => "198.51.100.2",
    ...overrides
  }
}

test("load budget keeps tests at 8..16 parallel tunnels and scales VPN Gate only while the host is idle", () => {
  assert.equal(computeTestConcurrency({ load1: 0, cpus: 8, ready: 200 }), 16)
  assert.equal(computeTestConcurrency({ load1: 8, cpus: 8, ready: 200 }), 12)
  assert.equal(computeTestConcurrency({ load1: 20, cpus: 8, ready: 200 }), 8)
  assert.equal(computeTestConcurrency({ load1: 0, cpus: 8, ready: 5 }), 5)
  assert.ok(computeTestConcurrency({ load1: 20, cpus: 8, ready: 200 }) >= 8)
  assert.ok(computeTestConcurrency({ load1: 0, cpus: 16, ready: 200 }) <= 16)

  assert.equal(computeGateBatchSize({ batch: 1, load1: 0, cpus: 8 }), 20)
  assert.equal(computeGateBatchSize({ batch: 2, load1: 0, cpus: 8 }), 50)
  assert.equal(computeGateBatchSize({ batch: 3, load1: 0, cpus: 8 }), 200)
  // Busy machine: do not scale to 50/200, fall back to 20.
  assert.equal(computeGateBatchSize({ batch: 2, load1: 20, cpus: 8 }), 20)
  assert.equal(computeGateBatchSize({ batch: 3, load1: 8, cpus: 8 }), 50)
  assert.equal(computeGateBatchSize({ batch: 3, load1: 20, cpus: 8 }), 20)
  assert.equal(computeGateBatchSize({ batch: 2, load1: 9, cpus: 8 }), 20)

  // Tor tries several exits in parallel, fewer on a busy host.
  assert.ok(computeTorParallelCount({ load1: 0, cpus: 8 }) >= 4)
  assert.ok(computeTorParallelCount({ load1: 0, cpus: 8 }) <= 8)
  assert.equal(computeTorParallelCount({ load1: 30, cpus: 8 }), 4)
  const load = readHostLoad({ loadavg: [2, 1, 1], cpus: 4 })
  assert.equal(load.perCpu, 0.5)
})

test("exit pool is persistent, scoped to the UTC day and drops entries after the daily reset", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-pool-"))
  const file = path.join(dir, "exit-pool.json")
  let now = Date.parse("2026-12-25T10:00:00Z")
  const pool = createExitPool({ file, now: () => now })
  assert.equal(pool.add({ ip: "203.0.113.10", via: "VPN Gate", server: { ip: "2.2.2.2", countryCode: "DE" } }), true)
  assert.equal(pool.add({ ip: "203.0.113.10", via: "VPN Gate" }), false)
  assert.equal(pool.add({ ip: "203.0.113.11", via: "Tor", server: null }), true)
  assert.equal(pool.add({ ip: "not-an-ip", via: "Tor" }), false)
  assert.equal(pool.size, 2)
  const raw = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.equal(raw.day, "2026-12-25")
  assert.equal(raw.entries.length, 2)
  assert.equal(raw.entries[0].day, "2026-12-25")
  assert.equal(fs.statSync(file).mode & 0o077, 0)

  // A new process on the same day reads the pool back.
  const sameDay = createExitPool({ file, now: () => now })
  assert.deepEqual(
    sameDay.entries().map((e) => e.ip),
    ["203.0.113.10", "203.0.113.11"]
  )
  assert.equal(sameDay.remove("203.0.113.10"), true)
  assert.deepEqual(
    sameDay.entries().map((e) => e.ip),
    ["203.0.113.11"]
  )

  // After 00:00 UTC the old entries are invalid and discarded automatically.
  now = Date.parse("2026-12-26T00:00:01Z")
  assert.equal(createExitPool({ file, now: () => now }).size, 0)
  const parsed = parsePool(raw, now)
  assert.deepEqual(parsed, [])
  // Reusing the same instance also clears on the day change.
  const liveFile = path.join(dir, "live-pool.json")
  now = Date.parse("2026-12-25T23:59:00Z")
  const live = createExitPool({ file: liveFile, now: () => now })
  live.add({ ip: "203.0.113.12", via: "VPN Gate" })
  assert.equal(live.size, 1)
  now = Date.parse("2026-12-26T00:00:05Z")
  assert.equal(live.size, 0)
  assert.deepEqual(JSON.parse(fs.readFileSync(liveFile, "utf8")).entries, [])
  assert.equal(nextUtcReset(Date.parse("2026-12-25T23:30:00Z")), Date.parse("2026-12-26T00:00:00Z"))
  assert.equal(msUntilUtcReset(Date.parse("2026-12-25T23:30:00Z")), 30 * 60 * 1000)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("control auto rotation uses pooled exits before opening new tunnels and drops dead pool entries", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-pool-ctl-"))
  const now = Date.now()
  fs.writeFileSync(
    path.join(dir, "exit-pool.json"),
    JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      entries: [
        { ip: "203.0.113.50", via: "VPN Gate", addedAt: now, day: new Date(now).toISOString().slice(0, 10), server: { ip: "5.5.5.5" } },
        { ip: "203.0.113.51", via: "Tor", addedAt: now, day: new Date(now).toISOString().slice(0, 10), server: null }
      ]
    })
  )
  const calls = []
  const control = await createControlServer(
    controlOpts(dir, {
      freshGateTunnel: async (baseline, opts) => {
        calls.push({ kind: "gate", opts })
        if (opts.onlyPreferred) throw new Error("VPN Gate server gone")
        throw new Error("fresh gate should not be needed")
      },
      freshTorTunnel: async (baseline, opts) => {
        calls.push({ kind: "tor", opts })
        assert.equal(opts.preferredIp, "203.0.113.51")
        return { ip: "203.0.113.51", server: { country: "", countryCode: "" }, via: "Tor", probe: { ok: true } }
      }
    })
  )
  try {
    const res = await ask(controlOpts(dir).socketPath, {
      cmd: "rotate",
      mode: "auto",
      probe: { model: "big-pickle", cwd: "/tmp" },
      token: "t"
    })
    assert.equal(res.ok, true)
    assert.equal(res.via, "Tor")
    assert.equal(res.ip, "203.0.113.51")
    assert.equal(calls[0].kind, "gate")
    assert.equal(calls[0].opts.onlyPreferred, true)
    assert.deepEqual(calls[0].opts.preferredServerIps, ["5.5.5.5"])
    assert.equal(calls[1].kind, "tor")
    const pool = createExitPool({ file: path.join(dir, "exit-pool.json") })
    assert.deepEqual(
      pool.entries().map((e) => e.ip),
      []
    )
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("control auto rotation saves extra ok exits from a parallel round into the pool", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-extras-ctl-"))
  const control = await createControlServer(
    controlOpts(dir, {
      freshGateTunnel: async () => ({
        ip: "198.51.100.77",
        server: { ip: "7.7.7.7", countryCode: "FR", country: "France" },
        probe: { ok: true },
        extras: [
          { ip: "198.51.100.78", via: "VPN Gate", server: { ip: "8.8.8.8", countryCode: "DE" } },
          { ip: "198.51.100.79", via: "VPN Gate", server: { ip: "9.9.9.9", countryCode: "NL" } }
        ]
      })
    })
  )
  try {
    const res = await ask(controlOpts(dir).socketPath, {
      cmd: "rotate",
      mode: "auto",
      probe: { model: "big-pickle", cwd: "/tmp" },
      token: "t"
    })
    assert.equal(res.ok, true)
    const pool = createExitPool({ file: path.join(dir, "exit-pool.json") })
    assert.deepEqual(
      pool.entries().map((e) => e.ip),
      ["198.51.100.78", "198.51.100.79"]
    )
    assert.equal(pool.entries()[0].via, "VPN Gate")
    assert.equal(pool.entries()[0].server.ip, "8.8.8.8")
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("pool-fill probes in the background and never queues the active exit", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-fill-ctl-"))
  let fillCalls = 0
  const control = await createControlServer(
    controlOpts(dir, {
      fillPool: async (baseline, { probe }) => {
        fillCalls++
        assert.equal(probe.model, "big-pickle")
        return [
          { ip: "198.51.100.1", via: "VPN Gate", server: { ip: "1.1.1.1" } },
          { ip: "198.51.100.88", via: "Tor", server: null }
        ]
      }
    })
  )
  try {
    const res = await ask(controlOpts(dir).socketPath, {
      cmd: "pool-fill",
      probe: { model: "big-pickle", cwd: "/tmp" },
      token: "t"
    })
    assert.equal(res.ok, true)
    assert.equal(res.added, 1)
    assert.equal(fillCalls, 1)
    const pool = createExitPool({ file: path.join(dir, "exit-pool.json") })
    assert.deepEqual(
      pool.entries().map((e) => e.ip),
      ["198.51.100.88"]
    )
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("VPN Gate list unreachable stays distinct from every exit answering the free limit", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-unreach-ctl-"))
  const control = await createControlServer(
    controlOpts(dir, {
      freshGateTunnel: async () => {
        throw new Error("VPN Gate list failed: HTTP 503")
      },
      freshTorTunnel: async () => {
        throw new Error("egress check failed inside the namespace: timed out")
      },
      freshRiseupTunnel: async () => {
        throw new Error("Riseup gateway list failed: HTTP 503")
      }
    })
  )
  try {
    const res = await ask(controlOpts(dir).socketPath, {
      cmd: "rotate",
      mode: "auto",
      probe: { model: "big-pickle", cwd: "/tmp" },
      token: "t"
    })
    assert.equal(res.ok, false)
    assert.equal(res.exhausted, false)
    assert.equal(res.search.limited, 0)
    assert.ok(res.search.transient > 0)
    assert.match(res.error, /failed with network errors/)
    assert.match(res.error, /Cannot conclude/)
    assert.doesNotMatch(res.error, /every exit tried .* answered the free limit/)
    const unlimited = quotaRecoveryMessage({ allLimited: false, detail: res.error })
    assert.match(unlimited.status, /Some exits failed with network errors/)
  } finally {
    await new Promise((resolve) => control.server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("createVpnGate onlyPreferred returns only the pinned server and fails when it is gone", async () => {
  const make = (host, ip) => {
    const cols = new Array(15).fill("")
    cols[0] = host
    cols[1] = ip
    cols[2] = "1000"
    cols[5] = "Germany"
    cols[6] = "DE"
    cols[14] = Buffer.from(`client\nremote ${host} 1194\n<ca>\nAAAA\n</ca>\n`).toString("base64")
    return cols.join(",")
  }
  const csv = [make("a", "1.1.1.1"), make("b", "2.2.2.2")].join("\n")
  const gate = createVpnGate({ fetchList: async () => csv })
  const batch = await gate.nextBatch(5, [], ["2.2.2.2"], true)
  assert.deepEqual(
    batch.map((s) => s.ip),
    ["2.2.2.2"]
  )
  await assert.rejects(() => gate.nextBatch(5, [], ["9.9.9.9"], true), /no VPN Gate server left/i)
})

test("reset wait message clearly says it is waiting for the 00:00 UTC reset and restarts automatically", () => {
  const now = Date.parse("2026-12-25T23:30:00Z")
  const msg = quotaResetWaitMessage(now)
  assert.match(msg.status, /waiting for the daily reset at 00:00 UTC/)
  assert.match(msg.status, /2026-12-26T00:00:00Z/)
  assert.match(msg.status, /restart automatically/)
  assert.match(msg.notify, /waiting for the 00:00 UTC reset/)
  assert.equal(msg.waitMs, 30 * 60 * 1000)
})

test("waitForUtcReset sleeps until 00:00 UTC and can be stopped with Ctrl+C", async () => {
  let now = Date.parse("2026-12-25T23:59:50Z")
  const sleeps = []
  const reached = await waitForUtcReset({
    now: () => now,
    marginMs: 5000,
    sleep: async (ms) => {
      sleeps.push(ms)
      now += ms
    }
  })
  assert.equal(reached, true)
  assert.ok(now >= Date.parse("2026-12-26T00:00:05Z"))
  assert.ok(sleeps.length >= 1)
  let stop = false
  const stopped = await waitForUtcReset({
    now: () => Date.parse("2026-12-25T23:00:00Z"),
    shouldStop: () => stop,
    sleep: async () => {
      stop = true
    }
  })
  assert.equal(stopped, false)
})

test("embercode run auto-recovers from a free limit and continues, and both modes fill the pool at startup", () => {
  const cli = fs.readFileSync("lib/cli.mjs", "utf8")
  assert.equal(isLimitMessage("Free usage limit reached"), true)
  assert.equal(isLimitMessage("FreeUsageLimitError"), true)
  assert.equal(isLimitMessage("network timeout"), false)
  assert.deepEqual(buildRunContinueArgs(), ["run", "--standalone", "--continue", "continue"])
  // Startup background pool fill in TUI and run.
  assert.ok((cli.match(/startPoolFill\(guard, \{ model:/g) || []).length >= 2)
  // run watches stderr and rotates before resuming with "continue".
  assert.match(cli, /stderr\?\.on\("data"/)
  assert.match(cli, /if \(isLimitMessage\(tail\)\) reason = "limit"/)
  assert.match(cli, /rotated = await guard\.rotate\(\{/)
  assert.match(cli, /args = buildRunContinueArgs\(\)/)
  // TUI waits for reset when every exit answered limit instead of stopping.
  assert.match(cli, /else if \(allLimited && reason === "limit"\)/)
  assert.match(cli, /const wait = quotaResetWaitMessage\(\)/)
  assert.match(cli, /const reached = await waitForUtcReset/)
  assert.match(cli, /daily reset at 00:00 UTC reached; reopening the session/)
  // run also waits for the daily reset when every exit answered limit.
  assert.match(cli, /if \(allLimited && reason === "limit" && !giveUp\)/)
  assert.match(cli, /daily reset at 00:00 UTC reached; resuming with "continue"/)
  // Mixed/transient failures still stop with an honest message.
  assert.match(cli, /quotaRecoveryMessage\(\{ allLimited, detail: lastProblem \}\)/)
})

test("startPoolFill sends a non-blocking pool-fill control request", async () => {
  let sent = null
  const guard = {
    active: true,
    control: (payload) => {
      sent = payload
      return new Promise(() => {})
    }
  }
  startPoolFill(guard, { model: "opencode/big-pickle", cwd: "/proj" })
  assert.equal(sent.cmd, "pool-fill")
  assert.equal(sent.probe.model, "big-pickle")
  assert.equal(sent.probe.cwd, "/proj")
  assert.equal(startPoolFill({ active: false }, { model: "x" }), null)
})

test("root network code applies load-aware batch sizes, 8-16 test workers, parallel Tor and isolated pool probes", () => {
  const src = fs.readFileSync("lib/root-net.mjs", "utf8")
  assert.match(src, /computeGateBatchSize\(\{ batch, \.\.\.readHostLoad\(\) \}\)/)
  assert.match(src, /computeTestConcurrency\(\{ \.\.\.readHostLoad\(\), ready: ready\.length \}\)/)
  assert.match(src, /function probeGateIsolated\(/)
  assert.match(src, /function probeTorCandidates\(/)
  assert.match(src, /async function fillPool\(/)
  assert.match(src, /onlyPreferred/)
  assert.match(src, /collectExtras/)
  // The isolated background probe must not remove the active guard tunnels.
  const start = src.indexOf("async function probeGateIsolated(")
  const end = src.indexOf("async function probeTorCandidates(")
  const isolated = src.slice(start, end)
  assert.doesNotMatch(isolated, /removeTorTunnel|removeGateTunnel|removeRiseupTunnel|deleteTunnelInNamespace/)
  const control = fs.readFileSync("lib/root-control.mjs", "utf8")
  assert.match(control, /parallel: computeTorParallelCount\(readHostLoad\(\)\)/)
  assert.match(control, /const pooled = pool\.entries\(\)/)
  assert.match(control, /saveExtras\(gateResult, "VPN Gate"\)/)
  // Root helper installs the new modules on the target machine.
  const helper = fs.readFileSync("lib/launcher-env.mjs", "utf8")
  assert.match(helper, /"load-budget\.mjs"/)
  assert.match(helper, /"exit-pool\.mjs"/)
  const installer = fs.readFileSync("scripts/install-root-helper.sh", "utf8")
  assert.match(installer, /load-budget\.mjs exit-pool\.mjs/)
  const rootHelper = fs.readFileSync("lib/root-helper.mjs", "utf8")
  assert.match(rootHelper, /exit-pool\.json/)
  assert.match(rootHelper, /fillPool,\s*exitPoolFile: EXIT_POOL_FILE/)
})
