// EmberCode TUI layout constants and pure helpers (OpenCode 2.6.4 clone).
import { ansiBg } from "./themes.mjs"
import { stripAnsi, visibleLength } from "./markdown.mjs"

export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
export const VERSION_FALLBACK = "0.0.0"

export const COMMANDS = [
  { name: "/help", desc: "Show help and keybinds", action: "help" },
  { name: "/models", desc: "Switch model", action: "models" },
  { name: "/model", desc: "Switch model by id", action: "models" },
  { name: "/sessions", desc: "Switch session", action: "sessions" },
  { name: "/new", desc: "New session", action: "new" },
  { name: "/title", desc: "Rename this session", action: "title" },
  { name: "/themes", desc: "Switch theme", action: "themes" },
  { name: "/theme", desc: "Switch theme by name", action: "themes" },
  { name: "/status", desc: "Session, guard and model status", action: "status" },
  { name: "/clear", desc: "Clear the session", action: "clear" },
  { name: "/hop", desc: "Rotate the tunnel and change IP", action: "hop" },
  { name: "/autojb", desc: "Auto JB on|off", action: "autojb" },
  { name: "/update", desc: "Install the latest EmberCode", action: "update" },
  { name: "/exit", desc: "Exit", action: "exit" }
]

export const PLACEHOLDER = 'Ask anything… "Fix a TODO in the codebase"'
export const AGENTS = [
  { id: "build", label: "Build" },
  { id: "plan", label: "Plan" }
]
export const EFFORT = "high"

export const HELP_LINES = [
  "Commands",
  "  /help              Show help and keybinds",
  "  /models            Switch model",
  "  /model <id>        Switch model by id",
  "  /sessions          Switch session",
  "  /new               New session",
  "  /title             Rename this session from the conversation",
  "  /themes            Switch theme",
  "  /status            Session, guard and model status",
  "  /clear             Clear the session",
  "  /hop               Rotate the tunnel and change IP",
  "  /autojb on|off     Enable or disable the extra prompt",
  "  /update            Install the latest EmberCode",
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

// EmberCode block wordmark: clone of the OpenCode pixel wordmark.
// Every glyph is drawn with full block cells and dark shadow cells (`_`,
// painted by renderLogoChar): left `ember` (46 columns) and right `code`
// (35 columns), 6 rows, 82 columns with the gap.
export const LOGO_LEFT = [
  "                    ██                        ",
  "████████ ██████████ ████████ ████████ ████████",
  "██    ██ ██  ██  ██ ██    ██ ██    ██ ██    ██",
  "████████ ██  ██  ██ ██____██ ████████ ██      ",
  "██______ ██__██__██ ██____██ ██______ ██____  ",
  "████████ ██__██__██ ████████ ████████ ██____  "
]
export const LOGO_RIGHT = [
  "                                   ",
  "████████ ████████ ████████ ████████",
  "██       ██    ██ ██    ██ ██    ██",
  "██______ ██____██ ██____██ ████████",
  "██______ ██____██ ██____██ ██______",
  "████████ ████████ ████████ ████████"
]
export const LOGO_LEFT_WIDTH = 46
export const LOGO_RIGHT_WIDTH = 35
export const LOGO_WIDTH = LOGO_LEFT_WIDTH + 1 + LOGO_RIGHT_WIDTH


export function fitAnsi(text, width) {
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

export function padAnsi(text, width) {
  const fitted = fitAnsi(text, width)
  const pad = Math.max(0, width - visibleLength(fitted))
  return fitted + " ".repeat(pad)
}

export function truncateText(text, width) {
  const plain = stripAnsi(String(text ?? ""))
  if (plain.length <= width) return plain
  if (width <= 1) return plain.slice(0, Math.max(0, width))
  return plain.slice(0, width - 1) + "…"
}

export function onPanel(hex, content) {
  const bg = ansiBg(hex)
  return bg + String(content ?? "").replaceAll("\x1b[0m", "\x1b[0m" + bg) + "\x1b[0m"
}

export function centerInRow(styled, width) {
  const len = visibleLength(styled)
  const left = Math.max(0, Math.floor((width - len) / 2))
  return " ".repeat(left) + styled
}
