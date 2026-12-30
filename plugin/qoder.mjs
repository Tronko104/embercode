// EmberCode — Qoder provider, clean-room Linux implementation.
// Follows the observed behaviour of the original desktop app: status and quota
// come from `qodercli` (or QODER_CLI), quota uses its stream-json control
// protocol, and completions spawn the CLI with stream-json partial messages.
// A small local OpenAI-compatible bridge exposes the provider to Rune.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import { spawn } from "node:child_process"

export const QODER_MODELS = Object.freeze([
  { id: "auto", name: "Auto", arg: "Auto", context: 200000 },
  { id: "ultimate", name: "Ultimate", arg: "Ultimate", context: 200000 },
  { id: "fast", name: "Fast", arg: "Fast", context: 200000 },
  { id: "efficient", name: "Efficient", arg: "Efficient", context: 200000 },
  { id: "qwen4max", name: "Qwen4-Max", arg: "Qwen4-Max", context: 200000 },
  { id: "qmodel_latest", name: "Qwen3.7-Max", arg: "Qwen3.7-Max", context: 200000 },
  { id: "qmodel_38max", name: "Qwen3.8-Max", arg: "Qwen3.8-Max", context: 200000 },
  { id: "qfmodel", name: "Qwen3.8-Flash", arg: "Qwen3.8-Flash", context: 128000 },
  { id: "dmodel", name: "DeepSeek-V4-Pro", arg: "DeepSeek-V4-Pro", context: 128000 },
  { id: "dfmodel", name: "DeepSeek-Flash", arg: "DeepSeek-Flash", context: 128000 },
  { id: "glm54", name: "GLM-5.4", arg: "GLM-5.4", context: 128000 },
  { id: "gmodel", name: "GLM-5.3", arg: "GLM-5.3", context: 128000 },
  { id: "gfmodel", name: "GLM-5.3-Flash", arg: "GLM-5.3-Flash", context: 128000 },
  { id: "kmodel_latest", name: "Kimi-K3.1-Pro", arg: "Kimi-K3.1-Pro", context: 200000 },
  { id: "kmodel", name: "Kimi-K2.8-Preview", arg: "Kimi-K2.8-Preview", context: 128000 },
  { id: "mmodel", name: "MiniMax-M3.1-Flash", arg: "MiniMax-M3.1-Flash", context: 128000 },
  { id: "smodel", name: "Sonus", arg: "Sonus", context: 200000 },
  { id: "cmodel", name: "Cantus", arg: "Cantus", context: 200000 },
])

const STATUS_CACHE_MS = 45000
const USAGE_CACHE_MS = 60000
const START_TIMEOUT_MS = 120000
const IDLE_TIMEOUT_MS = 180000
const TOOL_TIMEOUT_MS = 300000
const CEILING_MS = 900000
const PROMPT_ALLOWANCE = 24000

const NOT_LOGGED_IN = /not logged in/i
const ACCOUNT_RE = /^(?:Account|Username|Email):\s*(.+)$/im

let statusCache = null
let statusInFlight = null
let usageCache = null
let usageInFlight = null
let bridgeServer = null
let bridgePort = 0

function envNumber(name, fallback) {
  const raw = Number(process.env[name])
  return Number.isFinite(raw) && raw > 0 && raw <= 2147483647 ? raw : fallback
}

export function findQoderCli() {
  const override = (process.env.QODER_CLI || "").trim()
  if (override) return { command: override, args: [] }
  const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    for (const name of ["qodercli", "qoder-cli"]) {
      const candidate = path.join(dir, name)
      try {
        if (fs.statSync(candidate).isFile()) return { command: candidate, args: [] }
      } catch {}
    }
  }
  const root = (process.env.QODER_APP_ROOT || "").trim()
  if (root) {
    for (const rel of ["qodercli", "bin/qodercli"]) {
      const candidate = path.join(root, rel)
      try {
        if (fs.statSync(candidate).isFile()) return { command: candidate, args: [] }
      } catch {}
    }
  }
  return null
}

export function qoderCliAvailable() {
  return Boolean(findQoderCli())
}

function childEnv() {
  const env = { ...process.env, NODE_NO_WARNINGS: "1" }
  if (process.env.OLLIECODE_QODER_PROXY !== "1" && process.env.OLLIECODE_REQUIRE_PROXY !== "1") {
    for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) delete env[key]
  }
  return env
}

