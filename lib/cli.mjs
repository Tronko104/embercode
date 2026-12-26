import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"
import { loadConfig, saveConfig, appRoot, dataDir, DEFAULT_MODEL, FALLBACK_FREE_MODELS } from "./config.mjs"
import { prepareEmberCodeAddons, OMO_PACKAGE } from "./addons.mjs"
import { listModels, probeGatewayQuota, OPENCODE_BASE_URL, readModelsCache } from "./provider.mjs"
import { Agent, newProjectId, newSessionId } from "./agent.mjs"
import { Tui } from "./tui.mjs"
import { checkWarpReachable, egressInfo, egressLeaks } from "./warp.mjs"
import { guardFromEnv } from "./guard-ctx.mjs"
import { startGatewayProxy, forkConfig } from "./gateway-proxy.mjs"
import { writeStatusFile } from "./status.mjs"
import { sendDesktopNotificationAsync } from "./desktop-notify.mjs"
import { msUntilUtcReset, nextUtcReset } from "./exit-pool.mjs"
import { loadIdentity } from "./identity.mjs"

function version() {
  try {
    return fs.readFileSync(path.join(appRoot(), "VERSION"), "utf8").trim()
  } catch {
    return "0.0.0"
  }
}

function out(line = "") {
  process.stdout.write(line + "\n")
}

async function selfTest(guard) {
  const baseline = (process.env.EMBERCODE_HOST_IPS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  let info
  try {
    info = await egressInfo()
  } catch (err) {
    out(`FAIL egress IP: ${err?.message || err}`)
    process.exit(1)
  }
  if (!info.ipv4 && !info.ipv6) {
    out("FAIL egress IP: no echo service answered")
    process.exit(1)
  }
  const leaks = egressLeaks(info, baseline)
  const leak = leaks.length > 0
  out(`Egress IP inside the guard: IPv4 ${info.ipv4 || "none"}, IPv6 ${info.ipv6 || "none"}`)
  out(`Home IP baseline (before tunnel): ${baseline.join(", ") || "unknown"}`)
  out(`IP leak: ${leak ? `YES (FAIL): ${leaks.join(", ")}` : "no"}`)
  let reach = { ok: false, status: 0 }
  try {
    reach = await checkWarpReachable()
  } catch (err) {
    out(`OpenCode gateway: unreachable (${err?.message || err})`)
  }
  if (reach.status) out(`Gateway OpenCode: HTTP ${reach.status}`)
  let probe = { ok: false, kind: "error", error: "probe not run" }
  try {
    probe = await probeGatewayQuota({
      model: "big-pickle",
      cwd: process.cwd(),
      identity: loadIdentity(),
      timeoutMs: 12000,
      fetchImpl: (url, init) => fetch(url, init)
    })
  } catch (err) {
    probe = { ok: false, kind: "error", error: err?.message || String(err) }
  }
  if (probe.ok) out("Quota probe: ok (the exit answered with real content).")
  else out(`Quota probe: ${probe.kind || "error"} (${String(probe.error || "no detail").slice(0, 200)})`)
  if (probe.trace) {
    out(
      `Quota probe detail: model=${probe.trace.model} session=${probe.trace.sessionID || ""} project=${probe.trace.projectID || ""} events=${(probe.trace.eventTypes || []).join(",") || "none"} finish=${probe.trace.finishReason || ""} retryAfter=${probe.trace.retryAfter || 0} headers=${JSON.stringify(probe.trace.headers || {})}`
    )
  }
  // A limit or country refusal is still a real gateway answer; a timeout or
  // network error means the probe did not complete.
  const probeAnswered = probe.ok || probe.kind === "limit" || probe.kind === "region"
  const ok = !leak && Boolean(info.ipv4) && reach.ok && probeAnswered
  out(ok ? "Guard OK: traffic exits through the tunnel and the gateway answers." : "FAIL: guard is not reliable.")
  process.exit(ok ? 0 : 1)
}

async function cmdModels(config) {
  const { models, source } = await listModels()
  out(`Available free models (${source}):`)
  for (const m of models) {
    const mark = m.id === config.model ? "*" : " "
    const ctx = m.context ? `${Math.round(m.context / 1000)}k` : "?"
    out(` ${mark} ${m.id.padEnd(32)} ${ctx.padStart(6)}  ${m.name || ""}`)
  }
  out("")
  out(`Current model: ${config.model}. Change it with /model <id> in the TUI or with "model" in ~/.embercode/config.json`)
}

async function cmdHop(guard) {
  if (!guard.active || !guard.rotate) {
    process.stderr.write("embercode: rotation is not available without an active guard\n")
    process.exit(1)
  }
  out("Rotating the active tunnel...")
  const res = await guard.rotate({ attempt: 1 })
  if (res?.ok) out(`New IP: ${res.ip}`)
  else {
    process.stderr.write(`embercode: rotation failed: ${res?.error || "unknown reason"}\n`)
    process.exit(1)
  }
}

async function cmdRun(prompt, { config, guard, cwd }) {
  const agent = new Agent({
    config,
    cwd,
    rotateFn: guard.active && guard.rotate ? (opts) => guard.rotate(opts) : null,
    callbacks: {
      onText: (text) => process.stdout.write(text),
      onReasoning: () => {},
      onToolCall: (name, args, desc) => process.stdout.write(`\n[${name}] ${desc}\n`),
      onToolResult: (name, ok, output) => {
        const first = String(output || "").split("\n").slice(0, 4).join("\n")
        process.stdout.write(`${ok ? "ok" : "error"}: ${first}\n`)
      },
      onNotice: (text) => process.stderr.write(`embercode: ${text}\n`),
      // Non-interactive mode: shell commands run only when autoApprove is on.
      askPermission: async ({ description }) => {
        if (config.autoApprove) return "allow"
        process.stderr.write(`embercode: bash denied in run mode: ${description} (set autoApprove in config to allow)\n`)
        return "reject"
      }
    }
  })
  if (!guard.active) process.stderr.write("embercode: network guard is not active\n")
  await agent.runTurn(prompt)
  process.stdout.write("\n")
}

/**
 * True when a log chunk carries the gateway refusal for a country/region where
 * the free model is not offered (different from the usage-limit message).
 */
export function isRegionRefusal(text) {
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.trim()) continue
    if (!/(country|region)/i.test(line)) continue
    if (/(not available|unavailable|not supported|unsupported|blocked|restricted|not allowed)/i.test(line)) return true
  }
  return false
}

