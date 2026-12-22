// EmberCode TUI: a faithful clone of the official OpenCode 2.6.4 TUI.
// Layout, logo, composer, tab bar, palette and dialogs follow the upstream
// source (anomalyco/opencode v2.6.4, packages/tui) and its live screen:
// black background, monochrome text, blue active agent, orange effort.
// The only EmberCode-specific additions are the guard lines in the footer.
import { Agent, buildSystemPrompt, isAbortError, newSessionId } from "./agent.mjs"
import { listModels } from "./provider.mjs"
import { markdownToLines, stripAnsi, visibleLength, wrapText } from "./markdown.mjs"
import { saveConfig } from "./config.mjs"
import { THEME_NAMES, getTheme, ansiBg, mix, paint } from "./themes.mjs"

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
const VERSION_FALLBACK = "0.0.0"

export const COMMANDS = [
  { name: "/help", desc: "Show help and keybinds", action: "help" },
  { name: "/models", desc: "Switch model", action: "models" },
  { name: "/model", desc: "Switch model by id", action: "models" },
  { name: "/sessions", desc: "Switch session", action: "sessions" },
  { name: "/new", desc: "New session", action: "new" },
  { name: "/themes", desc: "Switch theme", action: "themes" },
  { name: "/theme", desc: "Switch theme by name", action: "themes" },
  { name: "/status", desc: "Session, guard and model status", action: "status" },
  { name: "/clear", desc: "Clear the session", action: "clear" },
  { name: "/hop", desc: "Rotate the tunnel and change IP", action: "hop" },
  { name: "/autojb", desc: "Auto JB on|off", action: "autojb" },
  { name: "/exit", desc: "Exit", action: "exit" }
]

const PLACEHOLDER = 'Ask anything… "Fix a TODO in the codebase"'
const AGENTS = [
  { id: "build", label: "Build" },
  { id: "plan", label: "Plan" }
]
const EFFORT = "high"

const HELP_LINES = [
  "Commands",
  "  /help              Show help and keybinds",
  "  /models            Switch model",
  "  /model <id>        Switch model by id",
  "  /sessions          Switch session",
  "  /new               New session",
  "  /themes            Switch theme",
  "  /status            Session, guard and model status",
  "  /clear             Clear the session",
  "  /hop               Rotate the tunnel and change IP",
  "  /autojb on|off     Enable or disable the extra prompt",
  "  /exit              Exit",
  "",
  "Keys",
  "  enter              Send",
  "  ctrl+j             New line",
  "  esc                Interrupt / close a dialog",
  "  shift+tab          Switch agent",
  "  ctrl+p             Command palette",
  "  ctrl+x n           New session",
  "  ctrl+x l           Sessions",
  "  ctrl+x m           Models",
  "  ctrl+x t           Themes",
  "  ctrl+x q           Exit",
  "  pgup / pgdn        Scroll the transcript",
  "  tab                Complete a slash command"
]

// Official OpenCode wordmark (packages/tui/src/logo.ts, v2.6.4).
// `_`, `^`, `~`, `,` are painted as half-block shadow cells by renderLogoChar.
const LOGO_LEFT = [
  "                   ",
  "█▀▀█ █▀▀█ █▀▀█ █▀▀▄",
  "█__█ █__█ █^^^ █__█",
  "▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀~~▀"
]
const LOGO_RIGHT = [
  "             ▄     ",
  "█▀▀▀ █▀▀█ █▀▀█ █▀▀█",
  "█___ █__█ █__█ █^^^",
  "▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀"
]
const LOGO_WIDTH = 19

function fitAnsi(text, width) {
  const limit = Math.max(0, width)
  let out = ""
  let vis = 0
  let i = 0
  const str = String(text ?? "")
  while (i < str.length && vis < limit) {
    if (str[i] === "\x1b") {
      const m = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(str.slice(i))
      if (m) {
        out += m[0]
        i += m[0].length
        continue
      }
    }
    out += str[i]
    vis++
    i++
  }
  if (vis >= limit && i < str.length) out += "\x1b[0m"
  return out
}

function padAnsi(text, width) {
  const fitted = fitAnsi(text, width)
  const pad = Math.max(0, width - visibleLength(fitted))
  return fitted + " ".repeat(pad)
}