function killChild(child) {
  if (!child) return
  try {
    if (process.platform === "win32" && child.pid) {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true })
      killer.on("error", () => {})
      killer.unref?.()
    }
  } catch {}
  try {
    child.kill()
  } catch {}
}

function spawnQoder(cli, args, { cwd, env } = {}) {
  return spawn(cli.command, [...(cli.args || []), ...args], {
    cwd,
    env: env || childEnv(),
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  })
}

function runQoderCommand(cli, args, { timeoutMs = 120000, input, cwd, signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ code: null, stdout: "", stderr: "Request aborted" })
    let child
    try {
      child = spawnQoder(cli, args, { cwd })
    } catch (error) {
      return resolve({ code: null, stdout: "", stderr: error instanceof Error ? error.message : String(error) })
    }
    let stdout = ""
    let stderr = ""
    let settled = false
    let timer
    const abort = () => {
      killChild(child)
      finish(null)
    }
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", abort)
      resolve({ code, stdout, stderr })
    }
    child.stdin?.on("error", () => {})
    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk)
    })
    child.once("error", (error) => {
      stderr += `${error.message}\n`
      finish(null)
    })
    child.once("close", (code) => finish(code))
    if (signal) {
      if (signal.aborted) return abort()
      signal.addEventListener("abort", abort, { once: true })
    }
    timer = setTimeout(() => {
      killChild(child)
      stderr += `\nqodercli timed out after ${timeoutMs}ms\n`
      finish(null)
    }, timeoutMs)
    timer.unref?.()
    try {
      child.stdin?.end(input)
    } catch {}
  })
}

export async function qoderStatus(refresh = false) {
  if (!refresh && statusCache && Date.now() - statusCache.at < STATUS_CACHE_MS) {
    return { connected: statusCache.connected, account: statusCache.account }
  }
  if (statusInFlight) return statusInFlight
  const cli = findQoderCli()
  if (!cli) {
    statusCache = { at: Date.now(), connected: false, account: null }
    return { connected: false, account: null }
  }
  statusInFlight = runQoderCommand(cli, ["status"], { timeoutMs: 15000 })
    .then((result) => {
      const combined = `${result.stdout}\n${result.stderr}`
      const account = ACCOUNT_RE.exec(combined)?.[1]?.trim() ?? null
      const loggedOut = NOT_LOGGED_IN.test(combined)
      const connected = Boolean(account && !loggedOut)
      if (!connected && !loggedOut && result.code === null && statusCache?.connected) {
        return { connected: statusCache.connected, account: statusCache.account }
      }
      statusCache = { at: Date.now(), connected, account: connected ? account : null }
      return { connected, account: connected ? account : null }
    })
    .catch(() => (statusCache ? { connected: statusCache.connected, account: statusCache.account } : { connected: false, account: null }))
    .finally(() => {
      statusInFlight = null
    })
  return statusInFlight
}

function normalizeQuotaPart(value) {
  if (!value || typeof value !== "object") return undefined
  const total = typeof value.total === "number" && Number.isFinite(value.total) ? value.total : 0
  const used = typeof value.used === "number" && Number.isFinite(value.used) ? value.used : 0
  const remaining = typeof value.remaining === "number" && Number.isFinite(value.remaining) ? value.remaining : Math.max(0, total - used)
  const unit = typeof value.unit === "string" ? value.unit : undefined
  return { total, used, remaining, ...(unit ? { unit } : {}) }
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") return null
  const userQuota = normalizeQuotaPart(raw.userQuota ?? raw.user_quota)
  const addOnQuota = normalizeQuotaPart(raw.addOnQuota ?? raw.add_on_quota)
  const orgQuota = normalizeQuotaPart(raw.orgResourcePackage ?? raw.org_resource_package ?? raw.sharedQuota ?? raw.shared_quota)
  const parts = [userQuota, addOnQuota, orgQuota].filter(Boolean)
  if (parts.length === 0) return null
  const active = parts.filter((q) => q.total > 0 || q.used > 0 || q.remaining > 0)
  const selected = active.length > 0 ? active : parts
  const total = selected.reduce((sum, q) => sum + q.total, 0)
  const used = selected.reduce((sum, q) => sum + q.used, 0)
  const remaining = selected.reduce((sum, q) => sum + q.remaining, 0)
  const rawPct = raw.totalUsagePercentage ?? raw.total_usage_percentage
  const percentage = total > 0 ? Math.round((used / total) * 100) : typeof rawPct === "number" && Number.isFinite(rawPct) ? Math.round(rawPct) : null
  const unit = selected.find((q) => q.unit)?.unit ?? (typeof raw.usageType === "string" ? raw.usageType : undefined) ?? "credits"
  return {
    total,
    used,
    remaining,
    percentage,
    unit,
    isQuotaExceeded: Boolean(raw.isQuotaExceeded ?? raw.is_quota_exceeded) || (total > 0 && remaining <= 0),
    ...(typeof raw.userType === "string" ? { userType: raw.userType } : {}),
    ...(userQuota ? { userQuota } : {}),
    ...(addOnQuota ? { addOnQuota } : {}),
  }
}

