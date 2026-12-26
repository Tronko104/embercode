import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createGuardLog, withTimeout } from "../lib/guard-log.mjs"
import { probeGatewayQuota } from "../lib/provider.mjs"
import { startPoolFill, notifyUiReady } from "../lib/cli.mjs"
import { HELPER_FILES } from "../lib/launcher-env.mjs"

function listFromInstaller() {
  const script = fs.readFileSync("scripts/install-root-helper.sh", "utf8")
  const match = /^FILES="([^"]+)"/m.exec(script)
  assert.ok(match, "FILES missing from scripts/install-root-helper.sh")
  return match[1].split(/\s+/).filter(Boolean)
}

test("guard-log writes timestamped lines to ~/.embercode/logs/gateway.log and echoes in debug mode", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-glog-"))
  try {
    const echoed = []
    const glog = createGuardLog({ home: dir, debug: true, stderr: (text) => echoed.push(text) })
    assert.equal(glog.file, path.join(dir, "logs", "gateway.log"))
    glog.log("warp", "attempt 1/3: starting")
    glog.log("probe", "start ns=test timeout=9000ms")
    const text = fs.readFileSync(glog.file, "utf8").split("\n").filter(Boolean)
    assert.equal(text.length, 2)
    assert.match(text[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[guard\] warp: attempt 1\/3: starting$/)
    assert.match(text[1], /\[guard\] probe: start ns=test timeout=9000ms$/)
    assert.equal(echoed.length, 2)
    assert.match(echoed[0], /warp: attempt 1\/3: starting/)

    // Normal mode logs to file only, no stderr noise.
    const quiet = []
    const quietLog = createGuardLog({ home: dir, debug: false, stderr: (t) => quiet.push(t) })
    quietLog.log("namespace", "created")
    assert.equal(quiet.length, 0)
    assert.equal(fs.readFileSync(glog.file, "utf8").trim().split("\n").length, 3)

    // A symlink at the log path is never followed.
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-glog2-"))
    try {
      fs.mkdirSync(path.join(dir2, "logs"), { recursive: true })
      const target = path.join(dir2, "target.txt")
      fs.writeFileSync(target, "keep\n")
      fs.symlinkSync(target, path.join(dir2, "logs", "gateway.log"))
      const refused = createGuardLog({ home: dir2, debug: false })
      refused.log("warp", "should not follow symlink")
      assert.equal(fs.readFileSync(target, "utf8"), "keep\n")
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("withTimeout rejects a hung promise and reports the timeout through the guard log", async () => {
  const lines = []
  const log = (phase, message) => lines.push(`${phase}: ${message}`)
  const started = Date.now()
  await assert.rejects(() => withTimeout(new Promise(() => {}), 60, "quota probe in testns", log), /quota probe in testns timed out after 60ms/)
  assert.ok(Date.now() - started < 1000)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /timeout: quota probe in testns timed out after 60ms/)
  assert.equal(await withTimeout(Promise.resolve(42), 100, "x", log), 42)
})

test("quota probe has a hard overall timeout even when the stream never yields content or ignores abort", async () => {
  const hangingFetch = () =>
    Promise.resolve({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "text/event-stream" }),
      body: {
        [Symbol.asyncIterator]() {
          return { next: () => new Promise(() => {}) }
        }
      },
      text: async () => "",
      json: async () => ({})
    })
  const started = Date.now()
  const result = await probeGatewayQuota({
    model: "big-pickle",
    timeoutMs: 150,
    fetchImpl: hangingFetch
  })
  const elapsed = Date.now() - started
  assert.equal(result.ok, false)
  assert.equal(result.kind, "error")
  assert.match(result.error, /timed out after 150ms/)
  assert.ok(elapsed < 2000, `probe took too long: ${elapsed}ms`)
})

test("quota probe still succeeds when the stream returns real content", async () => {
  const sse = [
    'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n',
    'data: {"choices":[{"delta":{"content":"ok"}}]}\n',
    "data: [DONE]\n"
  ]
  const fetchImpl = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of sse) controller.enqueue(new TextEncoder().encode(chunk))
          controller.close()
        }
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } }
    )
  const result = await probeGatewayQuota({ model: "big-pickle", timeoutMs: 2000, fetchImpl })
  assert.equal(result.ok, true)
  assert.equal(result.trace.finishReason, "stop")
  assert.ok(result.trace.eventTypes.includes("text"))
})

