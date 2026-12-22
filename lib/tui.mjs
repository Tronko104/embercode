// EmberCode TUI: a faithful clone of the official OpenCode 2.6.4 TUI.
// Layout, logo, composer, tab bar, palette and dialogs follow the upstream
// source (anomalyco/opencode v2.6.4, packages/tui) and its live screen:
// black background, monochrome text, blue active agent, orange effort.
// The only EmberCode-specific additions are the guard lines in the footer.
// Rendering helpers live in tui-render.mjs, commands in tui-commands.mjs.
import { Agent, isAbortError, newSessionId } from "./agent.mjs"
import { visibleLength } from "./markdown.mjs"
import { THEME_NAMES, ansiBg, getTheme } from "./themes.mjs"
import { SPINNER, VERSION_FALLBACK, AGENTS, fitAnsi, truncateText } from "./tui-layout.mjs"
import { renderMethods } from "./tui-render.mjs"
import { commandMethods } from "./tui-commands.mjs"
import { checkForUpdate, performUpdate } from "./updater.mjs"

export { COMMANDS } from "./tui-layout.mjs"

export class Tui {
  constructor({ config, guard, cwd, version, sessionID, projectID, deps = {} }) {
    this.config = config
    this.guard = guard || { active: false }
    this.cwd = cwd
    this.version = version || VERSION_FALLBACK
    this.deps = deps
    this.checkUpdateFn = deps.checkUpdate || checkForUpdate
    this.performUpdateFn = deps.performUpdate || performUpdate
    this.generateTitleFn = deps.generateTitle || ((tui) => tui.generateTitleWithAgent())
    this.updateAvailable = null
    this.updateCheckStarted = false
    this.active = false
    this.suspended = false
    this.themeName = THEME_NAMES.includes(config.theme) ? config.theme : "opencode"
    this.theme = getTheme(this.themeName)
    this.blocks = []
    this.streams = {}
    this.buffer = ""
    this.cursor = 0
    this.busy = false
    this.status = ""
    this.spin = 0
    this.scroll = 0
    this.permission = null
    this.abortController = null
    this.exitRequested = false
    this.agentIndex = 0
    this.overlay = null
    this.leader = false
    this.leaderTimer = null
    this.history = []
    this.historyIndex = -1
    this.currentSession = 0
    this.sessions = [{ id: sessionID || newSessionId(), title: "New session", blocks: [], messages: null }]
    this.agent = new Agent({
      config: this.config,
      cwd: this.cwd,
      rotateFn: this.guard.active && this.guard.rotate ? (opts) => this.guard.rotate(opts) : null,
      sessionID,
      projectID,
      callbacks: this.buildCallbacks()
    })
    this.onResize = () => this.render()
    this.onData = (chunk) => {
      if (this.suspended) return
      this.handleInput(chunk)
    }
  }