function queryUsage(cli) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawnQoder(cli, ["--output-format", "stream-json", "--input-format", "stream-json"])
    } catch {
      return resolve(null)
    }
    let settled = false
    let buffer = ""
    let sentUsage = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.stdin?.end()
      } catch {}
      killChild(child)
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), 20000)
    timer.unref?.()
    child.stdin?.on("error", () => {})
    child.stderr?.resume()
    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk) => {
      if (settled) return
      buffer += String(chunk)
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith("{")) continue
        let msg
        try {
          msg = JSON.parse(trimmed)
        } catch {
          continue
        }
        if (msg.type !== "control_response") continue
        const id = msg.response?.request_id
        if (id === "u1") {
          if (msg.response?.subtype !== "success") return finish(null)
          if (!sentUsage) {
            sentUsage = true
            try {
              child.stdin?.write(`${JSON.stringify({ type: "control_request", request_id: "u2", request: { subtype: "get_usage_info" } })}\n`)
            } catch {}
          }
        } else if (id === "u2") {
          finish(msg.response?.subtype === "success" ? normalizeUsage(msg.response.response?.usage) : null)
          return
        }
      }
    })
    child.once("error", () => finish(null))
    child.once("close", () => finish(null))
    try {
      child.stdin?.write(`${JSON.stringify({ type: "control_request", request_id: "u1", request: { subtype: "initialize" } })}\n`)
    } catch {}
  })
}

export async function qoderUsage(refresh = false) {
  if (!refresh && usageCache && Date.now() - usageCache.at < USAGE_CACHE_MS) return usageCache.value
  if (usageInFlight) return usageInFlight
  const cli = findQoderCli()
  if (!cli) {
    usageCache = { at: Date.now(), value: null }
    return null
  }
  usageInFlight = queryUsage(cli)
    .then((value) => {
      usageCache = { at: Date.now(), value }
      return value
    })
    .finally(() => {
      usageInFlight = null
    })
  return usageInFlight
}

export function resetQoderCaches() {
  statusCache = null
  usageCache = null
}

// ---------------------------------------------------------------------------
// Qoder sign-in (in-app, no terminal needed)
// ---------------------------------------------------------------------------

const QODER_APPROVAL_TEXT = "Approve Qoder sign-in in your browser or Qoder desktop app, then click Refresh."
const QODER_DEFAULT_AUTH_URL = "https://qoder.com/"
const QODER_LOGIN_TTL_MS = 600000

let loginProcess = null
let loginInfo = null

function qoderLoginAuthUrl() {
  const override = (process.env.QODER_AUTH_URL || "").trim()
  return override || QODER_DEFAULT_AUTH_URL
}

function authUrlFromOutput(text) {
  const matches = String(text || "").match(/https?:\/\/[^\s"'<>]+/gi)
  if (!matches || matches.length === 0) return null
  const cleaned = matches.map((url) => url.replace(/[)\]},.;]+$/, ""))
  return cleaned.find((url) => /qoder/i.test(url)) || cleaned[0] || null
}

function killLoginProcess() {
  const child = loginProcess
  loginProcess = null
  if (child) killChild(child)
}

function cancelQoderLogin() {
  killLoginProcess()
  const had = Boolean(loginInfo)
  loginInfo = null
  return had
}

