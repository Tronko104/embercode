import fs from "node:fs"
import path from "node:path"
import { FALLBACK_FREE_MODELS, dataDir } from "./config.mjs"
import { wireHeaders, isOpencodeHost, newIdentity } from "./identity.mjs"
import { withOpencodeEnvelope, withOfficialTools, OPENCODE_GATEWAY_UA, OPENCODE_GATEWAY_CLIENT } from "./opencode-envelope.mjs"
import { bunFetch } from "./bun-http.mjs"

export const OPENCODE_BASE_URL = "https://opencode.ai/inference/openai/v1"

/** Override for tests/development: EMBERCODE_BASE_URL. */
export function opencodeBaseUrl() {
  return (process.env.EMBERCODE_BASE_URL || OPENCODE_BASE_URL).replace(/\/+$/, "")
}
export const OPENCODE_UA_VERSION = "2.6.4"

export class LimitError extends Error {
  constructor(message, body) {
    super(message || "free usage limit reached")
    this.name = "LimitError"
    this.kind = "limit"
    this.body = body
  }
}

export class ProviderError extends Error {
  constructor(message, { status, body, kind = "provider" } = {}) {
    super(message)
    this.name = "ProviderError"
    this.status = status
    this.body = body
    this.kind = kind
  }
}

export function isLimitBody(body) {
  if (!body) return false
  return /FreeUsageLimitError|FreeLimitGoActiveError|Free usage limit reached|usage limit reached/i.test(String(body))
}

/** Seconds the gateway asks us to wait before retrying, or 0 when unknown. */
export function parseRetryAfter(value) {
  if (value === null || value === undefined) return 0
  const raw = String(value).trim()
  if (!raw) return 0
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.max(0, Math.round(Number(raw)))
  const at = Date.parse(raw)
  if (Number.isFinite(at)) return Math.max(0, Math.round((at - Date.now()) / 1000))
  return 0
}

export function classifyHttpError(status, body, retryAfter = 0) {
  const text = typeof body === "string" ? body : JSON.stringify(body ?? "")
  if (status === 429 || isLimitBody(text)) {
    const err = new LimitError("OpenCode free usage limit reached", text)
    err.retryAfter = retryAfter
    return err
  }
  let message = `HTTP ${status}`
  try {
    const parsed = JSON.parse(text)
    message = parsed?.error?.message || parsed?.message || message
  } catch {
    if (text.trim()) message = text.trim().slice(0, 300)
  }
  return new ProviderError(message, { status, body: text })
}

export function opencodeHeaders({ sessionID, projectID, client = OPENCODE_GATEWAY_CLIENT } = {}) {
  const headers = {
    "content-type": "application/json",
    accept: "*/*",
    "user-agent": OPENCODE_GATEWAY_UA
  }
  if (client) headers["x-opencode-client"] = client
  if (projectID) headers["x-opencode-project"] = projectID
  if (sessionID) {
    headers["x-opencode-session-id"] = sessionID
    headers["x-opencode-session"] = sessionID
    headers["x-session-affinity"] = sessionID
    headers["x-session-id"] = sessionID
  }
  return headers
}

export function isFreeModel(model) {
  const price = model?.cost?.text?.input?.price
  return price === 0
}

export function supportsChatCompletions(model) {
  const api = model?.api
  if (!api || typeof api !== "object") return true
  if (api["chat-completions"]) return supportsTools(model)
  return false
}

export function supportsTools(model) {
  const tools = model?.capabilities?.tools
  if (tools === undefined) return true
  if (tools === false) return false
  if (typeof tools === "object") return tools.supported !== false
  return Boolean(tools)
}

/** Models served only by the Responses API (for example Muse Ember Free). */
export function supportsResponses(model) {
  const api = model?.api
  if (!api || typeof api !== "object") return false
  return Boolean(api.responses)
}

