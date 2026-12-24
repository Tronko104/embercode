import crypto from "node:crypto"
import { opencodeBaseUrl, LimitError, streamChatCompletion, streamFallbackCompletion } from "./provider.mjs"
import { TOOL_DEFINITIONS, executeTool, describeToolCall, canonicalToolName } from "./tools.mjs"
import { loadIdentity, rotateIdentity, forcePublicAuth, isPublicAuthForced, isQuotaLimitBody } from "./identity.mjs"
import { opencodeEnvTail } from "./opencode-envelope.mjs"
import { embercodeIdentityPrompt } from "./identity-prompt.mjs"

// Official OpenCode base system prompt (packages/core/src/session/runner/prompt/system.txt,
// v2 / 2.6.x) with the tool guidance injected by system-prompt.ts.
const OPENCODE_BASE_PROMPT = `You are an AI agent running in OpenCode, a coding agent harness. Help the user accomplish their goals using the tools you have available.

# Harness
- Responses are rendered as GitHub-flavored Markdown.
- \`<system-reminder>\` blocks are harness instructions, not user-authored content. Read and follow them.
- Prefer parallelizing independent tool calls.
- Prefer dedicated tools over shell commands; fall back to the shell when a tool cannot do what you need.
- Do not chain shell commands with separators like \`echo "====";\` or \`printf '---'\`; the output becomes noisy in a way that makes the user's side of the conversation worse.
- Use the write tool to create files or completely replace their content. Prefer using the edit tool for targeted changes.
- Use the edit tool for targeted changes to existing text files.
It replaces the exact text in \`oldString\` with \`newString\`, and the values must differ. By default, \`oldString\` must occur exactly once. If it occurs multiple times, include more surrounding context to make it unique or set \`replaceAll\` to true to replace every occurrence.

# Communication
- Use clear file paths when referring to files.
- Keep responses clear and concise, and avoid unnecessary technical jargon.

# Working in codebases
- Keep changes consistent with the structure, naming, style, and patterns of the surrounding code.
- Treat unfamiliar files or changes as potential user work and investigate before deleting or overwriting them.`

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

export function newSessionId() {
  return "ses_" + crypto.randomBytes(16).toString("hex")
}

export function newProjectId() {
  return "prj_" + crypto.randomBytes(8).toString("hex")
}

export function opencodeBasePrompt() {
  return OPENCODE_BASE_PROMPT
}

export function buildSystemPrompt({ cwd, autoJailbreak, date, identity = embercodeIdentityPrompt() } = {}) {
  const parts = [OPENCODE_BASE_PROMPT]
  if (typeof identity === "string" && identity.trim()) parts.push("---\n" + identity.trim())
  if (autoJailbreak?.enabled && autoJailbreak.prompt?.trim()) {
    parts.push("---\n" + autoJailbreak.prompt.trim())
  }
  parts.push(opencodeEnvTail(cwd, { date }))
  return parts.join("\n\n")
}

export class Agent {
  constructor({ config, cwd, rotateFn, model, sessionID, projectID, identity, callbacks = {} }) {
    this.config = config
    this.cwd = cwd
    this.rotateFn = rotateFn
    this.model = model || config.model
    this.sessionID = sessionID || newSessionId()
    this.projectID = projectID || newProjectId()
    this.identity = identity !== undefined ? identity : config.rotateIdentity === false ? null : loadIdentity()
    this.callbacks = callbacks
    this.messages = [{ role: "system", content: buildSystemPrompt({ cwd, autoJailbreak: config.autoJailbreak }) }]
    this.alwaysAllow = new Set()
    this.lastFallback = null
  }

  setModel(model) {
    this.model = model
  }

  clear() {
    this.messages = [this.messages[0]]
  }

  notify(text) {
    this.callbacks.onNotice?.(text)
  }

  async askPermission(name, args) {
    if (canonicalToolName(name) !== "bash") return "allow"
    if (this.config.autoApprove || this.alwaysAllow.has("bash")) return "allow"
    if (!this.callbacks.askPermission) return "reject"
    const answer = await this.callbacks.askPermission({ name, args, description: describeToolCall(name, args) })
    if (answer === "always") {
      this.alwaysAllow.add("bash")
      return "allow"
    }
    return answer === "allow" ? "allow" : "reject"
  }

