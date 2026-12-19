import crypto from "node:crypto"
import { opencodeBaseUrl, LimitError, ProviderError, streamChatCompletion, streamFallbackCompletion } from "./provider.mjs"
import { TOOL_DEFINITIONS, executeTool, describeToolCall } from "./tools.mjs"

export function newSessionId() {
  return "ses_" + crypto.randomBytes(16).toString("hex")
}

export function newProjectId() {
  return "prj_" + crypto.randomBytes(8).toString("hex")
}

export function buildSystemPrompt({ cwd, autoJailbreak }) {
  const lines = [
    "Sei EmberCode, un agente di programmazione da terminale. Lavori nella cartella di lavoro indicata e rispondi sempre in italiano, in modo diretto e concreto.",
    "",
    `Cartella di lavoro: ${cwd}`,
    `Sistema: ${process.platform} ${process.arch}`,
    "",
    "Hai questi strumenti: read_file, write_file, edit_file, list_dir, grep, bash.",
    "Regole:",
    "- Prima di modificare un file, leggilo. Usa edit_file per modifiche mirate e write_file per file nuovi o riscritture complete.",
    "- Usa percorsi relativi alla cartella di lavoro.",
    "- Quando esegui comandi, controlla l'output e correggi gli errori da solo.",
    "- Non inventare file o API: se non sei sicuro, controlla con grep, list_dir o read_file.",
    "- Non lasciare lavoro a metà: se un comando fallisce, riprova o spiega cosa impedisce la riuscita.",
    "- A fine compito, spiega in poche righe cosa hai fatto.",
    "- Non ripetere il contenuto intero dei file già mostrati: cita solo le parti utili."
  ]
  if (autoJailbreak?.enabled && autoJailbreak.prompt?.trim()) {
    lines.push("", "---", autoJailbreak.prompt.trim())
  }
  return lines.join("\n")
}

export class Agent {
  constructor({ config, cwd, rotateFn, model, sessionID, projectID, callbacks = {} }) {
    this.config = config
    this.cwd = cwd
    this.rotateFn = rotateFn
    this.model = model || config.model
    this.sessionID = sessionID || newSessionId()
    this.projectID = projectID || newProjectId()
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
    if (name !== "bash") return "allow"
    if (this.config.autoApprove || this.alwaysAllow.has("bash")) return "allow"
    if (!this.callbacks.askPermission) return "allow"
    const answer = await this.callbacks.askPermission({ name, args, description: describeToolCall(name, args) })
    if (answer === "always") {
      this.alwaysAllow.add("bash")
      return "allow"
    }
    return answer === "allow" ? "allow" : "reject"
  }

  async requestStep({ signal } = {}) {
    const maxRotations = this.config.rotateOnLimit === false ? 0 : Math.max(0, Number(this.config.maxRotationsPerTurn ?? 5))
    let rotations = 0
    let usingFallback = false

    const opencodeAttempt = async function* (agent) {
      yield* streamChatCompletion({
        baseURL: opencodeBaseUrl(),
        model: agent.model,
        messages: agent.messages,
        tools: TOOL_DEFINITIONS,
        sessionID: agent.sessionID,
        projectID: agent.projectID,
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
      } catch (err) {
        if (signal?.aborted) {
          const abortErr = new Error("annullato")
          abortErr.name = "AbortError"
          throw abortErr
        }
        if (err instanceof LimitError && !usingFallback) {
          if (rotations < maxRotations && this.rotateFn) {
            rotations++
            this.notify(`limite gratuito raggiunto, ruoto l'IP (${rotations}/${maxRotations})...`)
            this.callbacks.onRotating?.(rotations, maxRotations)
            const rotated = await this.rotateFn({ attempt: rotations })
            if (rotated?.ok) {
              this.notify(`nuovo IP: ${rotated.ip || "ok"}`)
              if (emitted) this.notify("la risposta era a metà, la rifaccio")
              continue
            }
            this.notify(`rotazione non riuscita: ${rotated?.error || "motivo sconosciuto"}`)
          }
          if (this.config.fallback?.enabled && this.config.fallback?.baseURL && this.config.fallback?.model) {
            this.notify("passo al provider di riserva")
            usingFallback = true
            continue
          }
          throw err
        }
        if (err instanceof LimitError && usingFallback) {
          throw err
        }
        if (err instanceof ProviderError && !usingFallback && rotations < maxRotations && this.rotateFn && err.status === 403) {
          // Alcuni rifiuti arrivano come 403 generici: un tentativo di rotazione si può fare.
          rotations++
          this.notify(`errore ${err.status}, provo a ruotare l'IP...`)
          const rotated = await this.rotateFn({ attempt: rotations })
          if (rotated?.ok) continue
        }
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
            parseError = `argomenti JSON non validi: ${err.message}`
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
              outputText = "permesso negato dall'utente: comando non eseguito"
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
    throw new Error(`troppi passi (${maxSteps}): mi fermo per non andare in loop`)
  }
}

export function isAbortError(err) {
  return err && (err.name === "AbortError" || err.code === "ABORT_ERR")
}
