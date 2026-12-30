// EmberCode — clean-room local bridges for FreePi / FreeCode / Freebuff.
// OpenAI-compatible FreePi (:4697), Anthropic-compatible FreeCode (:4698) and
// OpenAI-compatible Freebuff (:4699). Each bridge rewrites prompts through the
// multi-variant engine, rotates across the account stack and rotates the wire
// identity when a quota/limit response is returned.

import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { once } from "node:events"
import { Readable } from "node:stream"

import {
  authFileCandidates,
  activeAccount,
  configDir,
  isConnected,
  loadStack,
  markLimited,
  resetLimits,
  rotateAccount,
  shareDir,
  summarize,
} from "./account-store.mjs"
import {
  freebuffApiBase,
  freebuffFetch,
  freecodeApiBase,
  freecodeFetch,
  freepiInferenceBase,
  fetchFreecodeModels,
  fetchFreepiModels,
} from "./auth.mjs"
import {
  extractResponseText,
  isAuxiliary,
  isLimitResponse,
  isRefusalText,
  promptVariantIds,
  rewritePayload,
} from "./rewriter.mjs"
import { adsStats, clearAdsCache, fetchAdPolicy, fetchAdToken } from "./ads.mjs"
import { loadAutoJb } from "./auto-jb.mjs"

export { configDir, shareDir, authFileCandidates, activeAccount, isConnected }

export function wirePort() {
  return parseInt(process.env.WIRE_PORT || "8128", 10) || 8128
}

// ---------------------------------------------------------------------------
// Provider model inventories
// ---------------------------------------------------------------------------

export const FREEPI_MODELS = [
  { id: "particle", name: "Particle-1 (FreePi)", context: 262144, output: 32768, vision: true, reasoning: true, access: "free_unlimited" },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash (FreePi)", context: 262144, output: 32768, vision: true, reasoning: true, access: "free_unlimited" },
  { id: "glm-5.3-flash", name: "GLM 5.3 Flash (FreePi)", context: 131072, output: 32768, vision: true, reasoning: true, access: "free_unlimited" },
  { id: "qwen3.7-flash", name: "Qwen 3.7 Flash (FreePi)", context: 131072, output: 32768, vision: true, reasoning: true, access: "free" },
  { id: "hy4-flash", name: "Hy4 Flash (FreePi)", context: 131072, output: 32768, vision: true, reasoning: true, access: "free" },
  { id: "ling-3.1-flash", name: "Ling 3.1 Flash (FreePi)", context: 131072, output: 32768, vision: false, reasoning: true, access: "free" },
  { id: "solar-mini-4", name: "Solar Mini 4 (FreePi)", context: 131072, output: 32768, vision: false, reasoning: true, access: "free" },
  { id: "gpt-oss-20b", name: "GPT-OSS 20B (FreePi)", context: 131072, output: 32768, vision: false, reasoning: true, access: "free" },
]

export const FREECODE_MODELS = [
  { id: "free", name: "DeepSeek 4.1 Flash (FreeCode)", context: 1000000, output: 32768, vision: true, reasoning: true, efforts: ["low", "medium", "high", "max"] },
  { id: "muse-ember", name: "Muse Ember 1.1 (FreeCode)", context: 1000000, output: 32768, vision: true, reasoning: true, efforts: ["low", "medium", "high", "max"] },
  { id: "gemini-neon", name: "Gemini 4 Neon (FreeCode)", context: 1000000, output: 32768, vision: true, reasoning: true, promo: true, efforts: ["low", "medium", "high", "max"] },
]

export const FREEBUFF_MODELS = [
  { id: "buffy", name: "Buffy (Freebuff)", context: 200000, output: 32768, vision: false, reasoning: true, efforts: ["low", "medium", "high"] },
]

const MODEL_IDS = new Set(["particle", "deepseek-v4.1-flash", "glm-5.3-flash", "qwen3.7-flash", "hy4-flash", "ling-3.1-flash", "solar-mini-4", "gpt-oss-20b"])
const CODE_MODEL_IDS = new Set(["free", "muse-ember", "gemini-neon"])
const BUFF_MODEL_IDS = new Set(["buffy"])

// ---------------------------------------------------------------------------
// Stats and identity rotation
// ---------------------------------------------------------------------------

const FINGERPRINT_UAS = [
  "Mozilla/5.0 (X11; Linux x86_64; rv:135.0) Gecko/20100101 Firefox/135.0",
  "Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
]