  async requestStep({ signal } = {}) {
    const identityEnabled = this.config.rotateIdentity !== false && this.identity !== null
    const maxRotations = this.config.rotateOnLimit === false ? 0 : Math.max(0, Number(this.config.maxRotationsPerTurn ?? 8))
    const budgetMs = Math.max(10000, Number(this.config.limitBudgetMs ?? 120000))
    const hopTimeoutMs = Math.max(4000, Number(this.config.hopTimeoutMs ?? 6000))
    // A VPN Gate hop crosses the world: give it more time than a WARP hop.
    const gateHopTimeoutMs = Math.max(hopTimeoutMs, Number(this.config.gateHopTimeoutMs ?? 30000))
    const quickRetries = this.config.rotateOnLimit === false ? 0 : Math.max(0, Number(this.config.quickRetries ?? 2))
    const quickRetryMs = Math.max(0, Number(this.config.quickRetryMs ?? 400))
    let quickTries = 0
    let rotations = 0
    let usingFallback = false
    let hop = 0
    let via = "WARP"
    let hopClockStarted = 0

    const opencodeAttempt = async function* (agent) {
      yield* streamChatCompletion({
        baseURL: opencodeBaseUrl(),
        model: agent.model,
        messages: agent.messages,
        tools: TOOL_DEFINITIONS,
        cwd: agent.cwd,
        sessionID: agent.sessionID,
        projectID: agent.projectID,
        identity: identityEnabled ? agent.identity : null,
        hop,
        forcePublicAuth: identityEnabled && isPublicAuthForced(agent.identity),
        timeoutMs: hop > 0 ? (via === "VPN Gate" ? gateHopTimeoutMs : hopTimeoutMs) : 180000,
        signal
      })
    }

    const fallbackAttempt = async function* (agent) {
      const fb = agent.config.fallback
      yield* streamFallbackCompletion({
        baseURL: fb.baseURL,
        apiKey: fb.apiKey,
        model: fb.model,
        messages: agent.messages,
        tools: TOOL_DEFINITIONS,
        signal
      })
    }

    while (true) {
      const source = usingFallback ? fallbackAttempt(this) : opencodeAttempt(this)
      const aggregated = { text: "", reasoning: "", toolCalls: [], finishReason: null, usage: undefined }
      let emitted = false
      try {
        for await (const event of source) {
          if (event.type === "text") {
            aggregated.text += event.text
            emitted = true
            this.callbacks.onText?.(event.text)
          } else if (event.type === "reasoning") {
            aggregated.reasoning += event.text
            this.callbacks.onReasoning?.(event.text)
          } else if (event.type === "tool_calls") {
            aggregated.toolCalls = event.toolCalls
          } else if (event.type === "finish") {
            aggregated.finishReason = event.finishReason
            aggregated.usage = event.usage
          }
        }
        return aggregated
      } catch (caught) {
        if (signal?.aborted) {
          const abortErr = new Error("aborted")
          abortErr.name = "AbortError"
          throw abortErr
        }
        let err = caught
        if (hop > 0 && (err?.name === "TimeoutError" || /bun transport failed: (aborted|no response)/i.test(err?.message || ""))) {
          this.notify(`hop ${hop} timed out`)
          err = new LimitError("hop timed out")
        }
        if (err instanceof LimitError && !usingFallback) {
          // The free gateway often answers 429 for a moment (burst) and serves the
          // next request. Try again right away, before paying for a new IP.
          if (quickTries < quickRetries) {
            quickTries++
            if (identityEnabled) this.identity = rotateIdentity(this.identity)
            this.notify(`free limit, quick retry ${quickTries}/${quickRetries}`)
            this.callbacks.onRetry?.({ attempt: quickTries, max: quickRetries, waitMs: quickRetryMs })
            if (emitted) this.notify("the answer was cut off, retrying")
            await sleep(quickRetryMs, signal)
            continue
          }
          if (rotations < maxRotations) {
            const elapsed = hopClockStarted ? Date.now() - hopClockStarted : 0
            if (rotations > 0 && elapsed >= budgetMs) {
              this.notify(`limit rotation stopped after ${Math.round(elapsed / 1000)}s budget (${rotations} hops)`)
            } else {
              if (rotations === 0) hopClockStarted = Date.now()
              rotations++
              hop = rotations
              if (identityEnabled) {
                if (isQuotaLimitBody(err.body)) {
                  this.identity = rotateIdentity(this.identity)
                  this.identity = forcePublicAuth(this.identity)
                } else {
                  this.identity = rotateIdentity(this.identity)
                }
              }
              this.notify(`free limit reached, rotating ${this.rotateFn ? "identity and IP" : "identity"} (${rotations}/${maxRotations})...`)
              this.callbacks.onRotating?.(rotations, maxRotations)
              if (this.rotateFn) {
                const rotated = await this.rotateFn({ attempt: rotations })
                if (!rotated?.ok) {
                  this.notify(`rotation failed: ${rotated?.error || "unknown reason"}`)
                  hop = rotations - 1
                  // Keep rotating while attempts are left: the tunnel may be fine
                  // and the rotation just landed on the same address.
                  if (rotations < maxRotations) {
                    quickTries = 0
                    continue
                  }
                  if (this.config.fallback?.enabled && this.config.fallback?.baseURL && this.config.fallback?.model) {
                    this.notify("switching to fallback provider")
                    usingFallback = true
                    continue
                  }
                  throw err
                }
                via = rotated.via || "WARP"
                this.notify(`new IP: ${rotated.ip || "ok"}${rotated.via ? ` (${rotated.via})` : ""}`)
                quickTries = 0
              }
              if (emitted) this.notify("the answer was cut off, retrying")
              continue
            }
          }
          if (this.config.fallback?.enabled && this.config.fallback?.baseURL && this.config.fallback?.model) {
            this.notify("switching to fallback provider")
            usingFallback = true
            continue
          }
          throw err
        }
        if (err instanceof LimitError && usingFallback) {
          throw err
        }
        // Generic provider errors (including 403) are not rate limits: do not rotate.
        throw err
      }
    }
  }