  buildCallbacks() {
    return {
      onText: (text) => this.appendToStream("assistant", text),
      onReasoning: (text) => this.appendToStream("reasoning", text),
      onToolCall: (name, args, desc) => {
        this.streams = {}
        this.blocks.push({ role: "tool", text: `${name} ${desc}`, state: "running" })
        this.status = `${name} running...`
        this.render()
      },
      onToolResult: (name, ok, output) => {
        const block = [...this.blocks].reverse().find((b) => b.role === "tool" && b.state === "running")
        if (block) {
          block.state = ok ? "ok" : "err"
          const first = String(output || "").split("\n").filter((l) => l.trim()).slice(0, 3).join(" | ")
          block.result = first.slice(0, 160)
        }
        this.status = "thinking..."
        this.render()
      },
      onNotice: (text) => {
        this.streams = {}
        const ip = /^new IP: (\S+)(?: \((.+)\))?/.exec(text)
        if (ip) {
          this.guard.ip = ip[1]
          if (ip[2]) this.guard.via = ip[2]
        }
        this.blocks.push({ role: "notice", text })
        this.status = text
        this.render()
      },
      onRotating: (attempt, max) => {
        this.status = `rotating the tunnel... (${attempt}/${max})`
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
    this.status = role === "reasoning" ? "thinking..." : "writing..."
    this.scheduleRender()
  }

  enter() {
    this.active = true
    this.wasRaw = Boolean(process.stdin.isRaw)
    process.stdin.setRawMode?.(true)
    process.stdin.resume()
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", this.onData)
    process.stdout.on("resize", this.onResize)
    process.stdout.write("\x1b]0;EmberCode\x07\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H")
    this.spinnerTimer = setInterval(() => {
      if (this.busy) {
        this.spin = (this.spin + 1) % SPINNER.length
        this.render()
      }
    }, 90)
    this.render()
    // Check once at startup (no background auto-update, no auto-install).
    this.checkUpdate()
    return new Promise((resolve) => {
      this.resolveExit = resolve
    })
  }

  suspend() {
    if (!this.active || this.suspended) return
    this.suspended = true
    process.stdin.setRawMode?.(false)
    process.stdout.write("\x1b[?25h\x1b[?1049l")
  }

  resume() {
    if (!this.active || !this.suspended) return
    this.suspended = false
    process.stdin.setRawMode?.(true)
    process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H")
    this.render()
  }

  leave() {
    this.active = false
    if (this.spinnerTimer) clearInterval(this.spinnerTimer)
    if (this.leaderTimer) clearTimeout(this.leaderTimer)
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

  render() {
    if (this.exitRequested) return
    const { cols, rows } = this.dimensions()
    const screen = this.overlay ? this.renderOverlay(cols, rows) : this.renderMain(cols, rows)
    const bg = ansiBg(this.theme.background)
    const frame = []
    for (let i = 0; i < rows; i++) {
      const line = screen[i] ?? ""
      let out = bg + String(line).replaceAll("\x1b[0m", "\x1b[0m" + bg)
      const vis = visibleLength(out)
      if (vis < cols) out += " ".repeat(cols - vis)
      frame.push(out + "\x1b[0m")
    }
    process.stdout.write("\x1b[H" + frame.join("\r\n") + "\x1b[J")
  }

  renderMain(cols, rows) {
    const screen = new Array(rows).fill("")
    const home = this.blocks.length === 0 && !this.busy
    if (home) return this.renderHome(cols, rows, screen)

    this.drawTabs(screen, cols)
    const top = this.sessions.length > 1 ? 2 : 0
    const composer = this.buildComposer(cols)
    const perm = this.permission ? this.buildPermission(cols) : []
    const hint = this.buildHints(cols, composer.left, composer.width)
    const bottom = this.buildBottomLine(cols, 2)
    const reserved = composer.lines.length + perm.length + 2
    const transcriptHeight = Math.max(1, rows - top - reserved)

    const width = Math.max(20, cols - 4)
    const leftPad = Math.max(2, Math.floor((cols - Math.min(width, 110)) / 2))
    const innerWidth = Math.min(width, 110)
    const transcript = this.buildTranscript(innerWidth)
    const maxScroll = Math.max(0, transcript.length - transcriptHeight)
    this.scroll = Math.min(this.scroll, maxScroll)
    const start = Math.max(0, transcript.length - transcriptHeight - this.scroll)
    const visible = transcript.slice(start, start + transcriptHeight)
    for (let i = 0; i < transcriptHeight; i++) {
      screen[top + i] = " ".repeat(leftPad) + fitAnsi(visible[i] ?? "", innerWidth)
    }
    let y = top + transcriptHeight
    for (const line of perm) screen[y++] = line
    for (const line of composer.lines) screen[y++] = line
    screen[y++] = hint
    if (y < rows) screen[y] = bottom
    return screen
  }

  estimateTokens() {
    let chars = 0
    for (const m of this.agent.messages) {
      if (typeof m.content === "string") chars += m.content.length
    }
    for (const b of this.blocks) chars += (b.text || "").length
    return Math.round(chars / 4)
  }

  saveCurrentSession() {
    const rec = this.sessions[this.currentSession]
    if (!rec) return
    rec.blocks = this.blocks
    rec.messages = this.agent.messages
    if (rec.title === "New session") {
      const first = this.blocks.find((b) => b.role === "user")
      if (first) rec.title = truncateText(first.text, 36)
    }
  }

  startNewSession() {
    this.saveCurrentSession()
    const record = { id: newSessionId(), title: "New session", blocks: [], messages: null }
    this.sessions.push(record)
    this.currentSession = this.sessions.length - 1
    this.agent.sessionID = record.id
    this.agent.clear()
    this.blocks = []
    this.streams = {}
    this.scroll = 0
    this.status = ""
  }

  switchSession(index) {
    if (index < 0 || index >= this.sessions.length) return
    this.saveCurrentSession()
    this.currentSession = index
    const rec = this.sessions[index]
    if (rec.messages) this.agent.messages = rec.messages
    else this.agent.clear()
    this.agent.sessionID = rec.id
    this.blocks = rec.blocks || []
    this.streams = {}
    this.scroll = 0
  }

  cycleAgent() {
    this.agentIndex = (this.agentIndex + 1) % AGENTS.length
  }

  handleInput(chunk) {
    let data = chunk.toString()
    while (data.length > 0) {
      if (data.startsWith("\x1b[Z")) {
        if (!this.overlay) this.cycleAgent()
        data = data.slice(3)
        this.render()
        continue
      }
      if (data.startsWith("\x1b[5~")) {
        this.scrollBy(Math.max(1, Math.floor((process.stdout.rows || 24) / 2)))
        data = data.slice(4)
        continue
      }
      if (data.startsWith("\x1b[6~")) {
        this.scrollBy(-Math.max(1, Math.floor((process.stdout.rows || 24) / 2)))
        data = data.slice(4)
        continue
      }
      if (data.startsWith("\x1b[200~")) {
        const end = data.indexOf("\x1b[201~")
        if (end >= 0) {
          const pasted = data.slice(6, end).replace(/\r\n/g, "\n").replace(/\r/g, "\n")
          this.insert(pasted)
          data = data.slice(end + 6)
          continue
        }
      }
      if (data.startsWith("\x1b[3~")) {
        if (this.cursor < this.buffer.length) {
          this.buffer = this.buffer.slice(0, this.cursor) + this.buffer.slice(this.cursor + 1)
          this.render()
        }
        data = data.slice(4)
        continue
      }
      if (data.startsWith("\x1b[A") || data.startsWith("\x1bOA")) {
        this.handleArrow("up")
        data = data.slice(3)
        continue
      }
      if (data.startsWith("\x1b[B") || data.startsWith("\x1bOB")) {
        this.handleArrow("down")
        data = data.slice(3)
        continue
      }
      if (data.startsWith("\x1b[C") || data.startsWith("\x1bOC")) {
        if (!this.overlay) {
          this.cursor = Math.min(this.buffer.length, this.cursor + 1)
          this.render()
        }
        data = data.slice(3)
        continue
      }
      if (data.startsWith("\x1b[D") || data.startsWith("\x1bOD")) {
        if (!this.overlay) {
          this.cursor = Math.max(0, this.cursor - 1)
          this.render()
        }
        data = data.slice(3)
        continue
      }
      if (data.startsWith("\x1b[H") || data.startsWith("\x1bOH") || data.startsWith("\x1b[1~")) {
        if (!this.overlay) {
          this.cursor = 0
          this.render()
        }
        data = data.slice(data.startsWith("\x1b[1~") ? 4 : 3)
        continue
      }
      if (data.startsWith("\x1b[F") || data.startsWith("\x1bOF") || data.startsWith("\x1b[4~")) {
        if (!this.overlay) {
          this.cursor = this.buffer.length
          this.render()
        }
        data = data.slice(data.startsWith("\x1b[4~") ? 4 : 3)
        continue
      }
      if (data.startsWith("\x1b[13;2u") || data.startsWith("\x1b[13;3u") || data.startsWith("\x1b[27;2;13~")) {
        if (!this.overlay) this.insert("\n")
        data = data.slice(data.startsWith("\x1b[13;") ? 8 : 10)
        continue
      }
      if (data.startsWith("\x1b")) {
        const m = /^\x1b\[[0-9;]*[A-Za-z~]/.exec(data)
        if (m) {
          data = data.slice(m[0].length)
          continue
        }
        data = data.slice(1)
        this.handleEscape()
        if (this.exitRequested) return
        continue
      }
      const ch = data[0]
      data = data.slice(1)
      this.handleChar(ch)
      if (this.exitRequested) return
    }
  }

  scrollBy(delta) {
    if (this.overlay) {
      const overlay = this.overlay
      if (overlay.type === "palette") {
        const items = this.paletteEntries().filter((e) => e.type === "item").length
        if (items > 0) overlay.index = Math.min(items - 1, Math.max(0, overlay.index + delta))
      } else if (overlay.type === "help") {
        overlay.index = Math.max(0, overlay.index + delta)
      } else if (overlay.items?.length) {
        overlay.index = Math.min(overlay.items.length - 1, Math.max(0, overlay.index + delta))
        if (overlay.type === "themes") this.previewTheme(overlay.items[overlay.index])
      }
      this.render()
      return
    }
    const { rows } = this.dimensions()
    const step = Math.max(1, Math.floor(rows / 4))
    this.scroll = Math.max(0, this.scroll + delta * step)
    this.render()
  }

  handleArrow(dir) {
    const delta = dir === "up" ? -1 : 1
    if (this.overlay) {
      const overlay = this.overlay
      if (overlay.type === "palette") {
        const items = this.paletteEntries().filter((e) => e.type === "item").length
        if (items > 0) overlay.index = (overlay.index + delta + items) % items
      } else if (overlay.type === "help") {
        overlay.index = Math.max(0, overlay.index + delta)
      } else if (overlay.type === "models") {
        if (overlay.items?.length) overlay.index = (overlay.index + delta + overlay.items.length) % overlay.items.length
      } else if (overlay.type === "themes") {
        const len = overlay.items.length
        overlay.index = (overlay.index + delta + len) % len
        this.previewTheme(overlay.items[overlay.index])
      } else if (overlay.type === "sessions") {
        const len = this.sessions.length
        overlay.index = (overlay.index + delta + len) % len
      }
      this.render()
      return
    }
    if (this.history.length === 0) return
    if (dir === "up") {
      this.historyIndex = Math.max(0, (this.historyIndex < 0 ? this.history.length : this.historyIndex) - 1)
    } else {
      this.historyIndex = Math.min(this.history.length, this.historyIndex + 1)
    }
    this.buffer = this.historyIndex >= this.history.length ? "" : this.history[this.historyIndex]
    this.cursor = this.buffer.length
    this.render()
  }

  handleEscape() {
    if (this.overlay) {
      this.closeOverlay()
      return
    }
    if (this.busy) {
      this.abortController?.abort()
      this.status = "interrupting..."
      this.render()
      return
    }
    if (this.leader) {
      this.clearLeader()
      this.render()
    }
  }

  clearLeader() {
    this.leader = false
    if (this.leaderTimer) clearTimeout(this.leaderTimer)
    this.leaderTimer = null
  }

  insert(text) {
    if (this.overlay) return
    this.buffer = this.buffer.slice(0, this.cursor) + text + this.buffer.slice(this.cursor)
    this.cursor += text.length
    this.scroll = 0
    this.render()
  }

  handleChar(ch) {
    if (this.leader) {
      this.clearLeader()
      const key = ch.toLowerCase()
      if (key === "n") this.startNewSession()
      else if (key === "l") this.openSessions()
      else if (key === "m") this.openModels()
      else if (key === "t") this.openThemes()
      else if (key === "q") {
        this.exitRequested = true
        this.leave()
        return
      } else if (key === "s") this.showStatus()
      this.render()
      return
    }
    if (ch === "\x18") {
      this.leader = true
      this.leaderTimer = setTimeout(() => {
        this.leader = false
        this.leaderTimer = null
        this.render()
      }, 2000)
      this.render()
      return
    }
    if (ch === "\x10") {
      if (!this.overlay) {
        this.overlay = { type: "palette", index: 0, query: "" }
        this.render()
      }
      return
    }
    if (ch === "\x03") {
      if (this.overlay) {
        this.closeOverlay()
        return
      }
      if (this.permission) {
        this.answerPermission("reject")
        return
      }
      if (this.busy) {
        this.abortController?.abort()
        this.status = "interrupting..."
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
      if (this.buffer.length === 0 && !this.busy && !this.overlay) {
        this.exitRequested = true
        this.leave()
      }
      return
    }
    if (this.overlay) {
      const overlay = this.overlay
      if (overlay.type === "palette") {
        if (ch === "\r" || ch === "\n") return this.confirmOverlay()
        if (ch === "\x7f" || ch === "\b") {
          overlay.query = overlay.query.slice(0, -1)
          overlay.index = 0
          this.render()
          return
        }
        if (ch === "\t") return
        if (ch >= " " && ch !== "\x7f") {
          overlay.query += ch
          overlay.index = 0
          this.render()
        }
        return
      }
      if (ch === "\r" || ch === "\n") this.confirmOverlay()
      return
    }
    if (this.permission) {
      const key = ch.toLowerCase()
      if (key === "y") this.answerPermission("allow")
      else if (key === "a") this.answerPermission("always")
      else if (key === "n" || ch === "\r" || ch === "\n" || ch === "\x1b") this.answerPermission("reject")
      return
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\n") return this.insert("\n")
      if (this.busy) return
      const text = this.buffer.trim()
      this.buffer = ""
      this.cursor = 0
      this.historyIndex = -1
      if (!text) return this.render()
      if (text.startsWith("/") || this.history[this.history.length - 1] !== text) this.history.push(text)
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
      this.buffer = before + this.buffer.slice(this.cursor)
      this.cursor = before.length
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
    if (ch === "\x0b") {
      this.buffer = this.buffer.slice(0, this.cursor)
      this.render()
      return
    }
    if (ch === "\t") {
      const hits = this.slashMatches()
      if (hits.length >= 1) {
        this.buffer = hits[0].name
        this.cursor = this.buffer.length
        this.render()
      }
      return
    }
    if (ch >= " " && ch !== "\x7f") this.insert(ch)
  }

  answerPermission(answer) {
    const resolve = this.permission?.resolve
    this.permission = null
    this.render()
    resolve?.(answer)
  }
}

Object.assign(Tui.prototype, renderMethods, commandMethods)