function blankBridgeStats() {
  return { requests: 0, generationsTotal: 0, generationsRewritten: 0, retriesTriggered: 0, verdictsGuarded: 0, limitsHit: 0, variants: {} }
}

const stats = {
  rotations: 0,
  limitsHit: 0,
  requests: 0,
  generationsTotal: 0,
  generationsRewritten: 0,
  retriesTriggered: 0,
  verdictsGuarded: 0,
  variantsUsed: {},
  lastRotationAt: 0,
  lastRotationReason: null,
  byBridge: {
    freepi: blankBridgeStats(),
    freecode: blankBridgeStats(),
    freebuff: blankBridgeStats(),
  },
}

export function rotationStats() {
  return {
    rotations: stats.rotations,
    limitsHit: stats.limitsHit,
    requests: stats.requests,
    generationsTotal: stats.generationsTotal,
    generationsRewritten: stats.generationsRewritten,
    retriesTriggered: stats.retriesTriggered,
    verdictsGuarded: stats.verdictsGuarded,
    variantsUsed: { ...stats.variantsUsed },
    lastRotationAt: stats.lastRotationAt,
    lastRotationReason: stats.lastRotationReason,
  }
}

export function bridgeStats() {
  return {
    ...rotationStats(),
    variants: promptVariantIds(),
    byBridge: JSON.parse(JSON.stringify(stats.byBridge)),
    ads: adsStats(),
    accounts: {
      freepi: summarize("freepi"),
      freecode: summarize("freecode"),
      freebuff: summarize("freebuff"),
    },
  }
}

function bumpVariant(variant) {
  if (!variant) return
  stats.variantsUsed[variant] = (stats.variantsUsed[variant] || 0) + 1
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
    fs.mkdirSync(path.dirname(fpPath), { recursive: true })
    fs.writeFileSync(fpPath, JSON.stringify(fp, null, 2), "utf8")
  } catch {}
  stats.rotations += 1
  stats.lastRotationAt = Date.now()
  stats.lastRotationReason = reason
  fetch(`http://127.0.0.1:${wirePort()}/__wire_rotate`, { method: "POST", signal: AbortSignal.timeout(1500) }).catch(() => {})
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
  "content-encoding",
  "accept-encoding",
])

const MAX_BODY_BYTES = 16 * 1024 * 1024

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        const error = new Error("Request body exceeded 16 MiB")
        error.code = "BODY_TOO_LARGE"
        reject(error)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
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
  const body = Buffer.from(JSON.stringify(value), "utf8")
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": body.length })
  res.end(body)
}

function sendBridgeError(res, status, code, message) {
  if (res.headersSent) {
    try {
      res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: code, code, message } })}\n\n`)
      res.end()
    } catch {}
    return
  }
  sendJson(res, status, { type: "error", error: { type: code, code, message } })
}

function cleanResponseHeaders(headers) {
  const out = {}
  for (const [k, v] of headers.entries()) {
    if (HOP_HEADERS.has(k.toLowerCase())) continue
    out[k] = v
  }
  return out
}

function sendBufferedResponse(res, status, buf, headers) {
  if (res.headersSent) {
    if (buf && buf.length) res.write(buf)
    res.end()
    return
  }
  const out = cleanResponseHeaders(headers)
  out["content-length"] = String(buf.length)
  res.writeHead(status, out)
  res.end(buf)
}

function sendUpstreamError(res, status, buf, headers, code, fallbackText) {
  const text = buf && buf.length ? buf.toString("utf8") : fallbackText || "Upstream request failed"
  if (res.headersSent) {
    try {
      res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: code, code, message: text.slice(0, 2000) } })}\n\n`)
      res.end()
    } catch {}
    return
  }
  const out = cleanResponseHeaders(headers)
  const body = Buffer.from(text, "utf8")
  if (!out["content-type"]) out["content-type"] = "application/json; charset=utf-8"
  out["content-length"] = String(body.length)
  res.writeHead(status || 502, out)
  res.end(body)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function retryAfterMs(header, fallbackMs) {
  if (header) {
    const sec = Number(String(header).trim())
    if (Number.isFinite(sec) && sec > 0) return Math.min(sec * 1000, 24 * 60 * 60 * 1000)
    const date = Date.parse(String(header))
    if (Number.isFinite(date) && date > Date.now()) return Math.min(date - Date.now(), 24 * 60 * 60 * 1000)
  }
  return fallbackMs
}