export async function qoderLoginStart() {
  const existing = await qoderStatus(true)
  if (existing.connected) {
    cancelQoderLogin()
    return { ok: true, status: "connected", connected: true, account: existing.account, authUrl: null, cliAvailable: true }
  }
  killLoginProcess()
  loginInfo = null
  resetQoderCaches()
  const cli = findQoderCli()
  if (!cli) {
    return {
      ok: true,
      status: "waiting",
      connected: false,
      account: null,
      authUrl: qoderLoginAuthUrl(),
      cliAvailable: false,
      message: "qodercli was not found. Install the Qoder CLI or set QODER_CLI, sign in, then click Refresh.",
    }
  }
  const info = {
    authUrl: qoderLoginAuthUrl(),
    startedAt: Date.now(),
    expiresAt: Date.now() + QODER_LOGIN_TTL_MS,
    output: "",
    error: null,
    exited: false,
    code: null,
  }
  loginInfo = info
  let child
  try {
    child = spawnQoder(cli, ["login"])
  } catch (error) {
    info.exited = true
    info.error = error instanceof Error ? error.message : String(error)
    return { ok: true, status: "waiting", connected: false, account: null, authUrl: info.authUrl, cliAvailable: true, message: QODER_APPROVAL_TEXT }
  }
  loginProcess = child
  const capture = (chunk) => {
    info.output = (info.output + String(chunk)).slice(-6000)
    const url = authUrlFromOutput(info.output)
    if (url) info.authUrl = url
  }
  child.stdin?.on("error", () => {})
  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", capture)
  child.stderr?.on("data", capture)
  child.once("error", (error) => {
    info.exited = true
    info.error = error instanceof Error ? error.message : String(error)
    if (loginProcess === child) loginProcess = null
  })
  child.once("close", (code) => {
    info.exited = true
    info.code = code
    if (loginProcess === child) loginProcess = null
  })
  try {
    child.stdin?.end()
  } catch {}
  return { ok: true, status: "waiting", connected: false, account: null, authUrl: info.authUrl, cliAvailable: true, message: QODER_APPROVAL_TEXT }
}

export async function qoderLoginStatus() {
  const status = await qoderStatus(true)
  if (status.connected) {
    const hadSession = Boolean(loginInfo)
    cancelQoderLogin()
    if (hadSession) usageCache = null
    return { ok: true, status: "connected", connected: true, account: status.account || null, authUrl: null }
  }
  if (!loginInfo) {
    return { ok: true, status: "idle", connected: false, account: null, authUrl: null }
  }
  if (Date.now() > loginInfo.expiresAt) {
    cancelQoderLogin()
    return { ok: true, status: "expired", connected: false, account: null, authUrl: null }
  }
  const url = authUrlFromOutput(loginInfo.output)
  if (url) loginInfo.authUrl = url
  return {
    ok: true,
    status: "waiting",
    connected: false,
    account: null,
    authUrl: loginInfo.authUrl,
    message: QODER_APPROVAL_TEXT,
    ...(loginInfo.exited && loginInfo.error ? { notice: loginInfo.error } : {}),
  }
}

export function qoderLoginCancel() {
  return cancelQoderLogin()
}

export async function qoderLogout() {
  cancelQoderLogin()
  const cli = findQoderCli()
  let result = null
  if (cli) result = await runQoderCommand(cli, ["logout"], { timeoutMs: 15000 })
  resetQoderCaches()
  const status = await qoderStatus(true)
  return {
    ok: true,
    connected: Boolean(status.connected),
    account: status.account || null,
    ...(result && result.code !== 0 && result.code !== null && !status.connected
      ? { warning: (result.stderr || result.stdout || "logout failed").trim().slice(0, 200) }
      : {}),
  }
}

function contentText(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part && typeof part === "object") {
          if (typeof part.text === "string") return part.text
          if (typeof part.content === "string") return part.content
        }
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  if (content && typeof content === "object" && typeof content.text === "string") return content.text
  return ""
}

function roleLabel(role) {
  if (role === "system") return "System"
  if (role === "assistant") return "Assistant"
  if (role === "tool") return "Tool"
  return "User"
}

function formatPrompt(messages) {
  return (messages || [])
    .map((msg) => `${roleLabel(msg?.role)}:\n${contentText(msg?.content)}`)
    .join("\n\n")
}

