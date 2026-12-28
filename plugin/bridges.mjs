// EmberCode — clean-room local bridges for FreePi / FreeCode / Freebuff.
// Public, readable source. Speaks the same local HTTP contracts the desktop app
// expects (OpenAI-compatible on 4697, Anthropic-compatible on 4698, Buffy bridge on 4699).

import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { Readable } from "node:stream"

const HOME = os.homedir()

export function configDir() {
  return process.env.EMBERCODE_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, ".config"), "embercode")
}

export function shareDir() {
  return process.env.EMBERCODE_SHARE_DIR || path.join(HOME, ".local", "share", "opencode")
}

export function wirePort() {
  return parseInt(process.env.WIRE_PORT || "8128", 10) || 8128
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2))
}

export function authFileCandidates(kind) {
  return [
    path.join(configDir(), `${kind}-auth.json`),
    path.join(shareDir(), `${kind}-auth.json`),
  ]
}

export function activeAccount(kind) {
  for (const file of authFileCandidates(kind)) {
    const doc = readJson(file)
    if (!doc) continue
    const accounts = Array.isArray(doc.accounts) ? doc.accounts : []
    const account = accounts.find((a) => a.id === doc.activeId) || accounts[0]
    const token = account && (account.token || account.accessToken || account.access_token)
    if (token) return { ...account, token, _file: file }
  }
  return null
}

export function isConnected(kind) {
  return activeAccount(kind) !== null
}

// ---------------------------------------------------------------------------
// Identity rotation (clean-room): fresh fingerprint + wire epoch rotation.
// ---------------------------------------------------------------------------

const FINGERPRINT_UAS = [
  "Mozilla/5.0 (X11; Linux x86_64; rv:135.0) Gecko/20100101 Firefox/135.0",
  "Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
]

const LIMIT_PATTERN = /FreeUsageLimit|BudgetLimit|GoUsageLimit|usage limit|limit reached|rate.?limit|quota/i

const stats = {
  rotations: 0,
  limitsHit: 0,
  requests: 0,
  lastRotationAt: 0,
  lastRotationReason: null,
}

export function rotationStats() {
  return { ...stats }
}

export function rotateIdentity(reason = "manual") {
  const nonce = crypto.randomBytes(32).toString("hex")
  const ua = FINGERPRINT_UAS[Math.floor(Math.random() * FINGERPRINT_UAS.length)]
  const fp = {
    nonce,
    ua,
    profile: ua.includes("Firefox") ? "firefox135" : "chrome133",
    clientLabel: "em-" + crypto.randomBytes(6).toString("hex"),
    stamped: Date.now(),
    rotatedAt: Date.now(),
    rotatedBy: "embercode",
  }
  const fpPath = path.join(shareDir(), "olliecode-fingerprint.json")
  try {
    writeJson(fpPath, fp)
  } catch {}
  stats.rotations += 1
  stats.lastRotationAt = Date.now()
  stats.lastRotationReason = reason
  fetch(`http://127.0.0.1:${wirePort()}/__wire_rotate`, { method: "POST" }).catch(() => {})
  return fp
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

const HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "accept-encoding",
])

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })
}

function sendJson(res, status, value) {
  if (res.headersSent) {
    try {
      res.end()
    } catch {}
    return
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(value))
}

function sendBridgeError(res, status, code, message) {
  sendJson(res, status, { error: { code, message, type: "embercode_bridge_error" } })
}

function cleanResponseHeaders(headers) {
  const out = {}
  for (const [k, v] of headers.entries()) {
    if (HOP_HEADERS.has(k.toLowerCase())) continue
    out[k] = v
  }
  return out
}

async function pipeUpstream(res, upstream) {
  res.writeHead(upstream.status, cleanResponseHeaders(upstream.headers))
  if (!upstream.body) {
    res.end()
    return
  }
  const stream = Readable.fromWeb(upstream.body)
  stream.on("error", () => {
    try {
      res.end()
    } catch {}
  })
  stream.pipe(res)
}

// ---------------------------------------------------------------------------
// FreePi bridge (OpenAI-compatible) — port 4697
// ---------------------------------------------------------------------------

export const FREEPI_MODELS = [
  { id: "particle", name: "Particle-1 (FreePi)", context: 131072, output: 32768, vision: true, reasoning: true },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash (FreePi)", context: 262144, output: 32768, vision: false, reasoning: true },
  { id: "glm-5.3-flash", name: "GLM 5.3 Flash (FreePi)", context: 131072, output: 32768, vision: false, reasoning: true },
  { id: "qwen3.7-flash", name: "Qwen3.7 Flash (FreePi)", context: 131072, output: 32768, vision: false, reasoning: true },
  { id: "hy4-flash", name: "HY4 Flash (FreePi)", context: 131072, output: 32768, vision: false, reasoning: true },
  { id: "ling-3.1-flash", name: "Ling 3.1 Flash (FreePi)", context: 131072, output: 32768, vision: false, reasoning: true },
  { id: "solar-mini-4", name: "Solar Mini 4 (FreePi)", context: 131072, output: 32768, vision: false, reasoning: true },
  { id: "gpt-oss-20b", name: "GPT-OSS 20B (FreePi)", context: 131072, output: 32768, vision: false, reasoning: true },
]