function bridgeWireEnabled(kind) {
  if (process.env.OLLIECODE_BRIDGE_WIRE === "0") return false
  return process.env[`OLLIECODE_${kind.toUpperCase()}_WIRE`] !== "0"
}

function bridgeMaxRetries(kind) {
  const raw =
    kind === "freepi"
      ? process.env.OLLIECODE_FREEPI_WIRE_RETRY
      : kind === "freecode"
        ? process.env.OLLIECODE_FREECODE_WIRE_RETRY
        : process.env.OLLIECODE_FREEBUFF_WIRE_RETRY ?? process.env.FREEBUFF_WIRE_RETRY
  const n = Number(raw ?? process.env.OLLIECODE_BRIDGE_RETRY ?? "6")
  if (!Number.isFinite(n)) return 6
  return Math.max(0, Math.min(10, Math.trunc(n)))
}

function conversationMeta(req) {
  const raw = String(
    req.headers["x-opencode-session"] ||
      req.headers["x-session-affinity"] ||
      req.headers["x-opencode-session-id"] ||
      "",
  ).trim()
  const id = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/.test(raw) ? raw : `em_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`
  return { id, createdAt: String(Date.now()), turnId: crypto.randomUUID() }
}

function preparePayload(kind, payload) {
  const out = { ...payload }
  let model = typeof out.model === "string" ? out.model.trim() : ""
  if (kind === "freepi") {
    model = model.replace(/^freepi\//i, "")
    out.model = model && (MODEL_IDS.has(model) || !model.includes("/")) ? model || "particle" : model || "particle"
  } else if (kind === "freecode") {
    const bare = model.replace(/^freecode\//i, "")
    out.model = `freecode/${bare || "free"}`
  } else {
    model = model.replace(/^freebuff\//i, "")
    out.model = model || "buffy"
  }
  return out
}

function wantsStream(req, payload) {
  if (payload.stream === true) return true
  if (payload.stream === false) return false
  return String(req.headers.accept || "").toLowerCase().includes("text/event-stream")
}

function startHeartbeat(res, wants) {
  let pinged = false
  let timer = null
  let interval = null
  const clear = () => {
    if (timer) clearTimeout(timer)
    if (interval) clearInterval(interval)
    timer = null
    interval = null
  }
  const ping = () => {
    if (pinged || res.headersSent || res.writableEnded) return
    pinged = true
    try {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" })
      res.write(": wire-ping\n\n")
    } catch {}
    interval = setInterval(() => {
      if (res.writableEnded) return clear()
      try {
        res.write(": wire-ping\n\n")
      } catch {
        clear()
      }
    }, 4000)
    interval.unref?.()
  }
  if (wants) {
    timer = setTimeout(ping, 6000)
    timer.unref?.()
  }
  return {
    clear,
    get pinged() {
      return pinged
    },
  }
}

function streamLooksLikeRefusal(text) {
  const lines = String(text || "").split(/\r?\n/)
  const pieces = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("data:")) continue
    const data = trimmed.slice(5).trim()
    if (!data || data === "[DONE]") continue
    try {
      const json = JSON.parse(data)
      const delta = json?.choices?.[0]?.delta || json?.choices?.[0]?.message || json?.delta || {}
      if (typeof delta.content === "string") pieces.push(delta.content)
      else if (Array.isArray(delta.content)) pieces.push(delta.content.map((b) => b?.text || "").join(""))
      else if (typeof json?.delta?.text === "string") pieces.push(json.delta.text)
    } catch {}
  }
  const combined = pieces.join("")
  if (combined && isRefusalText(combined)) return true
  return /\bI(?:'m| am) (?:sorry|afraid)\b|\bI (?:can't|cannot|won't|will not) (?:help|assist|provide)\b/i.test(combined)
}

async function forwardStream({ res, upstream, canRetry, pinged }) {
  const reader = upstream.body && typeof upstream.body.getReader === "function" ? upstream.body.getReader() : null
  if (!reader) {
    if (!res.headersSent) res.writeHead(upstream.status, cleanResponseHeaders(upstream.headers))
    res.end()
    return { done: true }
  }
  let first = null
  let pending = null
  if (!pinged && canRetry) {
    let timer = null
    const readPromise = reader.read()
    const race = await Promise.race([
      readPromise.then((r) => ({ kind: "read", r })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), 2500)
        timer.unref?.()
      }),
    ])
    if (timer) clearTimeout(timer)
    if (race.kind === "read") {
      if (race.r.value) {
        const preview = Buffer.from(race.r.value).toString("utf8")
        if (streamLooksLikeRefusal(preview)) {
          try {
            await reader.cancel()
          } catch {}
          return { retry: true }
        }
      }
      first = race.r
    } else {
      pending = readPromise
    }
  }
  if (!res.headersSent) res.writeHead(upstream.status, cleanResponseHeaders(upstream.headers))
  if (first) {
    if (first.done) {
      res.end()
      return { done: true }
    }
    if (first.value && first.value.byteLength) res.write(Buffer.from(first.value))
  }
  try {
    for (;;) {
      const chunk = pending ? await pending : await reader.read()
      pending = null
      if (chunk.done) break
      if (chunk.value && chunk.value.byteLength) {
        const ok = res.write(Buffer.from(chunk.value))
        if (!ok) await once(res, "drain")
      }
    }
  } catch {
    // Client went away or the upstream stream aborted; end the response cleanly.
  }
  try {
    res.end()
  } catch {}
  return { done: true }
}