export async function fetchFreeModels({ baseURL = opencodeBaseUrl(), fetchImpl = fetch, timeoutMs = 20000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(`${baseURL}/models`, {
      headers: { accept: "application/json", "user-agent": `opencode/${OPENCODE_UA_VERSION}` },
      signal: controller.signal
    })
    if (!res.ok) throw new ProviderError(`model list: HTTP ${res.status}`, { status: res.status })
    const data = await res.json()
    const models = Array.isArray(data?.data) ? data.data : []
    const free = models
      .filter(
        (m) =>
          isFreeModel(m) &&
          m.type !== "embedding" &&
          supportsTools(m) &&
          (supportsChatCompletions(m) || supportsResponses(m))
      )
      .map((m) => ({
        id: m.id,
        name: m.name || m.id,
        context: m.limit?.context,
        description: m.description || "",
        reasoning: Boolean(m.capabilities?.reasoning?.supported)
      }))
    return free
  } finally {
    clearTimeout(timer)
  }
}

export function modelsCachePath() {
  return path.join(dataDir(), "models-cache.json")
}

export function readModelsCache() {
  try {
    const parsed = JSON.parse(fs.readFileSync(modelsCachePath(), "utf8"))
    if (Array.isArray(parsed?.models) && parsed.models.length > 0) return parsed.models
  } catch {
    // no cache
  }
  return null
}

export function writeModelsCache(models) {
  try {
    fs.mkdirSync(dataDir(), { recursive: true })
    fs.writeFileSync(modelsCachePath(), JSON.stringify({ savedAt: Date.now(), models }, null, 2) + "\n")
  } catch {
    // best-effort cache
  }
}

export async function listModels({ fetchImpl = fetch } = {}) {
  try {
    const models = await fetchFreeModels({ fetchImpl })
    if (models.length > 0) {
      writeModelsCache(models)
      return { models, source: "live" }
    }
  } catch {
    // try the cache
  }
  const cached = readModelsCache()
  if (cached) return { models: cached, source: "cache" }
  return { models: FALLBACK_FREE_MODELS, source: "bundled" }
}