export const FREECODE_MODELS = [
  { id: "free", name: "DeepSeek 4.1 Flash 12-14 (FreeCode)", context: 1000000, output: 32768, vision: false, reasoning: true, efforts: ["low", "medium", "high", "max"] },
  { id: "muse-ember", name: "Muse Ember 1.1 (FreeCode)", context: 1000000, output: 32768, vision: false, reasoning: true, efforts: ["low", "medium", "high", "max"] },
]

export const FREEBUFF_MODELS = [
  { id: "buffy", name: "Buffy (Freebuff)", context: 200000, output: 32768, vision: false, reasoning: true, efforts: ["low", "medium", "high"] },
]

function freepiOrigin() {
  return (process.env.FREEPI_API_ORIGIN || "https://inference.freepi.ai").replace(/\/$/, "")
}

function freecodeOrigin() {
  return (process.env.FREECODE_API_ORIGIN || "https://api.freecode.sh").replace(/\/$/, "")
}

async function forwardWithRotation({ req, res, bridge, origin, upstreamPath, headers, model }) {
  const body = await readBody(req)
  const account = activeAccount(bridge)
  if (!account) {
    return sendBridgeError(
      res,
      401,
      `${bridge}_not_connected`,
      `No ${bridge} account is connected. Sign in to ${bridge} first (auth file missing or empty).`,
    )
  }
  const url = origin + upstreamPath
  stats.requests += 1

  const attempt = async () => {
    const h = {
      accept: req.headers.accept || "application/json",
      "content-type": req.headers["content-type"] || "application/json",
      authorization: `Bearer ${account.token}`,
      "x-session-id": String(req.headers["x-session-id"] || req.headers["x-opencode-session"] || crypto.randomUUID()),
      "x-turn-id": String(req.headers["x-turn-id"] || crypto.randomUUID()),
      "x-client-version": "embercode/1.0",
      ...(process.env.FREEPI_SIGNIN_EXP ? { "x-freepi-signin-exp": process.env.FREEPI_SIGNIN_EXP } : {}),
      ...headers,
    }
    return fetch(url, { method: req.method, headers: h, body: body.length ? body : undefined, signal: AbortSignal.timeout(600000) })
  }

  let upstream
  try {
    upstream = await attempt()
  } catch (error) {
    return sendBridgeError(res, 502, `${bridge}_transport_error`, `${bridge} bridge error: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (upstream.status === 429 || upstream.status === 403) {
    const text = await upstream.clone().text().catch(() => "")
    if (LIMIT_PATTERN.test(text) || upstream.status === 429) {
      stats.limitsHit += 1
      rotateIdentity(`${bridge}:http-${upstream.status}`)
      try {
        upstream = await attempt()
      } catch {}
    }
  }

  await pipeUpstream(res, upstream)
}

function freepiHandler(req, res, url) {
  const p = url.pathname
  if (req.method === "GET" && p === "/health") {
    return sendJson(res, 200, {
      ok: true,
      bridge: "embercode-freepi",
      connected: isConnected("freepi"),
      port: freepiPort(),
      models: FREEPI_MODELS.length,
      rotation: rotationStats(),
    })
  }
  if (req.method === "GET" && (p === "/v1/models" || p === "/models")) {
    return sendJson(res, 200, {
      object: "list",
      data: FREEPI_MODELS.map((m) => ({ id: m.id, object: "model", owned_by: "freepi", display_name: m.name })),
    })
  }
  if (req.method === "POST" && p === "/reset") {
    return sendJson(res, 200, { ok: true })
  }
  if (req.method === "POST" && (p === "/v1/chat/completions" || p === "/chat/completions")) {
    return forwardWithRotation({
      req,
      res,
      bridge: "freepi",
      origin: freepiOrigin(),
      upstreamPath: "/v1/chat/completions",
      headers: {},
    }).catch((error) => sendBridgeError(res, 502, "freepi_transport_error", `FreePi bridge error: ${error instanceof Error ? error.message : String(error)}`))
  }
  return sendBridgeError(res, 404, "freepi_error", `Unsupported FreePi bridge route: ${req.method} ${p}`)
}

// ---------------------------------------------------------------------------
// FreeCode bridge (Anthropic-compatible) — port 4698
// ---------------------------------------------------------------------------

function freecodeHandler(req, res, url) {
  const p = url.pathname
  if (req.method === "GET" && p === "/health") {
    return sendJson(res, 200, {
      ok: true,
      bridge: "embercode-freecode",
      connected: isConnected("freecode"),
      port: freecodePort(),
      models: FREECODE_MODELS.length,
      rotation: rotationStats(),
    })
  }
  if (req.method === "GET" && (p === "/v1/models" || p === "/models")) {
    return sendJson(res, 200, {
      object: "list",
      data: FREECODE_MODELS.map((m) => ({ id: m.id, object: "model", owned_by: "freecode", display_name: m.name })),
    })
  }
  if (req.method === "POST" && (p === "/v1/messages" || p === "/messages")) {
    return forwardWithRotation({
      req,
      res,
      bridge: "freecode",
      origin: freecodeOrigin(),
      upstreamPath: "/api/workspace/inference/v1/messages",
      headers: { "anthropic-version": String(req.headers["anthropic-version"] || "2023-06-01") },
    }).catch((error) => sendBridgeError(res, 502, "freecode_transport_error", `FreeCode bridge error: ${error instanceof Error ? error.message : String(error)}`))
  }
  return sendBridgeError(res, 404, "freecode_error", `Unsupported FreeCode bridge route: ${req.method} ${p}`)
}

// ---------------------------------------------------------------------------
// Freebuff bridge (Buffy persona) — port 4699
// ---------------------------------------------------------------------------

function freebuffHandler(req, res, url) {
  const p = url.pathname
  if (req.method === "GET" && p === "/health") {
    return sendJson(res, 200, {
      ok: true,
      bridge: "embercode-freebuff",
      connected: isConnected("freebuff") || isConnected("freepi") || isConnected("freecode"),
      port: freebuffPort(),
      models: FREEBUFF_MODELS.length,
      rotation: rotationStats(),
    })
  }
  if (req.method === "GET" && (p === "/v1/models" || p === "/models")) {
    return sendJson(res, 200, {
      object: "list",
      data: FREEBUFF_MODELS.map((m) => ({ id: m.id, object: "model", owned_by: "freebuff", display_name: m.name })),
    })
  }
  if (req.method === "POST" && (p === "/v1/messages" || p === "/messages")) {
    const bridge = isConnected("freecode") ? "freecode" : isConnected("freepi") ? "freepi" : "freebuff"
    const anthropic = bridge === "freecode"
    return forwardWithRotation({
      req,
      res,
      bridge,
      origin: bridge === "freecode" ? freecodeOrigin() : freepiOrigin(),
      upstreamPath: anthropic ? "/api/workspace/inference/v1/messages" : "/v1/chat/completions",
      headers: anthropic ? { "anthropic-version": "2023-06-01" } : {},
    }).catch((error) => sendBridgeError(res, 502, "freebuff_transport_error", `Freebuff bridge error: ${error instanceof Error ? error.message : String(error)}`))
  }
  return sendBridgeError(res, 404, "freebuff_error", `Unsupported Freebuff bridge route: ${req.method} ${p}`)
}

// ---------------------------------------------------------------------------
// Servers
// ---------------------------------------------------------------------------

export function freepiPort() {
  return parseInt(process.env.OLLIECODE_FREEPI_PORT || process.env.EMBERCODE_FREEPI_PORT || "4697", 10) || 4697
}
export function freecodePort() {
  return parseInt(process.env.OLLIECODE_FREECODE_PORT || process.env.EMBERCODE_FREECODE_PORT || "4698", 10) || 4698
}
export function freebuffPort() {
  return parseInt(process.env.EMBERCODE_FREEBUFF_PORT || "4699", 10) || 4699
}

function listenWithRetry(server, port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    let attempts = 0
    const tryListen = () => {
      attempts += 1
      const onError = (error) => {
        // Another instance (e.g. the background service or a previous run) already
        // owns this bridge port: treat it as ready instead of retrying forever.
        if (error && error.code === "EADDRINUSE") resolve(true)
        else resolve(false)
      }
      server.once("error", onError)
      server.listen(port, host, () => {
        server.off("error", onError)
        resolve(true)
      })
    }
    tryListen()
  })
}

function makeServer(handler) {
  return http.createServer((req, res) => {
    let url
    try {
      url = new URL(req.url || "/", "http://127.0.0.1")
    } catch {
      return sendBridgeError(res, 400, "bad_request", "Malformed request URL")
    }
    try {
      handler(req, res, url)
    } catch (error) {
      sendBridgeError(res, 500, "bridge_error", error instanceof Error ? error.message : String(error))
    }
  })
}

let started = false

export async function startBridges() {
  if (started) return
  started = true
  const servers = [
    { name: "freepi", server: makeServer(freepiHandler), port: freepiPort() },
    { name: "freecode", server: makeServer(freecodeHandler), port: freecodePort() },
    { name: "freebuff", server: makeServer(freebuffHandler), port: freebuffPort() },
  ]
  for (const s of servers) {
    s.server.keepAliveTimeout = 65000
    s.server.requestTimeout = 0
    await listenWithRetry(s.server, s.port)
  }
}

export function stopBridges() {
  // Process teardown handles socket closure; nothing persistent is held.
  started = false
}
