// EmberCode TUI: a clone of the official OpenCode 2.6.x TUI (OpenTUI).
// Layout, logo, themes, slash commands and keybinds follow the upstream
// packages/tui source (anomalyco/opencode, formerly sst/opencode).
// The only EmberCode-specific parts are the network guard status lines.
import fs from "node:fs"
import path from "node:path"
import { Agent, buildSystemPrompt, isAbortError, newSessionId } from "./agent.mjs"
import { listModels } from "./provider.mjs"
import { markdownToLines, styleLine, stripAnsi, visibleLength, wrapText } from "./markdown.mjs"
import { saveConfig } from "./config.mjs"
import { THEME_NAMES, getTheme, ansiBg, ansiFg, paint } from "./themes.mjs"

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
const VERSION_FALLBACK = "0.0.0"

export const COMMANDS = [
  { name: "/help", desc: "show help and keybinds" },
  { name: "/models", desc: "switch model" },
  { name: "/model", desc: "switch model (with an id)" },
  { name: "/sessions", desc: "switch session" },
  { name: "/new", desc: "new session" },
  { name: "/themes", desc: "change theme" },
  { name: "/theme", desc: "change theme (with a name)" },
  { name: "/status", desc: "show session, guard and model status" },
  { name: "/clear", desc: "clear the session" },
  { name: "/hop", desc: "rotate the tunnel and change IP" },
  { name: "/autojb", desc: "auto JB on|off" },
  { name: "/exit", desc: "exit" }
]

const HELP_LINES = [
  "Commands",
  "  /help              show help and keybinds",
  "  /models            switch model",
  "  /model <id>        switch model",
  "  /sessions          switch session",
  "  /new               new session",
  "  /themes            change theme",
  "  /status            session, guard and model status",
  "  /clear             clear the session",
  "  /hop               rotate the tunnel and change IP",
  "  /autojb on|off     enable or disable the extra prompt",
  "  /exit              exit",
  "",
  "Keys",
  "  enter              send the message",
  "  ctrl+j             new line",
  "  esc                interrupt the turn / close a dialog",
  "  ctrl+c             interrupt, clear the line, or exit",
  "  ctrl+d             exit",
  "  ctrl+x n           new session",
  "  ctrl+x l           sessions",
  "  ctrl+x m           models",
  "  ctrl+x t           themes",
  "  ctrl+x b           toggle the sidebar",
  "  ctrl+x s           status",
  "  ctrl+x q           exit",
  "  pgup / pgdn        scroll the transcript",
  "  tab                complete a slash command"
]

// OpenCode-style block wordmark: dim left half, bright bold right half.
const LOGO_LEFT = [
  "█▀▀▀ █▄▄█ █▀▀▄ █▀▀▀ █▀▀▄",
  "█___ █▀▀█ █▀▀_ █▀▀_ █▀▀▄",
  "█▀▀_ █__█ █▄▄▀ █▄▄▄ █__█",
  "▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀"
]
const LOGO_RIGHT = [
  "█▀▀▀ █▀▀█ █▀▀▄ █▀▀▀",
  "█___ █__█ █__█ █▀▀_",
  "█▄▄▄ █▀▀█ █▄▄▀ █▄▄▄",
  "▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀"
]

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

function centerAnsi(text, width) {
  const len = visibleLength(text)
  if (len >= width) return fitAnsi(text, width)
  const left = Math.floor((width - len) / 2)
  return " ".repeat(left) + text
}

function truncateText(text, width) {
  const plain = stripAnsi(String(text ?? ""))
  if (plain.length <= width) return plain
  if (width <= 1) return plain.slice(0, Math.max(0, width))
  return plain.slice(0, width - 1) + "…"
}

function shortPath(dir) {
  const home = process.env.HOME || ""
  if (home && dir.startsWith(home)) return "~" + dir.slice(home.length)
  return dir
}

