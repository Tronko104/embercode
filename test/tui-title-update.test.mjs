import test from "node:test"
import assert from "node:assert/strict"
import { Tui, COMMANDS } from "../lib/tui.mjs"
import { DEFAULT_CONFIG } from "../lib/config.mjs"
import { stripAnsi } from "../lib/markdown.mjs"
import { buildTitleMessages, cleanTitle, TITLE_INSTRUCTION } from "../lib/title.mjs"

function withTui(deps, fn, { cols = 120, rows = 32, version = "0.4.3" } = {}) {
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
  const cleanup = () => {
    process.stdout.write = oldWrite
    process.stdout.columns = oldCols
    process.stdout.rows = oldRows
  }
  try {
    const config = { ...structuredClone(DEFAULT_CONFIG), theme: "opencode" }
    const tui = new Tui({ config, guard: { active: false }, cwd: process.cwd(), version, deps })
    const lastFrame = () => stripAnsi(writes[writes.length - 1] || "")
    const result = fn(tui, lastFrame)
    if (result && typeof result.then === "function") return result.finally(cleanup)
    cleanup()
    return result
  } catch (err) {
    cleanup()
    throw err
  }
}

test("cleanTitle turns a model answer into a short plain title", () => {
  assert.equal(cleanTitle('  "Modifica config di Ghostty".\n'), "Modifica config di Ghostty")
  assert.equal(cleanTitle("Title: Fix TODO in codebase"), "Fix TODO in codebase")
  assert.equal(cleanTitle("**Debug tunnel rotation**"), "Debug tunnel rotation")
  assert.equal(cleanTitle("```\nConfigurazione Ghostty\n```"), "Configurazione Ghostty")
  assert.equal(cleanTitle("   "), "")
  const long = cleanTitle("a".repeat(80))
  assert.equal(long.length, 60)
  assert.ok(long.endsWith("…"))
})

test("buildTitleMessages appends the title instruction to the conversation", () => {
  const messages = [
    { role: "system", content: "sys" },
    { role: "user", content: "ciao" },
    { role: "assistant", content: "Ciao!" }
  ]
  const out = buildTitleMessages(messages)
  assert.equal(out.length, messages.length + 1)
  assert.equal(out[out.length - 1].content, TITLE_INSTRUCTION)
  assert.equal(messages.length, 3)
})

test("/title is listed in commands, /help and ctrl+p", () => {
  const names = COMMANDS.map((c) => c.name)
  assert.ok(names.includes("/title"))
  assert.ok(names.includes("/update"))
  withTui({}, (tui, lastFrame) => {
    tui.openHelp()
    let frame = lastFrame()
    assert.match(frame, /\/title/)
    assert.match(frame, /\/update/)
    tui.closeOverlay()

    tui.handleInput("\x10")
    frame = lastFrame()
    assert.match(frame, /Rename session/)
    assert.match(frame, /\/title/)
    assert.match(frame, /Update EmberCode/)
    assert.match(frame, /\/update/)
  })
})

test("/title rename: the title shows in the tab bar and in the session list", async () => {
  let called = 0
  await withTui(
    {
      generateTitle: async () => {
        called++
        return '"Modifica config di Ghostty".'
      }
    },
    async (tui, lastFrame) => {
      tui.blocks.push({ role: "user", text: "come cambio il font di ghostty?" })
      tui.blocks.push({ role: "assistant", text: "Apri la config e cambia font-family." })
      tui.agent.messages.push({ role: "user", content: "come cambio il font di ghostty?" })
      tui.agent.messages.push({ role: "assistant", content: "Apri la config e cambia font-family." })
      tui.startNewSession()
      tui.switchSession(0)
      tui.render()

      const beforeMessages = tui.agent.messages.length
      await tui.handleCommand("/title")
      assert.equal(called, 1)
      assert.equal(tui.sessions[0].title, "Modifica config di Ghostty")
      // the title request does not add messages to the real conversation
      assert.equal(tui.agent.messages.length, beforeMessages)
      const frame = lastFrame()
      assert.match(frame, /Modifica config di Ghostty/)
      assert.match(frame, /title set: Modifica config di Ghostty/)

      tui.openSessions()
      const list = lastFrame()
      assert.match(list, /Sessions/)
      assert.match(list, /Modifica config di Ghostty/)
      tui.closeOverlay()

      // a second rename updates the same session
      tui.deps.generateTitle = async () => "Ghostty font"
      tui.generateTitleFn = async () => "Ghostty font"
      await tui.renameSession()
      assert.equal(tui.sessions[0].title, "Ghostty font")
    }
  )
})

