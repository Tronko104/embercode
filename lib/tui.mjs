import { Agent, buildSystemPrompt, isAbortError, newSessionId } from "./agent.mjs"
import { listModels } from "./provider.mjs"
import { markdownToLines, styleLine, stripAnsi, wrapText } from "./markdown.mjs"
import { saveConfig } from "./config.mjs"

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

function truncate(text, width) {
  const plain = stripAnsi(text)
  if (plain.length <= width) return text
  return plain.slice(0, Math.max(0, width - 1)) + "…"
}

const HELP_TEXT = [
  "Comandi:",
  "/help               mostra questo aiuto",
  "/models             elenca i modelli gratuiti",
  "/model <id>         cambia modello (senza argomenti mostra quello attuale)",
  "/hop                cambia IP ruotando il tunnel WARP",
  "/autojb on|off      attiva o spegne il prompt extra (auto JB)",
  "/status             stato di sessione, guardia e modello",
  "/clear              svuota la conversazione",
  "/quit               esci",
  "",
  "Tasti: Invio invia · PgSu/PgGiù scorri · Ctrl+C interrompe il turno (o esce) · Ctrl+D esce"
].join("\n")

export class Tui {
  constructor({ config, guard, cwd, version, sessionID, projectID }) {
    this.config = config
    this.guard = guard || { active: false }
    this.cwd = cwd
    this.version = version || "0.0.0"
    this.blocks = []
    this.buffer = ""
    this.cursor = 0
    this.busy = false
    this.status = ""
    this.spin = 0
    this.scroll = 0
    this.permission = null
    this.abortController = null
    this.exitRequested = false
    this.startedAt = Date.now()
    this.agent = new Agent({
      config: this.config,
      cwd: this.cwd,
      rotateFn: this.guard.active && this.guard.rotate ? (opts) => this.guard.rotate(opts) : null,
      sessionID,
      projectID,
      callbacks: this.buildCallbacks()
    })
    this.onResize = () => this.render()
    this.onData = (chunk) => this.handleInput(chunk)
  }

  buildCallbacks() {
    return {
      onText: (text) => this.appendToStream("assistant", text),
      onReasoning: (text) => this.appendToStream("reasoning", text),
      onToolCall: (name, args, desc) => {
        this.streams = {}
        this.blocks.push({ role: "tool", text: `${name} ${desc}`, state: "running" })
        this.status = `${name} in corso...`
        this.render()
      },
      onToolResult: (name, ok, output) => {
        const block = [...this.blocks].reverse().find((b) => b.role === "tool" && b.state === "running")
        if (block) {
          block.state = ok ? "ok" : "err"
          const first = String(output || "").split("\n").filter((l) => l.trim()).slice(0, 3).join(" | ")
          block.result = first.slice(0, 160)
        }
        this.status = "elaboro..."
        this.render()
      },
      onNotice: (text) => {
        this.streams = {}
        this.blocks.push({ role: "notice", text })
        this.status = text
        this.render()
      },
      onRotating: () => {
        this.status = "ruoto il tunnel..."
        this.render()
      },
      onStepEnd: () => {},
      askPermission: ({ description }) =>
        new Promise((resolve) => {
          this.permission = { description, resolve }
          this.render()
        })
    }
  }

  appendToStream(role, text) {
    this.streams = this.streams || {}
    let block = this.streams[role]
    if (!block) {
      block = { role, text: "" }
      this.streams[role] = block
      this.blocks.push(block)
    }
    block.text += text
    this.status = role === "reasoning" ? "ragiona..." : "scrive..."
    this.scheduleRender()
  }

  enter() {
    this.wasRaw = Boolean(process.stdin.isRaw)
    process.stdin.setRawMode?.(true)
    process.stdin.resume()
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", this.onData)
    process.stdout.on("resize", this.onResize)
    process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J")
    this.spinnerTimer = setInterval(() => {
      if (this.busy) {
        this.spin = (this.spin + 1) % SPINNER.length
        this.render()
      }
    }, 100)
    this.render()
    return new Promise((resolve) => {
      this.resolveExit = resolve
    })
  }

  leave() {
    if (this.spinnerTimer) clearInterval(this.spinnerTimer)
    process.stdin.off("data", this.onData)
    process.stdout.off("resize", this.onResize)
    process.stdin.setRawMode?.(this.wasRaw)
    process.stdin.pause()
    process.stdout.write("\x1b[?25h\x1b[?1049l")
    this.resolveExit?.()
  }

  scheduleRender() {
    if (this.renderQueued) return
    this.renderQueued = true
    setImmediate(() => {
      this.renderQueued = false
      this.render()
    })
  }

  dimensions() {
    const cols = Math.max(40, process.stdout.columns || 80)
    const rows = Math.max(12, process.stdout.rows || 24)
    return { cols, rows }
  }