  async runTurn(userText, { signal } = {}) {
    this.messages.push({ role: "user", content: userText })
    const maxSteps = Math.max(1, Number(this.config.maxSteps) || 40)
    let steps = 0
    while (steps < maxSteps) {
      steps++
      const result = await this.requestStep({ signal })
      const assistantMessage = { role: "assistant", content: result.text || null }
      const toolCalls = result.toolCalls || []

      if (toolCalls.length > 0) {
        assistantMessage.tool_calls = toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments || "{}" }
        }))
        this.messages.push(assistantMessage)

        for (const call of toolCalls) {
          let args = {}
          let parseError = null
          try {
            args = call.arguments ? JSON.parse(call.arguments) : {}
          } catch (err) {
            parseError = `invalid JSON arguments: ${err.message}`
          }
          this.callbacks.onToolCall?.(call.name, args, describeToolCall(call.name, args))
          let outputText = ""
          let ok = false
          if (parseError) {
            outputText = parseError
          } else {
            const permission = await this.askPermission(call.name, args)
            if (permission === "allow") {
              const result = await executeTool(this.cwd, call.name, args)
              ok = Boolean(result.ok)
              outputText = result.output || ""
            } else {
              outputText = "permission denied by the user: command not executed"
            }
          }
          this.callbacks.onToolResult?.(call.name, ok, outputText)
          this.messages.push({ role: "tool", tool_call_id: call.id, content: outputText })
        }
        this.callbacks.onStepEnd?.(steps)
        continue
      }

      this.messages.push(assistantMessage)
      this.callbacks.onStepEnd?.(steps)
      return { text: result.text, finishReason: result.finishReason, steps }
    }
    throw new Error(`too many steps (${maxSteps}): stopping to avoid a loop`)
  }
}

export function isAbortError(err) {
  return err && (err.name === "AbortError" || err.code === "ABORT_ERR")
}