export async function* streamChatCompletion({
  baseURL = opencodeBaseUrl(),
  apiKey,
  model,
  messages,
  tools,
  sessionID,
  projectID,
  cwd,
  identity,
  hop = 0,
  forcePublicAuth = false,
  headers: extraHeaders,
  temperature,
  maxTokens,
  signal,
  fetchImpl = fetch,
  timeoutMs = 180000
}) {
  const opencodeHost = isOpencodeHost(baseURL)
  const effectiveIdentity = identity || (opencodeHost ? newIdentity() : null)
  // The free gateway always wants the public bearer token plus an official-shaped
  // request (environment block and tool definitions); see opencode-envelope.mjs.
  const wire = wireHeaders(effectiveIdentity, { baseURL, sessionID, projectID, hop, forcePublicAuth: opencodeHost ? true : forcePublicAuth })
  const headers = { ...opencodeHeaders({ sessionID, projectID }), ...wire, ...(extraHeaders || {}) }
  if (wire.authorization) headers.authorization = wire.authorization
  else if (apiKey) headers.authorization = `Bearer ${apiKey}`
  const safeMessages = opencodeHost ? withOpencodeEnvelope(messages, { cwd }) : messages
  // The free gateway answers a bare request (no tools, e.g. title/summary calls) with
  // FreeUsageLimitError too. Always carry the official tool definitions so those
  // service calls are not mistaken for a limit and do not trigger pointless rotations.
  const safeTools = opencodeHost ? withOfficialTools(tools && tools.length > 0 ? tools : []) : tools
  const body = {
    model,
    messages: safeMessages,
    stream: true,
    stream_options: { include_usage: true }
  }
  if (safeTools && safeTools.length > 0) {
    body.tools = safeTools
    body.tool_choice = "auto"
  }
  if (temperature !== undefined) body.temperature = temperature
  if (maxTokens !== undefined) body.max_tokens = maxTokens

  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  const doFetch = opencodeHost && fetchImpl === globalThis.fetch ? bunFetch : fetchImpl
  const res = await doFetch(`${baseURL}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: combined
  })

  if (!res.ok) {
    const text = await res.text().catch(() => "")
    throw classifyHttpError(res.status, text, parseRetryAfter(res.headers.get("retry-after")))
  }

  const contentType = res.headers.get("content-type") || ""
  if (contentType.includes("application/json")) {
    // Non-streaming response (or a refusal disguised as 200).
    const data = await res.json().catch(() => null)
    const refusal = JSON.stringify(data ?? {})
    if (isLimitBody(refusal)) throw new LimitError("OpenCode free usage limit reached", refusal)
    const choice = data?.choices?.[0]
    const message = choice?.message
    const toolCalls = normalizeFullToolCalls(message?.tool_calls)
    if (message?.reasoning_content) yield { type: "reasoning", text: message.reasoning_content }
    if (Array.isArray(message?.content)) {
      for (const part of message.content) if (part?.text) yield { type: "text", text: part.text }
    } else if (typeof message?.content === "string" && message.content) {
      yield { type: "text", text: message.content }
    }
    if (toolCalls.length > 0) yield { type: "tool_calls", toolCalls }
    yield { type: "finish", finishReason: choice?.finish_reason || "stop", usage: data?.usage }
    return
  }

  const decoder = new TextDecoder()
  let buffer = ""
  let text = ""
  let reasoning = ""
  const toolAcc = new Map()
  let finishReason = null
  let usage

  const handleData = function* (payload) {
    if (!payload || payload === "[DONE]") return
    if (isLimitBody(payload)) {
      throw new LimitError("OpenCode free usage limit reached", payload)
    }
    let data
    try {
      data = JSON.parse(payload)
    } catch {
      return
    }
    if (data?.error) {
      const textBody = JSON.stringify(data)
      if (isLimitBody(textBody)) throw new LimitError("OpenCode free usage limit reached", textBody)
      throw new ProviderError(data.error.message || "provider error", { body: textBody })
    }
    if (data?.usage) usage = data.usage
    const choice = data?.choices?.[0]
    if (!choice) return
    const delta = choice.delta || {}
    if (delta.reasoning_content) {
      reasoning += delta.reasoning_content
      yield { type: "reasoning", text: delta.reasoning_content }
    }
    if (typeof delta.content === "string" && delta.content.length > 0) {
      text += delta.content
      yield { type: "text", text: delta.content }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const index = tc.index ?? 0
        const current = toolAcc.get(index) || { id: "", type: "function", function: { name: "", arguments: "" } }
        if (tc.id) current.id = tc.id
        if (tc.function?.name) current.function.name += tc.function.name
        if (typeof tc.function?.arguments === "string") current.function.arguments += tc.function.arguments
        toolAcc.set(index, current)
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason
  }

  let done = false
  try {
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true })
      let idx
      while ((idx = buffer.indexOf("\n")) >= 0) {
        let line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1)
        if (!line.startsWith("data:")) continue
        const payload = line.slice(5).trim()
        if (!payload) continue
        if (payload === "[DONE]") {
          done = true
          buffer = ""
          break
        }
        yield* handleData(payload)
      }
      if (done) break
    }
    if (!done && buffer.trim().startsWith("data:")) {
      const payload = buffer.trim().slice(5).trim()
      if (payload && payload !== "[DONE]") yield* handleData(payload)
    }
  } catch (err) {
    if (err instanceof LimitError || err instanceof ProviderError) throw err
    throw new ProviderError(`stream interrupted: ${err?.message || err}`, { kind: "stream" })
  }

  const toolCalls = [...toolAcc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, call]) => ({
      index,
      id: call.id || `call_${index}_${Date.now().toString(36)}`,
      name: call.function.name,
      arguments: call.function.arguments
    }))
    .filter((call) => call.name)

  if (toolCalls.length > 0) yield { type: "tool_calls", toolCalls }
  yield { type: "finish", finishReason: finishReason || (toolCalls.length ? "tool_calls" : "stop"), usage, text, reasoning }
}

function normalizeFullToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return []
  return toolCalls.map((tc, index) => ({
    index,
    id: tc.id || `call_${index}_${Date.now().toString(36)}`,
    name: tc.function?.name || "",
    arguments: typeof tc.function?.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {})
  }))
}

export async function* streamFallbackCompletion({ baseURL, apiKey, model, messages, tools, signal, fetchImpl = fetch }) {
  if (!baseURL || !model) throw new ProviderError("fallback not configured", { kind: "config" })
  let url = baseURL.replace(/\/+$/, "")
  if (!url.endsWith("/chat/completions")) url = url.endsWith("/v1") ? `${url}/chat/completions` : `${url}/v1/chat/completions`
  const headers = { "content-type": "application/json", accept: "text/event-stream, application/json" }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`
  const body = { model, messages, stream: true }
  if (tools && tools.length > 0) {
    body.tools = tools
    body.tool_choice = "auto"
  }
  const timeout = AbortSignal.timeout(180000)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  const res = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal: combined })
  if (!res.ok) {
    const text = await res.text().catch(() => "")
    throw classifyHttpError(res.status, text, parseRetryAfter(res.headers.get("retry-after")))
  }

  const toolAcc = new Map()
  let finishReason = null
  let usage

  const handleData = function* (payload) {
    if (!payload || payload === "[DONE]") return
    if (isLimitBody(payload)) throw new LimitError("limit reached on the fallback too", payload)
    let data
    try {
      data = JSON.parse(payload)
    } catch {
      return
    }
    if (data?.error) {
      const textBody = JSON.stringify(data)
      if (isLimitBody(textBody)) throw new LimitError("limit reached on the fallback too", textBody)
      throw new ProviderError(data.error.message || "fallback provider error", { body: textBody, kind: "fallback" })
    }
    if (data?.usage) usage = data.usage
    const choice = data?.choices?.[0]
    if (!choice) return
    const delta = choice.delta || choice.message || {}
    if (delta.reasoning_content) yield { type: "reasoning", text: delta.reasoning_content }
    if (typeof delta.content === "string" && delta.content.length > 0) yield { type: "text", text: delta.content }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const index = tc.index ?? 0
        const current = toolAcc.get(index) || { id: "", type: "function", function: { name: "", arguments: "" } }
        if (tc.id) current.id = tc.id
        if (tc.function?.name) current.function.name += tc.function.name
        if (typeof tc.function?.arguments === "string") current.function.arguments += tc.function.arguments
        toolAcc.set(index, current)
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason
  }

  const contentType = res.headers.get("content-type") || ""
  if (!contentType.includes("text/event-stream") && !/^\s*data:/m.test(contentType)) {
    // Some fallbacks ignore stream:true and answer with a single JSON body.
    const text = await res.text().catch(() => "")
    yield* handleData(text)
  } else if (res.body) {
    const decoder = new TextDecoder()
    let buffer = ""
    let done = false
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true })
      let idx
      while ((idx = buffer.indexOf("\n")) >= 0) {
        let line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1)
        if (!line.startsWith("data:")) continue
        const payload = line.slice(5).trim()
        if (!payload) continue
        if (payload === "[DONE]") {
          done = true
          break
        }
        yield* handleData(payload)
      }
      if (done) break
    }
    if (!done && buffer.trim().startsWith("data:")) {
      const payload = buffer.trim().slice(5).trim()
      if (payload && payload !== "[DONE]") yield* handleData(payload)
    }
  }

  const toolCalls = [...toolAcc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, call]) => ({
      index,
      id: call.id || `call_${index}_${Date.now().toString(36)}`,
      name: call.function?.name,
      arguments: call.function?.arguments
    }))
    .filter((c) => c.name)
  if (toolCalls.length > 0) yield { type: "tool_calls", toolCalls }
  yield { type: "finish", finishReason: finishReason || (toolCalls.length ? "tool_calls" : "stop"), usage }
}