/**
 * Marker written by the TUI fork when a session hits the free limit:
 * { sessionID, at, pid }. Returns null when missing, corrupt or older than minAt.
 */
export function readLimitMarker(markerPath, minAt = 0) {
  try {
    const data = JSON.parse(fs.readFileSync(markerPath, "utf8"))
    if (!data || typeof data.sessionID !== "string" || !data.sessionID.trim()) return null
    if (typeof data.at !== "number" || data.at < minAt) return null
    return { sessionID: data.sessionID.trim(), at: data.at }
  } catch {
    return null
  }
}

/** Final messages when auto-recovery cannot find a working exit. */
export function quotaRecoveryMessage({ allLimited = false, detail = "" } = {}) {
  const reason = detail || "no exit answered ok"
  if (allLimited) {
    return {
      status: `all available exit IPs have reached the free limit: ${reason}`,
      notify: `all exit IPs already answered the free limit (${reason}); stopping auto-recovery`,
    }
  }
  return {
    status: `could not find a working free IP: ${reason}. Some exits failed with network errors; cannot conclude that the free limit covers every IP`,
    notify: `no working free IP found (${reason}); some exits failed with network errors, so the free limit is not proven for every IP; stopping auto-recovery`,
  }
}

/** Arguments that reopen the TUI on the session that hit the limit and send it "continue". */
export function buildContinueArgs(cwd, sessionID) {
  if (sessionID) return [cwd, "--standalone", "--session", sessionID, "--prompt", "continue"]
  return [cwd, "--standalone", "--continue", "--prompt", "continue"]
}

/** Arguments that resume the last session in `embercode run` and send it "continue". */
export function buildRunContinueArgs() {
  return ["run", "--standalone", "--continue", "continue"]
}

/** True when a log or stderr chunk reports the free usage limit. */
export function isLimitMessage(text) {
  return /Free usage limit reached|FreeUsageLimitError|FreeLimitGoActiveError/i.test(String(text || ""))
}