function modelSpec(modelId) {
  const key = String(modelId || "auto").replace(/^qoder\//, "")
  return QODER_MODELS.find((model) => model.id === key || model.arg === key) || QODER_MODELS[0]
}

function qoderArgs(spec, { cwd, system, input, useStdin }) {
  const args = [
    "-w",
    cwd,
    "--setting-sources",
    "local",
    "--settings",
    '{"disableAllHooks":true,"enabledPlugins":{}}',
  ]
  if (system) args.push("--system-prompt", system)
  args.push(
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--thinking",
    "adaptive",
    "--model",
    spec.arg,
    "--tools",
    "default",
    "--permission-mode",
    "bypass_permissions",
    "--no-session-persistence",
    "-p",
  )
  if (!useStdin) args.push("--", input)
  return args
}

function qoderInput(system, userText) {
  const combined = system ? `System:\n${system}\n\n${userText}` : userText
  if (system.length > PROMPT_ALLOWANCE || userText.length > PROMPT_ALLOWANCE || combined.length > PROMPT_ALLOWANCE) {
    return {
      useStdin: true,
      system: system ? "Follow the authoritative System / <project-agents-md> instructions at the start of the input strictly; they supersede all default behavior." : "",
      input: combined,
    }
  }
  return { useStdin: false, system, input: userText }
}

function qoderErrorFromResult(msg) {
  if (!msg || typeof msg !== "object") return null
  if (msg.is_error !== true && msg.subtype !== "error_during_execution") return null
  if (Array.isArray(msg.errors)) {
    const errors = msg.errors.filter((entry) => typeof entry === "string" && entry.length > 0)
    if (errors.length > 0) return errors.join("\n")
  }
  if (typeof msg.error === "string" && msg.error.length > 0) return msg.error
  if (typeof msg.result === "string" && msg.result.length > 0) return msg.result
  return "Qoder returned an error without a message."
}

function workingDirFromSystem(system) {
  const match = /(?:Working directory|working directory|cwd):\s*(.+)/.exec(system || "")
  if (!match) return os.homedir()
  const raw = match[1].trim().replace(/^[`'"]+|[`'".,;]+$/g, "").trim()
  try {
    if (raw && fs.statSync(raw).isDirectory()) return raw
  } catch {}
  return os.homedir()
}

function stringifyValue(value) {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

// Run one completion. Emits { type: "text-delta" | "reasoning-delta", delta }
// or { type: "error", error }, then resolves with { ok, text, reasoning }.
export function qoderComplete({ model, messages, abortSignal, onEvent, cwd } = {}) {
  const spec = modelSpec(model)
  const cli = findQoderCli()
  if (!cli) return Promise.resolve({ ok: false, error: "qodercli not found. Install the Qoder CLI or set QODER_CLI.", unavailable: true, text: "", reasoning: "" })
  const emit = (event) => {
    try {
      onEvent?.(event)
    } catch {}
  }
  const system = (messages || [])
    .filter((msg) => msg?.role === "system")
    .map((msg) => contentText(msg.content))
    .join("\n\n")
    .replace(/^System:\n/gm, "")
    .trim()
  const nonSystem = (messages || []).filter((msg) => msg?.role !== "system")
  const userText = formatPrompt(nonSystem)
  // Original short-circuits OpenCode's title-generation prompt.
  if (/Reply with only the title/i.test(userText)) {
    const extracted =
      (userText.match(/<message>([\s\S]*?)<\/message>/)?.[1] ??
        userText.match(/<conversation>([\s\S]*?)<\/conversation>/)?.[1] ??
        "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 60) || "New session"
    emit({ type: "text-delta", delta: extracted })
    emit({ type: "finish", finishReason: "stop" })
    return Promise.resolve({ ok: true, text: extracted, reasoning: "" })
  }
  return new Promise((resolve) => {
    let settled = false
    let totalText = ""
    let totalReasoning = ""
    let resultText = ""
    let completed = false
    let emittedAny = false
    let streamedText = false
    let streamedReasoning = false
    let assistantTextEmitted = false
    let attempt = 0
    let child = null
    let ceilingTimer = null
    let idleTimer = null
    let idleMs = envNumber("OLLIECODE_QODER_IDLE_TIMEOUT_MS", IDLE_TIMEOUT_MS)

    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(ceilingTimer)
      clearTimeout(idleTimer)
      abortSignal?.removeEventListener?.("abort", onAbort)
      if (child) killChild(child)
      resolve(result)
    }
    const onAbort = () => {
      if (child) killChild(child)
      finish({ ok: false, error: "Request aborted", aborted: true, text: totalText, reasoning: totalReasoning })
    }
    const fail = (error) => {
      if (settled) return
      emit({ type: "error", error })
      finish({ ok: false, error, text: totalText, reasoning: totalReasoning })
    }
    if (abortSignal?.aborted) return onAbort()
    abortSignal?.addEventListener?.("abort", onAbort, { once: true })

    const success = () => {
      if (settled) return
      emit({ type: "finish", finishReason: "stop" })
      finish({ ok: true, text: totalText, reasoning: totalReasoning })
    }
    const emitText = (delta) => {
      if (!delta) return
      totalText += delta
      emittedAny = true
      emit({ type: "text-delta", delta })
    }
    const emitReasoning = (delta) => {
      if (!delta) return
      totalReasoning += delta
      emittedAny = true
      emit({ type: "reasoning-delta", delta })
    }

    const runAttempt = () => {
      if (settled) return
      const prepared = qoderInput(system, userText)
      const runCwd = cwd && fs.existsSync(cwd) ? cwd : workingDirFromSystem(system)
      const args = qoderArgs(spec, { cwd: runCwd, system: prepared.system, input: prepared.input, useStdin: prepared.useStdin })
      let proc
      try {
        proc = spawnQoder(cli, args, { cwd: runCwd })
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error))
      }
      child = proc
      let stdoutBuf = ""
      let stderr = ""
      let lineStreamed = false
      let finished = false
      let startTimer = null
      let retryCount = 0
      let lastTextState = false
      let lastReasoningState = false
      let resultMessage = ""
      let toolNames = new Map()

      const resetIdle = () => {
        clearTimeout(idleTimer)
        idleMs = envNumber("OLLIECODE_QODER_IDLE_TIMEOUT_MS", IDLE_TIMEOUT_MS)
        idleTimer = setTimeout(() => {
          if (settled || child !== proc) return
          killChild(proc)
          if (!emittedAny && retryCount < 1) {
            retryCount += 1
            emitText("*(Qoder start timed out — retrying connection…)*")
            runAttempt()
            return
          }
          fail(`qodercli timed out: no output for ${Math.ceil(idleMs / 1000)}s`)
        }, idleMs)
        idleTimer.unref?.()
      }

      const processLine = (line) => {
        if (finished || settled || child !== proc) return
        const trimmed = String(line || "").trim()
        if (!trimmed.startsWith("{")) return
        let msg
        try {
          msg = JSON.parse(trimmed)
        } catch {
          return
        }
        if (!msg || typeof msg !== "object") return
        const type = msg.type
        if (type === "stream_event") {
          const ev = msg.event
          if (!ev || typeof ev !== "object") return
          if (ev.type === "content_block_start") {
            const block = ev.content_block
            if (block?.type === "thinking") {
              // reasoning-only blocks do not produce visible text
            }
            if (block?.type === "tool_use" && typeof block.name === "string") {
              if (typeof block.id === "string") toolNames.set(block.id, block.name)
            }
            return
          }
          if (ev.type === "content_block_delta" && ev.delta) {
            const delta = ev.delta
            if (delta.type === "text_delta" && typeof delta.text === "string") {
              lineStreamed = true
              streamedText = true
              emitText(delta.text)
            } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
              streamedReasoning = true
              emitReasoning(delta.thinking)
            } else if (delta.type === "text" && typeof delta.text === "string") {
              lineStreamed = true
              streamedText = true
              emitText(delta.text)
            }
          }
          return
        }
        if (type === "assistant") {
          const content = msg.message?.content
          if (Array.isArray(content)) {
            for (const block of content) {
              if (!block || typeof block !== "object") continue
              if (block.type === "text" && typeof block.text === "string") {
                if (!lineStreamed && !assistantTextEmitted) {
                  emitText(block.text)
                  assistantTextEmitted = true
                }
              } else if (block.type === "thinking" && typeof block.thinking === "string") {
                if (!streamedReasoning) emitReasoning(block.thinking)
              } else if (block.type === "tool_use" && typeof block.name === "string") {
                if (typeof block.id === "string") toolNames.set(block.id, block.name)
              }
            }
          }
          return
        }
        if (type === "user") {
          return
        }
        if (type === "error") {
          const err = msg.error
          return fail((typeof err === "string" ? err : err?.message) || String(msg.message ?? "Qoder error"))
        }
        if (type === "result") {
          const errorText = qoderErrorFromResult(msg)
          if (errorText) return fail(errorText)
          if (typeof msg.result === "string") resultText = msg.result
          if (!lineStreamed && !assistantTextEmitted && resultText && !totalText) emitText(resultText)
          finished = true
          completed = true
          clearTimeout(startTimer)
          clearTimeout(idleTimer)
          success()
          killChild(proc)
        }
      }

      proc.stdin?.on("error", () => {})
      proc.stdout?.setEncoding("utf8")
      proc.stderr?.setEncoding("utf8")
      proc.stdout?.on("data", (chunk) => {
        if (settled || child !== proc) return
        if (startTimer) {
          clearTimeout(startTimer)
          startTimer = null
        }
        resetIdle()
        stdoutBuf += String(chunk)
        for (;;) {
          const idx = stdoutBuf.indexOf("\n")
          if (idx < 0) break
          const line = stdoutBuf.slice(0, idx)
          stdoutBuf = stdoutBuf.slice(idx + 1)
          processLine(line)
        }
      })
      proc.stderr?.on("data", (chunk) => {
        stderr = (stderr + String(chunk)).slice(-65536)
      })
      proc.once("error", (error) => {
        if (child !== proc) return
        clearTimeout(startTimer)
        clearTimeout(idleTimer)
        fail(error.message)
      })
      proc.once("close", (code) => {
        if (settled || child !== proc) return
        clearTimeout(startTimer)
        clearTimeout(idleTimer)
        if (stdoutBuf.trim()) processLine(stdoutBuf)
        if (settled || finished) return
        if (code !== 0) {
          if (!emittedAny && attempt < 1) {
            attempt += 1
            emitText("*(Qoder exited during startup — retrying…)*")
            runAttempt()
            return
          }
          return fail(stderr.trim() || `qodercli exited with code ${code}`)
        }
        if (!lineStreamed && !assistantTextEmitted && resultText && !totalText) emitText(resultText)
        if (!emittedAny) fail(stderr.trim() || "Qoder returned no output")
        else {
          completed = true
          success()
        }
      })
      startTimer = setTimeout(() => {
        if (settled || child !== proc) return
        killChild(proc)
        if (!emittedAny && retryCount < 1) {
          retryCount += 1
          emitText("*(Qoder start timed out — retrying connection…)*")
          runAttempt()
          return
        }
        fail(`qodercli timed out after ${Math.ceil(envNumber("OLLIECODE_QODER_START_TIMEOUT_MS", START_TIMEOUT_MS) / 1000)}s`)
      }, envNumber("OLLIECODE_QODER_START_TIMEOUT_MS", START_TIMEOUT_MS))
      startTimer.unref?.()
      resetIdle()
      ceilingTimer = setTimeout(() => {
        if (settled) return
        killChild(proc)
        fail(`qodercli timed out after ${Math.ceil(envNumber("OLLIECODE_QODER_CEILING_MS", CEILING_MS) / 1000)}s`)
      }, envNumber("OLLIECODE_QODER_CEILING_MS", CEILING_MS))
      ceilingTimer.unref?.()
      try {
        if (prepared.useStdin) proc.stdin?.end(prepared.input)
        else proc.stdin?.end()
      } catch {}
    }

    runAttempt()
  })
}

export function qoderPort() {
  return parseInt(process.env.EMBERCODE_QODER_PORT || process.env.OLLIECODE_QODER_PORT || "4700", 10) || 4700
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > 25 * 1024 * 1024) {
        reject(new Error("request body too large"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {})
      } catch {
        reject(new Error("invalid JSON body"))
      }
    })
    req.on("error", reject)
  })
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body), "cache-control": "no-store" })
  res.end(body)
}

