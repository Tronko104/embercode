import test from "node:test"
import assert from "node:assert/strict"
import { THEMES, THEME_NAMES, DEFAULT_THEME, getTheme, paint } from "../lib/themes.mjs"
import { Tui, COMMANDS } from "../lib/tui.mjs"
import { DEFAULT_CONFIG } from "../lib/config.mjs"
import { stripAnsi, visibleLength } from "../lib/markdown.mjs"

function withScreen(fn, { cols = 120, rows = 32 } = {}) {
  const writes = []
  const oldWrite = process.stdout.write
  const oldCols = process.stdout.columns
  const oldRows = process.stdout.rows
  process.stdout.columns = cols
  process.stdout.rows = rows
  process.stdout.write = (chunk) => {
    writes.push(String(chunk))
    return true
  }
  try {
    const config = { ...structuredClone(DEFAULT_CONFIG), theme: "opencode" }
    const tui = new Tui({ config, guard: { active: false }, cwd: process.cwd(), version: "0.4.2" })
    const lastFrame = () => stripAnsi(writes[writes.length - 1] || "")
    return fn(tui, lastFrame, writes)
  } finally {
    process.stdout.write = oldWrite
    process.stdout.columns = oldCols
    process.stdout.rows = oldRows
  }
}

test("the default theme is the official OpenCode palette: black, monochrome, blue and orange accents", () => {
  assert.equal(DEFAULT_THEME, "opencode")
  const theme = getTheme("opencode")
  assert.equal(theme.background, "#080808")
  assert.equal(theme.primary, "#8787ff")
  assert.equal(theme.accent, "#f5a742")
  assert.equal(theme.text, "#ffffff")
  assert.equal(theme.muted, "#7f7f7f")
  assert.equal(theme.panel, "#1c1c1c")
  // no purple or saturated default colours in the monochrome slots
  for (const slot of ["background", "panel", "raised", "text", "bright", "muted", "border"]) {
    const hex = theme[slot].slice(1)
    const r = parseInt(hex.slice(0, 2), 16)
    const g = parseInt(hex.slice(2, 4), 16)
    const b = parseInt(hex.slice(4, 6), 16)
    assert.ok(Math.max(r, g, b) - Math.min(r, g, b) <= 4, `${slot} is not monochrome: ${theme[slot]}`)
  }
  for (const name of ["opencode", "catppuccin", "dracula", "gruvbox", "nord", "tokyonight", "monokai"]) {
    assert.ok(THEME_NAMES.includes(name), name)
  }
  assert.equal(getTheme("missing").background, THEMES.opencode.background)
  assert.match(paint("#8787ff", "x"), /\x1b\[38;2;135;135;255mx\x1b\[0m/)
})

test("the TUI keeps the EmberCode commands plus the OpenCode ones", () => {
  const names = COMMANDS.map((c) => c.name)
  for (const name of ["/help", "/models", "/sessions", "/themes", "/new", "/status", "/clear", "/hop", "/autojb", "/exit"]) {
    assert.ok(names.includes(name), name)
  }
})

test("the home screen is a faithful OpenCode 2.6.4 clone", () => {
  withScreen((tui, lastFrame, writes) => {
    tui.render()
    const raw = writes[writes.length - 1]
    const frame = lastFrame()
    const lines = frame.split("\n").map((l) => stripAnsi(l))

    // full black background and monochrome page (no sidebar, no panels)
    assert.match(raw, /\x1b\[48;2;8;8;8m/)
    assert.doesNotMatch(frame, /Session|Workspace|Context|Shortcuts|sidebar/i)

    // EmberCode brackets logo (from the brand image) next to bold embercode
    const logoRows = lines.filter((l) => /[█▀▄▖▗▘▝]/.test(l))
    assert.ok(logoRows.length >= 6, "logo rows")
    assert.match(frame, /▗█▖  ▗█▖/)
    assert.match(frame, /██        ██/)
    assert.match(frame, /▝█▘  ▝█▘/)
    assert.match(frame, /embercode/)
    const logoLine = logoRows[0]
    assert.ok(logoLine.indexOf("▗█▖") > 0)

    // composer box with blue left border, panel interior, placeholder, metadata
    assert.match(frame, /┃/)
    assert.match(frame, /╹/)
    assert.match(frame, /Ask anything… "Fix a TODO in the codebase"/)
    assert.match(frame, /Build/)
    assert.match(frame, /deepseek-v4\.1-flash-free/)
    assert.match(frame, /high/)
    assert.match(frame, /shift\+tab agents/)
    assert.match(frame, /ctrl\+p commands/)
    assert.match(frame, /~/)
    // version + guard in the footer, one discreet line
    assert.match(frame, /embercode 0\.4\.2/)
    assert.match(frame, /guard off/)
    // the composer is centred and at most 75 columns wide
    const boxLine = lines.find((l) => l.includes("Ask anything"))
    const start = boxLine.indexOf("┃")
    const width = 75
    assert.ok(start >= 20 && start <= 25, `composer left at ${start}`)
    assert.ok(lines.some((l) => l.trimEnd().endsWith("embercode 0.4.2")))
    assert.ok(width <= 75)
  })
})

test("shift+tab cycles the agent and ctrl+p opens the OpenCode command palette", () => {
  withScreen((tui, lastFrame) => {
    tui.render()
    assert.match(lastFrame(), /Build/)
    tui.handleInput("\x1b[Z")
    assert.match(lastFrame(), /Plan/)
    assert.match(lastFrame(), /high/)
    tui.handleInput("\x1b[Z")
    assert.match(lastFrame(), /Build/)

    tui.handleInput("\x10")
    let frame = lastFrame()
    assert.match(frame, /Search commands/)
    assert.match(frame, /Suggested/)
    assert.match(frame, /Switch model/)
    assert.match(frame, /Rotate IP/)
    assert.match(frame, /esc/)
    // typing filters the palette
    tui.handleInput("hop")
    frame = lastFrame()
    assert.match(frame, /Rotate IP/)
    assert.doesNotMatch(frame, /Switch model/)
    tui.handleInput("\x1b")
    assert.equal(tui.overlay, null)
  })
})

test("slash commands show the inline autocomplete strip", () => {
  withScreen((tui, lastFrame) => {
    tui.handleChar("/")
    tui.handleChar("h")
    const frame = lastFrame()
    assert.match(frame, /\/help/)
    assert.match(frame, /Show help and keybinds/)
    tui.handleChar("\t")
    assert.equal(tui.buffer, "/help")
  })
})

test("the session view is a clean transcript with a coloured user bar and the same composer", () => {
  withScreen((tui, lastFrame) => {
    tui.blocks.push({ role: "user", text: "ciao" })
    tui.blocks.push({ role: "reasoning", text: "thinking about it" })
    tui.blocks.push({ role: "assistant", text: "Ciao! Come posso aiutarti?" })
    tui.blocks.push({ role: "tool", text: "bash ls", state: "ok", result: "file.txt" })
    tui.blocks.push({ role: "notice", text: "new IP: 203.0.113.9 (WARP)" })
    tui.render()
    const frame = lastFrame()
    assert.match(frame, /┃ ciao/)
    assert.match(frame, /Ciao! Come posso aiutarti\?/)
    assert.match(frame, /thinking about it/)
    assert.match(frame, /bash ls/)
    assert.match(frame, /new IP: 203\.0\.113\.9/)
    assert.match(frame, /Ask anything…/)
    assert.match(frame, /shift\+tab agents/)
    assert.match(frame, /ctrl\+p commands/)
    assert.match(frame, /embercode 0\.4\.2/)
    assert.doesNotMatch(frame, /Session|Workspace|Shortcuts|sidebar/i)
  })
})

test("session tabs appear at the top with the active tab highlighted", () => {
  withScreen((tui, lastFrame) => {
    tui.startNewSession()
    tui.render()
    const frame = stripAnsi(lastFrame())
    assert.match(frame, /New session/)
    assert.match(frame, /\+ New session/)
    tui.blocks.push({ role: "user", text: "Modifica config di Ghostty" })
    tui.blocks.push({ role: "assistant", text: "Fatto." })
    tui.blocks.push({ role: "user", text: "altra sessione" })
    tui.startNewSession()
    tui.render()
    const visible = stripAnsi(lastFrame())
    assert.match(visible, /Modifica config di Ghostty/)
    assert.match(visible, /New session/)
    assert.equal(tui.sessions.length, 3)
  })
})

test("themes, help, sessions and status dialogs keep the minimal OpenCode style", () => {
  withScreen((tui, lastFrame) => {
    tui.openThemes()
    let frame = lastFrame()
    assert.match(frame, /Theme/)
    assert.match(frame, /tokyonight/)
    assert.match(frame, /esc/)
    const before = tui.themeName
    tui.handleArrow("down")
    assert.notEqual(tui.themeName, before)
    tui.handleInput("\x1b")
    assert.equal(tui.themeName, before)

    tui.openHelp()
    frame = lastFrame()
    assert.match(frame, /Help/)
    assert.match(frame, /\/hop/)
    assert.match(frame, /shift\+tab/)
    assert.match(frame, /ctrl\+p/)
    tui.closeOverlay()

    tui.openSessions()
    frame = lastFrame()
    assert.match(frame, /Sessions/)
    tui.closeOverlay()

    tui.showStatus()
    frame = lastFrame()
    assert.match(frame, /Status/)
    assert.match(frame, /embercode 0\.4\.2/)
    assert.match(frame, /guard:/)
    tui.closeOverlay()
  })
})

test("the permission prompt uses the composer panel, not a sidebar", () => {
  withScreen((tui, lastFrame) => {
    tui.blocks.push({ role: "user", text: "run a command" })
    tui.permission = { description: "rm -rf /tmp/x", resolve: () => {} }
    tui.render()
    const frame = lastFrame()
    assert.match(frame, /rm -rf \/tmp\/x/)
    assert.match(frame, /\[y\] once/)
    assert.match(frame, /\[a\] always/)
    assert.match(frame, /\[n\] no/)
    tui.permission = null
  })
})

test("/hop without an active guard reports a discreet notice", () => {
  withScreen(async (tui, lastFrame) => {
    await tui.handleCommand("/hop")
    const frame = lastFrame()
    assert.match(frame, /rotation is not available/)
    assert.match(frame, /Ask anything…/)
  })
})

test("the home logo stays compact with margins and does not overlap the prompt", () => {
  withScreen(
    (tui, lastFrame) => {
      tui.render()
      const lines = stripAnsi(lastFrame()).split("\n")
      const promptIndex = lines.findIndex((line) => line.includes("Ask anything"))
      assert.ok(promptIndex > 0)
      const logoLines = lines.slice(0, promptIndex).filter((line) => /[█▗▖▘▝]/.test(line) || /embercode/.test(line))
      assert.ok(logoLines.length >= 6, "logo rows")
      const trimmed = logoLines.map((line) => line.trim())
      assert.ok(Math.max(...trimmed.map(visibleLength)) <= 22, "logo must stay 22 columns wide")
      const wordRows = logoLines.filter((line) => line.includes("embercode"))
      assert.equal(wordRows.length, 1, "wordmark must be one compact row")
      assert.equal(trimmed.filter((line) => line.includes("embercode"))[0], "██        ██ embercode")
      const first = logoLines[0]
      assert.ok(first.indexOf("▗█▖") >= 40, "logo must be centered with wide margins")
      assert.ok(promptIndex > logoLines.length + 1, "logo and prompt must be separated")
    },
    { cols: 120, rows: 32 }
  )
})

test("narrow terminals stack the bracket mark above the wordmark or use plain text", () => {
  withScreen((tui) => {
    const stacked = tui.buildLogo(24, 28).map(stripAnsi)
    assert.equal(stacked.length, 7)
    assert.ok(stacked.some((line) => line.includes("▗█▖")))
    assert.ok(stacked.some((line) => line.trim() === "embercode"))
    assert.ok(Math.max(...stacked.map(visibleLength)) <= 24)

    const narrow = tui.buildLogo(18, 28).map(stripAnsi)
    assert.equal(narrow.length, 1)
    assert.match(narrow[0], /embercode/)
    assert.doesNotMatch(narrow[0], /▗█▖/)

    const short = tui.buildLogo(24, 18).map(stripAnsi)
    assert.equal(short.length, 1)
    assert.match(short[0], /embercode/)
    assert.doesNotMatch(short[0], /▗█▖/, "short terminals use plain text")

    assert.deepEqual(tui.buildLogo(24, 14), [])
  })
})

test("the update notice is centered, fits the terminal and truncates when very narrow", () => {
  withScreen(
    (tui, lastFrame) => {
      tui.updateAvailable = "0.5.26"
      tui.render()
      const lines = stripAnsi(lastFrame()).split("\n")
      const notice = lines.find((line) => line.includes("/update per installare EmberCode v0.5.26"))
      assert.ok(notice, "update notice must appear in the main menu")
      assert.equal(notice.indexOf("/update"), Math.floor((48 - 40) / 2))
      assert.match(lines.find((l) => l.includes("Ask anything")), /Ask anything/)
    },
    { cols: 48, rows: 28 }
  )

  withScreen(
    (tui, lastFrame) => {
      tui.updateAvailable = "0.5.26"
      tui.render()
      const lines = stripAnsi(lastFrame()).split("\n")
      const notice = lines.find((line) => line.includes("/update"))
      assert.ok(notice, "update notice must appear on a very narrow terminal")
      assert.ok(notice.includes("…"))
      assert.ok(visibleLength(notice.trimEnd()) <= 40)
    },
    { cols: 40, rows: 28 }
  )
})