function formatDuration(ms) {
  const totalMinutes = Math.max(1, Math.ceil(ms / 60000))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`
  return `${minutes}m`
}

/** Clear message shown while waiting for OpenCode's daily reset (00:00 UTC). */
export function quotaResetWaitMessage(nowMs = Date.now()) {
  const waitMs = msUntilUtcReset(nowMs)
  const duration = formatDuration(waitMs)
  const resetAt = new Date(nextUtcReset(nowMs)).toISOString().replace(".000Z", "Z")
  return {
    waitMs,
    resetAt,
    status: `all available exit IPs have reached the free limit: waiting for the daily reset at 00:00 UTC (${resetAt}, in ${duration}); auto-recovery will restart automatically`,
    notify: `every exit answered the free limit; waiting for the 00:00 UTC reset (in ${duration}) and will continue automatically`,
  }
}

/**
 * Waits until the next 00:00 UTC reset (plus a short margin so the gateway has
 * rolled the quota over), sleeping in short chunks so Ctrl+C can stop it.
 */
export async function waitForUtcReset({
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  shouldStop = () => false,
  marginMs = 5000
} = {}) {
  const target = nextUtcReset(now()) + marginMs
  for (;;) {
    if (shouldStop()) return false
    const remaining = target - now()
    if (remaining <= 0) return true
    await sleep(Math.min(30000, remaining))
  }
}

/**
 * Tells the root helper that the CLI/session is ready. After this message
 * Ctrl+C belongs to the TUI (it interrupts the current session); before it,
 * Ctrl+C aborts guard startup immediately.
 */
export function notifyUiReady(guard) {
  try {
    if (!guard || !guard.active || typeof guard.control !== "function") return null
    return Promise.resolve(guard.control({ cmd: "ui-ready" }, { unref: true })).catch(() => null)
  } catch {
    return null
  }
}

/**
 * Fires background parallel probes that fill the reserve pool. Never blocks and
 * never keeps the process alive: the timer/socket are unref'd and the request
 * is sent only after `delayMs`, so the TUI/session starts first.
 */
export function startPoolFill(guard, { model = "", cwd = "/", delayMs = 0 } = {}) {
  try {
    if (!guard || !guard.active || typeof guard.control !== "function") return null
    const probe = {
      model: String(model || "opencode/big-pickle").replace(/^opencode\//, ""),
      sessionID: newSessionId(),
      projectID: newProjectId(),
      cwd: cwd || "/",
      timeoutMs: 20000
    }
    const fire = () => {
      try {
        return Promise.resolve(guard.control({ cmd: "pool-fill", probe }, { unref: true })).catch(() => null)
      } catch {
        return null
      }
    }
    if (Number(delayMs) > 0) {
      const timer = setTimeout(fire, Number(delayMs))
      timer.unref?.()
      return timer
    }
    return fire()
  } catch {
    return null
  }
}

async function waitForLimitMarker(markerPath, minAt, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const marker = readLimitMarker(markerPath, minAt)
    if (marker) {
      try {
        fs.rmSync(markerPath, { force: true })
      } catch {
        // already gone
      }
      return marker
    }
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, 100))
  }
}

/**
 * Reads new complete bytes from a log starting at `offset`. A shrunk log
 * (truncated or rotated) restarts from offset 0 so new lines are not skipped.
 */
export function readLogChunk(logPath, offset) {
  let size = 0
  try {
    size = fs.statSync(logPath).size
  } catch {
    return null
  }
  if (size < offset) offset = 0
  if (size <= offset) return { text: "", offset }
  let text = ""
  let nextOffset = offset
  try {
    const fd = fs.openSync(logPath, "r")
    const len = Math.min(size - offset, 1 << 20)
    const buf = Buffer.alloc(len)
    const read = fs.readSync(fd, buf, 0, len, offset)
    fs.closeSync(fd)
    text = buf.subarray(0, read).toString("utf8")
    nextOffset = offset + read
  } catch {
    return { text: "", offset }
  }
  return { text, offset: nextOffset }
}

async function readStdin() {
  if (process.stdin.isTTY) return ""
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString("utf8")
}

export async function cliMain(args, ctx = {}) {
  const config = loadConfig()
  const guard = ctx.guard || guardFromEnv({ gateAfter: config.gateAfter })
  const cwd = process.cwd()
  const command = args[0]

  if (command === "--guard-self-test") return selfTest(guard)

  if (command === "models") return cmdModels(config)
  if (command === "hop") return cmdHop(guard)

  if (command === "run") {
    let prompt = args.slice(1).join(" ").trim()
    if (!prompt) prompt = (await readStdin()).trim()
    if (!prompt) {
      process.stderr.write('embercode: usage: embercode run "<prompt>"\n')
      process.exit(1)
    }
    if (process.env.EMBERCODE_GATEWAY_DIRECT !== "0") return runDirectCli({ config, cwd, guard }, ["run", "--standalone", prompt])
    return cmdRun(prompt, { config, guard, cwd })
  }

  if (command === "pair") return await runPair({ config, cwd }, args, guard)

  let startDir = cwd
  const rest = args.filter((a) => a !== "")
  if (rest.length > 0) {
    const candidate = path.resolve(cwd, rest[0])
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) startDir = candidate
    else {
      process.stderr.write(`embercode: folder not found: ${rest[0]}\n`)
      process.exit(1)
    }
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write("embercode: the interactive TUI needs a terminal. Use: embercode run \"<prompt>\"\n")
    process.exit(1)
  }

  return await runForkTui({ config, guard, cwd: startDir })
}

export const PAIR_SERVICE_DEFAULT_PORT = 49374

/** True when `embercode pair` was asked for the remote tunnel (--remote). */
export function pairUsesRemote(args) {
  return (Array.isArray(args) ? args : []).includes("--remote")
}

/** Port of the background service started by the fork pair command inside the guard. */
export function pairServicePort(env) {
  try {
    const file = path.join(env.XDG_CONFIG_HOME || "", "opencode", "service.json")
    const info = JSON.parse(fs.readFileSync(file, "utf8"))
    if (Number.isInteger(info?.port) && info.port >= 1024 && info.port <= 65535) return info.port
  } catch {
    // no service config yet: the fork uses its default channel port
  }
  return PAIR_SERVICE_DEFAULT_PORT
}

/** Registration file written by the fork background service (url, pid, ...). */
export function readServiceRegistration(env) {
  try {
    const file = path.join(env.XDG_STATE_HOME || "", "opencode", "service.json")
    const info = JSON.parse(fs.readFileSync(file, "utf8"))
    if (!Number.isInteger(info?.pid) || info.pid <= 0) return null
    return { pid: info.pid, url: typeof info.url === "string" ? info.url : "" }
  } catch {
    return null
  }
}

/** Environment for the fork CLI inside the guard (same XDG folders as the TUI). */
export function pairForkEnv({ config }) {
  const models = readModelsCache() || FALLBACK_FREE_MODELS
  const chosen = config.model || (models[0] && models[0].id) || "big-pickle"
  const addons = prepareEmberCodeAddons({ root: appRoot(), dataDirPath: dataDir(), cwd: process.cwd() })
  const direct = {
    model: `opencode/${chosen}`,
    small_model: "opencode/big-pickle",
    instructions: addons.instructions
  }
  if (addons.slimPlugin?.error) direct.plugins = [OMO_PACKAGE]
  const base = path.join(dataDir(), "tui")
  for (const d of ["data", "state", "cache", "config"]) {
    fs.mkdirSync(path.join(base, d), { recursive: true, mode: 0o700 })
  }
  return {
    ...process.env,
    EMBERCODE_IN_GUARD: process.env.EMBERCODE_IN_GUARD || "",
    EMBERCODE_STATUS_FILE: process.env.EMBERCODE_STATUS_FILE || path.join(dataDir(), "logs", "gateway-status.json"),
    EMBERCODE_APP_ROOT: appRoot(),
    EMBERCODE_NOTIFY_CONFIG: addons.notify.configPath,
    EMBERCODE_NOTIFY_STATE: addons.notify.statePath,
    EMBERCODE_ICON: addons.notify.iconPath,
    XDG_DATA_HOME: path.join(base, "data"),
    XDG_STATE_HOME: path.join(base, "state"),
    XDG_CACHE_HOME: path.join(base, "cache"),
    XDG_CONFIG_HOME: path.join(base, "config"),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(direct),
    OPENCODE_DISABLE_MODELS_FETCH: "0",
    OPENCODE_DISABLE_AUTOUPDATE: "0"
  }
}

/**
 * `embercode pair [--remote|--yes|--url <url>]`: forward the exact arguments to
 * the fork binary inside the guard. The fork starts its background service and
 * prints the links/QR, then exits; this wrapper keeps the guard (and its
 * tunnel) alive while that service runs, forwards the local service port on
 * the host for a non-remote link, and closes everything on Ctrl+C or when the
 * service stops.
 */
async function runPair({ config, cwd }, args, guard) {
  const binary = process.env.EMBERCODE_FORK_BIN || path.join(appRoot(), "fork", "bin", "embercode")
  if (!fs.existsSync(binary)) {
    process.stderr.write(`embercode: the TUI binary is missing (${binary}).\n`)
    process.exit(1)
  }
  const env = pairForkEnv({ config })
  const remote = pairUsesRemote(args)
  const hasUrl = args.includes("--url")
  let forwardedPort = 0
  const closeForward = async () => {
    if (!forwardedPort) return
    const port = forwardedPort
    forwardedPort = 0
    try {
      await guard.control?.({ cmd: "pair-close", port })
    } catch {
      // guard already gone
    }
  }
  // A local pairing link contains 127.0.0.1 in the namespace; expose the same
  // port on the host loopback so the browser on this machine can open it.
  if (guard.active && !remote && !hasUrl && typeof guard.control === "function") {
    const port = pairServicePort(env)
    const res = await guard.control({ cmd: "pair-forward", port })
    if (res?.ok) forwardedPort = res.port || port
    else {
      process.stderr.write(
        `embercode: warning: cannot expose the local pairing port ${port} on the host (${res?.error || "unknown error"}). ` +
          `Use \"embercode pair --remote\" to pair from another device.\n`
      )
    }
  }
  const registrationPath = path.join(env.XDG_STATE_HOME || "", "opencode", "service.json")
  const readRegistrationRaw = () => {
    try {
      return fs.readFileSync(registrationPath, "utf8")
    } catch {
      return null
    }
  }
  const registrationBefore = readRegistrationRaw()
  const child = spawn(binary, args, { stdio: "inherit", cwd, env })
  const code = await new Promise((resolve) => {
    child.on("error", (err) => {
      process.stderr.write(`embercode: cannot start the CLI: ${err.message}\n`)
      resolve(1)
    })
    child.on("exit", (status, signal) => resolve(status ?? (signal ? 128 : 1)))
  })
  if (code !== 0) {
    await closeForward()
    process.exit(code)
  }
  let reg = null
  for (let i = 0; i < 50 && !reg; i++) {
    const candidate = readServiceRegistration(env)
    // A stale registration from an older run must never be adopted: its PID
    // may have been reused by an unrelated process.
    if (candidate && readRegistrationRaw() !== registrationBefore) reg = candidate
    else await new Promise((r) => setTimeout(r, 100))
  }
  if (!reg) {
    await closeForward()
    process.exit(0)
  }
  const isOwnService = (pid) => {
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ")
      if (cmdline.trim()) return /embercode|opencode/i.test(cmdline)
    } catch {
      // /proc is not available: fall back to the PID check below
    }
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const alive = () => isOwnService(reg.pid)
  process.stdout.write(`\nembercode: pairing server is running inside the guard${guard.ip ? ` (exit ${guard.ip})` : ""}.\n`)
  if (remote) {
    process.stdout.write("embercode: the remote tunnel stays open while this window is open. Scan the link/QR with the app, then press Ctrl+C to stop and close the tunnel.\n")
  } else if (forwardedPort) {
    process.stdout.write(
      `embercode: local link forwarded on the host at 127.0.0.1:${forwardedPort}. Keep this window open to pair; press Ctrl+C to stop and close the tunnel.\n`
    )
  } else {
    process.stdout.write("embercode: keep this window open to pair; press Ctrl+C to stop and close the tunnel.\n")
  }
  let signal = null
  await new Promise((resolve) => {
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      clearInterval(timer)
      signal = value
      resolve()
    }
    const timer = setInterval(() => {
      if (!alive()) finish(null)
    }, 500)
    process.once("SIGINT", () => finish("SIGINT"))
    process.once("SIGTERM", () => finish("SIGTERM"))
  })
  if (signal) {
    try {
      process.kill(reg.pid, "SIGTERM")
    } catch {
      // already gone
    }
    for (let i = 0; i < 20 && alive(); i++) await new Promise((r) => setTimeout(r, 100))
    if (alive()) {
      try {
        process.kill(reg.pid, "SIGKILL")
      } catch {
        // already gone
      }
    }
  }
  await closeForward()
  process.exit(signal === "SIGTERM" ? 143 : signal === "SIGINT" ? 130 : 0)
}