function truncateText(text, width) {
  const plain = stripAnsi(String(text ?? ""))
  if (plain.length <= width) return plain
  if (width <= 1) return plain.slice(0, Math.max(0, width))
  return plain.slice(0, width - 1) + "…"
}

function onPanel(hex, content) {
  const bg = ansiBg(hex)
  return bg + String(content ?? "").replaceAll("\x1b[0m", "\x1b[0m" + bg) + "\x1b[0m"
}

function centerInRow(styled, width) {
  const len = visibleLength(styled)
  const left = Math.max(0, Math.floor((width - len) / 2))
  return " ".repeat(left) + styled
}

export class Tui {
  constructor({ config, guard, cwd, version, sessionID, projectID }) {
    this.config = config
    this.guard = guard || { active: false }
    this.cwd = cwd
    this.version = version || VERSION_FALLBACK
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
    this.onData = (chunk) => this.handleInput(chunk)
  }

  // ---------------------------------------------------------------- callbacks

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

  // ------------------------------------------------------------- lifecycle

  enter() {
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
    return new Promise((resolve) => {
      this.resolveExit = resolve
    })
  }

  leave() {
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

  // --------------------------------------------------------------- rendering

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

  renderLogoChar(ch, fgHex, shadowHex, bold) {
    if (ch === "_") return paint(fgHex, " ", { bg: shadowHex, bold })
    if (ch === "^") return paint(fgHex, "▀", { bg: shadowHex, bold })
    if (ch === "~") return paint(shadowHex, "▀", { bold })
    if (ch === ",") return paint(shadowHex, "▄", { bold })
    return paint(fgHex, ch, { bold })
  }

  buildLogo(cols, rows) {
    const theme = this.theme
    if (rows < 12) return []
    if (cols < 22) return [centerInRow(paint(theme.text, "embercode", { bold: true }), cols)]
    const leftCols = LOGO_LEFT.map((l) => l.length)
    if (cols < 44) {
      const left = LOGO_LEFT.slice(1).map((line) => this.renderLogoLine(line, theme.muted, theme.background, false))
      const right = LOGO_RIGHT.map((line) => this.renderLogoLine(line, theme.text, theme.background, true))
      return [...left, ...right].map((line) => centerInRow(line, cols))
    }
    const total = LOGO_WIDTH + 1 + LOGO_WIDTH
    const left = Math.round((cols - total) / 2)
    const gap = 1
    const out = []
    for (let i = 0; i < LOGO_LEFT.length; i++) {
      const l = this.renderLogoLine(LOGO_LEFT[i], theme.muted, theme.background, false)
      const r = this.renderLogoLine(LOGO_RIGHT[i] || "", theme.text, theme.background, true)
      out.push(" ".repeat(Math.max(0, left)) + padAnsi(l, leftCols[i]) + " ".repeat(gap) + padAnsi(r, LOGO_WIDTH))
    }
    return out
  }

  renderLogoLine(chars, fgHex, bgHex, bold) {
    const shadowHex = mix(bgHex, fgHex, 0.25)
    let out = ""
    for (const ch of Array.from(chars)) out += this.renderLogoChar(ch, fgHex, shadowHex, bold)
    return out
  }

  wrapMarked(source, cursorAt, width, color) {
    const theme = this.theme
    const w = Math.max(8, width)
    const marked = source.slice(0, cursorAt) + "\u0000" + source.slice(cursorAt)
    const logical = marked.split("\n")
    const out = []
    for (const line of logical) {
      const chunks = []
      let text = line
      if (text.length === 0) chunks.push("")
      while (text.length > w) {
        chunks.push(text.slice(0, w))
        text = text.slice(w)
      }
      chunks.push(text)
      for (const chunk of chunks) {
        const idx = chunk.indexOf("\u0000")
        if (idx >= 0) {
          const before = chunk.slice(0, idx)
          const afterChar = chunk.slice(idx + 1, idx + 2) || " "
          const rest = chunk.slice(idx + 2)
          out.push(
            (before ? paint(color, before) : "") +
              "\x1b[7m" +
              paint(theme.text, afterChar, { bold: true }) +
              "\x1b[0m" +
              (rest ? paint(color, rest) : "")
          )
        } else {
          out.push(paint(color, chunk))
        }
      }
    }
    return out
  }

  boxLine(left, width, borderHex, panelHex, content) {
    const fitted = fitAnsi("  " + content, width - 1)
    const padded = fitted + " ".repeat(Math.max(0, width - 1 - visibleLength(fitted)))
    return " ".repeat(left) + paint(borderHex, "┃") + onPanel(panelHex, padded)
  }

  buildComposer(cols) {
    const theme = this.theme
    const width = Math.min(75, Math.max(30, cols - 4))
    const left = Math.ceil((cols - width) / 2)
    const accent = theme.primary
    const panel = theme.panel
    const isPlaceholder = this.buffer.length === 0
    const source = isPlaceholder ? PLACEHOLDER : this.buffer
    const cursorAt = isPlaceholder ? 0 : this.cursor
    const color = isPlaceholder ? theme.muted : theme.text
    const inputLines = this.wrapMarked(source, cursorAt, width - 3, color)
    const agent = AGENTS[this.agentIndex]
    const meta =
      paint(accent, agent.label, { bold: true }) +
      paint(theme.muted, " · ") +
      paint(theme.text, this.agent.model) +
      paint(theme.muted, " · ") +
      paint(theme.accent, EFFORT, { bold: true })

    const lines = []
    lines.push(this.boxLine(left, width, accent, panel, ""))
    for (const il of inputLines) lines.push(this.boxLine(left, width, accent, panel, il))
    lines.push(this.boxLine(left, width, accent, panel, ""))
    lines.push(this.boxLine(left, width, accent, panel, meta))
    lines.push(" ".repeat(left) + paint(accent, "╹") + paint(panel, "▀".repeat(width - 1)))
    return { lines, left, width }
  }

  buildHints(cols, left, width) {
    const theme = this.theme
    const leftText = this.busy ? `${SPINNER[this.spin]} ${this.status || "working..."}` : "~"
    const leftStyled = paint(theme.muted, truncateText(leftText, Math.max(8, width - 38)))
    const keys =
      paint(theme.text, "shift+tab") +
      " " +
      paint(theme.muted, "agents") +
      "  " +
      paint(theme.text, "ctrl+p") +
      " " +
      paint(theme.muted, "commands")
    const gap = Math.max(1, width - visibleLength(leftStyled) - visibleLength(keys))
    return " ".repeat(left) + leftStyled + " ".repeat(gap) + keys
  }

  buildBottomLine(cols, pad) {
    const theme = this.theme
    const via = this.guard.via || "WARP"
    const guardText = this.guard.active ? `● ${via} ${this.guard.ip || "new IP"}` : "○ guard off"
    const right = paint(theme.muted, `embercode ${this.version}`)
    const room = Math.max(6, cols - pad * 2 - visibleLength(right) - 2)
    const left = paint(theme.muted, truncateText(guardText, room))
    const gap = Math.max(1, cols - pad - visibleLength(left) - visibleLength(right) - pad)
    return " ".repeat(pad) + left + " ".repeat(gap) + right + " ".repeat(pad)
  }

  slashMatches() {
    if (!this.buffer.startsWith("/")) return []
    if (/\s/.test(this.buffer)) return []
    const query = this.buffer.toLowerCase()
    return COMMANDS.filter((c) => c.name.startsWith(query))
  }

  buildSuggestion(left, width) {
    const theme = this.theme
    const hit = this.slashMatches()[0]
    if (!hit) return null
    const innerWidth = width - 2
    const name = hit.name.padEnd(14)
    const desc = truncateText(hit.desc, Math.max(1, innerWidth - name.length - 2))
    const content = " " + paint(theme.text, name) + paint(theme.muted, desc)
    const fitted = fitAnsi(content, innerWidth)
    const padded = fitted + " ".repeat(Math.max(0, innerWidth - visibleLength(fitted)))
    return " ".repeat(left) + paint(theme.primary, "┃") + padded + paint(theme.primary, "┃")
  }

  drawTabs(screen, cols) {
    if (this.sessions.length <= 1) return
    const theme = this.theme
    let x = 1
    const parts = []
    for (let i = 0; i < this.sessions.length; i++) {
      const rec = this.sessions[i]
      const empty = !rec.title || rec.title === "New session"
      const title = empty ? (i === this.currentSession ? "+ New session" : "New session") : rec.title
      const text = truncateText(title, 30)
      if (i === this.currentSession) {
        parts.push(onPanel(theme.raised, " " + paint(theme.text, text, { bold: true }) + " "))
      } else {
        parts.push(paint(theme.muted, " " + text + " "))
      }
      x += visibleLength(text) + 2
      if (x >= cols - 2) break
    }
    screen[0] = " " + parts.join("  ")
  }

  renderHome(cols, rows, screen) {
    this.drawTabs(screen, cols)
    const composer = this.buildComposer(cols)
    const logo = this.buildLogo(cols, rows)
    const total = logo.length + (logo.length ? 2 : 0) + composer.lines.length + 1
    const top = Math.max(0, Math.floor((rows - total) / 2))
    let y = top
    for (const line of logo) screen[y++] = line
    if (logo.length) y += 2
    const boxTop = y
    for (const line of composer.lines) screen[y++] = line
    screen[y++] = this.buildHints(cols, composer.left, composer.width)
    const suggestion = this.buildSuggestion(composer.left, composer.width)
    if (suggestion && boxTop > 0) screen[boxTop - 1] = suggestion
    if (rows >= 14) screen[rows - 2] = this.buildBottomLine(cols, 2)
    return screen
  }

  renderMdLine(line) {
    const theme = this.theme
    const dim = Boolean(line.style?.dim)
    const base = dim ? theme.muted : theme.text
    const src = String(line.text ?? "")
    let out = ""
    const re = /`([^`]+)`|\*\*([^*]+)\*\*/g
    let last = 0
    let m
    while ((m = re.exec(src))) {
      if (m.index > last) out += paint(base, src.slice(last, m.index), { dim })
      if (m[1] !== undefined) out += paint(theme.muted, m[1])
      else out += paint(dim ? theme.muted : theme.text, m[2], { bold: true })
      last = re.lastIndex
    }
    if (last < src.length) out += paint(base, src.slice(last), { dim })
    return out
  }

  buildTranscript(width) {
    const theme = this.theme
    const lines = []
    for (let i = 0; i < this.blocks.length; i++) {
      const block = this.blocks[i]
      if (block.role === "user") {
        const wrapped = wrapText(block.text, Math.max(20, width - 2))
        wrapped.forEach((piece) => lines.push(paint(theme.primary, "┃ ") + paint(theme.text, piece)))
      } else if (block.role === "assistant") {
        for (const line of markdownToLines(block.text, Math.max(20, width - 2))) lines.push(this.renderMdLine(line))
      } else if (block.role === "reasoning") {
        for (const line of markdownToLines(block.text, Math.max(20, width - 2), { dim: true })) {
          lines.push(paint(theme.faint, "┃ ") + paint(theme.muted, line.text, { dim: true }))
        }
      } else if (block.role === "tool") {
        const mark =
          block.state === "running"
            ? paint(theme.primary, SPINNER[this.spin])
            : block.state === "ok"
              ? paint(theme.muted, "●")
              : paint(theme.error, "✗")
        lines.push(mark + " " + paint(theme.text, block.text))
        if (block.result) {
          lines.push("  " + paint(theme.muted, "└ " + truncateText(block.result, Math.max(10, width - 6)), { dim: true }))
        }
      } else if (block.role === "notice") {
        let color = theme.muted
        if (/fail|error/i.test(block.text)) color = theme.error
        for (const piece of wrapText(block.text, Math.max(20, width - 2))) {
          lines.push(paint(color, "· " + piece))
        }
      } else if (block.role === "error") {
        for (const piece of wrapText(block.text, Math.max(20, width - 2))) {
          lines.push(paint(theme.error, "✗ " + piece))
        }
      } else {
        for (const piece of wrapText(block.text, width)) lines.push(paint(theme.text, piece))
      }
      if (i < this.blocks.length - 1) lines.push("")
    }
    return lines
  }

  buildPermission(cols) {
    const theme = this.theme
    const width = Math.min(75, Math.max(30, cols - 4))
    const left = Math.ceil((cols - width) / 2)
    const desc = truncateText(this.permission.description, width - 6)
    const keys =
      paint(theme.text, "[y]") +
      " " +
      paint(theme.muted, "once") +
      "  " +
      paint(theme.text, "[a]") +
      " " +
      paint(theme.muted, "always") +
      "  " +
      paint(theme.text, "[n]") +
      " " +
      paint(theme.muted, "no")
    const border = theme.warning
    const lines = []
    lines.push(this.boxLine(left, width, border, theme.panel, ""))
    lines.push(this.boxLine(left, width, border, theme.panel, paint(theme.text, desc)))
    lines.push(this.boxLine(left, width, border, theme.panel, keys))
    lines.push(this.boxLine(left, width, border, theme.panel, ""))
    lines.push(" ".repeat(left) + paint(border, "╹") + paint(theme.panel, "▀".repeat(width - 1)))
    return lines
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

  // ------------------------------------------------------------------ overlays

  paletteEntries() {
    const entries = [
      { type: "category", label: "Suggested" },
      { type: "item", label: "Switch model", hint: "ctrl+x m", action: "models" },
      { type: "item", label: "New session", hint: "ctrl+x n", action: "new" },
      { type: "item", label: "Sessions", hint: "ctrl+x l", action: "sessions" },
      { type: "item", label: "Themes", hint: "ctrl+x t", action: "themes" },
      { type: "category", label: "Guard" },
      { type: "item", label: "Rotate IP", hint: "/hop", action: "hop" },
      { type: "item", label: "Auto JB on/off", hint: "/autojb", action: "autojb" },
      { type: "item", label: "Status", hint: "/status", action: "status" },
      { type: "category", label: "System" },
      { type: "item", label: "Help", hint: "/help", action: "help" },
      { type: "item", label: "Clear session", hint: "/clear", action: "clear" },
      { type: "item", label: "Exit", hint: "ctrl+x q", action: "exit" }
    ]
    const query = (this.overlay?.query || "").trim().toLowerCase()
    if (!query) return entries
    const filtered = []
    let pendingCategory = null
    for (const entry of entries) {
      if (entry.type === "category") {
        pendingCategory = entry
        continue
      }
      if (entry.label.toLowerCase().includes(query) || entry.action.includes(query)) {
        if (pendingCategory) {
          filtered.push(pendingCategory)
          pendingCategory = null
        }
        filtered.push(entry)
      }
    }
    return filtered
  }

  renderOverlay(cols, rows) {
    const theme = this.theme
    const overlay = this.overlay
    const width = Math.min(72, Math.max(36, cols - 8))
    const left = Math.floor((cols - width) / 2)
    const screen = new Array(rows).fill("")

    let title = ""
    let body = []
    let selectable = []
    let hintText = "esc"
    let statusLines = []

    if (overlay.type === "palette") {
      title = overlay.query ? overlay.query + "\u0000" : "Search commands"
      const entries = this.paletteEntries()
      const items = entries.filter((e) => e.type === "item").length
      const maxRows = Math.max(3, Math.min(rows - 8, 14))
      if (overlay.index >= items) overlay.index = Math.max(0, items - 1)
      // window over entries that keeps the selected item visible
      let selectedLine = 0
      let count = 0
      for (let i = 0; i < entries.length; i++) {
        if (entries[i].type === "item") {
          if (count === overlay.index) {
            selectedLine = i
            break
          }
          count++
        }
      }
      const start = Math.max(0, Math.min(entries.length - maxRows, selectedLine - Math.floor(maxRows / 2)))
      body = entries.slice(start, start + maxRows).map((entry, idx) => {
        const realIndex = start + idx
        if (entry.type === "category") return { text: paint(theme.muted, entry.label), selectable: false }
        const itemIndex = entries.slice(0, realIndex).filter((e) => e.type === "item").length
        return { entry, itemIndex, selectable: true }
      })
      selectable = body.filter((b) => b.selectable)
    } else if (overlay.type === "models") {
      title = "Switch model"
      const items = overlay.items || []
      const maxRows = Math.max(3, Math.min(rows - 8, 14))
      const window = this.overlayWindow(items.length, overlay.index, maxRows)
      body = items.slice(window.start, window.start + maxRows).map((m) => ({
        text: m.id,
        extra: m.id === this.agent.model ? "current" : m.name && m.name !== m.id ? m.name : "",
        selectable: true
      }))
      if (overlay.loading) body = [{ text: paint(theme.muted, `${SPINNER[this.spin]} loading models...`), selectable: false }]
    } else if (overlay.type === "themes") {
      title = "Theme"
      const items = overlay.items
      const maxRows = Math.max(3, Math.min(rows - 8, 14))
      const window = this.overlayWindow(items.length, overlay.index, maxRows)
      body = items.slice(window.start, window.start + maxRows).map((name) => ({
        text: name,
        extra: getTheme(name).label,
        selectable: true
      }))
    } else if (overlay.type === "sessions") {
      title = "Sessions"
      const items = this.sessions
      const maxRows = Math.max(3, Math.min(rows - 8, 14))
      const window = this.overlayWindow(items.length, overlay.index, maxRows)
      body = items.slice(window.start, window.start + maxRows).map((s, idx) => ({
        text: s.title || "New session",
        extra: window.start + idx === this.currentSession ? "current" : "",
        selectable: true
      }))
    } else if (overlay.type === "help") {
      title = "Help"
      const maxRows = Math.max(3, Math.min(rows - 6, HELP_LINES.length))
      const window = this.overlayWindow(HELP_LINES.length, overlay.index, maxRows)
      body = HELP_LINES.slice(window.start, window.start + maxRows).map((line) => ({
        text: line.startsWith(" ") ? paint(theme.muted, line) : paint(theme.text, line, { bold: true }),
        selectable: false
      }))
      hintText = "↑↓ scroll · esc"
    } else if (overlay.type === "status") {
      title = "Status"
      body = overlay.lines.map((line) => ({ text: paint(theme.text, line), selectable: false }))
    }

    const headerLeft = left + 2
    let titleStyled = title
    if (title.includes("\u0000")) {
      const [before, after] = title.split("\u0000")
      titleStyled = paint(theme.text, before) + "\x1b[7m" + paint(theme.text, after[0] ? after[0] : " ", { bold: true }) + "\x1b[0m" + paint(theme.text, after.slice(1))
    } else {
      titleStyled = paint(theme.text, title, { bold: true })
    }
    const escStyled = paint(theme.muted, hintText)
    const top = Math.max(1, Math.floor((rows - body.length - 2) / 2))
    let y = top
    const headerRightX = left + width - 2 - visibleLength(escStyled)
    screen[y] =
      " ".repeat(headerLeft) +
      titleStyled +
      " ".repeat(Math.max(1, headerRightX - headerLeft - visibleLength(titleStyled))) +
      escStyled
    y += 2

    let selectedLine = -1
    if (overlay.type === "palette") {
      const found = body.findIndex((b) => b.selectable && b.itemIndex === overlay.index)
      selectedLine = found
    } else if (overlay.type === "models" || overlay.type === "themes" || overlay.type === "sessions") {
      selectedLine = overlay.index - this.overlayWindow(overlay.type === "models" ? (overlay.items || []).length : overlay.type === "themes" ? overlay.items.length : this.sessions.length, overlay.index, body.length).start
    }

    for (let i = 0; i < body.length; i++) {
      const row = body[i]
      if (row.selectable) {
        const selected = i === selectedLine
        const prefix = selected ? paint(theme.primary, "┃") + " " : "  "
        const labelText = row.entry ? row.entry.label : row.text
        const hint = row.entry?.hint || row.extra || ""
        const label = selected ? paint(theme.text, labelText, { bold: true }) : paint(theme.text, labelText)
        const hintStyled = hint ? paint(theme.muted, hint) : ""
        const inner = prefix + label
        const gap = Math.max(1, width - 2 - visibleLength(prefix) - visibleLength(label) - visibleLength(hintStyled))
        screen[y + i] = " ".repeat(left) + inner + " ".repeat(gap) + hintStyled
      } else {
        const text = row.entry ? row.text : row.text
        screen[y + i] = " ".repeat(left) + "  " + text
      }
    }
    return screen
  }

  overlayWindow(total, index, height) {
    const maxStart = Math.max(0, total - height)
    const start = Math.min(maxStart, Math.max(0, index - Math.floor(height / 2)))
    return { start }
  }

  // ------------------------------------------------------------- state helpers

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

  // ------------------------------------------------------------------ input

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

  // --------------------------------------------------------------- commands

  async submit(text) {
    if (text.startsWith("/")) return this.handleCommand(text)
    if (this.blocks.length === 0) {
      const rec = this.sessions[this.currentSession]
      if (rec && rec.title === "New session") rec.title = truncateText(text, 36)
    }
    this.blocks.push({ role: "user", text })
    this.scroll = 0
    await this.runAgent(text)
  }

  async runAgent(text) {
    this.busy = true
    this.status = "thinking..."
    this.abortController = new AbortController()
    this.streams = {}
    this.render()
    try {
      await this.agent.runTurn(text, { signal: this.abortController.signal })
      this.status = ""
    } catch (err) {
      if (isAbortError(err)) {
        this.blocks.push({ role: "notice", text: "turn interrupted" })
      } else {
        this.blocks.push({ role: "error", text: err?.message || String(err) })
      }
    } finally {
      this.streams = {}
      this.busy = false
      this.abortController = null
      this.status = ""
      this.saveCurrentSession()
      this.render()
    }
  }

  saveTheme() {
    this.config.theme = this.themeName
    try {
      saveConfig(this.config)
    } catch {
      // not critical
    }
  }

  previewTheme(name) {
    if (!THEME_NAMES.includes(name)) return
    this.themeName = name
    this.theme = getTheme(name)
  }

  closeOverlay() {
    if (this.overlay?.type === "themes") {
      const original = this.overlay.original
      this.themeName = original
      this.theme = getTheme(original)
    }
    this.overlay = null
    this.render()
  }

  confirmOverlay() {
    const overlay = this.overlay
    if (!overlay) return
    if (overlay.type === "palette") {
      const entries = this.paletteEntries()
      const items = entries.filter((e) => e.type === "item")
      const chosen = items[overlay.index]
      this.overlay = null
      if (!chosen) return this.render()
      this.runAction(chosen.action)
      return
    }
    if (overlay.type === "models") {
      if (overlay.loading) return
      const chosen = overlay.items?.[overlay.index]
      this.overlay = null
      if (!chosen) return this.render()
      this.agent.setModel(chosen.id)
      this.config.model = chosen.id
      try {
        saveConfig(this.config)
      } catch {
        // not critical
      }
      this.blocks.push({ role: "notice", text: `model set: ${chosen.id}` })
      this.scroll = 0
      this.render()
      return
    }
    if (overlay.type === "themes") {
      const chosen = overlay.items[overlay.index]
      if (chosen) this.previewTheme(chosen)
      this.saveTheme()
      this.overlay = null
      this.blocks.push({ role: "notice", text: `theme set: ${this.themeName}` })
      this.scroll = 0
      this.render()
      return
    }
    if (overlay.type === "sessions") {
      const index = overlay.index
      this.overlay = null
      this.switchSession(index)
      this.render()
      return
    }
    this.closeOverlay()
  }

  runAction(action) {
    if (action === "help") return this.openHelp()
    if (action === "models") return this.openModels()
    if (action === "sessions") return this.openSessions()
    if (action === "themes") return this.openThemes()
    if (action === "new") {
      this.startNewSession()
      return this.render()
    }
    if (action === "status") return this.showStatus()
    if (action === "clear") return this.clearSession()
    if (action === "hop") return this.rotateNow()
    if (action === "autojb") return this.toggleAutoJb()
    if (action === "exit") {
      this.exitRequested = true
      this.leave()
      return
    }
    this.render()
  }

  openModels() {
    this.overlay = { type: "models", loading: true, items: [], index: 0 }
    this.render()
    listModels()
      .then(({ models }) => {
        if (this.overlay?.type !== "models") return
        this.overlay.loading = false
        this.overlay.items = models
        const current = models.findIndex((m) => m.id === this.agent.model)
        this.overlay.index = current >= 0 ? current : 0
        this.render()
      })
      .catch((err) => {
        if (this.overlay?.type !== "models") return
        this.overlay = null
        this.blocks.push({ role: "error", text: `model list not available: ${err?.message || err}` })
        this.scroll = 0
        this.render()
      })
  }

  openThemes() {
    this.overlay = {
      type: "themes",
      items: THEME_NAMES,
      index: Math.max(0, THEME_NAMES.indexOf(this.themeName)),
      original: this.themeName
    }
    this.render()
  }

  openSessions() {
    this.saveCurrentSession()
    this.overlay = { type: "sessions", index: this.currentSession }
    this.render()
  }

  openHelp() {
    this.overlay = { type: "help", index: 0 }
    this.render()
  }

  clearSession() {
    this.agent.clear()
    this.blocks = []
    this.streams = {}
    this.scroll = 0
    this.saveCurrentSession()
    this.render()
  }

  showStatus() {
    const theme = this.theme
    const lines = [
      `version: embercode ${this.version}`,
      `model: ${this.agent.model}`,
      `theme: ${this.themeName}`,
      `folder: ${this.cwd}`,
      `session: ${this.agent.sessionID}`,
      `guard: ${this.guard.active ? `active (${this.guard.via || "WARP"}, ${this.guard.ip || "IP updating"})` : "off"}`,
      `rotation: ${this.config.rotateOnLimit === false ? "off" : `on (max ${this.config.maxRotationsPerTurn}/turn, gate after ${this.config.gateAfter} hops)`}`,
      `fallback: ${this.config.fallback?.enabled ? this.config.fallback.baseURL : "off"}`,
      `auto JB: ${this.config.autoJailbreak?.enabled ? "on" : "off"}`,
      `messages in memory: ${Math.max(0, this.agent.messages.length - 1)}`
    ]
    void theme
    this.overlay = { type: "status", lines, index: 0 }
    this.render()
  }

  async rotateNow() {
    if (!this.guard.active || !this.guard.rotate) {
      this.blocks.push({ role: "notice", text: "rotation is not available without an active guard" })
      this.scroll = 0
      return this.render()
    }
    this.busy = true
    this.status = "rotating the tunnel..."
    this.render()
    const res = await this.guard.rotate({ attempt: 1 })
    this.busy = false
    this.status = ""
    if (res?.ok) {
      this.guard.ip = res.ip
      this.guard.via = res.via || this.guard.via
      this.blocks.push({ role: "notice", text: `new IP: ${res.ip}${res.via ? ` (${res.via})` : ""}` })
    } else {
      this.blocks.push({ role: "error", text: `rotation failed: ${res?.error || "unknown reason"}` })
    }
    this.scroll = 0
    this.render()
  }

  toggleAutoJb() {
    const next = !this.config.autoJailbreak.enabled
    this.config.autoJailbreak.enabled = next
    try {
      saveConfig(this.config)
    } catch {
      // not critical
    }
    this.agent.messages[0].content = buildSystemPrompt({ cwd: this.cwd, autoJailbreak: this.config.autoJailbreak })
    this.blocks.push({ role: "notice", text: `auto JB ${next ? "on" : "off"}` })
    this.scroll = 0
    this.render()
  }

  async handleCommand(text) {
    const [rawCmd, ...rest] = text.split(/\s+/)
    const cmd = rawCmd.toLowerCase()
    const arg = rest.join(" ").trim()
    if (cmd === "/quit" || cmd === "/exit" || cmd === "/q") {
      this.exitRequested = true
      this.leave()
      return
    }
    if (cmd === "/help") return this.openHelp()
    if (cmd === "/models") return this.openModels()
    if (cmd === "/sessions" || cmd === "/resume") return this.openSessions()
    if (cmd === "/themes") return this.openThemes()
    if (cmd === "/new") {
      this.startNewSession()
      return this.render()
    }
    if (cmd === "/clear") return this.clearSession()
    if (cmd === "/theme") {
      if (!arg) return this.openThemes()
      if (!THEME_NAMES.includes(arg)) {
        this.blocks.push({ role: "notice", text: `unknown theme: ${arg} (use /themes)` })
        this.scroll = 0
        return this.render()
      }
      this.previewTheme(arg)
      this.saveTheme()
      this.blocks.push({ role: "notice", text: `theme set: ${arg}` })
      this.scroll = 0
      return this.render()
    }
    if (cmd === "/model") {
      if (!arg) return this.openModels()
      this.agent.setModel(arg)
      this.config.model = arg
      try {
        saveConfig(this.config)
      } catch {
        // not critical
      }
      this.blocks.push({ role: "notice", text: `model set: ${arg}` })
      this.scroll = 0
      return this.render()
    }
    if (cmd === "/hop") return this.rotateNow()
    if (cmd === "/autojb") {
      if (arg === "on" || arg === "off") {
        const next = arg === "on"
        if (this.config.autoJailbreak.enabled !== next) return this.toggleAutoJb()
        this.blocks.push({ role: "notice", text: `auto JB ${arg}` })
        this.scroll = 0
        return this.render()
      }
      return this.toggleAutoJb()
    }
    if (cmd === "/status") return this.showStatus()
    this.blocks.push({ role: "notice", text: `unknown command: ${cmd} (use /help)` })
    this.scroll = 0
    this.render()
  }
}