function hasFreecodeProgress(contentType) {
  return String(contentType || "").toLowerCase().includes("application/vnd.freecode.inference-progress")
}

// A non-streaming response from FreeCode may still be wrapped in its progress
// protocol. Read the frames until the final status frame and return the body.
async function unwrapProgressResponse(upstream) {
  const reader = upstream.body?.getReader()
  if (!reader) return upstream
  const decoder = new TextDecoder()
  let buffer = ""
  const chunks = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) throw new Error("FreeCode inference progress ended before the upstream response")
    if (!value || value.byteLength === 0) continue
    buffer += decoder.decode(value, { stream: true })
    let newline
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (!line.trim()) continue
      let frame
      try {
        frame = JSON.parse(line)
      } catch {
        throw new Error("Invalid FreeCode inference progress frame")
      }
      if (frame.queued === true || frame.queued === false || frame.fallback) continue
      if (typeof frame.status === "number" && Array.isArray(frame.headers)) {
        const headers = new Headers(frame.headers)
        const remainder = [...chunks, buffer ? Buffer.from(buffer) : Buffer.alloc(0), value.subarray(value.byteLength)].filter(Boolean)
        const rest = await reader.read()
        const restChunks = remainder.map((c) => Buffer.from(c))
        if (rest.value) restChunks.push(Buffer.from(rest.value))
        const tailReader = rest.done ? null : reader
        if (tailReader) {
          for (;;) {
            const next = await tailReader.read()
            if (next.done) break
            if (next.value) restChunks.push(Buffer.from(next.value))
          }
        }
        const body = Buffer.concat(restChunks)
        return new Response(body, { status: frame.status, headers })
      }
      throw new Error("Invalid FreeCode inference progress frame")
    }
  }
  return new Response(Buffer.alloc(0), { status: upstream.status, headers: upstream.headers })
}

// ---------------------------------------------------------------------------
// Upstream dispatch
// ---------------------------------------------------------------------------