  buildBlockLines(block, width) {
    const out = []
    if (block.role === "user") {
      const wrapped = wrapText(block.text, Math.max(20, width - 2))
      wrapped.forEach((piece, i) => out.push({ text: (i === 0 ? "› " : "  ") + piece, style: { bold: true } }))
    } else if (block.role === "assistant") {
      out.push(...markdownToLines(block.text, width))
    } else if (block.role === "reasoning") {
      out.push(...markdownToLines(block.text, width, { dim: true }))
    } else if (block.role === "tool") {
      const mark = block.state === "running" ? "…" : block.state === "ok" ? "✓" : "✗"
      out.push({ text: `${mark} ${block.text}`, style: block.state === "err" ? { red: true } : { yellow: true } })
      if (block.result) out.push({ text: `  ↳ ${block.result}`, style: { dim: true } })
    } else if (block.role === "notice") {
      for (const piece of wrapText(block.text, Math.max(20, width - 2))) out.push({ text: "· " + piece, style: { dim: true, yellow: true } })
    } else if (block.role === "error") {
      for (const piece of wrapText(block.text, Math.max(20, width - 2))) out.push({ text: "✗ " + piece, style: { red: true } })
    } else {
      for (const piece of wrapText(block.text, width)) out.push({ text: piece })
    }
    return out
  }

  render() {
    const { cols, rows } = this.dimensions()
    const innerWidth = cols - 2
    const transcriptHeight = Math.max(4, rows - 4)

    const allLines = []
    for (let i = 0; i < this.blocks.length; i++) {
      const block = this.blocks[i]
      allLines.push(...this.buildBlockLines(block, innerWidth))
      if (i < this.blocks.length - 1) allLines.push({ text: "" })
    }

    const maxScroll = Math.max(0, allLines.length - transcriptHeight)
    this.scroll = Math.min(this.scroll, maxScroll)
    const start = Math.max(0, allLines.length - transcriptHeight - this.scroll)
    const visible = allLines.slice(start, start + transcriptHeight)

    const frame = []
    const guardText = this.guard.active ? `guardia attiva · ${this.guard.ip || "IP nuovo"}` : "guardia SPENTA (sviluppo)"
    const modelText = this.agent.model
    const headerLeft = ` embercode ${this.version}`
    const headerRight = `${modelText} · ${guardText} `
    const gap = Math.max(1, cols - headerLeft.length - headerRight.length - 1)
    frame.push(`\x1b[7m${headerLeft}${" ".repeat(gap)}${headerRight}\x1b[0m`)

    for (let i = 0; i < transcriptHeight; i++) {
      const line = visible[i]
      if (!line) frame.push("")
      else frame.push(" " + styleLine(truncate(line.text, innerWidth), line.style || {}) + "\x1b[K")
    }

    frame.push("─".repeat(cols))
    let inputRow
    if (this.permission) {
      const q = truncate(` eseguire? ${this.permission.description}   [y] una volta  [a] sempre  [n] no`, cols - 1)
      inputRow = `\x1b[33m${q}\x1b[0m`
      frame.push(inputRow)
    } else {
      const filled = `❯ ${this.buffer}`
      frame.push(" " + truncate(filled, cols - 1) + "\x1b[K")
    }
    let statusLine
    if (this.busy) {
      statusLine = ` ${SPINNER[this.spin]} ${this.status || "lavoro..."} · ctrl+c interrompe${this.scroll > 0 ? ` · scroll ${this.scroll}` : ""}`
    } else {
      statusLine = ` Invio invia · /help comandi · PgSu/PgGiù scorri · ctrl+c esce${this.scroll > 0 ? ` · scroll ${this.scroll}` : ""}`
    }
    frame.push(`\x1b[2m${truncate(statusLine, cols - 1)}\x1b[0m\x1b[K`)

    let output = "\x1b[H" + frame.join("\r\n") + "\x1b[J"
    if (!this.busy && !this.permission) {
      if (process.stdout.isTTY) {
        const col = Math.min(cols, 4 + this.cursor)
        output += `\x1b[?25h\x1b[${rows - 1};${col}H`
      } else output += "\x1b[?25h"
    } else if (this.permission) {
      output += "\x1b[?25l"
    }
    process.stdout.write(output)
  }

