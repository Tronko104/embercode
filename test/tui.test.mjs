import test from "node:test"
import assert from "node:assert/strict"
import { THEMES, THEME_NAMES, DEFAULT_THEME, getTheme, paint } from "../lib/themes.mjs"
import { Tui, COMMANDS } from "../lib/tui.mjs"
import { DEFAULT_CONFIG } from "../lib/config.mjs"
import { stripAnsi } from "../lib/markdown.mjs"

test("the theme list includes the official OpenCode themes", () => {
  assert.equal(DEFAULT_THEME, "opencode")
  for (const name of ["opencode", "opencode-classic", "catppuccin", "dracula", "gruvbox", "nord", "tokyonight"]) {
    assert.ok(THEME_NAMES.includes(name), name)
    assert.match(getTheme(name).primary, /^#[0-9a-f]{6}$/)
  }
  assert.equal(getTheme("missing").background, THEMES.opencode.background)
  assert.match(paint("#fab283", "x"), /\x1b\[38;2;250;178;131mx\x1b\[0m/)
})

test("the TUI exposes the OpenCode slash commands", () => {
  const names = COMMANDS.map((c) => c.name)
  for (const name of ["/help", "/models", "/sessions", "/themes", "/new", "/status", "/exit"]) {
    assert.ok(names.includes(name), name)
  }
})

test("the TUI renders the home screen, the session view, themes and dialogs", () => {
  const writes = []
  const oldWrite = process.stdout.write
  const oldCols = process.stdout.columns
  const oldRows = process.stdout.rows
  process.stdout.columns = 120
  process.stdout.rows = 30
  process.stdout.write = (chunk) => {
    writes.push(String(chunk))
    return true
  }
  try {
    const config = { ...structuredClone(DEFAULT_CONFIG), theme: "opencode" }
    const tui = new Tui({ config, guard: { active: false }, cwd: process.cwd(), version: "0.4.1" })
    tui.render()
    let frame = stripAnsi(writes.pop())
    assert.match(frame, /EmberCode/)
    assert.match(frame, />/)
    assert.match(frame, /guard off/)

    // home logo wordmark (left dim half + right bright half)
    assert.match(frame, /█▀▀▀/)

    tui.blocks.push({ role: "user", text: "ciao" })
    tui.blocks.push({ role: "assistant", text: "Ciao! Come posso aiutarti?" })
    tui.render()
    frame = stripAnsi(writes.pop())
    assert.match(frame, /▌ ciao/)
    assert.match(frame, /Ciao! Come posso aiutarti\?/)
    assert.match(frame, /Session/)
    assert.match(frame, /Workspace/)
    assert.match(frame, /Shortcuts/)
    assert.match(frame, /build ·/)

    tui.openThemes()
    tui.render()
    frame = stripAnsi(writes.pop())
    assert.match(frame, /themes/)
    assert.match(frame, /tokyonight/)
    const before = tui.themeName
    tui.handleArrow("down")
    assert.notEqual(tui.themeName, before)
    tui.handleInput("\x1b")
    assert.equal(tui.themeName, before)

    tui.openHelp()
    tui.render()
    frame = stripAnsi(writes.pop())
    assert.match(frame, /help/)
    assert.match(frame, /ctrl\+j/)
    tui.closeOverlay()

    tui.openSessions()
    tui.render()
    frame = stripAnsi(writes.pop())
    assert.match(frame, /sessions/)
    tui.closeOverlay()

    // permission prompt
    tui.permission = { description: "rm -rf /tmp/x", resolve: () => {} }
    tui.render()
    frame = stripAnsi(writes.pop())
    assert.match(frame, /permission/)
    assert.match(frame, /rm -rf \/tmp\/x/)
    tui.permission = null
  } finally {
    process.stdout.write = oldWrite
    process.stdout.columns = oldCols
    process.stdout.rows = oldRows
  }
})