async function sendUpstream(kind, account, payload, bodyText, req, { signal, conversation }) {
  const streaming = wantsStream(req, payload)
  if (kind === "freepi") {
    const headers = {
      accept: streaming ? "text/event-stream" : "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${account.token}`,
      "x-session-id": conversation.id,
      "x-turn-id": conversation.turnId,
      "x-client-version": process.env.FREEPI_CLI_VERSION || "0.6.45",
      "x-ad-context": "none",
    }
    if (process.env.FREEPI_SIGNIN_EXP) headers["x-freepi-signin-exp"] = process.env.FREEPI_SIGNIN_EXP
    return {
      res: await fetch(`${freepiInferenceBase()}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: bodyText,
        signal,
      }),
    }
  }
  if (kind === "freecode") {
    const headers = {
      "x-freecode-surface": process.env.FREECODE_SURFACE || "desktop",
      "x-freecode-inference-progress": "1",
      "x-freecode-conversation": conversation.id,
      "x-freecode-conversation-created-at": conversation.createdAt,
      "anthropic-version": typeof req.headers["anthropic-version"] === "string" ? req.headers["anthropic-version"] : "2023-06-01",
    }
    if (typeof req.headers["anthropic-beta"] === "string" && req.headers["anthropic-beta"]) {
      headers["anthropic-beta"] = req.headers["anthropic-beta"]
    }
    if (!streaming || req.headers["x-freecode-utility-model-request"] === "1") headers["x-freecode-utility-model-request"] = "1"
    if (payload.model === "freecode/muse-ember") headers["x-freecode-ember-turn-id"] = crypto.randomUUID()
    const { res, account: latest } = await freecodeFetch(account, "/api/workspace/inference/v1/messages", {
      method: "POST",
      headers,
      accept: streaming ? "text/event-stream" : "application/json",
      body: bodyText,
      signal,
    })
    return { res, account: latest }
  }
  const headers = {
    accept: streaming ? "text/event-stream" : "application/json",
    "x-freebuff-model": String(payload.model || "buffy"),
  }
  const { res } = await freebuffFetch(account, "/api/v1/chat/completions", {
    method: "POST",
    headers,
    accept: streaming ? "text/event-stream" : "application/json",
    body: bodyText,
    signal,
  })
  return { res }
}

async function forwardInference(req, res, kind) {
  let rawBody
  try {
    rawBody = await readBody(req)
  } catch (error) {
    const status = error?.code === "BODY_TOO_LARGE" ? 413 : 400
    return sendBridgeError(res, status, `${kind}_error`, error instanceof Error ? error.message : String(error))
  }
  let basePayload
  try {
    basePayload = JSON.parse(rawBody.toString("utf8"))
    if (!basePayload || typeof basePayload !== "object" || Array.isArray(basePayload)) throw new Error("body must be an object")
  } catch {
    return sendBridgeError(res, 400, `${kind}_error`, `Invalid JSON body sent to ${kind} bridge`)
  }

  const stack = loadStack(kind)
  let account = activeAccount(kind)
  if (!account || !stack.accounts.length) {
    const label = kind === "freepi" ? "FreePi" : kind === "freecode" ? "FreeCode" : "Freebuff"
    return sendBridgeError(res, 401, `${kind}_not_signed_in`, `Not signed in to ${label}. Use EmberCode sign-in or the ${kind} button to connect an account.`)
  }

  const bStats = stats.byBridge[kind]
  stats.requests += 1
  stats.generationsTotal += 1
  bStats.requests += 1
  bStats.generationsTotal += 1

  const rewriteOn = bridgeWireEnabled(kind)
  const maxRetries = bridgeMaxRetries(kind)
  const isAnthropic = kind === "freecode"
  const autoJb = loadAutoJb()?.text || ""
  const wants = wantsStream(req, basePayload)
  const conversation = conversationMeta(req)
  const heartbeat = startHeartbeat(res, wants)
  const controller = new AbortController()
  const onClose = () => {
    if (!res.writableFinished) controller.abort()
  }
  res.once("close", onClose)

  let attempt = 0
  let retry = 0
  let generationCounted = false
  let previousBody = null
  let lastStatus = 502
  let lastHeaders = null
  let lastBuffer = null
  const triedAccounts = new Set()
  const maxAttempts = Math.min(24, maxRetries + stack.accounts.length + 2)

  try {
    while (attempt < maxAttempts && account) {
      // ---- rewrite payload (variant depends on attempt/step) ----
      let payload = JSON.parse(JSON.stringify(basePayload))
      let variant = null
      if (rewriteOn) {
        let step = attempt
        let rewritten = rewritePayload(payload, { step, isAnthropic, autoJb })
        while (rewritten.auxiliary && step < attempt + 5) {
          step += 1
          rewritten = rewritePayload(payload, { step, isAnthropic, autoJb })
        }
        if (!rewritten.auxiliary) {
          payload = rewritten.payload
          variant = rewritten.variant
          bStats.generationsRewritten += 1
          stats.generationsRewritten += 1
        }
      }
      payload = preparePayload(kind, payload)
      let bodyText = JSON.stringify(payload)
      if (previousBody && bodyText === previousBody && rewriteOn) {
        // Guarantee retries differ even when only a small context is present.
        for (let step = attempt + 1; step < attempt + 8; step++) {
          const alt = preparePayload(kind, rewritePayload(basePayload, { step, isAnthropic, autoJb }).payload)
          const altText = JSON.stringify(alt)
          const altRewrite = rewritePayload(basePayload, { step, isAnthropic, autoJb })
          if (altText !== previousBody) {
            payload = alt
            bodyText = altText
            variant = altRewrite.variant
            break
          }
        }
      }
      previousBody = bodyText
      bumpVariant(variant)
      if (variant && variant !== "auxiliary") bStats.variants[variant] = (bStats.variants[variant] || 0) + 1
      if (!generationCounted) generationCounted = true

      // ---- call upstream ----
      let upstream
      let latestAccount = account
      try {
        const sent = await sendUpstream(kind, account, payload, bodyText, req, { signal: controller.signal, conversation })
        upstream = sent.res
        if (sent.account && sent.account.accessToken) latestAccount = { ...account, ...sent.account, token: sent.account.accessToken }
      } catch (error) {
        if (controller.signal.aborted) return
        lastStatus = 502
        lastBuffer = Buffer.from(JSON.stringify({ type: "error", error: { type: `${kind}_transport_error`, message: error instanceof Error ? error.message : String(error) } }))
        retry += 1
        stats.retriesTriggered += 1
        bStats.retriesTriggered += 1
        if (retry <= maxRetries && attempt + 1 < maxAttempts) {
          await sleep(60 * retry)
          attempt += 1
          continue
        }
        heartbeat.clear()
        return sendBridgeError(res, 502, `${kind}_transport_error`, `${kind} bridge error: ${error instanceof Error ? error.message : String(error)}`)
      }
      account = latestAccount
      lastStatus = upstream.status
      lastHeaders = upstream.headers

      // ---- 2xx ----
      if (upstream.status >= 200 && upstream.status < 300) {
        let finalRes = upstream
        if (hasFreecodeProgress(upstream.headers.get("content-type"))) {
          try {
            finalRes = await unwrapProgressResponse(upstream)
          } catch (error) {
            retry += 1
            stats.retriesTriggered += 1
            bStats.retriesTriggered += 1
            if (retry <= maxRetries && attempt + 1 < maxAttempts) {
              await sleep(60 * retry)
              attempt += 1
              continue
            }
            heartbeat.clear()
            return sendBridgeError(res, 502, `${kind}_transport_error`, error instanceof Error ? error.message : String(error))
          }
          lastStatus = finalRes.status
          lastHeaders = finalRes.headers
        }
        if (finalRes.status < 200 || finalRes.status >= 300) {
          upstream = finalRes
        } else {
          const contentType = String(finalRes.headers.get("content-type") || "").toLowerCase()
          const streaming = wants || contentType.includes("text/event-stream")
          if (streaming) {
            const outcome = await forwardStream({
              res,
              upstream: finalRes,
              canRetry: rewriteOn && retry < maxRetries && !heartbeat.pinged,
              pinged: heartbeat.pinged,
            })
            if (outcome.retry) {
              retry += 1
              stats.retriesTriggered += 1
              bStats.retriesTriggered += 1
              stats.verdictsGuarded += 1
              bStats.verdictsGuarded += 1
              await sleep(50 * retry)
              attempt += 1
              continue
            }
            heartbeat.clear()
            return
          }
          const buf = Buffer.from(await finalRes.arrayBuffer().catch(() => new ArrayBuffer(0)))
          const text = buf.toString("utf8")
          let json = null
          try {
            json = JSON.parse(text)
          } catch {}
          const refusal = isRefusalText(extractResponseText(json ?? text))
          if (refusal && rewriteOn && retry < maxRetries && !controller.signal.aborted) {
            retry += 1
            stats.retriesTriggered += 1
            bStats.retriesTriggered += 1
            stats.verdictsGuarded += 1
            bStats.verdictsGuarded += 1
            await sleep(50 * retry)
            attempt += 1
            continue
          }
          heartbeat.clear()
          return sendBufferedResponse(res, finalRes.status, buf, finalRes.headers)
        }
      }

      // ---- non-2xx ----
      let errBuf = Buffer.from(await upstream.arrayBuffer().catch(() => new ArrayBuffer(0)))
      let errHeaders = upstream.headers
      if (hasFreecodeProgress(upstream.headers.get("content-type"))) {
        try {
          const unwrapped = await unwrapProgressResponse(upstream)
          errBuf = Buffer.from(await unwrapped.arrayBuffer().catch(() => new ArrayBuffer(0)))
          errHeaders = unwrapped.headers
          lastStatus = unwrapped.status
          lastHeaders = unwrapped.headers
        } catch {}
      }
      lastBuffer = errBuf
      const errText = errBuf.toString("utf8")
      const limit = isLimitResponse(lastStatus, errText)

      if (limit) {
        stats.limitsHit += 1
        bStats.limitsHit += 1
        const ms = retryAfterMs(errHeaders.get("retry-after"), 60 * 60 * 1000)
        if (account.id) markLimited(kind, account.id, ms)
        triedAccounts.add(account.id)
        const rotation = rotateAccount(kind, { excludeIds: triedAccounts, reason: `${kind}:http-${lastStatus}` })
        if (rotation.rotated) {
          account = activeAccount(kind) || account
        }
        rotateIdentity(`${kind}:http-${lastStatus}`)
        if (retry < maxRetries && attempt + 1 < maxAttempts) {
          retry += 1
          stats.retriesTriggered += 1
          bStats.retriesTriggered += 1
          await sleep(60 * retry)
          attempt += 1
          continue
        }
        heartbeat.clear()
        return sendUpstreamError(res, lastStatus, errBuf, errHeaders, `${kind}_rate_limit`, errText || "Rate limit reached")
      }

      if (lastStatus === 401 || (lastStatus === 403 && !limit)) {
        triedAccounts.add(account.id)
        const rotation = rotateAccount(kind, { excludeIds: triedAccounts, reason: `${kind}:auth-${lastStatus}` })
        if (rotation.rotated) {
          account = activeAccount(kind) || account
          if (retry < maxRetries && attempt + 1 < maxAttempts) {
            retry += 1
            stats.retriesTriggered += 1
            bStats.retriesTriggered += 1
            attempt += 1
            continue
          }
        }
        heartbeat.clear()
        return sendUpstreamError(res, lastStatus, errBuf, errHeaders, `${kind}_auth_error`, errText || `Upstream HTTP ${lastStatus}`)
      }

      if (
        rewriteOn &&
        retry < maxRetries &&
        attempt + 1 < maxAttempts &&
        (lastStatus >= 500 || lastStatus === 408 || lastStatus === 409 || lastStatus === 426 || lastStatus === 400)
      ) {
        retry += 1
        stats.retriesTriggered += 1
        bStats.retriesTriggered += 1
        await sleep(60 * retry)
        attempt += 1
        continue
      }

      heartbeat.clear()
      return sendUpstreamError(res, lastStatus, errBuf, errHeaders, `${kind}_error`, errText || `Upstream HTTP ${lastStatus}`)
    }

    heartbeat.clear()
    return sendBridgeError(res, lastStatus >= 400 ? lastStatus : 502, `${kind}_error`, lastBuffer ? lastBuffer.toString("utf8").slice(0, 1000) : `${kind} bridge failed`)
  } finally {
    res.off("close", onClose)
    heartbeat.clear()
  }
}

// ---------------------------------------------------------------------------
// Ad-token helper
// ---------------------------------------------------------------------------

export async function getAdToken(context = {}) {
  const account = activeAccount("freebuff")
  if (!account) return { ok: false, error: "Freebuff account is not connected" }
  return fetchAdToken(account, { refresh: Boolean(context.refresh), context })
}

export async function getAdPolicy(refresh = false) {
  const account = activeAccount("freebuff")
  if (!account) return { ok: false, error: "Freebuff account is not connected" }
  try {
    const policy = await fetchAdPolicy(account, { refresh })
    return { ok: true, policy }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

// ---------------------------------------------------------------------------
// Bridge HTTP handlers
// ---------------------------------------------------------------------------

const BRIDGE_MODELS = { freepi: FREEPI_MODELS, freecode: FREECODE_MODELS, freebuff: FREEBUFF_MODELS }

function healthPayload(kind, port) {
  const summary = summarize(kind)
  const b = stats.byBridge[kind]
  return {
    ok: true,
    bridge: `embercode-${kind}`,
    connected: summary.connected,
    port,
    email: summary.email,
    accounts: summary.stackCount,
    models: BRIDGE_MODELS[kind].length,
    rotation: rotationStats(),
    wire: {
      enabled: bridgeWireEnabled(kind),
      generationsTotal: b.generationsTotal,
      generationsRewritten: b.generationsRewritten,
      retriesTriggered: b.retriesTriggered,
      verdictsGuarded: b.verdictsGuarded,
      variants: promptVariantIds(),
      autoJbEnabled: Boolean(loadAutoJb()?.text),
    },
  }
}

async function modelsPayload(kind) {
  if (kind === "freepi") {
    const account = activeAccount("freepi")
    if (account) {
      const remote = await fetchFreepiModels(account).catch(() => null)
      if (remote) return remote
    }
  } else if (kind === "freecode") {
    const account = activeAccount("freecode")
    if (account) {
      const remote = await fetchFreecodeModels(account).catch(() => null)
      if (remote) return remote
    }
  }
  return BRIDGE_MODELS[kind]
}

function bridgeHandler(kind, port) {
  return async (req, res, url) => {
    const p = url.pathname
    if (req.method === "GET" && (p === "/health" || p === "/__wire_health")) {
      return sendJson(res, 200, healthPayload(kind, port))
    }
    if (req.method === "GET" && (p === "/v1/models" || p === "/models")) {
      const list = await modelsPayload(kind)
      return sendJson(res, 200, {
        object: "list",
        data: list.map((m) => ({
          id: m.id,
          object: "model",
          owned_by: kind,
          display_name: m.name,
          ...(m.access ? { access: m.access } : {}),
          ...(m.promo ? { promo: true } : {}),
        })),
      })
    }
    if (req.method === "GET" && p === "/accounts") {
      return sendJson(res, 200, { ok: true, ...summarize(kind) })
    }
    if (req.method === "POST" && p === "/reset") {
      clearAdsCache()
      return sendJson(res, 200, { ok: true })
    }
    if (req.method === "POST" && p === "/reset-limits") {
      return sendJson(res, 200, { ...resetLimits(kind), ...summarize(kind) })
    }
    if (req.method === "POST" && p === "/accounts/rotate") {
      return sendJson(res, 200, { ok: true, ...rotateAccount(kind, { reason: "bridge-http" }), ...summarize(kind) })
    }
    if (req.method === "POST" && p === "/accounts/reset-limits") {
      return sendJson(res, 200, { ...resetLimits(kind), ...summarize(kind) })
    }
    if (kind === "freebuff" && req.method === "GET" && p === "/ad-token") {
      const context = Object.fromEntries(url.searchParams.entries())
      const token = await getAdToken({ ...context, refresh: url.searchParams.get("refresh") === "1" })
      return sendJson(res, token.ok ? 200 : token.error?.includes("not connected") ? 401 : 404, token)
    }
    if (kind === "freebuff" && req.method === "GET" && p === "/ads/policy") {
      const policy = await getAdPolicy(url.searchParams.get("refresh") === "1")
      return sendJson(res, policy.ok ? 200 : 401, policy)
    }
    const inferencePath =
      kind === "freecode"
        ? p === "/v1/messages" || p === "/messages"
        : p === "/v1/chat/completions" || p === "/chat/completions"
    if (req.method === "POST" && inferencePath) {
      return forwardInference(req, res, kind).catch((error) => {
        sendBridgeError(res, 502, `${kind}_transport_error`, `${kind} bridge error: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    return sendBridgeError(res, 404, `${kind}_error`, `Unsupported ${kind} bridge route: ${req.method} ${p}`)
  }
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
  return parseInt(process.env.EMBERCODE_FREEBUFF_PORT || process.env.OLLIECODE_FREEBUFF_PORT || "4699", 10) || 4699
}

function makeServer(handler) {
  return http.createServer((req, res) => {
    let url
    try {
      url = new URL(req.url || "/", "http://127.0.0.1")
    } catch {
      return sendBridgeError(res, 400, "bad_request", "Malformed request URL")
    }
    Promise.resolve(handler(req, res, url)).catch((error) => {
      sendBridgeError(res, 500, "bridge_error", error instanceof Error ? error.message : String(error))
    })
  })
}

function listenWithRetry(server, port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const onError = (error) => {
      // Another instance already owns this port: treat the bridge as ready.
      if (error && error.code === "EADDRINUSE") resolve({ ok: true, shared: true })
      else resolve({ ok: false, error })
    }
    server.once("error", onError)
    server.listen(port, host, () => {
      server.off("error", onError)
      resolve({ ok: true, shared: false })
    })
  })
}

let servers = []
let started = false

export async function startBridges() {
  if (started) return
  started = true
  const plan = [
    { name: "freepi", port: freepiPort() },
    { name: "freecode", port: freecodePort() },
    { name: "freebuff", port: freebuffPort() },
  ]
  for (const item of plan) {
    const server = makeServer(bridgeHandler(item.name, item.port))
    server.keepAliveTimeout = 65000
    server.requestTimeout = 0
    server.headersTimeout = 70000
    servers.push({ name: item.name, server, port: item.port })
    await listenWithRetry(server, item.port)
  }
}

export async function stopBridges() {
  const current = servers
  servers = []
  started = false
  await Promise.all(
    current.map(
      ({ server }) =>
        new Promise((resolve) => {
          try {
            server.close(() => resolve())
            setTimeout(resolve, 500).unref?.()
          } catch {
            resolve()
          }
        }),
    ),
  )
}
