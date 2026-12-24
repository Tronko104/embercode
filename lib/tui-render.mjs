// EmberCode TUI rendering methods (OpenCode 2.6.4 clone): home screen, composer,
// logo, transcript, permission panel, command palette and dialog overlays.
import { markdownToLines, visibleLength, wrapText } from "./markdown.mjs"
import { ansiBg, getTheme, mix, paint } from "./themes.mjs"
import {
  SPINNER,
  COMMANDS,
  PLACEHOLDER,
  AGENTS,
  EFFORT,
  HELP_LINES,
  LOGO_LEFT,
  LOGO_RIGHT,
  LOGO_LEFT_WIDTH,
  LOGO_RIGHT_WIDTH,
  fitAnsi,
  padAnsi,
  truncateText,
  onPanel,
  centerInRow
} from "./tui-layout.mjs"

export const renderMethods = {
  renderLogoChar(ch, fgHex, shadowHex, bold) {
    if (ch === "_") return paint(fgHex, " ", { bg: shadowHex, bold })
    if (ch === "^") return paint(fgHex, "▀", { bg: shadowHex, bold })
    if (ch === "~") return paint(shadowHex, "▀", { bold })
    if (ch === ",") return paint(shadowHex, "▄", { bold })
    return paint(fgHex, ch, { bold })
  },

  buildLogo(cols, rows) {
    const theme = this.theme
    if (rows < 16) return []
    const total = LOGO_LEFT_WIDTH + 1 + LOGO_RIGHT_WIDTH
    if (cols < 22 || (cols < total + 4 && rows < 22)) {
      return [centerInRow(paint(theme.text, "embercode", { bold: true }), cols)]
    }
    const leftCols = LOGO_LEFT.map((l) => l.length)
    if (cols < total + 4) {
      const left = LOGO_LEFT.map((line) => this.renderLogoLine(line, theme.muted, theme.background, false))
      const right = LOGO_RIGHT.map((line) => this.renderLogoLine(line, theme.text, theme.background, true))
      return [...left, ...right].map((line) => centerInRow(line, cols))
    }
    const left = Math.round((cols - total) / 2)
    const gap = 1
    const out = []
    for (let i = 0; i < LOGO_LEFT.length; i++) {
      const l = this.renderLogoLine(LOGO_LEFT[i], theme.muted, theme.background, false)
      const r = this.renderLogoLine(LOGO_RIGHT[i] || "", theme.text, theme.background, true)
      out.push(" ".repeat(Math.max(0, left)) + padAnsi(l, leftCols[i]) + " ".repeat(gap) + padAnsi(r, LOGO_RIGHT_WIDTH))
    }
    return out
  },

  renderLogoLine(chars, fgHex, bgHex, bold) {
    const shadowHex = mix(bgHex, fgHex, 0.25)
    let out = ""
    for (const ch of Array.from(chars)) out += this.renderLogoChar(ch, fgHex, shadowHex, bold)
    return out
  },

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
  },

  boxLine(left, width, borderHex, panelHex, content) {
    const fitted = fitAnsi("  " + content, width - 1)
    const padded = fitted + " ".repeat(Math.max(0, width - 1 - visibleLength(fitted)))
    return " ".repeat(left) + paint(borderHex, "┃") + onPanel(panelHex, padded)
  },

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
  },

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
  },

  buildBottomLine(cols, pad) {
    const theme = this.theme
    const via = this.guard.via || "WARP"
    const guardText = this.guard.active ? `● ${via} ${this.guard.ip || "new IP"}` : "○ guard off"
    const right = paint(theme.muted, `embercode ${this.version}`)
    const room = Math.max(6, cols - pad * 2 - visibleLength(right) - 2)
    const left = paint(theme.muted, truncateText(guardText, room))
    const gap = Math.max(1, cols - pad - visibleLength(left) - visibleLength(right) - pad)
    return " ".repeat(pad) + left + " ".repeat(gap) + right + " ".repeat(pad)
  },

  slashMatches() {
    if (!this.buffer.startsWith("/")) return []
    if (/\s/.test(this.buffer)) return []
    const query = this.buffer.toLowerCase()
    return COMMANDS.filter((c) => c.name.startsWith(query))
  },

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
  },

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
  },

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
    if (this.updateAvailable && y < rows - 2) {
      const notice = `Nuova versione di EmberCode v${this.updateAvailable} disponibile, /update per installare`
      const maxWidth = Math.max(10, cols - 1)
      const words = notice.split(" ")
      const noticeLines = []
      let current = ""
      for (const word of words) {
        if (!current) current = word
        else if (current.length + 1 + word.length <= maxWidth) current += " " + word
        else {
          noticeLines.push(current)
          current = word
        }
      }
      if (current) noticeLines.push(current)
      for (const rawLine of noticeLines) {
        if (y >= rows - 2) break
        const shown = truncateText(rawLine, maxWidth)
        const noticeLeft = Math.max(0, Math.floor((cols - visibleLength(shown)) / 2))
        screen[y++] = " ".repeat(noticeLeft) + paint(this.theme.accent, shown)
      }
    }
    const suggestion = this.buildSuggestion(composer.left, composer.width)
    if (suggestion && boxTop > 0) screen[boxTop - 1] = suggestion
    if (rows >= 14) screen[rows - 2] = this.buildBottomLine(cols, 2)
    return screen
  },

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
  },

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
  },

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
  },

  paletteEntries() {
    const entries = [
      { type: "category", label: "Suggested" },
      { type: "item", label: "Switch model", hint: "ctrl+x m", action: "models" },
      { type: "item", label: "New session", hint: "ctrl+x n", action: "new" },
      { type: "item", label: "Rename session", hint: "/title", action: "title" },
      { type: "item", label: "Sessions", hint: "ctrl+x l", action: "sessions" },
      { type: "item", label: "Themes", hint: "ctrl+x t", action: "themes" },
      { type: "category", label: "Guard" },
      { type: "item", label: "Rotate IP", hint: "/hop", action: "hop" },
      { type: "item", label: "Auto JB on/off", hint: "/autojb", action: "autojb" },
      { type: "item", label: "Status", hint: "/status", action: "status" },
      { type: "category", label: "System" },
      { type: "item", label: "Help", hint: "/help", action: "help" },
      { type: "item", label: "Clear session", hint: "/clear", action: "clear" },
      { type: "item", label: "Update EmberCode", hint: "/update", action: "update" },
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
  },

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
  },

  overlayWindow(total, index, height) {
    const maxStart = Math.max(0, total - height)
    const start = Math.min(maxStart, Math.max(0, index - Math.floor(height / 2)))
    return { start }
  }
}