test("/title on an empty session warns and does not call the model", async () => {
  let called = 0
  await withTui(
    {
      generateTitle: async () => {
        called++
        return "should not happen"
      }
    },
    async (tui, lastFrame) => {
      tui.render()
      await tui.handleCommand("/title")
      assert.equal(called, 0)
      assert.equal(tui.sessions[0].title, "New session")
      const frame = lastFrame()
      assert.match(frame, /session is empty: send a message first/)
    }
  )
})

test("/title reports a model failure as an error and keeps the old title", async () => {
  await withTui(
    {
      generateTitle: async () => {
        throw new Error("gateway down")
      }
    },
    async (tui, lastFrame) => {
      tui.blocks.push({ role: "user", text: "ciao" })
      await tui.handleCommand("/title")
      assert.equal(tui.sessions[0].title, "New session")
      assert.match(lastFrame(), /title update failed: gateway down/)
    }
  )
})

test("the startup version check shows the update notice on the home screen only when a newer version exists", async () => {
  await withTui(
    {
      checkUpdate: async ({ currentVersion }) => ({ available: true, latest: "0.4.4", error: null, currentVersion })
    },
    async (tui, lastFrame) => {
      await tui.checkUpdate()
      tui.render()
      const frame = lastFrame()
      assert.match(frame, /Nuova versione di EmberCode v0\.4\.4 disponibile, \/update per installare/)
      assert.match(frame, /Ask anything…/)
    }
  )

  await withTui(
    {
      checkUpdate: async () => ({ available: false, latest: "0.4.3", error: null })
    },
    async (tui, lastFrame) => {
      await tui.checkUpdate()
      tui.render()
      assert.doesNotMatch(lastFrame(), /Nuova versione di EmberCode|\/update per installare/)
      assert.equal(tui.updateAvailable, null)
    }
  )

  await withTui(
    {
      checkUpdate: async () => {
        throw new Error("offline")
      }
    },
    async (tui, lastFrame) => {
      await tui.checkUpdate()
      tui.render()
      assert.doesNotMatch(lastFrame(), /Nuova versione di EmberCode|\/update per installare/)
      assert.equal(tui.updateAvailable, null)
    }
  )
})

test("/update installs EmberCode, clears the notice and says to restart", async () => {
  let got = null
  await withTui(
    {
      checkUpdate: async () => ({ available: true, latest: "0.4.4", error: null }),
      performUpdate: async (opts) => {
        got = opts
        return { ok: true, version: "0.4.4", previous: "0.4.3", helperUpdated: false, helperWarning: null }
      }
    },
    async (tui, lastFrame) => {
      await tui.checkUpdate()
      assert.equal(tui.updateAvailable, "0.4.4")
      await tui.handleCommand("/update")
      assert.equal(got.currentVersion, "0.4.3")
      assert.equal(tui.updateAvailable, null)
      const frame = lastFrame()
      assert.match(frame, /EmberCode v0\.4\.4 installed · restart embercode/)
      assert.doesNotMatch(frame, /\/update per installare/)
    }
  )
})

test("/update reports a download failure clearly and does not touch anything", async () => {
  await withTui(
    {
      performUpdate: async () => {
        throw new Error("download failed (no network?): getaddrinfo ENOTFOUND")
      }
    },
    async (tui, lastFrame) => {
      tui.blocks.push({ role: "user", text: "ciao" })
      await tui.handleCommand("/update")
      const frame = lastFrame()
      assert.match(frame, /update failed: download failed \(no network\?\)/)
      assert.doesNotMatch(frame, /installed · restart/)
      assert.equal(tui.busy, false)
    }
  )
})

test("/update shows the helper warning when the root helper could not be updated", async () => {
  await withTui(
    {
      performUpdate: async () => ({
        ok: true,
        version: "0.4.4",
        previous: "0.4.3",
        helperUpdated: false,
        helperWarning: "EmberCode files updated, but the root helper was not updated: run sudo ..."
      })
    },
    async (tui, lastFrame) => {
      tui.blocks.push({ role: "user", text: "ciao" })
      await tui.handleCommand("/update")
      const frame = lastFrame()
      assert.match(frame, /EmberCode v0\.4\.4 installed · restart embercode/)
      assert.match(frame, /root helper was not updated/)
    }
  )
})