function gitBranch(cwd) {
  try {
    let dir = path.resolve(cwd)
    while (true) {
      const gitPath = path.join(dir, ".git")
      if (fs.existsSync(gitPath)) {
        let headFile = path.join(gitPath, "HEAD")
        if (fs.statSync(gitPath).isFile()) {
          const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitPath, "utf8"))
          if (!m) return null
          headFile = path.join(path.resolve(dir, m[1].trim()), "HEAD")
        }
        const head = fs.readFileSync(headFile, "utf8").trim()
        const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head)
        return ref ? ref[1] : head.slice(0, 7)
      }
      const up = path.dirname(dir)
      if (up === dir) return null
      dir = up
    }
  } catch {
    return null
  }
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
    this.startedAt = Date.now()
    this.sidebarVisible = true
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
    process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H")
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

  paint(color, text, opts) {
    return paint(color, text, opts)
  }

  render() {
    if (this.exitRequested) return
    const { cols, rows } = this.dimensions()
    const screen = this.overlay ? this.renderOverlay(cols, rows) : this.renderMain(cols, rows)
    const frame = []
    for (let i = 0; i < rows; i++) frame.push(screen[i] ?? "")
    process.stdout.write("\x1b[H" + frame.map((line) => line + "\x1b[K").join("\r\n") + "\x1b[J")
  }

  renderMain(cols, rows) {
    const home = this.blocks.length === 0 && !this.busy
    const sidebar = this.sidebarVisible && cols >= 90
    const sidebarWidth = 42
    const leftWidth = sidebar ? cols - sidebarWidth : cols
    const screen = new Array(rows).fill("")

    if (home) {
      return this.renderHome({ cols, rows, leftWidth, sidebar, sidebarWidth, screen })
    }

    const composer = this.buildComposer(leftWidth)
    const permLines = this.permission ? this.buildPermissionBox(leftWidth) : []
    const footer = this.buildFooter(leftWidth)
    const composerHeight = composer.length
    const transcriptHeight = Math.max(3, rows - composerHeight - permLines.length - 1)

    const transcript = this.buildTranscript(leftWidth - 2)
    const maxScroll = Math.max(0, transcript.length - transcriptHeight)
    this.scroll = Math.min(this.scroll, maxScroll)
    const start = Math.max(0, transcript.length - transcriptHeight - this.scroll)
    const visible = transcript.slice(start, start + transcriptHeight)

    for (let i = 0; i < transcriptHeight; i++) {
      screen[i] = " " + padAnsi(visible[i] ?? "", leftWidth - 1)
    }
    let row = transcriptHeight
    for (const line of permLines) {
      screen[row++] = " " + padAnsi(line, leftWidth - 1)
    }
    for (const line of composer) {
      screen[row++] = " " + line
    }
    screen[rows - 1] = footer

    if (sidebar) this.applySidebar(screen, rows, cols - sidebarWidth, cols)
    return screen
  }

  renderHome({ cols, rows, leftWidth, sidebar, sidebarWidth, screen }) {
    const theme = this.theme
    const logo = this.buildLogo(leftWidth)
    const composer = this.buildComposer(leftWidth)
    const footer = this.buildFooter(leftWidth)
    const used = logo.length + 1 + composer.length
    const top = Math.max(1, Math.floor((rows - used - 2) / 2))
    let row = top
    for (const line of logo) {
      if (row < rows - 1) screen[row] = centerInRow(line, leftWidth)
      row++
    }
    row++
    for (const line of composer) {
      if (row < rows - 1) screen[row] = " " + line
      row++
    }
    if (row < rows - 1) {
      const tips = paint(theme.muted, "enter send · / commands · ctrl+x b sidebar · ctrl+x t themes · esc interrupt", { dim: true })
      screen[row] = centerInRow(tips, leftWidth)
    }
    screen[rows - 1] = footer
    if (sidebar) this.applySidebar(screen, rows, cols - sidebarWidth, cols)
    return screen
  }

  centerLogo(width) {
    return Math.max(0, Math.floor((width - 35) / 2))
  }

  buildLogo(width) {
    const theme = this.theme
    if (width < 22) {
      return [paint(theme.bright, "EmberCode", { bold: true })]
    }
    const leftCols = Math.max(...LOGO_LEFT.map((l) => l.length))
    const rightCols = Math.max(...LOGO_RIGHT.map((l) => l.length))
    const left = LOGO_LEFT.map((line) => paint(theme.muted, line))
    const right = LOGO_RIGHT.map((line) => paint(theme.bright, line, { bold: true }))
    if (width < leftCols + 1 + rightCols) {
      return [...left, ...right].map((line) => centerAnsi(line, width))
    }
    const gap = 1
    const total = leftCols + gap + rightCols
    const pad = Math.max(0, Math.floor((width - total) / 2))
    const out = []
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      out.push(" ".repeat(pad) + padAnsi(left[i] || "", leftCols) + " ".repeat(gap) + padAnsi(right[i] || "", rightCols))
    }
    return out
  }

  buildComposer(leftWidth) {
    const theme = this.theme
    const boxWidth = Math.max(28, Math.min(leftWidth - 2, 84))
    const inner = boxWidth - 4
    const border = theme.border
    const lines = []
    lines.push(paint(border, "╭" + "─".repeat(boxWidth - 2) + "╮"))

    const contentLines = this.wrapInput(this.buffer, this.cursor, inner - 2)
    for (const item of contentLines) {
      const prefix = item.first ? paint(theme.primary, "> ") : "  "
      const body = item.text
      const padWidth = Math.max(0, inner - 2 - visibleLength(body))
      lines.push(paint(border, "│") + " " + prefix + body + " ".repeat(padWidth) + " " + paint(border, "│"))
    }

    const infoParts = ["build", this.agent.model]
    if (this.busy) infoParts.push(`${SPINNER[this.spin]} ${this.status || "working..."}`)
    infoParts.push(`${this.contextPercent()}%`)
    const styledInfo = infoParts
      .map((part, idx) => {
        if (idx === 0) return paint(theme.primary, part, { bold: true })
        if (part.endsWith("%")) return paint(theme.muted, part)
        if (this.busy && idx === infoParts.length - 2) return paint(theme.warning, part)
        return paint(theme.text, part)
      })
      .join(paint(theme.muted, " · "))
    const infoLineFitted = fitAnsi(styledInfo, boxWidth - 4)
    const realRest = Math.max(0, boxWidth - 3 - visibleLength(infoLineFitted))
    lines.push(paint(border, "╰─") + " " + infoLineFitted + paint(border, " " + "─".repeat(realRest) + "╯"))
    return lines
  }

  wrapInput(buffer, cursor, width) {
    const theme = this.theme
    const w = Math.max(8, width)
    const marked = buffer.slice(0, cursor) + "\u0000" + buffer.slice(cursor)
    const logical = marked.split("\n")
    const out = []
    let cursorPlaced = false
    for (let li = 0; li < logical.length; li++) {
      let text = logical[li]
      const chunks = []
      if (text.length === 0) chunks.push("")
      while (text.length > w) {
        chunks.push(text.slice(0, w))
        text = text.slice(w)
      }
      chunks.push(text)
      for (const chunk of chunks) {
        let rendered = ""
        const idx = chunk.indexOf("\u0000")
        if (idx >= 0) {
          cursorPlaced = true
          const before = chunk.slice(0, idx)
          const afterChar = chunk.slice(idx + 1, idx + 2) || " "
          const rest = chunk.slice(idx + 2)
          rendered =
            (before ? paint(theme.text, before) : "") +
            "\x1b[7m" +
            paint(theme.bright, afterChar) +
            "\x1b[0m" +
            (rest ? paint(theme.text, rest) : "")
        } else {
          rendered = paint(theme.text, chunk)
        }
        out.push({ text: rendered, first: out.length === 0 })
      }
    }
    if (!cursorPlaced) out.push({ text: "\x1b[7m \x1b[0m", first: out.length === 0 })
    return out
  }

  buildPermissionBox(leftWidth) {
    const theme = this.theme
    const boxWidth = Math.max(30, Math.min(leftWidth - 2, 84))
    const inner = boxWidth - 4
    const desc = truncateText(this.permission.description, inner)
    const title = " permission "
    const topRest = Math.max(0, boxWidth - 2 - visibleLength(title) - 1)
    const lines = []
    lines.push(paint(theme.warning, "╭─") + paint(theme.warning, title, { bold: true }) + paint(theme.warning, "─".repeat(topRest) + "╮"))
    lines.push(paint(theme.warning, "│") + " " + padAnsi(paint(theme.text, desc), inner) + " " + paint(theme.warning, "│"))
    const keys = paint(theme.success, "[y]") + paint(theme.text, " once  ") + paint(theme.info, "[a]") + paint(theme.text, " always  ") + paint(theme.error, "[n]") + paint(theme.text, " no")
    lines.push(paint(theme.warning, "│") + " " + padAnsi(keys, inner) + " " + paint(theme.warning, "│"))
    lines.push(paint(theme.warning, "╰" + "─".repeat(boxWidth - 2) + "╯"))
    return lines
  }

  renderMdLine(line) {
    const theme = this.theme
    const baseColor = line.style?.dim ? theme.muted : line.style?.cyan ? theme.info : theme.text
    let text = styleLine(line.text, {})
    text = text.replace(/\x1b\[36m/g, ansiFg(theme.info)).replace(/\x1b\[1m/g, "\x1b[1m" + ansiFg(theme.primary))
    return paint(baseColor, text, { dim: Boolean(line.style?.dim) })
  }

  buildTranscript(width) {
    const theme = this.theme
    const lines = []
    for (let i = 0; i < this.blocks.length; i++) {
      const block = this.blocks[i]
      if (block.role === "user") {
        const wrapped = wrapText(block.text, Math.max(20, width - 2))
        wrapped.forEach((piece, idx) => {
          const prefix = idx === 0 ? paint(theme.primary, "▌ ") : "  "
          lines.push(prefix + paint(theme.bright, piece, { bold: true }))
        })
      } else if (block.role === "assistant") {
        for (const line of markdownToLines(block.text, width)) lines.push(this.renderMdLine(line))
      } else if (block.role === "reasoning") {
        for (const line of markdownToLines(block.text, width, { dim: true })) lines.push(this.renderMdLine(line))
      } else if (block.role === "tool") {
        const mark =
          block.state === "running"
            ? paint(theme.primary, SPINNER[this.spin])
            : block.state === "ok"
              ? paint(theme.success, "●")
              : paint(theme.error, "✗")
        lines.push(mark + " " + paint(theme.text, block.text, { bold: true }))
        if (block.result) lines.push("  " + paint(theme.muted, "└ " + truncateText(block.result, Math.max(10, width - 4)), { dim: true }))
      } else if (block.role === "notice") {
        let color = theme.warning
        if (/new IP|^ok\b/i.test(block.text)) color = theme.success
        else if (/fail|error/i.test(block.text)) color = theme.error
        for (const piece of wrapText(block.text, Math.max(20, width - 2))) lines.push(paint(color, "◆ ") + paint(theme.text, piece))
      } else if (block.role === "error") {
        for (const piece of wrapText(block.text, Math.max(20, width - 2))) lines.push(paint(theme.error, "✗ " + piece))
      } else {
        for (const piece of wrapText(block.text, width)) lines.push(paint(theme.text, piece))
      }
      if (i < this.blocks.length - 1) lines.push("")
    }
    return lines
  }

  buildFooter(width) {
    const theme = this.theme
    const branch = gitBranch(this.cwd)
    const cwdText = shortPath(this.cwd) + (branch ? ` (${branch})` : "")
    const guardActive = this.guard.active
    const via = this.guard.via || "WARP"
    const guardDot = guardActive ? paint(theme.success, "●") : paint(theme.warning, "○")
    const guardText = guardActive ? `${guardDot} ${paint(theme.text, `${via} · ${this.guard.ip || "new IP"}`)}` : `${guardDot} ${paint(theme.muted, "guard off")}`
    const left = paint(theme.muted, truncateText(cwdText, Math.max(10, width - 50)), { dim: true }) + paint(theme.border, "  │  ") + guardText
    const right = paint(theme.muted, `EmberCode ${this.version} · ${this.themeName}`, { dim: true })
    const leftFitted = fitAnsi(left, Math.max(0, width - visibleLength(right) - 2))
    const gap = Math.max(1, width - visibleLength(leftFitted) - visibleLength(right) - 1)
    return " " + leftFitted + " ".repeat(gap) + right + " "
  }

  applySidebar(screen, rows, startCol, totalCols) {
    const theme = this.theme
    const width = totalCols - startCol
    const inner = width - 3
    const guardActive = this.guard.active
    const via = this.guard.via || "WARP"
    const session = this.sessions[this.currentSession] || { title: "New session" }
    const branch = gitBranch(this.cwd)
    const msgCount = Math.max(0, this.agent.messages.length - 1)
    const tokens = this.estimateTokens()
    const ctxPct = this.contextPercent()
    const lines = []
    lines.push(paint(theme.primary, " Session", { bold: true }))
    lines.push(" " + paint(theme.text, truncateText(this.sessionTitle(), inner - 1)))
    lines.push(" " + paint(theme.muted, truncateText(this.guard.active ? `guard ${via} · ${this.guard.ip || "IP updating"}` : "guard off", inner - 1), { dim: true }))
    lines.push("")
    lines.push(paint(theme.primary, " Workspace", { bold: true }))
    lines.push(" " + paint(theme.text, truncateText(shortPath(this.cwd), inner - 1)))
    if (branch) lines.push(" " + paint(theme.muted, truncateText(branch, inner - 1)))
    lines.push("")
    lines.push(paint(theme.primary, " Context", { bold: true }))
    lines.push(" " + paint(theme.text, `~${tokens} tokens · ${ctxPct}%`) + paint(theme.muted, ` · ${msgCount} messages`))
    lines.push("")
    lines.push(paint(theme.primary, " Guard", { bold: true }))
    if (guardActive) {
      lines.push(" " + paint(theme.success, "● ") + paint(theme.text, `${via} · ${this.guard.ip || "new IP"}`))
      const rot = this.config.rotateOnLimit === false ? "rotation off" : `rotation on · max ${this.config.maxRotationsPerTurn}/turn`
      lines.push(" " + paint(theme.muted, truncateText(rot, inner - 1), { dim: true }))
      lines.push(" " + paint(theme.muted, truncateText(`gate after ${this.config.gateAfter} hops`, inner - 1), { dim: true }))
    } else {
      lines.push(" " + paint(theme.warning, "○ ") + paint(theme.muted, "off (development)"))
    }
    lines.push(" " + paint(theme.muted, truncateText(`auto JB ${this.config.autoJailbreak?.enabled ? "on" : "off"}`, inner - 1), { dim: true }))
    lines.push("")
    lines.push(paint(theme.primary, " Model", { bold: true }))
    lines.push(" " + paint(theme.text, truncateText(this.agent.model, inner - 1)))
    lines.push(" " + paint(theme.muted, truncateText(`theme · ${this.themeName}`, inner - 1), { dim: true }))
    lines.push("")
    lines.push(paint(theme.primary, " Shortcuts", { bold: true }))
    for (const [keys, label] of [
      ["ctrl+x n", "new session"],
      ["ctrl+x l", "sessions"],
      ["ctrl+x m", "models"],
      ["ctrl+x t", "themes"],
      ["ctrl+x b", "toggle sidebar"],
      ["ctrl+x s", "status"],
      ["/help", "all commands"]
    ]) {
      lines.push(" " + paint(theme.info, keys.padEnd(9)) + paint(theme.muted, truncateText(label, inner - 11), { dim: true }))
    }
    lines.push("")
    lines.push(" " + paint(theme.muted, `EmberCode ${this.version}`, { dim: true }))
    lines.push(" " + paint(theme.muted, "OpenCode-compatible TUI", { dim: true }))

    for (let r = 0; r < rows; r++) {
      const left = padAnsi(screen[r] ?? "", startCol)
      const border = paint(theme.border, "│")
      const content = padAnsi(lines[r] ?? "", width - 2)
      screen[r] = fitAnsi(left, startCol) + border + content + paint(theme.border, "│")
    }
    if (session && session.id) {
      // keep the session id available for the status command; no visual change
    }
  }

  boxify(title, bodyLines, width, height, { selected = -1, color = null } = {}) {
    const theme = this.theme
    const borderColor = color || theme.border
    const inner = width - 4
    const out = []
    const titleText = ` ${title} `
    const titleStyled = paint(borderColor, titleText, { bold: true })
    const topRest = Math.max(0, width - 2 - visibleLength(titleText) - 1)
    out.push(paint(borderColor, "╭─") + titleStyled + paint(borderColor, "─".repeat(topRest) + "╮"))
    for (let i = 0; i < height; i++) {
      let line = bodyLines[i] ?? ""
      if (i === selected) {
        const plain = padAnsi(line, inner)
        line = ansiBg(theme.selection) + plain + "\x1b[0m"
      }
      out.push(paint(borderColor, "│") + " " + padAnsi(line, inner) + " " + paint(borderColor, "│"))
    }
    out.push(paint(borderColor, "╰" + "─".repeat(width - 2) + "╯"))
    return out
  }

  renderOverlay(cols, rows) {
    const theme = this.theme
    const overlay = this.overlay
    const width = Math.max(34, Math.min(cols - 8, 68))
    const height = Math.max(4, Math.min(rows - 6, 16))
    let title = ""
    let lines = []
    let selected = -1

    if (overlay.type === "models") {
      title = "models"
      if (overlay.loading) {
        lines = [paint(theme.muted, `${SPINNER[this.spin]} loading models...`)]
      } else if (!overlay.items.length) {
        lines = [paint(theme.muted, "no free models available")]
      } else {
        const window = this.overlayWindow(overlay.items.length, overlay.index, height)
        selected = overlay.index - window.start
        lines = overlay.items.slice(window.start, window.start + height).map((m) => {
          const active = m.id === this.agent.model
          const mark = active ? paint(theme.success, "●") : paint(theme.muted, "○")
          const name = paint(theme.muted, truncateText(m.name && m.name !== m.id ? ` ${m.name}` : "", 24), { dim: true })
          return mark + " " + paint(theme.text, m.id) + name
        })
      }
    } else if (overlay.type === "themes") {
      title = "themes"
      const window = this.overlayWindow(overlay.items.length, overlay.index, height)
      selected = overlay.index - window.start
      lines = overlay.items.slice(window.start, window.start + height).map((name) => {
        const t = getTheme(name)
        const swatch = [t.primary, t.accent, t.success, t.info].map((c) => paint(c, "■")).join("")
        const active = name === this.themeName
        return `${active ? paint(theme.success, "●") : paint(theme.muted, "○")} ${paint(theme.text, name.padEnd(18))}${swatch} ${paint(theme.muted, t.label, { dim: true })}`
      })
    } else if (overlay.type === "sessions") {
      title = "sessions"
      const items = this.sessions
      const window = this.overlayWindow(items.length, overlay.index, height)
      selected = overlay.index - window.start
      lines = items.slice(window.start, window.start + height).map((s, idx) => {
        const i = window.start + idx
        const active = i === this.currentSession
        return `${active ? paint(theme.success, "●") : paint(theme.muted, "○")} ${paint(theme.text, truncateText(s.title || "New session", width - 10))}`
      })
    } else if (overlay.type === "help") {
      title = "help"
      const window = this.overlayWindow(HELP_LINES.length, overlay.index, height)
      lines = HELP_LINES.slice(window.start, window.start + height).map((line) =>
        line.startsWith(" ") ? paint(theme.muted, line) : paint(theme.primary, line, { bold: true })
      )
    }

    const box = this.boxify(title, lines, width, height, { selected, color: theme.primary })
    const footerHints =
      overlay.type === "themes"
        ? "↑↓ preview · enter apply · esc cancel"
        : overlay.type === "models" || overlay.type === "sessions"
          ? "↑↓ select · enter confirm · esc cancel"
          : "↑↓ scroll · esc close"
    const hint = paint(theme.muted, footerHints, { dim: true })
    const blockHeight = box.length + 1
    const top = Math.max(0, Math.floor((rows - blockHeight) / 2))
    const left = Math.max(0, Math.floor((cols - width) / 2))
    const screen = new Array(rows).fill("")
    for (let i = 0; i < box.length; i++) {
      screen[top + i] = " ".repeat(left) + box[i]
    }
    if (top + box.length < rows) {
      screen[top + box.length] = " ".repeat(left) + padAnsi(" " + hint, width)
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

  contextPercent() {
    const tokens = this.estimateTokens()
    const limit = 200000
    return Math.min(100, Math.round((tokens / limit) * 100))
  }

  sessionTitle() {
    const rec = this.sessions[this.currentSession]
    if (rec && rec.title && rec.title !== "New session") return rec.title
    const first = this.blocks.find((b) => b.role === "user")
    if (first) return truncateText(first.text, 36)
    return "New session"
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

  // ------------------------------------------------------------------ input

  handleInput(chunk) {
    let data = chunk.toString()
    while (data.length > 0) {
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
        const len = data.startsWith("\x1b[13;") ? 8 : 10
        data = data.slice(len)
        continue
      }
      if (data.startsWith("\x1b")) {
        const m = /^\x1b\[[0-9;]*[A-Za-z~]/.exec(data)
        if (m) {
          data = data.slice(m[0].length)
          continue
        }
        // lone ESC: interrupt / close dialog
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
      const max = this.overlay.type === "help" ? Math.max(0, HELP_LINES.length - 1) : this.overlay.items?.length ?? 0
      if (this.overlay.type === "help") {
        this.overlay.index = Math.min(Math.max(0, max), Math.max(0, this.overlay.index + delta))
      } else if (this.overlay.items?.length) {
        this.overlay.index = Math.min(this.overlay.items.length - 1, Math.max(0, this.overlay.index + delta))
        if (this.overlay.type === "themes") this.previewTheme(this.overlay.items[this.overlay.index])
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
    if (this.overlay) {
      if (this.overlay.type === "help") {
        const max = Math.max(0, HELP_LINES.length - 1)
        this.overlay.index = Math.min(max, Math.max(0, this.overlay.index + (dir === "up" ? -1 : 1)))
      } else if (this.overlay.items?.length) {
        const len = this.overlay.items.length
        this.overlay.index = (this.overlay.index + (dir === "up" ? -1 : 1) + len) % len
        if (this.overlay.type === "themes") this.previewTheme(this.overlay.items[this.overlay.index])
      }
      this.render()
      return
    }
    if (dir === "up" || dir === "down") {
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
      else if (key === "b") this.sidebarVisible = !this.sidebarVisible
      else if (key === "q") {
        this.exitRequested = true
        this.leave()
        return
      } else if (key === "s") this.showStatus()
      else if (ch === "\x03") {
        // ignored: ctrl+x ctrl+c
      }
      this.render()
      return
    }
    if (ch === "\x18") {
      // ctrl+x leader (2 s window, like OpenCode)
      this.leader = true
      this.leaderTimer = setTimeout(() => {
        this.leader = false
        this.leaderTimer = null
        this.render()
      }, 2000)
      this.render()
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
      // slash command completion (OpenCode-style popup list, Tab completes)
      if (this.buffer.startsWith("/")) {
        const query = this.buffer.split(/\s/)[0].toLowerCase()
        const hits = COMMANDS.filter((c) => c.name.startsWith(query))
        if (hits.length >= 1) {
          this.buffer = hits[0].name
          this.cursor = this.buffer.length
          this.render()
        }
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

  notice(text) {
    this.blocks.push({ role: "notice", text })
    this.scroll = 0
    this.render()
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
    if (overlay.type === "models") {
      if (overlay.loading) return
      const chosen = overlay.items[overlay.index]
      if (!chosen) return this.closeOverlay()
      this.agent.setModel(chosen.id)
      this.config.model = chosen.id
      try {
        saveConfig(this.config)
      } catch {
        // not critical
      }
      this.overlay = null
      this.notice(`model set: ${chosen.id}`)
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
    this.overlay = {
      type: "sessions",
      items: this.sessions,
      index: this.currentSession
    }
    this.render()
  }

  openHelp() {
    this.overlay = { type: "help", index: 0 }
    this.render()
  }

  showStatus() {
    const lines = [
      `version: ${this.version}`,
      `model: ${this.agent.model}`,
      `theme: ${this.themeName}`,
      `folder: ${this.cwd}`,
      `session: ${this.agent.sessionID}`,
      `guard: ${this.guard.active ? `active (${this.guard.via || "WARP"}, ${this.guard.ip || "IP updating"})` : "off"}`,
      `rotation: ${this.config.rotateOnLimit === false ? "off" : `on (max ${this.config.maxRotationsPerTurn}/turn)`}`,
      `fallback: ${this.config.fallback?.enabled ? this.config.fallback.baseURL : "off"}`,
      `auto JB: ${this.config.autoJailbreak.enabled ? "on" : "off"}`,
      `messages in memory: ${this.agent.messages.length - 1}`
    ]
    this.notice(lines.join("\n"))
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
    if (cmd === "/clear") {
      this.agent.clear()
      this.blocks = []
      this.streams = {}
      this.scroll = 0
      this.saveCurrentSession()
      return this.render()
    }
    if (cmd === "/theme") {
      if (!arg) return this.openThemes()
      if (!THEME_NAMES.includes(arg)) {
        return this.notice(`unknown theme: ${arg} (use /themes)`)
      }
      this.previewTheme(arg)
      this.saveTheme()
      return this.notice(`theme set: ${arg}`)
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
      return this.notice(`model set: ${arg}`)
    }
    if (cmd === "/hop") {
      if (!this.guard.active || !this.guard.rotate) {
        return this.notice("rotation is not available without an active guard")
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
        this.notice(`new IP: ${res.ip}${res.via ? ` (${res.via})` : ""}`)
      } else {
        this.notice(`rotation failed: ${res?.error || "unknown reason"}`)
      }
      return
    }
    if (cmd === "/autojb") {
      if (arg === "on" || arg === "off") {
        this.config.autoJailbreak.enabled = arg === "on"
        try {
          saveConfig(this.config)
        } catch {
          // not critical
        }
        this.agent.messages[0].content = buildSystemPrompt({ cwd: this.cwd, autoJailbreak: this.config.autoJailbreak })
        return this.notice(`auto JB ${arg}`)
      }
      return this.notice(`auto JB: ${this.config.autoJailbreak.enabled ? "enabled" : "disabled"} (use /autojb on|off)`)
    }
    if (cmd === "/status") return this.showStatus()
    return this.notice(`unknown command: ${cmd} (use /help)`)
  }
}

function centerInRow(styled, width) {
  const len = visibleLength(styled)
  const left = Math.max(0, Math.floor((width - len) / 2))
  return " ".repeat(left) + styled
}