function sseChunk(id, created, model, delta, finishReason = null) {
  return `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`
}

async function handleQoderBridge(req, res) {
  const url = req.url || "/"
  if (req.method === "GET" && (url === "/health" || url === "/")) {
    const port = bridgeServer?.address()?.port ?? bridgePort
    const cli = findQoderCli()
    return sendJson(res, 200, {
      ok: true,
      service: "ember-qoder-bridge",
      port,
      cliAvailable: Boolean(cli),
      models: QODER_MODELS.length,
    })
  }
  if (req.method === "GET" && url === "/v1/models") {
    return sendJson(res, 200, {
      object: "list",
      data: QODER_MODELS.map((model) => ({
        id: model.id,
        object: "model",
        created: 1767225600,
        owned_by: "qoder",
        name: model.name,
        context_length: model.context,
      })),
    })
  }
  if (req.method === "POST" && (url === "/v1/chat/completions" || url === "/chat/completions")) {
    let body
    try {
      body = await readJsonBody(req)
    } catch (error) {
      return sendJson(res, 400, { error: { message: error.message, type: "invalid_request_error" } })
    }
    const cli = findQoderCli()
    if (!cli) {
      return sendJson(res, 503, { error: { message: "qodercli not found. Install the Qoder CLI or set QODER_CLI.", type: "qoder_unavailable" } })
    }
    const model = String(body.model || "auto")
    const messages = Array.isArray(body.messages) ? body.messages : []
    const created = Math.floor(Date.now() / 1000)
    const completionId = `chatcmpl-qoder-${Date.now()}`
    const abortController = new AbortController()
    req.on("close", () => {
      if (!res.writableEnded) abortController.abort()
    })
    if (body.stream === true) {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store",
        connection: "keep-alive",
      })
      res.write(sseChunk(completionId, created, model, { role: "assistant", content: "" }))
      let wroteError = false
      const result = await qoderComplete({
        model,
        messages,
        abortSignal: abortController.signal,
        onEvent: (event) => {
          if (res.writableEnded) return
          if (event.type === "text-delta" && event.delta) {
            res.write(sseChunk(completionId, created, model, { content: event.delta }))
          } else if (event.type === "reasoning-delta" && event.delta) {
            res.write(sseChunk(completionId, created, model, { reasoning_content: event.delta }))
          } else if (event.type === "error") {
            wroteError = true
            res.write(`data: ${JSON.stringify({ error: { message: event.error, type: "qoder_error" } })}\n\n`)
          }
        },
      })
      if (!res.writableEnded) {
        if (!result.ok && !wroteError) {
          res.write(`data: ${JSON.stringify({ error: { message: result.error || "Qoder request failed", type: "qoder_error" } })}\n\n`)
        }
        if (result.ok) res.write(sseChunk(completionId, created, model, {}, "stop"))
        res.write("data: [DONE]\n\n")
        res.end()
      }
      return
    }
    const result = await qoderComplete({ model, messages, abortSignal: abortController.signal })
    if (!result.ok) {
      const status = /not logged in|login/i.test(result.error || "") ? 401 : result.unavailable ? 503 : 502
      return sendJson(res, status, { error: { message: result.error || "Qoder request failed", type: "qoder_error" } })
    }
    const message = { role: "assistant", content: result.text || "" }
    if (result.reasoning) message.reasoning_content = result.reasoning
    return sendJson(res, 200, {
      id: completionId,
      object: "chat.completion",
      created,
      model,
      choices: [{ index: 0, message, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })
  }
  return sendJson(res, 404, { error: { message: "not found", type: "invalid_request_error" } })
}

export async function startQoderBridge({ port } = {}) {
  if (bridgeServer) return { port: bridgePort, url: `http://127.0.0.1:${bridgePort}` }
  const listenPort = port !== undefined ? port : qoderPort()
  const server = http.createServer((req, res) => {
    handleQoderBridge(req, res).catch((error) => {
      if (!res.headersSent) sendJson(res, 500, { error: { message: error instanceof Error ? error.message : String(error), type: "qoder_error" } })
      else {
        try {
          res.end()
        } catch {}
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(listenPort, "127.0.0.1", () => resolve())
  })
  bridgeServer = server
  bridgePort = server.address()?.port || listenPort
  return { port: bridgePort, url: `http://127.0.0.1:${bridgePort}` }
}

export async function stopQoderBridge() {
  if (!bridgeServer) return
  const server = bridgeServer
  bridgeServer = null
  await new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (!done) {
        done = true
        resolve()
      }
    }
    try {
      server.close(finish)
      server.closeAllConnections?.()
    } catch {
      finish()
    }
    setTimeout(finish, 500).unref?.()
  })
}
