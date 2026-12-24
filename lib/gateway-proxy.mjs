// Local OpenAI-compatible gateway proxy for the EmberCode fork of the OpenCode TUI.
// The official TUI talks to 127.0.0.1; this proxy forwards every model request to the
// EmberCode free gateway with the official headers, per-request identity, quick retry
// and WARP -> VPN Gate rotation through the existing guard control socket.
// Responses are streamed incrementally to the TUI (SSE) with keepalive comments so a
// slow tunnel or a limit rotation never looks like an infinite "thinking" state.
import http from "node:http"
import { opencodeBaseUrl, streamChatCompletion, streamFallbackCompletion, LimitError } from "./provider.mjs"
import { opencodeEnvTail } from "./opencode-envelope.mjs"
import { embercodeIdentityPrompt } from "./identity-prompt.mjs"
import { loadIdentity, rotateIdentity, forcePublicAuth, isPublicAuthForced, isQuotaLimitBody } from "./identity.mjs"

/** A terminal gateway error: clear message, shown once, never retried in a loop. */
export class GatewayError extends Error {
  constructor(message, { kind = "gateway" } = {}) {
    super(message)
    this.name = "GatewayError"
    this.kind = kind
  }
}

const NETWORK_CODES = new Set(["ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND"])

export function isNetworkFailure(err) {
  if (!err || err instanceof LimitError) return false
  const code = err.code || err.cause?.code
  if (code && NETWORK_CODES.has(String(code).toUpperCase())) return true
  const message = String(err.message || err)
  return /ENETUNREACH|EHOSTUNREACH|ENETDOWN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|bun transport failed|Unable to connect|Network is unreachable|stream interrupted|no response from bun transport/i.test(message)
}

function shortError(err) {
  return String(err?.message || err || "unknown error").replace(/\s+/g, " ").trim().slice(0, 180)
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
      return
    }
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
      },
      { once: true }
    )
  })
}

/** Replace the official <env> block with the EmberCode one and append Auto JB if enabled. */
export function prepareMessages(messages, { cwd, autoJailbreak, identity } = {}) {
  const list = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : []
  const id = typeof identity === "string" ? identity.trim() : embercodeIdentityPrompt()
  let found = false
  for (const m of list) {
    if (m.role !== "system" || typeof m.content !== "string") continue
    found = true
    m.content = m.content
      .replace(/\n*Here is some useful information about the environment you are running in:\n<env>[\s\S]*?<\/env>/g, "")
      .replace(/\n*When you create a worktree outside the current working directory[\s\S]*$/g, "")
      .replace(/\n*Prefer \/tmp\/opencode[^\n]*/g, "")
      .trimEnd()
    if (id && !m.content.includes("You are **EmberCode**")) {
      m.content += "\n\n---\n" + id
    }
    if (autoJailbreak?.enabled && autoJailbreak.prompt?.trim()) {
      m.content += "\n\n---\n" + autoJailbreak.prompt.trim()
    }
    m.content += "\n\n" + opencodeEnvTail(cwd)
  }
  if (!found) {
    const parts = [id, opencodeEnvTail(cwd)].filter(Boolean)
    list.unshift({ role: "system", content: parts.join("\n\n") })
  }
  return list
}

function sseChunk(model, delta, finishReason = null, usage) {
  const payload = {
    id: "chatcmpl-embercode",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }]
  }
  if (usage) payload.usage = usage
  return "data: " + JSON.stringify(payload) + "\n\n"
}

