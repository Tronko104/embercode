// EmberCode TUI commands: slash commands, /title, /update, dialogs and actions.
import { Agent, buildSystemPrompt, isAbortError } from "./agent.mjs"
import { listModels } from "./provider.mjs"
import { saveConfig } from "./config.mjs"
import { THEME_NAMES, getTheme } from "./themes.mjs"
import { checkForUpdate, performUpdate } from "./updater.mjs"
import { buildTitleMessages, cleanTitle } from "./title.mjs"
import { truncateText } from "./tui-layout.mjs"

export const commandMethods = {
  async submit(text) {
    if (text.startsWith("/")) return this.handleCommand(text)
    if (this.blocks.length === 0) {
      const rec = this.sessions[this.currentSession]
      if (rec && rec.title === "New session") rec.title = truncateText(text, 36)
    }
    this.blocks.push({ role: "user", text })
    this.scroll = 0
    await this.runAgent(text)
  },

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
  },

  saveTheme() {
    this.config.theme = this.themeName
    try {
      saveConfig(this.config)
    } catch {
      // not critical
    }
  },

  previewTheme(name) {
    if (!THEME_NAMES.includes(name)) return
    this.themeName = name
    this.theme = getTheme(name)
  },

  closeOverlay() {
    if (this.overlay?.type === "themes") {
      const original = this.overlay.original
      this.themeName = original
      this.theme = getTheme(original)
    }
    this.overlay = null
    this.render()
  },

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
  },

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
    if (action === "title") return this.renameSession()
    if (action === "update") return this.runUpdate()
    if (action === "hop") return this.rotateNow()
    if (action === "autojb") return this.toggleAutoJb()
    if (action === "exit") {
      this.exitRequested = true
      this.leave()
      return
    }
    this.render()
  },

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
  },

  openThemes() {
    this.overlay = {
      type: "themes",
      items: THEME_NAMES,
      index: Math.max(0, THEME_NAMES.indexOf(this.themeName)),
      original: this.themeName
    }
    this.render()
  },

  openSessions() {
    this.saveCurrentSession()
    this.overlay = { type: "sessions", index: this.currentSession }
    this.render()
  },

  openHelp() {
    this.overlay = { type: "help", index: 0 }
    this.render()
  },

  clearSession() {
    this.agent.clear()
    this.blocks = []
    this.streams = {}
    this.scroll = 0
    this.saveCurrentSession()
    this.render()
  },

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
  },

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
  },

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
  },

  async checkUpdate() {
    if (this.updateCheckStarted) return
    this.updateCheckStarted = true
    try {
      const res = await this.checkUpdateFn({ currentVersion: this.version })
      if (res?.available && res.latest) {
        this.updateAvailable = res.latest
        this.render()
      }
    } catch {
      // no network or bad answer: stay silent, /update stays available
    }
  },

  async generateTitleWithAgent() {
    const titleAgent = new Agent({
      config: this.config,
      cwd: this.cwd,
      rotateFn: this.guard.active && this.guard.rotate ? (opts) => this.guard.rotate(opts) : null,
      sessionID: this.agent.sessionID,
      projectID: this.agent.projectID,
      callbacks: {}
    })
    titleAgent.messages = buildTitleMessages(this.agent.messages)
    const result = await titleAgent.requestStep({ signal: this.abortController?.signal })
    return result?.text || ""
  },

  async renameSession() {
    if (this.busy) return
    const rec = this.sessions[this.currentSession]
    const hasUser = this.blocks.some((b) => b.role === "user") || this.agent.messages.some((m) => m.role === "user")
    if (!rec || !hasUser) {
      this.blocks.push({ role: "notice", text: "session is empty: send a message first" })
      this.scroll = 0
      return this.render()
    }
    this.busy = true
    this.status = "generating title..."
    this.abortController = new AbortController()
    this.render()
    try {
      const raw = await this.generateTitleFn(this)
      const title = cleanTitle(raw)
      if (!title) throw new Error("the model returned an empty title")
      rec.title = title
      this.saveCurrentSession()
      this.blocks.push({ role: "notice", text: `title set: ${title}` })
    } catch (err) {
      if (isAbortError(err)) this.blocks.push({ role: "notice", text: "title update interrupted" })
      else this.blocks.push({ role: "error", text: `title update failed: ${err?.message || err}` })
    } finally {
      this.busy = false
      this.abortController = null
      this.status = ""
      this.scroll = 0
      this.render()
    }
  },

  async runUpdate() {
    if (this.busy) return
    this.busy = true
    this.status = "updating EmberCode..."
    this.render()
    const wasActive = Boolean(this.active)
    if (wasActive) this.suspend()
    try {
      const result = await this.performUpdateFn({ currentVersion: this.version })
      if (wasActive) this.resume()
      this.updateAvailable = null
      this.blocks.push({ role: "notice", text: `EmberCode v${result.version} installed · restart embercode` })
      if (result.helperWarning) this.blocks.push({ role: "error", text: result.helperWarning })
    } catch (err) {
      if (wasActive) this.resume()
      this.blocks.push({ role: "error", text: `update failed: ${err?.message || err}` })
    } finally {
      this.busy = false
      this.status = ""
      this.scroll = 0
      this.render()
    }
  },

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
    if (cmd === "/title") return this.renameSession()
    if (cmd === "/update") return this.runUpdate()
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