test("guard-log.mjs is part of the installed root helper", () => {
  assert.ok(HELPER_FILES.includes("guard-log.mjs"))
  assert.ok(listFromInstaller().includes("guard-log.mjs"))
  const helper = fs.readFileSync("lib/root-helper.mjs", "utf8")
  assert.match(helper, /createGuardLog\(\{ home: HOME, uid: UID, gid: GID, debug: process\.env\.EMBERCODE_DEBUG === "1" \}\)/)
  for (const phase of ["baseline", "namespace", "preferred", "vpn-gate", "tor", "riseup", "probe", "pool-fill", "cli", "cleanup"]) {
    assert.ok(helper.includes(`"${phase}"`) || fs.readFileSync("lib/root-net.mjs", "utf8").includes(`"${phase}"`), `missing log phase ${phase}`)
  }
})

test("startup uses phase timeouts, a probe timeout that kills the process group, and debug output", () => {
  const helper = fs.readFileSync("lib/root-helper.mjs", "utf8")
  const net = fs.readFileSync("lib/root-net.mjs", "utf8")
  const launcher = fs.readFileSync("lib/launcher.mjs", "utf8")
  const provider = fs.readFileSync("lib/provider.mjs", "utf8")
  assert.match(helper, /withTimeout\(hostPublicIps\(\), 45000, "host IP baseline", log\)/)
  assert.match(helper, /withTimeout\(freshTunnel\(baselineHostIps, \{ attempts: 3 \}\), 90000, "WARP", log\)/)
  assert.match(helper, /withTimeout\(freshGateTunnel\(baselineHostIps, \{ batches: 4, parallel: "auto" \}\), 180000, "VPN Gate startup", log\)/)
  assert.match(helper, /withTimeout\(freshTorTunnel\(baselineHostIps, \{\}\), 150000, "Tor startup", log\)/)
  assert.match(helper, /withTimeout\(freshRiseupTunnel\(baselineHostIps, \{\}\), 150000, "Riseup startup", log\)/)
  assert.match(helper, /timeout: 10000, input, env: safeEnv/)
  assert.match(net, /const log = typeof ctx\.log === "function" \? ctx\.log : \(\) => \{\}/)
  assert.match(net, /runAsync\(BIN\.ip, args, \{\n          timeoutMs: timeoutMs \+ 1500,\n          killTree: true,/)
  assert.match(net, /process\.kill\(-child\.pid, "SIGKILL"\)/)
  assert.match(net, /timeoutMs \+ 3000,\n        `quota probe in \$\{ns\}`/)
  assert.match(net, /withTimeout\(probeGateIsolated\(baselineHostIps, \{ probe, count: gateCount \}\), 150000, "pool-fill VPN Gate", log\)/)
  assert.match(net, /withTimeout\(\n          probeTorCandidates\(baselineHostIps, \{ probe, count: Number\(maxTor\) \|\| computeTorParallelCount\(load\) \}\),\n          210000,/)
  assert.match(net, /const isolatedChildren = new Set\(\)/)
  assert.match(net, /const asyncGroups = new Set\(\)/)
  assert.match(net, /const tempNamespaces = new Set\(\)/)
  assert.match(net, /shuttingDown = true\n    log\("cleanup", `namespace cleanup start[^\n]+\n    await stopIsolatedProcesses\(\)/)
  assert.match(provider, /const step = await Promise\.race\(\[gen\.next\(\), hard\]\)/)
  assert.match(launcher, /EMBERCODE_DEBUG=\$\{debug\}/)
  const controlSrc = fs.readFileSync("lib/root-control.mjs", "utf8")
  assert.match(controlSrc, /fillPool\(baselineHostIps, \{ probe, maxGate: 8, maxTor: 4 \}\)/)
  assert.match(launcher, /rootArgs\.includes\("--guard-self-test"\)/)
  assert.match(net, /confirmMovedGateTunnel\(baselineHostIps, p\.dev\)/)
  assert.match(net, /final egress check after moving \$\{dev\} failed/)
  assert.match(net, /with quota probe ok although the final egress check failed/)
  assert.match(net, /function poolVpnGate\(\)/)
  assert.match(net, /chooser\.resetUsed\(\)/)
  assert.match(net, /chooser\.reload\(\)/)
  const quotaProbe = fs.readFileSync("lib/quota-probe.mjs", "utf8")
  assert.match(quotaProbe, /import \{ loadIdentity \} from "\.\/identity\.mjs"/)
  assert.match(quotaProbe, /identity,/) 
  assert.match(provider, /maxTokens = 64/)
  assert.match(provider, /function probeHeaderTrace\(headers\)/)
  const doctor = fs.readFileSync("lib/launcher-doctor.mjs", "utf8")
  assert.match(doctor, /guard startup log/)
  assert.match(doctor, /embercode doctor --net/)
})

test("Ctrl+C handling: helper aborts before ui-ready and TUI owns it afterwards", () => {
  const helper = fs.readFileSync("lib/root-helper.mjs", "utf8")
  const control = fs.readFileSync("lib/root-control.mjs", "utf8")
  const cli = fs.readFileSync("lib/cli.mjs", "utf8")
  assert.match(helper, /let uiReady = false/)
  assert.match(helper, /if \(!child\) \{\n    await stop\(`SIGINT during guard startup/)
  assert.match(helper, /if \(uiReady\) \{/)
  assert.match(helper, /if \(sigintCount >= 3\) \{/)
  assert.match(helper, /CLI started but the TUI has not reported ready yet/)
  assert.match(helper, /sigintTimer = setTimeout\(async \(\) => \{/)
  assert.match(helper, /onUiReady: \(\) => \{/)
  assert.match(control, /request\.cmd === "ui-ready"/)
  assert.match(control, /if \(typeof c\.onUiReady === "function"\) c\.onUiReady\(\)/)
  assert.match(cli, /export function notifyUiReady\(guard\)/)
})

test("background pool-fill starts only after the session, delayed and unref'd, and never blocks", async () => {
  const calls = []
  const guard = {
    active: true,
    control: (payload, opts) => {
      calls.push({ payload, opts })
      return new Promise(() => {})
    }
  }
  // Delayed: nothing is sent immediately; the timer is unref'd so it cannot
  // keep the process alive.
  const timer = startPoolFill(guard, { model: "opencode/big-pickle", cwd: "/proj", delayMs: 40 })
  assert.equal(typeof timer.unref, "function")
  assert.equal(calls.length, 0)
  await new Promise((resolve) => setTimeout(resolve, 90))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].payload.cmd, "pool-fill")
  assert.equal(calls[0].payload.probe.model, "big-pickle")
  assert.equal(calls[0].opts.unref, true)

  // ui-ready is also a fire-and-forget unref'd request.
  calls.length = 0
  notifyUiReady(guard)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].payload.cmd, "ui-ready")
  assert.equal(calls[0].opts.unref, true)
  assert.equal(notifyUiReady({ active: false }), null)

  // Call sites: TUI and run both notify ready and delay the fill after spawn.
  const cli = fs.readFileSync("lib/cli.mjs", "utf8")
  assert.match(cli, /notifyUiReady\(guard\)\n      \/\/ Fill the reserve pool only after the TUI has started/)
  assert.match(cli, /startPoolFill\(guard, \{ model: directChosen, cwd, delayMs: 8000 \}\)/)
  assert.match(cli, /startPoolFill\(guard, \{ model: chosen, cwd, delayMs: 8000 \}\)/)
  assert.equal((cli.match(/startPoolFill\(guard, \{ model:/g) || []).length, 2)
  // The old pre-TUI call is gone: no startPoolFill before the spawn loop.
  const tuiStart = cli.indexOf("async function runForkTui(")
  const tuiEnd = cli.indexOf("export { DEFAULT_MODEL", tuiStart)
  const tuiBody = cli.slice(tuiStart, tuiEnd)
  assert.ok(tuiBody.indexOf("const child = spawnTui(args)") < tuiBody.indexOf("startPoolFill(guard"))
})