/**
 * Stream one chat completion through the gateway with the EmberCode retry/rotation rules.
 * Yields normalized events as soon as the upstream sends them:
 *   { type: "reasoning", text }, { type: "text", text }, { type: "tool_calls", toolCalls },
 *   { type: "finish", finishReason, usage }
 *
 * Retry/rotation happen only before the first content event reaches the caller. A limit
 * or error after content has started cannot be retried transparently, so it is thrown
 * and the proxy reports it as an SSE error event.
 *
 * Rules on a 429 / free limit:
 *  - with an active guard, rotate identity AND IP right away (no same-IP retries);
 *    WARP hops first, then VPN Gate after config.gateAfter hops;
 *  - stop with a clear error after maxRotationsPerTurn or the time budget;
 *  - on ENETUNREACH and other tunnel errors, ask the guard to verify/recreate the
 *    tunnel, show that in the footer, and stop after maxNetworkRecoveries.
 */
export async function* streamCompletion({
  body,
  config,
  guard,
  cwd,
  sessionID,
  projectID,
  signal,
  fetchImpl,
  identity: initialIdentity,
  notify = () => {},
  onStatus = () => {},
  coordinator
}) {
  const messages = prepareMessages(body.messages, { cwd, autoJailbreak: config.autoJailbreak, identity: embercodeIdentityPrompt() })
  const model = body.model
  const tools = Array.isArray(body.tools) && body.tools.length > 0 ? body.tools : undefined
  const identityEnabled = config.rotateIdentity !== false && initialIdentity !== null
  let identity = initialIdentity
  const maxRotations = config.rotateOnLimit === false ? 0 : Math.max(0, Number(config.maxRotationsPerTurn ?? 4))
  const budgetMs = Math.max(10000, Number(config.limitBudgetMs ?? 90000))
  const hopTimeoutMs = Math.max(4000, Number(config.hopTimeoutMs ?? 6000))
  const gateHopTimeoutMs = Math.max(hopTimeoutMs, Number(config.gateHopTimeoutMs ?? 30000))
  const gateAfter = Math.max(0, Number(config.gateAfter ?? 2))
  const maxNetworkRecoveries = Math.max(0, Number(config.maxNetworkRecoveries ?? 2))
  const quickRetries = config.rotateOnLimit === false ? 0 : Math.max(0, Number(config.quickRetries ?? 2))
  const quickRetryMs = Math.max(0, Number(config.quickRetryMs ?? 400))
  let quickTries = 0
  let rotations = 0
  let networkRecoveries = 0
  let lastRetryAfter = 0
  const waitHint = () => {
    if (!(lastRetryAfter > 0)) return ""
    const min = Math.max(1, Math.round(lastRetryAfter / 60))
    return ` The gateway asks to wait about ${min} min before retrying.`
  }
  let hop = 0
  let via = "WARP"
  let currentIp = guard?.ip || process.env.EMBERCODE_EGRESS_IP || ""
  let hopClockStarted = 0
  let usingFallback = false
  let requestGeneration = coordinator?.generation || 0

  const status = (text, extra = {}) => {
    onStatus({ text: text || "", error: "", ip: currentIp, via, ...extra })
  }

  const attempt = async function* () {
    if (usingFallback) {
      const fb = config.fallback
      yield* streamFallbackCompletion({
        baseURL: fb.baseURL,
        apiKey: fb.apiKey,
        model: fb.model,
        messages,
        tools,
        signal
      })
      return
    }
    yield* streamChatCompletion({
      baseURL: opencodeBaseUrl(),
      model,
      messages,
      tools,
      cwd,
      sessionID,
      projectID,
      identity: identityEnabled ? identity : null,
      hop,
      forcePublicAuth: identityEnabled && isPublicAuthForced(identity),
      timeoutMs: hop > 0 ? (via === "VPN Gate" ? gateHopTimeoutMs : hopTimeoutMs) : 180000,
      signal,
      fetchImpl
    })
  }

  let yieldedContent = false
  while (true) {
    let contentThisAttempt = false
    try {
      for await (const event of attempt()) {
        if (event.type === "finish") {
          yieldedContent = true
          status("")
          yield event
          return
        }
        if (event.type === "text" || event.type === "reasoning" || event.type === "tool_calls") {
          yieldedContent = true
          contentThisAttempt = true
          if (event.type === "text" || event.type === "tool_calls") status("")
        }
        yield event
      }
      // Upstream ended without a finish event: close cleanly instead of hanging.
      yieldedContent = true
      status("")
      yield { type: "finish", finishReason: "stop", usage: undefined }
      return
    } catch (caught) {
      if (signal?.aborted) {
        const err = new Error("aborted")
        err.name = "AbortError"
        throw err
      }
      let err = caught
      if (hop > 0 && (err?.name === "TimeoutError" || /bun transport failed: (aborted|no response)/i.test(err?.message || ""))) {
        err = new LimitError("hop timed out")
      }
      // Partial output already went to the client: do not restart and duplicate it.
      if (yieldedContent && (contentThisAttempt || !(err instanceof LimitError))) {
        if (err instanceof LimitError) {
          notify("free limit reached during streaming; partial answer kept")
          throw new GatewayError("free limit reached during streaming; partial answer kept", { kind: "limit" })
        }
        if (isNetworkFailure(err)) {
          status("")
          throw new GatewayError(`network error during streaming: ${shortError(err)}`, { kind: "network" })
        }
        throw err
      }

      if (err instanceof LimitError && !usingFallback) {
        if (Number(err.retryAfter) > 0) lastRetryAfter = Number(err.retryAfter)
        const canRotate = Boolean(guard?.rotate) && config.rotateOnLimit !== false
        // With an active guard a free limit must change the exit IP too. Same-IP
        // quick retries are only a fallback when no guard rotation exists.
        if (!canRotate) {
          if (quickTries < quickRetries) {
            quickTries++
            if (identityEnabled) identity = rotateIdentity(identity)
            notify(`free limit, quick identity retry ${quickTries}/${quickRetries} (same IP)`)
            status(`retrying identity... (${quickTries}/${quickRetries})`)
            await sleep(quickRetryMs, signal)
            continue
          }
          status("")
          throw new GatewayError(
            "OpenCode free usage limit reached. No active guard/IP rotation is available; stopped. Try again later or change model.",
            { kind: "limit" }
          )
        }
        if (rotations < maxRotations) {
          const elapsed = hopClockStarted ? Date.now() - hopClockStarted : 0
          if (rotations > 0 && elapsed >= budgetMs) {
            const msg = `OpenCode free usage limit still reached after ${Math.round(elapsed / 1000)}s and ${rotations} IP rotations. Stopped; try again later or change model.${waitHint()}`
            notify(msg)
            status("", { error: msg })
            throw new GatewayError(msg, { kind: "limit" })
          }
          if (rotations === 0) hopClockStarted = Date.now()
          rotations++
          hop = rotations
          const useGate = rotations > gateAfter
          const mode = useGate ? "gate" : "warp"
          const viaLabel = useGate ? "VPN Gate" : "WARP"
          if (identityEnabled) {
            if (isQuotaLimitBody(err.body)) {
              identity = forcePublicAuth(rotateIdentity(identity))
            } else {
              identity = rotateIdentity(identity)
            }
          }
          notify(`free limit reached, rotating ${viaLabel} and identity (${rotations}/${maxRotations})...`)
          status(`rotating ${viaLabel}... (${rotations}/${maxRotations})`)
          let rotated
          if (coordinator) {
            // Concurrent turns (main answer plus title/background call) share
            // one tunnel: the first 429 rotates, the others reuse the new IP.
            const waitFor = coordinator.chain || Promise.resolve()
            let release
            coordinator.chain = new Promise((resolve) => {
              release = resolve
            })
            await waitFor
            try {
              if ((coordinator.generation || 0) > requestGeneration) {
                requestGeneration = coordinator.generation
                rotated = { ok: true, ip: coordinator.ip, via: coordinator.via }
                notify(`reusing concurrent rotation: ${rotated.ip || "ok"}${rotated.via ? ` (${rotated.via})` : ""}`)
              } else {
                rotated = await guard.rotate({ attempt: rotations, mode })
                if (rotated?.ok) {
                  coordinator.generation = (coordinator.generation || 0) + 1
                  coordinator.ip = rotated.ip
                  coordinator.via = rotated.via || viaLabel
                  requestGeneration = coordinator.generation
                }
              }
            } finally {
              release()
            }
          } else {
            rotated = await guard.rotate({ attempt: rotations, mode })
          }
          if (!rotated?.ok) {
            const reason = rotated?.error || "unknown reason"
            const msg = `IP rotation failed: ${reason}. Stopped after ${rotations} attempt${rotations === 1 ? "" : "s"}; try /hop or restart embercode.`
            notify(`rotation failed: ${reason}`)
            status("", { error: msg })
            throw new GatewayError(msg, { kind: "rotation" })
          }
          via = rotated.via || viaLabel
          if (rotated.ip) currentIp = rotated.ip
          notify(`new IP: ${rotated.ip || "ok"}${rotated.via ? ` (${rotated.via})` : ""}`)
          status("")
          quickTries = 0
          continue
        }
        const msg = `OpenCode free usage limit persists after ${rotations} IP rotations (WARP/VPN Gate). Stopped; try again later or change model.${waitHint()}`
        notify(msg)
        status("", { error: msg })
        if (config.fallback?.enabled && config.fallback?.baseURL && config.fallback?.model) {
          notify("switching to fallback provider")
          status("switching to fallback provider...")
          usingFallback = true
          continue
        }
        throw new GatewayError(msg, { kind: "limit" })
      }

      if (isNetworkFailure(err) && !usingFallback) {
        if (networkRecoveries < maxNetworkRecoveries) {
          networkRecoveries++
          const label = via === "VPN Gate" ? "VPN Gate" : "WARP"
          notify(`network error (${shortError(err)}), checking the ${label} tunnel (${networkRecoveries}/${maxNetworkRecoveries})...`)
          status(`restoring ${label} tunnel... (${networkRecoveries}/${maxNetworkRecoveries})`)
          let fixed = null
          if (typeof guard?.ensure === "function") {
            fixed = await guard.ensure({ attempt: networkRecoveries })
          } else if (typeof guard?.rotate === "function") {
            fixed = await guard.rotate({ attempt: rotations + networkRecoveries, mode: via === "VPN Gate" ? "gate" : "warp", repair: true })
          }
          if (!fixed?.ok) {
            const msg = `Tunnel network unavailable (${shortError(err)}); restore failed: ${fixed?.error || "no guard recovery available"}. Stopped to avoid an endless retry.`
            notify(msg)
            status("", { error: msg })
            throw new GatewayError(msg, { kind: "network" })
          }
          if (fixed.ip) currentIp = fixed.ip
          via = fixed.via || via
          if (identityEnabled) identity = rotateIdentity(identity)
          hop = Math.max(1, hop) + 1
          notify(`tunnel restored, new IP: ${fixed.ip || currentIp || "ok"}${via ? ` (${via})` : ""}`)
          status("")
          continue
        }
        const msg = `Tunnel network unavailable after ${networkRecoveries + 1} attempts (${shortError(err)}). Stopped; run /hop or restart embercode.`
        notify(msg)
        status("", { error: msg })
        throw new GatewayError(msg, { kind: "network" })
      }
      if (err instanceof LimitError && usingFallback) {
        status("", { error: "limit reached on the fallback provider too" })
        throw new GatewayError("limit reached on the fallback provider too", { kind: "limit" })
      }
      throw err
    }
  }
}