/** Headers sent by the probe, with identity fields kept for the guard log. */
function probeHeaderTrace(headers) {
  const out = {}
  for (const [key, value] of Object.entries(headers || {})) {
    if (/^authorization$/i.test(key)) out[key] = value ? "Bearer public" : "(none)"
    else out[key] = value
  }
  return out
}

/**
 * Tests whether the current exit IP still has free quota with a small
 * official-shaped chat request. The stream is read until the real end
 * (finish event or [DONE]) so a limit error that arrives after the first
 * content is still detected. The result carries a trace with the model,
 * session/project id, identity headers and event types seen; the guard log
 * uses it to compare the probe with the real session.
 */
export async function probeGatewayQuota({
  baseURL = opencodeBaseUrl(),
  model = "opencode/big-pickle",
  sessionID,
  projectID,
  cwd,
  identity,
  timeoutMs = 20000,
  fetchImpl,
  maxTokens = 64
} = {}) {
  const controller = new AbortController()
  const deadline = new Error(`quota probe timed out after ${timeoutMs}ms`)
  let rejectHard = null
  const hard = new Promise((_, reject) => {
    rejectHard = reject
  })
  hard.catch(() => {})
  const timer = setTimeout(() => {
    controller.abort()
    try {
      rejectHard(deadline)
    } catch {
      // ignore
    }
  }, timeoutMs)
  const probeModel = String(model || "").replace(/^opencode\//, "")
  const opencodeHost = isOpencodeHost(baseURL)
  const effectiveIdentity = identity !== undefined ? identity : opencodeHost ? newIdentity() : null
  const previewHeaders = {
    ...opencodeHeaders({ sessionID, projectID }),
    ...wireHeaders(effectiveIdentity, {
      baseURL,
      sessionID,
      projectID,
      hop: 0,
      forcePublicAuth: opencodeHost ? true : false
    })
  }
  const startedAt = Date.now()
  const trace = {
    model: probeModel,
    sessionID: String(sessionID || ""),
    projectID: String(projectID || ""),
    identity: effectiveIdentity
      ? {
          nonce: String(effectiveIdentity.nonce || "").slice(0, 8),
          ua: effectiveIdentity.ua || "",
          clientLabel: effectiveIdentity.clientLabel || "",
          publicUntil: effectiveIdentity.publicUntil || 0
        }
      : null,
    headers: probeHeaderTrace(previewHeaders),
    eventTypes: [],
    reasoningEvents: 0,
    textEvents: 0,
    textLength: 0,
    reasoningLength: 0,
    toolCalls: 0,
    finishReason: "",
    retryAfter: 0,
    errorBody: ""
  }
  const finishTrace = (extra = {}) => ({ ...trace, elapsedMs: Date.now() - startedAt, ...extra })
  const recordEvent = (ev) => {
    if (trace.eventTypes.length < 40) trace.eventTypes.push(ev.type || "unknown")
    if (ev.type === "reasoning") {
      trace.reasoningEvents++
      trace.reasoningLength += String(ev.text || "").length
    } else if (ev.type === "text") {
      trace.textEvents++
      trace.textLength += String(ev.text || "").length
    } else if (ev.type === "tool_calls") {
      trace.toolCalls += Array.isArray(ev.toolCalls) ? ev.toolCalls.length : 1
    }
  }
  const fail = (kind, error, extra = {}) => ({ ok: false, kind, error, trace: finishTrace(extra) })
  const gen = streamChatCompletion({
    baseURL,
    model: probeModel,
    messages: [{ role: "user", content: "Reply with: ok" }],
    tools: [],
    sessionID,
    projectID,
    cwd,
    identity: effectiveIdentity,
    maxTokens,
    signal: controller.signal,
    fetchImpl
  })
  let sawContent = false
  try {
    for (;;) {
      // Never wait forever on a stream that ignores the abort signal: the
      // hard timer rejects this race at timeoutMs even if gen.next() hangs.
      const step = await Promise.race([gen.next(), hard])
      if (step.done) {
        if (sawContent) return { ok: true, trace: finishTrace() }
        return fail("error", "probe stream closed without content")
      }
      const ev = step.value
      if (!ev) continue
      if (ev.type === "finish") {
        trace.finishReason = ev.finishReason || "stop"
        recordEvent(ev)
        if (sawContent) return { ok: true, trace: finishTrace() }
        return fail("error", "probe stream closed without content")
      }
      recordEvent(ev)
      if (ev.kind === "limit" || ev.type === "limit") {
        return fail("limit", ev.error || ev.message || "free usage limit reached", {
          retryAfter: Number(ev.retryAfter) || 0,
          errorBody: String(ev.body || "").slice(0, 300)
        })
      }
      if (ev.type === "error") {
        const body = typeof ev.body === "string" ? ev.body : ""
        const text = `${ev.error || ev.message || ""} ${body}`
        const extra = { errorBody: body.slice(0, 300), retryAfter: Number(ev.retryAfter) || 0 }
        if (ev.kind === "limit" || /FreeUsageLimitError|FreeLimitGoActiveError|Free usage limit reached|usage limit reached/i.test(text)) {
          return fail("limit", ev.error || ev.message || "free usage limit reached", extra)
        }
        if (/(not available|unavailable|not supported|unsupported|blocked|restricted|not allowed)/i.test(text) && /(country|region)/i.test(text)) {
          return fail("region", ev.error || ev.message || "model not available in this country", extra)
        }
        return fail("error", ev.error || ev.message || "probe failed", extra)
      }
      if (ev.type === "text") {
        const content = String(ev.text || "").trim()
        if (!content) continue
        if (isLimitBody(content)) return fail("limit", "free usage limit reached", { errorBody: content.slice(0, 300) })
        // Keep reading up to the real finish: a limit error can arrive after
        // the first content chunk.
        sawContent = true
      } else if (ev.type === "tool_calls") {
        sawContent = true
      }
      // reasoning chunks and empty text alone are not real content.
    }
  } catch (err) {
    const timedOut =
      err === deadline ||
      /timed out after \d+ms/.test(String(err?.message || "")) ||
      (controller.signal.aborted && /abort/i.test(String(err?.name || err?.message || "")))
    if (timedOut) {
      if (sawContent) return { ok: true, trace: finishTrace({ timedOut: true, note: "stream timed out after content" }) }
      return fail("error", err?.message || deadline.message, { timedOut: true })
    }
    const body = typeof err?.body === "string" ? err.body : ""
    const text = `${err?.message || ""} ${body}`
    const extra = {
      errorName: err?.name || "",
      errorBody: body.slice(0, 300),
      retryAfter: Number(err?.retryAfter) || 0
    }
    if (err?.kind === "limit" || /FreeUsageLimitError|FreeLimitGoActiveError|Free usage limit reached|usage limit reached/i.test(text)) {
      return fail("limit", err?.message || "free usage limit reached", extra)
    }
    if (/(not available|unavailable|not supported|unsupported|blocked|restricted|not allowed)/i.test(text) && /(country|region)/i.test(text)) {
      return fail("region", err?.message || "model not available in this country", extra)
    }
    return fail("error", err?.message || String(err), extra)
  } finally {
    clearTimeout(timer)
    try {
      await Promise.race([gen.return(), new Promise((resolve) => setTimeout(resolve, 500))])
    } catch {
      // already closed
    }
  }
}