  handleInput(chunk) {
    let data = chunk.toString()
    // Sequenze di escape (frecce, PgSu/PgGiù, ecc.)
    while (data.length > 0) {
      if (data.startsWith("\x1b[5~")) {
        this.scroll += Math.max(1, Math.floor((process.stdout.rows || 24) / 2))
        this.render()
        data = data.slice(4)
        continue
      }
      if (data.startsWith("\x1b[6~")) {
        this.scroll = Math.max(0, this.scroll - Math.max(1, Math.floor((process.stdout.rows || 24) / 2)))
        this.render()
        data = data.slice(4)
        continue
      }
      if (data.startsWith("\x1b[200~")) {
        // bracketed paste: prendi tutto fino al terminatore
        const end = data.indexOf("\x1b[201~")
        if (end >= 0) {
          const pasted = data.slice(6, end).replace(/\r?\n/g, " ")
          this.insert(pasted)
          data = data.slice(end + 6)
          continue
        }
      }
      if (data.startsWith("\x1b[3~")) {
        // canc
        if (this.cursor < this.buffer.length) {
          this.buffer = this.buffer.slice(0, this.cursor) + this.buffer.slice(this.cursor + 1)
          this.render()
        }
        data = data.slice(4)
        continue
      }
      if (data.startsWith("\x1b[")) {
        // sequenza generica: ignora i 3 caratteri tipo \x1b[A
        const m = /^\x1b\[[0-9;]*[A-Za-z~]/.exec(data)
        if (m) {
          const seq = m[0]
          if (seq === "\x1b[H" || seq === "\x1b[1~") this.cursor = 0
          else if (seq === "\x1b[F" || seq === "\x1b[4~") this.cursor = this.buffer.length
          else if (seq === "\x1b[D") this.cursor = Math.max(0, this.cursor - 1)
          else if (seq === "\x1b[C") this.cursor = Math.min(this.buffer.length, this.cursor + 1)
          this.render()
          data = data.slice(seq.length)
          continue
        }
      }
      const ch = data[0]
      data = data.slice(1)
      this.handleChar(ch)
      if (this.exitRequested) return
    }
  }

  insert(text) {
    this.buffer = this.buffer.slice(0, this.cursor) + text + this.buffer.slice(this.cursor)
    this.cursor += text.length
    this.scroll = 0
    this.render()
  }

  handleChar(ch) {
    if (ch === "\x03") {
      // Ctrl+C
      if (this.permission) {
        this.permission.resolve("reject")
        this.permission = null
        this.render()
        return
      }
      if (this.busy) {
        this.abortController?.abort()
        this.status = "interrompo..."
        this.render()
        return
      }
      if (this.buffer.length > 0) {
        this.buffer = ""
        this.cursor = 0
        this.render()
        return
      }
      this.exitRequested = true
      this.leave()
      return
    }
    if (ch === "\x04") {
      // Ctrl+D
      if (this.buffer.length === 0 && !this.busy) {
        this.exitRequested = true
        this.leave()
      }
      return
    }
    if (this.permission) {
      const key = ch.toLowerCase()
      if (key === "y" || key === "a" || key === "n" || ch === "\r" || ch === "\n" || ch === "\x1b") {
        let answer = "reject"
        if (key === "y") answer = "allow"
        if (key === "a") answer = "always"
        if ((ch === "\r" || ch === "\n") && key !== "n") answer = "reject"
        const resolve = this.permission.resolve
        this.permission = null
        this.render()
        resolve(answer)
      }
      return
    }
    if (ch === "\r" || ch === "\n") {
      if (this.busy) return
      const text = this.buffer.trim()
      this.buffer = ""
      this.cursor = 0
      if (!text) return this.render()
      this.submit(text)
      return
    }
    if (ch === "\x7f" || ch === "\b") {
      if (this.cursor > 0) {
        this.buffer = this.buffer.slice(0, this.cursor - 1) + this.buffer.slice(this.cursor)
        this.cursor--
        this.render()
      }
      return
    }
    if (ch === "\x15") {
      this.buffer = this.buffer.slice(this.cursor)
      this.cursor = 0
      this.render()
      return
    }
    if (ch === "\x17") {
      const before = this.buffer.slice(0, this.cursor).replace(/\s*\S+\s*$/, "")
      const removed = this.cursor - before.length
      this.buffer = before + this.buffer.slice(this.cursor)
      this.cursor = before.length
      void removed
      this.render()
      return
    }
    if (ch === "\x01") {
      this.cursor = 0
      this.render()
      return
    }
    if (ch === "\x05") {
      this.cursor = this.buffer.length
      this.render()
      return
    }
    if (ch >= " " && ch !== "\x7f") {
      this.insert(ch)
    } else if (ch === "\t") {
      // completamento semplice del comando slash
      if (this.buffer.startsWith("/")) {
        const commands = ["/help", "/models", "/model", "/hop", "/autojb", "/status", "/clear", "/quit"]
        const hit = commands.filter((c) => c.startsWith(this.buffer))
        if (hit.length === 1) {
          this.buffer = hit[0]
          this.cursor = this.buffer.length
          this.render()
        }
      }
    }
  }

  async submit(text) {
    if (text.startsWith("/")) return this.handleCommand(text)
    this.blocks.push({ role: "user", text })
    this.scroll = 0
    await this.runAgent(text)
  }

  async runAgent(text) {
    this.busy = true
    this.status = "penso..."
    this.abortController = new AbortController()
    this.streams = {}
    this.render()
    try {
      await this.agent.runTurn(text, { signal: this.abortController.signal })
      this.status = ""
    } catch (err) {
      if (isAbortError(err)) {
        this.blocks.push({ role: "notice", text: "turno interrotto" })
      } else {
        this.blocks.push({ role: "error", text: err?.message || String(err) })
      }
    } finally {
      this.streams = {}
      this.busy = false
      this.abortController = null
      this.render()
    }
  }

  async handleCommand(text) {
    const [cmd, ...rest] = text.split(/\s+/)
    const arg = rest.join(" ").trim()
    if (cmd === "/quit" || cmd === "/exit") {
      this.exitRequested = true
      this.leave()
      return
    }
    if (cmd === "/help") {
      this.blocks.push({ role: "notice", text: HELP_TEXT })
      return this.scroll = 0, this.render()
    }
    if (cmd === "/clear") {
      this.agent.clear()
      this.blocks = []
      this.scroll = 0
      return this.render()
    }
    if (cmd === "/model") {
      if (!arg) {
        this.blocks.push({ role: "notice", text: `modello attuale: ${this.agent.model}` })
      } else {
        this.agent.setModel(arg)
        this.config.model = arg
        try {
          saveConfig(this.config)
        } catch {
          // non critico
        }
        this.blocks.push({ role: "notice", text: `modello impostato: ${arg}` })
      }
      this.scroll = 0
      return this.render()
    }
    if (cmd === "/models") {
      this.status = "scarico la lista modelli..."
      this.busy = true
      this.render()
      try {
        const { models, source } = await listModels()
        const list = models.map((m) => `${m.id === this.agent.model ? "●" : "○"} ${m.id}${m.context ? ` (${Math.round(m.context / 1000)}k)` : ""}`).join("\n")
        this.blocks.push({ role: "notice", text: `modelli gratuiti (${source}):\n${list}\n\nCambia con /model <id>` })
      } catch (err) {
        this.blocks.push({ role: "error", text: `lista modelli non disponibile: ${err?.message || err}` })
      }
      this.busy = false
      this.status = ""
      this.scroll = 0
      return this.render()
    }
    if (cmd === "/hop") {
      if (!this.guard.active || !this.guard.rotate) {
        this.blocks.push({ role: "error", text: "rotazione non disponibile senza guardia attiva" })
        this.scroll = 0
        return this.render()
      }
      this.busy = true
      this.status = "ruoto il tunnel..."
      this.render()
      const res = await this.guard.rotate({ attempt: 1 })
      this.busy = false
      this.status = ""
      if (res?.ok) {
        this.guard.ip = res.ip
        this.blocks.push({ role: "notice", text: `nuovo IP: ${res.ip}` })
      } else {
        this.blocks.push({ role: "error", text: `rotazione non riuscita: ${res?.error || "motivo sconosciuto"}` })
      }
      this.scroll = 0
      return this.render()
    }
    if (cmd === "/autojb") {
      if (arg === "on" || arg === "off") {
        this.config.autoJailbreak.enabled = arg === "on"
        try {
          saveConfig(this.config)
        } catch {
          // non critico
        }
        this.agent.messages[0].content = buildSystemPrompt({ cwd: this.cwd, autoJailbreak: this.config.autoJailbreak })
        this.blocks.push({ role: "notice", text: `auto JB ${arg}` })
      } else {
        this.blocks.push({ role: "notice", text: `auto JB: ${this.config.autoJailbreak.enabled ? "attivo" : "spento"} (usa /autojb on|off)` })
      }
      this.scroll = 0
      return this.render()
    }
    if (cmd === "/status") {
      const lines = [
        `versione: ${this.version}`,
        `modello: ${this.agent.model}`,
        `cartella: ${this.cwd}`,
        `guardia: ${this.guard.active ? `attiva (${this.guard.ip || "IP in aggiornamento"})` : "spenta"}`,
        `rotazione: ${this.config.rotateOnLimit === false ? "off" : `on (max ${this.config.maxRotationsPerTurn}/turno)`}`,
        `fallback: ${this.config.fallback?.enabled ? this.config.fallback.baseURL : "off"}`,
        `auto JB: ${this.config.autoJailbreak.enabled ? "on" : "off"}`,
        `messaggi in memoria: ${this.agent.messages.length - 1}`
      ]
      this.blocks.push({ role: "notice", text: lines.join("\n") })
      this.scroll = 0
      return this.render()
    }
    this.blocks.push({ role: "error", text: `comando sconosciuto: ${cmd} (usa /help)` })
    this.scroll = 0
    this.render()
  }
}