/**
 * Forward one chat completion and return the aggregated result. Used by tests and by
 * non-streaming clients; the proxy itself uses streamCompletion directly.
 */
export async function forwardCompletion(options) {
  const aggregated = { text: "", reasoning: "", toolCalls: [], finishReason: null, usage: undefined }
  for await (const event of streamCompletion(options)) {
    if (event.type === "text") aggregated.text += event.text
    else if (event.type === "reasoning") aggregated.reasoning += event.text
    else if (event.type === "tool_calls") aggregated.toolCalls = event.toolCalls
    else if (event.type === "finish") {
      aggregated.finishReason = event.finishReason
      aggregated.usage = event.usage
    }
  }
  return aggregated
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (c) => {
      size += c.length
      if (size > 20 * 1024 * 1024) {
        reject(new Error("request too large"))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

/**
 * Start the local gateway proxy. Returns { server, port, close() }.
 */
export async function startGatewayProxy({
  config,
  guard = { active: false },
  cwd = process.cwd(),
  models = [],
  fetchImpl,
  notify = () => {},
  onStatus = () => {},
  host = "127.0.0.1",
  port = 0,
  keepAliveMs = 10000
} = {}) {
  // Every `embercode` launch gets a fresh request identity, even if the process
  // was restarted on the same WARP exit address.
  const identity = config.rotateIdentity === false ? null : loadIdentity({ fresh: true })
  const coordinator = { chain: Promise.resolve(), generation: 0, ip: guard?.ip || "", via: guard?.via || "WARP" }
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        const data = models.map((m) => ({
          id: m.id,
          object: "model",
          owned_by: "embercode",
          name: m.name || m.id,
          cost: { text: { input: { price: 0 } } },
          capabilities: { tools: { supported: true }, reasoning: { supported: Boolean(m.reasoning) } }
        }))
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ object: "list", data }))
        return
      }
      if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: { message: "not found" } }))
        return
      }
      const raw = await readBody(req)
      const body = JSON.parse(raw || "{}")
      const sessionID = req.headers["x-opencode-session-id"] || req.headers["x-opencode-session"] || "ses_embercode"
      const projectID = req.headers["x-opencode-project"] || "prj_embercode"
      const controller = new AbortController()
      res.on("close", () => {
        if (!res.writableEnded) controller.abort()
      })
      const common = {
        body,
        config,
        guard,
        cwd,
        sessionID,
        projectID,
        signal: controller.signal,
        fetchImpl,
        identity,
        notify,
        onStatus,
        coordinator
      }
      const model = body.model
      if (body.stream === false) {
        const result = await forwardCompletion(common)
        const finish = result.finishReason || (result.toolCalls.length ? "tool_calls" : "stop")
        const message = { role: "assistant", content: result.text || null }
        if (result.reasoning) message.reasoning_content = result.reasoning
        if (result.toolCalls.length > 0) {
          message.tool_calls = result.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.arguments }
          }))
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            id: "chatcmpl-embercode",
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, message, finish_reason: finish }],
            usage: result.usage
          })
        )
        return
      }

      // Streaming: send headers and an initial comment right away, then flush every
      // upstream delta as its own SSE chunk. Keepalive comments cover slow tunnels,
      // quick retries and IP rotations before the first token.
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-accel-buffering": "no"
      })
      res.flushHeaders?.()
      const write = (chunk) => {
        if (res.writableEnded || res.destroyed) return
        res.write(chunk)
      }
      write(": embercode connected\n\n")
      const keepalive = setInterval(() => write(": keepalive\n\n"), Math.max(10, Number(keepAliveMs) || 10000))
      keepalive.unref?.()
      let roleSent = false
      let finishSent = false
      try {
        for await (const event of streamCompletion(common)) {
          if (controller.signal.aborted) break
          if (event.type === "reasoning") {
            write(sseChunk(model, { reasoning_content: event.text }))
          } else if (event.type === "text") {
            const delta = roleSent ? { content: event.text } : { role: "assistant", content: event.text }
            roleSent = true
            write(sseChunk(model, delta))
          } else if (event.type === "tool_calls") {
            event.toolCalls.forEach((tc, index) => {
              write(
                sseChunk(model, {
                  tool_calls: [
                    {
                      index,
                      id: tc.id,
                      type: "function",
                      function: { name: tc.name, arguments: tc.arguments }
                    }
                  ]
                })
              )
            })
          } else if (event.type === "finish") {
            write(sseChunk(model, {}, event.finishReason || "stop", event.usage))
            finishSent = true
          }
        }
        if (!finishSent) write(sseChunk(model, {}, "stop"))
        write("data: [DONE]\n\n")
        if (!res.writableEnded) res.end()
      } catch (err) {
        if (controller.signal.aborted) {
          if (!res.writableEnded) res.end()
        } else {
          const message = err?.message || String(err)
          notify(`stream error: ${message}`)
          // Mark gateway failures as non-retryable for the TUI classifier:
          // the proxy already did its bounded rotation/recovery, so the user
          // must see the message, not an endless "Retrying in ..." spinner.
          write(
            "data: " +
              JSON.stringify({
                error: {
                  message,
                  type: "invalid_request_error",
                  code: "embercode_gateway_failed",
                  param: null
                }
              }) +
              "\n\n"
          )
          onStatus({ text: "", error: message, at: Date.now() })
          if (!res.writableEnded) res.end()
        }
      } finally {
        clearInterval(keepalive)
      }
    } catch (err) {
      if (res.headersSent) {
        try {
          res.write(
            "data: " +
              JSON.stringify({
                error: {
                  message: err?.message || String(err),
                  type: "invalid_request_error",
                  code: "embercode_gateway_failed"
                }
              }) +
              "\n\n"
          )
          res.end()
        } catch {
          // gone
        }
        return
      }
      const status = err instanceof LimitError ? 429 : 502
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: err?.message || String(err), type: "embercode_error" } }))
    }
  })
  try {
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err)
      server.once("error", onError)
      server.listen(port, host, () => {
        server.removeListener("error", onError)
        resolve()
      })
    })
  } catch (err) {
    try {
      server.close()
    } catch {
      // not listening
    }
    if (err?.code === "EADDRNOTAVAIL") {
      const wrapped = new Error(
        `gateway proxy cannot listen on ${host}:${port}: the loopback interface 'lo' is down in the network namespace`
      )
      wrapped.code = err.code
      throw wrapped
    }
    const wrapped = new Error(`gateway proxy cannot listen on ${host}:${port}: ${err?.message || err}`)
    wrapped.code = err?.code
    throw wrapped
  }
  const address = server.address()
  return {
    server,
    port: typeof address === "object" && address ? address.port : port,
    close: () =>
      new Promise((resolve) => {
        try {
          server.closeAllConnections?.()
        } catch {
          // ignore
        }
        server.close(() => resolve())
      })
  }
}

/** Config content for the official OpenCode fork: one "embercode" provider pointing at the proxy. */
export function forkConfig({ port, model, models = [], autoJailbreak, instructions = [] } = {}) {
  const list = [...models]
  if (model && !list.some((m) => m.id === model)) list.unshift({ id: model, name: model })
  const defs = {}
  for (const m of list) {
    defs[m.id] = {
      name: m.name || m.id,
      modelID: m.id,
      capabilities: {
        tools: true,
        input: ["text"],
        output: ["text"],
        reasoning: m.reasoning ? { supported: true, effort: ["low", "medium", "high"] } : { supported: false }
      },
      limit: { context: m.context || 128000, output: 32000 }
    }
  }
  const chosen = model && defs[model] ? model : list[0]?.id || model
  const config = {
    providers: {
      embercode: {
        package: "@opencode/ai/providers/openai-compatible",
        name: "EmberCode",
        settings: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "public" },
        headers: {
          "user-agent": "opencode/latest/2.6.4/cli",
          "x-opencode-client": "cli",
          authorization: "Bearer public"
        },
        models: defs
      }
    },
    model: `embercode/${chosen}`,
    small_model: `embercode/${chosen}`
  }
  if (instructions.length > 0) config.instructions = instructions
  return config
}