/** Run the fork CLI (official transport) with the direct gateway config. */
async function runDirectCli({ config, cwd, guard }, subargs) {
  const binary = process.env.EMBERCODE_FORK_BIN || path.join(appRoot(), "fork", "bin", "embercode")
  if (!fs.existsSync(binary)) {
    process.stderr.write(`embercode: the TUI binary is missing (${binary}).\n`)
    process.exit(1)
  }
  const models = readModelsCache() || FALLBACK_FREE_MODELS
  const chosen = config.model || (models[0] && models[0].id) || "big-pickle"
  const base = path.join(dataDir(), "tui")
  for (const d of ["data", "state", "cache", "config"]) fs.mkdirSync(path.join(base, d), { recursive: true, mode: 0o700 })
  const addons = prepareEmberCodeAddons({ root: appRoot(), dataDirPath: dataDir(), cwd })
  const direct = {
    model: `opencode/${chosen}`,
    small_model: "opencode/big-pickle",
    instructions: addons.instructions
  }
  if (addons.slimPlugin?.error) direct.plugins = [OMO_PACKAGE]
  const env = {
    ...process.env,
    EMBERCODE_IN_GUARD: process.env.EMBERCODE_IN_GUARD || "",
    EMBERCODE_NODE: process.env.EMBERCODE_NODE || process.execPath,
    EMBERCODE_STATUS_FILE: process.env.EMBERCODE_STATUS_FILE || path.join(dataDir(), "logs", "gateway-status.json"),
    EMBERCODE_APP_ROOT: appRoot(),
    EMBERCODE_NOTIFY_CONFIG: addons.notify.configPath,
    EMBERCODE_NOTIFY_STATE: addons.notify.statePath,
    EMBERCODE_ICON: addons.notify.iconPath,
    XDG_DATA_HOME: path.join(base, "data"),
    XDG_STATE_HOME: path.join(base, "state"),
    XDG_CACHE_HOME: path.join(base, "cache"),
    XDG_CONFIG_HOME: path.join(base, "config"),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(direct),
    OPENCODE_DISABLE_MODELS_FETCH: "0",
    OPENCODE_DISABLE_AUTOUPDATE: "0"
  }
  let poolFillStarted = false
  const maxAutoRestarts = 32
  const maxRegionRestarts = 8
  let autoRestarts = 0
  let regionRestarts = 0
  let args = subargs
  let code = 1
  let waitingReset = false
  let resetInterrupted = false
  process.on("SIGINT", () => {
    if (waitingReset) resetInterrupted = true
  })
  for (;;) {
    const child = spawn(binary, args, { stdio: ["inherit", "inherit", "pipe"], cwd, env })
    if (!poolFillStarted) {
      poolFillStarted = true
      notifyUiReady(guard)
      // Fill the reserve pool only after the session has started, in the
      // background, without keeping this process alive.
      startPoolFill(guard, { model: chosen, cwd, delayMs: 8000 })
    }
    let tail = ""
    child.stderr?.on("data", (chunk) => {
      const text = chunk.toString()
      process.stderr.write(text)
      tail = (tail + text).slice(-16384)
    })
    code = await new Promise((resolve) => {
      child.on("error", (err) => {
        process.stderr.write(`embercode: cannot start the CLI: ${err.message}\n`)
        resolve(1)
      })
      child.on("exit", (status, signal) => resolve(status ?? (signal ? 128 : 1)))
    })
    let reason = null
    if (isLimitMessage(tail)) reason = "limit"
    else if (isRegionRefusal(tail)) reason = "region"
    if (!reason) break
    const blockedCountries = new Set()
    let found = null
    let allLimited = false
    let lastProblem = "no IP available"
    let giveUp = false
    const probeSession = newSessionId()
    const probeProject = newProjectId()
    for (;;) {
      if (reason === "limit" && autoRestarts >= maxAutoRestarts) {
        lastProblem = `free limit reached again after ${autoRestarts} IP changes (the free limit is not proven for every IP)`
        giveUp = true
        break
      }
      if (reason === "region" && regionRestarts >= maxRegionRestarts) {
        lastProblem = `model still unavailable in this country after ${regionRestarts} IP changes`
        giveUp = true
        break
      }
      if (reason === "region") {
        regionRestarts++
        const currentCode = String(guard?.country || "").trim().toUpperCase()
        if (currentCode) blockedCountries.add(currentCode)
        process.stderr.write(`embercode: model not available in this country${currentCode ? ` (${currentCode})` : ""}: looking for a working IP (${regionRestarts}/${maxRegionRestarts})...\n`)
      } else {
        autoRestarts++
        process.stderr.write(`embercode: free usage limit reached: looking for an IP with free quota (${autoRestarts}/${maxAutoRestarts})...\n`)
      }
      let rotated = null
      if (typeof guard?.rotate === "function") {
        try {
          rotated = await guard.rotate({
            mode: "auto",
            attempt: autoRestarts + regionRestarts,
            burnCurrent: reason === "limit",
            excludeCountries: [...blockedCountries],
            probe: {
              model: String(chosen).replace(/^opencode\//, ""),
              sessionID: probeSession,
              projectID: probeProject,
              cwd,
              timeoutMs: 20000
            }
          })
        } catch (err) {
          rotated = { ok: false, error: err?.message || String(err) }
        }
      }
      if (!rotated?.ok) {
        lastProblem = rotated?.error || "no IP available"
        if (rotated?.exhausted === true) {
          allLimited = true
          break
        }
        if (
          rotated?.exhausted === undefined &&
          /every Riseup gateway|already answered the free limit|answered the free limit|all available exit IPs/i.test(lastProblem)
        ) {
          allLimited = true
          break
        }
        process.stderr.write(`embercode: no working IP yet: ${lastProblem}; trying other exits\n`)
        await new Promise((r) => setTimeout(r, Math.min(5000, 800 * Math.max(1, Math.min(4, maxAutoRestarts - autoRestarts)))))
        continue
      }
      if (guard && typeof guard === "object") {
        if (rotated.ip !== undefined) guard.ip = rotated.ip
        if (rotated.via) guard.via = rotated.via
        if (rotated.server !== undefined) guard.server = rotated.server || null
        if (rotated.country !== undefined) guard.country = rotated.country || ""
      }
      if (rotated.probe?.ok) {
        found = rotated
        break
      }
      lastProblem =
        rotated.probe?.kind === "region"
          ? "model unavailable in this country"
          : rotated.probe?.kind === "limit"
            ? "free limit still reached"
            : rotated.probe?.error || "probe failed"
      process.stderr.write(
        `embercode: new IP ${rotated.ip}${rotated.via ? ` (${rotated.via})` : ""}${rotated.country ? ` [${rotated.country}]` : ""}: ${lastProblem}; trying another exit\n`
      )
      await new Promise((r) => setTimeout(r, 300))
    }
    if (found) {
      process.stderr.write(
        `embercode: new IP ${found.ip}${found.via ? ` (${found.via})` : ""}${found.country ? ` [${found.country}]` : ""} answers ok; resuming with "continue"\n`
      )
      args = buildRunContinueArgs()
      await new Promise((r) => setTimeout(r, 700))
      continue
    }
    if (allLimited && reason === "limit" && !giveUp) {
      const wait = quotaResetWaitMessage()
      process.stderr.write(`embercode: ${wait.status}\n`)
      waitingReset = true
      resetInterrupted = false
      const reached = await waitForUtcReset({ shouldStop: () => resetInterrupted })
      waitingReset = false
      if (!reached) {
        code = 130
        break
      }
      if (typeof guard?.ensure === "function") {
        try {
          await guard.ensure()
        } catch {
          // existing tunnel can still work after the daily reset
        }
      }
      autoRestarts = 0
      regionRestarts = 0
      process.stderr.write('embercode: daily reset at 00:00 UTC reached; resuming with "continue"\n')
      args = buildRunContinueArgs()
      await new Promise((r) => setTimeout(r, 700))
      continue
    }
    const message = quotaRecoveryMessage({ allLimited, detail: lastProblem })
    process.stderr.write(`embercode: ${message.status}\n`)
    code = 1
    break
  }
  process.exit(code)
}

/** Start the official OpenCode TUI fork inside the guard, with our gateway proxy in front. */
async function runForkTui({ config, guard, cwd }) {
  const binary = process.env.EMBERCODE_FORK_BIN || path.join(appRoot(), "fork", "bin", "embercode")
  if (!fs.existsSync(binary)) {
    process.stderr.write(
      `embercode: the TUI binary is missing (${binary}).\n` +
        `Reinstall EmberCode: bash ${path.join(appRoot(), "scripts", "install.sh")}\n`
    )
    process.exit(1)
  }
  const models = readModelsCache() || FALLBACK_FREE_MODELS
  const base = path.join(dataDir(), "tui")
  const logDir = path.join(dataDir(), "logs")
  try {
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 })
  } catch {
    // not critical
  }
  const logPath = path.join(logDir, "gateway.log")
  const statusPath = process.env.EMBERCODE_STATUS_FILE || path.join(logDir, "gateway-status.json")
  const notify = (line) => {
    try {
      fs.appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`)
    } catch {
      // not critical
    }
  }
  const lastPath = path.join(dataDir(), "last-egress.json")
  let startupChecked = false
  let currentStatus = {
    text: "",
    ip: guard.ip || process.env.EMBERCODE_EGRESS_IP || "",
    via: guard.via || process.env.EMBERCODE_EGRESS_VIA || "WARP",
    server: guard.server || null,
    exhausted: false,
    error: "",
    at: Date.now()
  }
  const saveLastEgress = () => {
    if (!startupChecked || !guard.active || !currentStatus.ip) return
    try {
      fs.writeFileSync(
        lastPath,
        JSON.stringify({
          ip: currentStatus.ip,
          via: currentStatus.via || guard.via || "WARP",
          at: Date.now(),
          exhausted: Boolean(currentStatus.exhausted),
          server: currentStatus.server || null
        }) + "\n",
        { mode: 0o600 }
      )
    } catch {
      // not critical
    }
  }
  const setStatus = (patch = {}) => {
    currentStatus = { ...currentStatus, ...patch, at: Date.now() }
    writeStatusFile(currentStatus, statusPath)
    saveLastEgress()
  }
  setStatus({})

  // The root helper already tried the last working exit first when its free
  // limit was not reached and the daily reset has not happened yet.
  startupChecked = true
  saveLastEgress()
  // Direct mode: the fork binary talks to the official gateway itself with its
  // own transport. The gateway only accepts requests that come from the
  // official client, so EmberCode no longer re-sends them from the local proxy.
  const directGateway = process.env.EMBERCODE_GATEWAY_DIRECT !== "0"
  let proxy = null
  let configContent
  let directChosen = config.model || (models[0] && models[0].id) || "big-pickle"
  const addons = prepareEmberCodeAddons({ root: appRoot(), dataDirPath: dataDir(), cwd })
  if (directGateway) {
    const chosen = directChosen
    configContent = { model: `opencode/${chosen}`, small_model: "opencode/big-pickle", instructions: addons.instructions }
    if (addons.slimPlugin?.error) configContent.plugins = [OMO_PACKAGE]
  } else {
    try {
      proxy = await startGatewayProxy({ config, guard, cwd, models, notify, onStatus: setStatus })
    } catch (err) {
      process.stderr.write(`embercode: cannot start the local gateway proxy: ${err?.message || err}\n`)
      process.exit(1)
    }
    configContent = forkConfig({ port: proxy.port, model: config.model, models, instructions: addons.instructions })
    const proxyURL = configContent.providers.embercode.settings.baseURL
    if (!proxyURL.startsWith("http://127.0.0.1:")) {
      process.stderr.write(`embercode: invalid local gateway URL: ${proxyURL}\n`)
      await proxy.close()
      process.exit(1)
    }
  }
  if (config.exitProxy) process.env.EMBERCODE_EXIT_PROXY = String(config.exitProxy)
  const limitMarker = path.join(dataDir(), "logs", `limit-${process.pid}.json`)
  try {
    fs.rmSync(limitMarker, { force: true })
  } catch {
    // nothing to clean
  }
  const env = {
    ...process.env,
    EMBERCODE_IN_GUARD: process.env.EMBERCODE_IN_GUARD || "",
    EMBERCODE_NODE: process.env.EMBERCODE_NODE || process.execPath,
    EMBERCODE_STATUS_FILE: statusPath,
    EMBERCODE_LIMIT_MARKER: limitMarker,
    EMBERCODE_APP_ROOT: appRoot(),
    EMBERCODE_NOTIFY_CONFIG: addons.notify.configPath,
    EMBERCODE_NOTIFY_STATE: addons.notify.statePath,
    EMBERCODE_ICON: addons.notify.iconPath,
    EMBERCODE_EGRESS_IP: guard.ip || process.env.EMBERCODE_EGRESS_IP || "",
    EMBERCODE_EGRESS_VIA: guard.via || process.env.EMBERCODE_EGRESS_VIA || "WARP",
    XDG_DATA_HOME: path.join(base, "data"),
    XDG_STATE_HOME: path.join(base, "state"),
    XDG_CACHE_HOME: path.join(base, "cache"),
    XDG_CONFIG_HOME: path.join(base, "config"),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(configContent),
    OPENCODE_DISABLE_MODELS_FETCH: directGateway ? "0" : "1",
    OPENCODE_DISABLE_AUTOUPDATE: "0",
    EMBERCODE_GATE_PARALLEL: process.env.EMBERCODE_GATE_PARALLEL || "20"
  }
  try {
    fs.mkdirSync(env.XDG_DATA_HOME, { recursive: true, mode: 0o700 })
    fs.mkdirSync(env.XDG_STATE_HOME, { recursive: true, mode: 0o700 })
    fs.mkdirSync(env.XDG_CACHE_HOME, { recursive: true, mode: 0o700 })
    fs.mkdirSync(env.XDG_CONFIG_HOME, { recursive: true, mode: 0o700 })
  } catch {
    // official binary will create them
  }
  // Direct mode: the gateway accepts only the official client. When the daily
  // free allowance of the current exit IP is used up, the official client logs
  // "Free usage limit reached": EmberCode changes the exit IP and reopens the
  // TUI on the same session, sending "continue" automatically.
  const directLog = directGateway ? path.join(env.XDG_DATA_HOME, "opencode", "log", "opencode.log") : ""
  let logOffset = 0
  if (directLog) {
    try {
      logOffset = fs.statSync(directLog).size
    } catch {
      // no log yet
    }
  }
  let autoRestarts = 0
  const maxAutoRestarts = 32
  let regionRestarts = 0
  const maxRegionRestarts = 8
  const blockedCountries = new Set()
  let restartPromise = null
  let nextArgs = null
  let currentChild = null
  let childStartedAt = Date.now()
  let waitingReset = false
  let resetInterrupted = false
  const spawnTui = (args) => {
    childStartedAt = Date.now()
    const c = spawn(binary, args, { stdio: "inherit", cwd, env })
    currentChild = c
    return c
  }
  const waitExit = (c) =>
    new Promise((resolve) => {
      let done = false
      const finish = (v) => {
        if (done) return
        done = true
        resolve(v)
      }
      c.on("error", (err) => {
        process.stderr.write(`embercode: cannot start the TUI: ${err.message}\n`)
        finish(1)
      })
      c.on("exit", (status, signal) => finish(status ?? (signal ? 128 : 1)))
    })
  // Ctrl+C reaches the whole process group (including the TUI) from the
  // terminal. The CLI must not exit on Ctrl+C (it would close the proxy while
  // the TUI is still running) and must not forward a second SIGINT to the TUI.
  process.on("SIGINT", () => {})
  // While waiting for the 00:00 UTC reset there is no TUI child: allow the
  // user to stop the wait with Ctrl+C.
  process.on("SIGINT", () => {
    if (waitingReset) resetInterrupted = true
  })
  process.on("SIGTERM", () => {
    try {
      currentChild?.kill("SIGTERM")
    } catch {
      // gone
    }
  })
  let watcher = null
  if (directGateway && directLog && guard.active) {
    const tick = async () => {
      if (restartPromise) return
      const chunk = readLogChunk(directLog, logOffset)
      if (!chunk) return
      logOffset = chunk.offset
      if (!chunk.text) return
      const text = chunk.text
      let reason = null
      let limitSession = null
      if (text.includes("Free usage limit reached")) {
        // The log is shared by every EmberCode window: only the window whose
        // TUI wrote its own marker hit the limit. Another window's limit must
        // not restart this one.
        const marker = await waitForLimitMarker(limitMarker, childStartedAt - 1000, 3000)
        if (!marker) return
        limitSession = marker.sessionID
        reason = "limit"
      } else if (isRegionRefusal(text)) reason = "region"
      if (!reason) return
      if (reason === "limit" && autoRestarts >= maxAutoRestarts) {
        notify(
          `free limit reached again after ${autoRestarts} IP changes; stopping auto-recovery (the free limit is not proven for every IP)`,
        )
        return
      }
      if (reason === "region" && regionRestarts >= maxRegionRestarts) {
        notify(`model still unavailable in this country after ${regionRestarts} IP changes; stopping auto-recovery`)
        return
      }
      if (reason === "limit") setStatus({ exhausted: true })
      let resolveRestart
      restartPromise = new Promise((r) => {
        resolveRestart = r
      })
      try {
        currentChild?.kill("SIGTERM")
      } catch {
        // gone
      }
      await new Promise((r) => setTimeout(r, 600))
      // Probe with the session that hit the limit, so the request carries the
      // same session/project identity as the real TUI session.
      const probeSession = limitSession || newSessionId()
      const probeProject = newProjectId()
      let found = null
      let lastProblem = "no IP available"
      let allLimited = false
      let giveUp = false
      while (true) {
        const remaining = reason === "limit" ? maxAutoRestarts - autoRestarts : maxRegionRestarts - regionRestarts
        if (remaining <= 0) break
        let message
        let statusText
        if (reason === "region") {
          regionRestarts++
          const code = String(guard.country || "").trim().toUpperCase()
          if (code) blockedCountries.add(code)
          message = `model not available in this country${code ? ` (${code})` : ""}: looking for a working IP (${regionRestarts}/${maxRegionRestarts})`
          statusText = `country not supported, searching for a working IP (${regionRestarts}/${maxRegionRestarts})...`
        } else {
          autoRestarts++
          message = `free usage limit reached: looking for an IP with free quota (${autoRestarts}/${maxAutoRestarts})`
          statusText = `free limit reached, searching for a working IP (${autoRestarts}/${maxAutoRestarts})...`
        }
        notify(message)
        setStatus({ text: statusText })
        let rotated = null
        if (typeof guard.rotate === "function") {
          try {
            rotated = await guard.rotate({
              mode: "auto",
              attempt: autoRestarts + regionRestarts,
              burnCurrent: reason === "limit",
              excludeCountries: [...blockedCountries],
              probe: {
                model: String(directChosen).replace(/^opencode\//, ""),
                sessionID: probeSession,
                projectID: probeProject,
                cwd,
                timeoutMs: 20000,
              },
            })
          } catch (err) {
            rotated = { ok: false, error: err?.message || String(err) }
          }
        }
        if (!rotated?.ok) {
          lastProblem = rotated?.error || "no IP available"
          // Conclusive exhaustion is allowed only when the guard verified that
          // every probed exit answered the free limit with no network failures.
          // Old helpers do not send the flag: accept their clear limit message.
          if (rotated?.exhausted === true) {
            allLimited = true
            break
          }
          if (
            rotated?.exhausted === undefined &&
            /every Riseup gateway|already answered the free limit|answered the free limit|all available exit IPs/i.test(lastProblem)
          ) {
            allLimited = true
            break
          }
          notify(`no working IP yet: ${lastProblem}; trying other exits`)
          // Back off before retrying transient errors (timeouts, list loading).
          await new Promise((r) => setTimeout(r, Math.min(5000, 800 * Math.max(1, Math.min(remaining, 4)))))
          continue
        }
        guard.ip = rotated.ip
        if (rotated.via) guard.via = rotated.via
        if (rotated.server !== undefined) guard.server = rotated.server || null
        if (rotated.country !== undefined) guard.country = rotated.country || ""
        if (rotated.probe?.ok) {
          found = rotated
          break
        }
        lastProblem =
          rotated.probe?.kind === "region"
            ? `model unavailable in this country`
            : rotated.probe?.kind === "limit"
              ? `free limit still reached`
              : rotated.probe?.error || `probe failed`
        if (rotated.probe?.kind === "region" && rotated.country) blockedCountries.add(String(rotated.country).toUpperCase())
        notify(
          `new IP ${rotated.ip}${rotated.via ? ` (${rotated.via})` : ""}${rotated.country ? ` [${rotated.country}]` : ""}: ${lastProblem}; trying another exit`,
        )
        await new Promise((r) => setTimeout(r, 300))
      }
      if (found) {
        currentStatus.ip = found.ip
        currentStatus.via = found.via || guard.via || "VPN Gate"
        currentStatus.server = found.server || null
        currentStatus.exhausted = false
        setStatus({ text: "", error: "" })
        notify(
          `new IP ${found.ip}${found.via ? ` (${found.via})` : ""}${found.country ? ` [${found.country}]` : ""} answers ok; reopening the session with "continue"`,
        )
        nextArgs = buildContinueArgs(cwd, limitSession)
      } else if (allLimited && reason === "limit") {
        // Every tested exit truly answered the free limit: do not exit. Wait
        // for OpenCode's daily reset (00:00 UTC) and restart automatically.
        const wait = quotaResetWaitMessage()
        currentStatus.exhausted = true
        setStatus({ text: wait.status, error: "" })
        notify(wait.notify)
        waitingReset = true
        resetInterrupted = false
        const reached = await waitForUtcReset({ shouldStop: () => resetInterrupted })
        waitingReset = false
        if (!reached) {
          giveUp = true
          nextArgs = null
          setStatus({ text: "stopped while waiting for the daily reset", error: "" })
        } else {
          // The daily reset gives every exit a fresh free quota (and clears the
          // burned cache): make sure the tunnel is alive and reopen the session.
          if (typeof guard.ensure === "function") {
            try {
              await guard.ensure()
            } catch {
              // the existing tunnel can still work after the reset
            }
          }
          autoRestarts = 0
          regionRestarts = 0
          blockedCountries.clear()
          currentStatus.exhausted = false
          setStatus({ text: "", error: "" })
          notify("daily reset at 00:00 UTC reached; reopening the session with \"continue\"")
          nextArgs = buildContinueArgs(cwd, limitSession)
        }
      } else {
        // Do not reopen on an exit that has not answered ok: stop here instead.
        // Claim "all IPs exhausted" only with proof; otherwise say that some
        // exits failed with network errors and the limit is not proven for all IPs.
        const message = quotaRecoveryMessage({ allLimited, detail: lastProblem })
        setStatus({ text: message.status, error: message.status })
        notify(message.notify)
        giveUp = true
        nextArgs = null
      }
      resolveRestart()
      if (giveUp) return
    }
    watcher = setInterval(() => {
      tick().catch(() => {})
    }, 700)
  }
  let code = 1
  let args = [cwd, "--standalone"]
  let startupNotified = false
  for (;;) {
    const child = spawnTui(args)
    if (!startupNotified) {
      startupNotified = true
      notifyUiReady(guard)
      // Fill the reserve pool only after the TUI has started, in the
      // background, and never keep this process alive for it.
      startPoolFill(guard, { model: directChosen, cwd, delayMs: 8000 })
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          sendDesktopNotificationAsync({ summary: "EmberCode", body: "Pronto", expireMs: 3500 })
        }
      }, 900)
      timer.unref?.()
    }
    code = await waitExit(child)
    if (restartPromise) {
      await restartPromise
      restartPromise = null
      if (!nextArgs) {
        code = 1
        break
      }
      args = nextArgs
      await new Promise((r) => setTimeout(r, 700))
      continue
    }
    break
  }
  if (watcher) clearInterval(watcher)
  if (proxy) await proxy.close()
  process.exit(code)
}

export { DEFAULT_MODEL, OPENCODE_BASE_URL, saveConfig }

// Run only when started directly (the root helper executes this file inside the
// namespace); importing it from the launcher must not start the CLI.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await cliMain(process.argv.slice(2))
}
