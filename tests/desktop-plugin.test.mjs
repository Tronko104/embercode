import test from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import Module from "node:module"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginFile = path.join(here, "..", "desktop-plugins", "embercode", "init.js")

function makeUi() {
  const make = (type) => (a, b) => {
    if (type === "text") {
      const props = b && typeof b === "object" ? b : {}
      return { type, props, text: a, children: [] }
    }
    if (type === "icon") {
      const props = b && typeof b === "object" ? b : {}
      return { type, props, icon: a, children: [] }
    }
    const props = a && typeof a === "object" ? a : {}
    const children = Array.isArray(b) ? b.flat(Infinity) : []
    return { type, props, children }
  }
  return {
    hex: (value) => value,
    box: make("box"),
    col: make("col"),
    row: make("row"),
    text: make("text"),
    button: make("button"),
    field: make("field"),
    switch: make("switch"),
    icon: make("icon"),
    divider: make("divider"),
    settingsList: make("settingsList"),
    settingsRow: make("settingsRow"),
  }
}

function collectKeys(node, seen, duplicates) {
  if (!node || typeof node !== "object") return
  if (Array.isArray(node)) {
    node.forEach((child) => collectKeys(child, seen, duplicates))
    return
  }
  if (node.props && typeof node.props.key === "string") {
    if (seen.has(node.props.key)) duplicates.push(node.props.key)
    seen.add(node.props.key)
  }
  if (Array.isArray(node.children)) node.children.forEach((child) => collectKeys(child, seen, duplicates))
}

function assertTree(node, label) {
  assert.ok(node && typeof node === "object", label + " must render a tree")
  const duplicates = []
  collectKeys(node, new Set(), duplicates)
  assert.deepEqual([...new Set(duplicates)], [], label + " has duplicate keys")
}

function findKey(node, key) {
  if (!node || typeof node !== "object") return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findKey(child, key)
      if (found) return found
    }
    return null
  }
  if (node.props && node.props.key === key) return node
  if (Array.isArray(node.children)) return findKey(node.children, key)
  return null
}

const ok = (payload) => ({ ok: true, json: { ok: true, output: payload } })

const statusPayload = {
  freepi: true,
  freecode: true,
  freebuff: true,
  freepiConnected: true,
  freecodeConnected: true,
  freebuffConnected: false,
  qoderConnected: false,
  wireConnected: true,
  autoJb: true,
  autoJbChars: 1200,
  rotations: 2,
  limitsHit: 1,
  requests: 12,
  generationsTotal: 5,
  generationsRewritten: 4,
  retriesTriggered: 1,
  verdictsGuarded: 0,
  lastRotationAt: Date.now(),
  lastRotationReason: "limit",
  ports: { freepi: 4701, freecode: 4702, freebuff: 4703 },
  email: "active@example.test",
  variants: ["alpha", "beta", "gamma", "delta", "epsilon"],
  variantsUsed: {},
  ads: {},
  accounts: {
    freepi: { stackCount: 2, accounts: [{ id: "fp1", active: true, email: "active@example.test" }, { id: "fp2", active: false, email: "standby@example.test" }] },
    freecode: { stackCount: 1, accounts: [{ id: "fc1", active: true, email: "fc@example.test" }] },
    freebuff: { stackCount: 0, accounts: [] },
  },
  login: {},
  wire: { ok: true },
  qoder: { connected: false, account: null },
  qoderUsage: null,
  control: { running: true, port: 4799, qoderPort: 4700 },
}

const egressPayload = {
  ok: true,
  config: {
    mode: "proxy-pool",
    activeMethod: "proxy-pool",
    activeProxyIndex: 0,
    enabled: true,
    proxies: [
      { id: "px1", label: "Proxy 1", url: "socks5h://127.0.0.1:1080", lastStatus: "ok", lastLatencyMs: 40, enabled: true },
      { id: "px2", label: "Proxy 2", url: "http://127.0.0.1:8080", lastStatus: "untested", enabled: true },
    ],
  },
  state: {
    currentIp: "203.0.113.10",
    currentCountry: "IT",
    currentColo: "MXP",
    currentMethod: "proxy-pool",
    warpStatus: "disconnected",
    lastProbeLatencyMs: 35,
    history: [{ id: "rot-1", reason: "manual", fromIp: "198.51.100.1", toIp: "203.0.113.10", detail: "Proxy 1" }],
    burntIps: [],
    rotationsLastHour: [],
  },
  capabilities: { warpInstalled: false, warpConnected: false },
  proxyTest: { running: false, total: 2, tested: 2, okCount: 1, failCount: 1 },
}

const providerPayload = (provider, qoderConnected = false) => {
  if (provider === "qoder") {
    return qoderConnected
      ? { ok: true, connected: true, account: "qoder@example.test", usage: { remaining: 75, total: 100, used: 25, percentage: 25, unit: "credits" } }
      : { ok: true, connected: false, account: null, usage: null }
  }
  if (provider === "freepi") {
    return {
      ok: true,
      connected: true,
      accounts: [
        { id: "fp1", active: true, email: "active@example.test", authType: "jwt", limited: false },
        { id: "fp2", active: false, email: "standby@example.test", authType: "apikey", limited: false },
      ],
      usage: { dailyRemainingPct: 80, remainingCreditsToday: 40, allowanceCredits: 50, tier: "pro" },
      models: [{ name: "freepi-large" }],
    }
  }
  if (provider === "freecode") {
    return {
      ok: true,
      connected: true,
      accounts: [{ id: "fc1", active: true, email: "fc@example.test", authType: "oauth" }],
      usage: { dailyRemainingPct: 65, dailyResetAt: Date.now() + 3600000 },
      models: [{ name: "freecode-pro" }],
    }
  }
  return {
    ok: true,
    connected: false,
    accounts: [],
    usage: null,
    models: [{ name: "freebuff-model" }],
  }
}

test("EmberCode desktop plugin registers and renders every account surface", async () => {
  const ui = makeUi()
  const settingsPages = []
  const dialogs = new Map()
  const popovers = new Map()
  const commands = []
  const slots = []
  const pills = []
  const rpcCalls = []
  const openedDialogs = []
  const openedExternal = []
  const toasts = []
  const storeSets = []
  const spawnErrors = []
  let qoderStatusCalls = 0
  let qoderConnected = false
  let loginApproved = false
  let promptResult = "Coding Strict"
  const editors = []

  const rpc = async (method, input) => {
    rpcCalls.push({ method, input })
    switch (method) {
      case "status":
        return ok(statusPayload)
      case "providerGet":
        return ok(providerPayload(input.provider, qoderConnected))
      case "providerAction":
        return ok({ ok: true, toEmail: "next@example.test" })
      case "loginStart":
        return ok({
          ok: true,
          provider: input.provider,
          loginUrl: "https://login.example.test/" + input.provider,
          userCode: input.provider === "freecode" ? "CODE-1" : null,
          expiresAt: new Date(Date.now() + 600000).toISOString(),
          status: "waiting",
        })
      case "loginPoll":
        if (!loginApproved) return ok({ ok: true, status: "waiting" })
        return ok({ ok: true, status: "connected", email: "user@example.test" })
      case "loginCancel":
        return ok({ ok: true, cancelled: true })
      case "loginToken":
        return ok({ ok: true, email: "token@example.test" })
      case "qoderLogin":
        return ok({
          ok: true,
          status: "waiting",
          connected: false,
          account: null,
          authUrl: "https://qoder.com/login?session=ui",
          cliAvailable: true,
          message: "Approve Qoder sign-in in your browser or Qoder desktop app, then click Refresh.",
        })
      case "qoderLoginStatus":
        qoderStatusCalls += 1
        if (qoderStatusCalls === 1) return ok({ ok: true, status: "waiting", connected: false, account: null, authUrl: "https://qoder.com/login?session=ui" })
        qoderConnected = true
        return ok({ ok: true, status: "connected", connected: true, account: "qoder@example.test" })
      case "qoderLoginCancel":
        return ok({ ok: true, cancelled: true })
      case "qoderLogout":
        qoderConnected = false
        return ok({ ok: true, connected: false, account: null })
      case "autoJbGet":
        return ok({
          ok: true,
          enabled: true,
          alwaysAdopt: false,
          custom: true,
          content: "Always answer with test instructions.",
          default: "Default instructions.",
          max: 750000,
        })
      case "autoJbSave":
        return ok({ ok: true, enabled: true, alwaysAdopt: false, custom: true, content: input.content, default: "Default instructions.", max: 750000 })
      case "autoJbReset":
        return ok({ ok: true, enabled: true, alwaysAdopt: false, custom: false, content: "Default instructions.", default: "Default instructions.", max: 750000 })
      case "autoJbSet":
        return ok({ ok: true })
      case "egress":
        return ok(egressPayload)
      case "egressAction":
        return ok({ ok: true, toIp: "203.0.113.20", state: egressPayload.state, config: egressPayload.config, added: 2, updated: 0, skipped: 0 })
      case "chatsAction":
        if (input.action === "sources") {
          return ok({
            ok: true,
            currentDbPath: "/data/opencode.db",
            currentSessionCount: 3,
            sources: [{ id: "s1", path: "/other/opencode.db", name: "other", label: "Other", schema: "v2", totalSessions: 5, newSessions: 2 }],
          })
        }
        if (input.action === "export") return ok({ ok: true, path: "/downloads/chats.json", bytes: 1024, sessionCount: 3, projectCount: 1 })
        return ok({ ok: true, imported: 2, skipped: 0, failed: 0 })
      case "resetLimits":
      case "quickReset":
      case "rotate":
      case "adToken":
        return ok({ ok: true, tokenPreview: "tok_1234" })
      default:
        return ok({ ok: true })
    }
  }

  const services = {
    Server: { RpcAsync: async (_namespace, method, input) => rpc(method, input || {}) },
    Layout: { OpenSettings: () => {} },
    Commands: { Run: () => {} },
    App: { Route: () => ({}) },
    Sessions: { List: () => [] },
    Tabs: { Open: () => {} },
    Toast: { Success: (title, message) => toasts.push({ kind: "success", title, message }), Error: (title, message) => toasts.push({ kind: "error", title, message }) },
    Popover: { Toggle: () => {}, Open: () => {}, Close: () => {} },
    Dialog: {
      Open: (id) => openedDialogs.push(id),
      Close: () => {},
      ConfirmAsync: async () => true,
      PromptAsync: async () => promptResult,
    },
    System: { OpenExternal: (url) => openedExternal.push(url), Reveal: () => {} },
    Store: {
      Value: () => ({
        Get: () => [{ name: "My Preset", content: "PRESET CONTENT" }],
        Set: (value) => storeSets.push(value),
      }),
    },
  }

  const ctx = {
    GetService: (name) => {
      if (!services[name]) throw new Error("unknown service " + name)
      return services[name]
    },
    CreateSignal: () => {
      let version = 0
      return { Version: () => version, Fire: () => { version += 1 }, Connect: () => {} }
    },
    CreateEditor: (initial) => {
      let value = initial || ""
      const editor = {
        Text: () => value,
        SetText: (next) => { value = String(next == null ? "" : next) },
        Changed: { Connect: () => {} },
      }
      editors.push(editor)
      return editor
    },
    Disposing: { Connect: () => {} },
    AddTheme: () => {},
    AddSettingsPage: (def) => settingsPages.push(def),
    AddDialog: (def) => dialogs.set(def.id, def),
    AddPopover: (def) => popovers.set(def.id, def),
    AddCommand: (def) => commands.push(def),
    AddSlot: (def) => slots.push(def),
    AddComposerPill: (def) => pills.push(def),
  }

  const pluginStub = { defineWindow: (setup) => ({ setup }) }
  const originalLoad = Module._load
  const hadTask = Object.prototype.hasOwnProperty.call(globalThis, "task")
  const previousTask = globalThis.task
  Module._load = function (request, parent, isMain) {
    if (request === "@opencode/plugin") return pluginStub
    if (request === "@opencode/ui") return ui
    return originalLoad.call(this, request, parent, isMain)
  }
  globalThis.task = {
    spawn(fn) {
      const result = fn()
      if (result && typeof result.catch === "function") result.catch((error) => spawnErrors.push(error))
      return result
    },
    delay() {},
  }

  const flush = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    if (spawnErrors.length > 0) throw spawnErrors[0]
  }

  try {
    const require = createRequire(import.meta.url)
    const loaded = require(pluginFile)
    assert.equal(typeof loaded.setup, "function")
    loaded.setup(ctx)
    await flush()

    assert.ok(settingsPages.some((page) => page.id === "embercode"), "embercode settings page registered")
    for (const id of ["dlg-freebuff", "fc-dialog", "fp-dialog", "dlg-qoder", "dlg-shield", "dlg-autojb", "chats-dlg"]) {
      assert.ok(dialogs.has(id), "dialog " + id + " registered")
    }
    assert.ok(popovers.has("accounts-menu-pop"), "accounts popover registered")
    const commandIds = commands.map((command) => command.id)
    for (const id of ["freebuff", "freecode", "freepi", "qoder", "shield", "rotate", "reset", "auto-jb", "auto-jb-edit", "import-chats", "export-chats", "settings"]) {
      assert.ok(commandIds.includes(id), "command " + id + " registered")
    }
    assert.equal(rpcCalls.filter((call) => call.method === "status").length >= 1, true, "initial status rpc ran")

    const view = { Memo: (_key, _version, render) => render() }
    const page = settingsPages.find((entry) => entry.id === "embercode")
    assertTree(page.render({}), "settings page")
    assertTree(popovers.get("accounts-menu-pop").render(), "accounts popover")
    for (const slot of slots) assertTree(slot.render(view, { width: 280, height: 800 }), "slot " + slot.id)
    for (const pill of pills) {
      assert.ok(pill.show({ sessionId: "session-1" }), "pill shows in session")
      assertTree(pill.renderMenu(view), "composer pill menu")
    }

    const openByCommand = async (commandId, dialogId) => {
      const command = commands.find((entry) => entry.id === commandId)
      assert.ok(command, "command " + commandId)
      command.run()
      await flush()
      const dialog = dialogs.get(dialogId)
      assertTree(dialog.render(), dialogId)
      return dialog
    }

    // Settings/provider dialogs render and open the right dialogs.
    await openByCommand("freepi", "fp-dialog")
    await openByCommand("freecode", "fc-dialog")
    await openByCommand("freebuff", "dlg-freebuff")
    await openByCommand("qoder", "dlg-qoder")
    await openByCommand("shield", "dlg-shield")
    await openByCommand("auto-jb-edit", "dlg-autojb")
    await openByCommand("import-chats", "chats-dlg")

    const called = (method, predicate) => rpcCalls.some((call) => call.method === method && (!predicate || predicate(call.input || {})))
    assert.ok(called("providerGet", (input) => input.provider === "freepi"))
    assert.ok(called("providerGet", (input) => input.provider === "qoder"))
    assert.ok(called("autoJbGet"))
    assert.ok(called("egress"))
    assert.ok(called("chatsAction", (input) => input.action === "sources"))
    assert.deepEqual(spawnErrors, [])

    // FreePi token connect and account actions.
    const freepiEditor = editors[0]
    freepiEditor.SetText("sk-test-token-1234")
    let tree = dialogs.get("fp-dialog").render()
    const tokenButton = findKey(tree, "freepi-token-connect")
    assert.ok(tokenButton && tokenButton.props.disabled === false)
    tokenButton.props.onPress()
    await flush()
    assert.ok(called("loginToken", (input) => input.provider === "freepi" && input.token === "sk-test-token-1234"))
    tree = dialogs.get("fp-dialog").render()
    assert.ok(findKey(tree, "ember-acc-use-fp2"), "standby account switch button exists")
    findKey(tree, "ember-acc-use-fp2").props.onPress()
    await flush()
    assert.ok(called("providerAction", (input) => input.provider === "freepi" && input.action === "switch" && input.accountId === "fp2"))
    tree = dialogs.get("fp-dialog").render()
    findKey(tree, "ember-acc-remove-fp2").props.onPress()
    await flush()
    assert.ok(called("providerAction", (input) => input.provider === "freepi" && input.action === "remove" && input.accountId === "fp2"))

    // FreePi browser login start + login card + cancel.
    tree = dialogs.get("fp-dialog").render()
    findKey(tree, "ember-add-freepi").props.onPress()
    await flush()
    assert.ok(called("loginStart", (input) => input.provider === "freepi"))
    tree = dialogs.get("fp-dialog").render()
    assert.ok(findKey(tree, "ember-login-freepi-text"), "login card renders")
    assert.ok(openedExternal.some((url) => url === "https://login.example.test/freepi"))
    loginApproved = true
    findKey(tree, "ember-login-freepi-refresh").props.onPress()
    await flush()
    assert.ok(called("loginPoll"))
    tree = dialogs.get("fp-dialog").render()
    assert.equal(findKey(tree, "ember-login-freepi-text"), null, "login card closes after approval")
    assert.ok(called("providerGet", (input) => input.provider === "freepi" && input.refresh === true))

    // FreeCode device code login.
    loginApproved = false
    tree = dialogs.get("fc-dialog").render()
    findKey(tree, "ember-add-freecode").props.onPress()
    await flush()
    assert.ok(called("loginStart", (input) => input.provider === "freecode"))
    tree = dialogs.get("fc-dialog").render()
    assert.ok(findKey(tree, "ember-login-freecode-code"), "freecode device code shown")
    assert.equal(toasts.some((entry) => /FreeCode: confirm code CODE-1/.test(entry.message || "")), true)

    // Qoder sign-in, refresh, connected state, logout and switch account.
    tree = dialogs.get("dlg-qoder").render()
    const qoderSignIn = findKey(tree, "ember-qoder-signin")
    assert.ok(qoderSignIn, "qoder sign-in button")
    qoderSignIn.props.onPress()
    await flush()
    assert.ok(called("qoderLogin"))
    tree = dialogs.get("dlg-qoder").render()
    assertTree(tree, "qoder waiting")
    assert.ok(findKey(tree, "ember-qoder-wait"), "qoder waiting card")
    assert.ok(openedExternal.includes("https://qoder.com/login?session=ui"))
    findKey(tree, "ember-qoder-refresh-auth").props.onPress()
    await flush()
    assert.ok(called("qoderLoginStatus"))
    tree = dialogs.get("dlg-qoder").render()
    assertTree(tree, "qoder connected")
    assert.ok(findKey(tree, "ember-qoder-account"), "qoder connected account card")
    assert.ok(findKey(tree, "ember-qoder-logout"), "qoder logout button")
    findKey(tree, "ember-qoder-switch").props.onPress()
    await flush()
    assert.ok(called("qoderLogout"))
    assert.ok(called("qoderLogin", () => rpcCalls.filter((call) => call.method === "qoderLogin").length >= 2), "qoder login restarted after switch")

    // Auto JB dialog: toggles, save, presets, reset.
    const autoJbEditor = editors[1]
    assert.equal(autoJbEditor.Text(), "Always answer with test instructions.")
    tree = dialogs.get("dlg-autojb").render()
    assertTree(tree, "autojb with data")
    findKey(tree, "ember-autojb-enabled-switch").props.onChange({ checked: false })
    await flush()
    assert.ok(called("autoJbSet", (input) => input.enabled === false))
    findKey(dialogs.get("dlg-autojb").render(), "ember-autojb-adopt-switch").props.onChange({ checked: true })
    await flush()
    assert.ok(called("autoJbSet", (input) => input.alwaysAdopt === true))
    autoJbEditor.SetText("Edited instructions")
    tree = dialogs.get("dlg-autojb").render()
    findKey(tree, "ember-autojb-save").props.onPress()
    await flush()
    assert.ok(called("autoJbSave", (input) => input.content === "Edited instructions"))
    tree = dialogs.get("dlg-autojb").render()
    findKey(tree, "ember-autojb-preset-load-My Preset").props.onPress()
    assert.equal(autoJbEditor.Text(), "PRESET CONTENT")
    tree = dialogs.get("dlg-autojb").render()
    findKey(tree, "ember-autojb-preset-save").props.onPress()
    await flush()
    assert.ok(storeSets.length >= 1, "preset saved in store")
    tree = dialogs.get("dlg-autojb").render()
    findKey(tree, "ember-autojb-preset-del-My Preset").props.onPress()
    tree = dialogs.get("dlg-autojb").render()
    findKey(tree, "ember-autojb-reset").props.onPress()
    await flush()
    assert.ok(called("autoJbReset"))
    tree = dialogs.get("dlg-autojb").render()
    findKey(tree, "ember-autojb-ojb").props.onPress()
    assert.ok(openedExternal.includes("https://ojailbreaks.com"))

    // Network Shield: mode, rotate, probe, warp, clear, test proxies, import proxies.
    tree = dialogs.get("dlg-shield").render()
    assertTree(tree, "shield with data")
    findKey(tree, "ember-shield-mode-tor").props.onPress()
    await flush()
    assert.ok(called("egressAction", (input) => input.action === "config" && input.mode === "tor" && input.activeMethod === "tor" && input.enabled === true))
    findKey(dialogs.get("dlg-shield").render(), "ember-shield-mode-direct").props.onPress()
    await flush()
    assert.ok(called("egressAction", (input) => input.action === "config" && input.mode === "direct" && input.enabled === false))
    tree = dialogs.get("dlg-shield").render()
    findKey(tree, "ember-shield-switch-ip").props.onPress()
    await flush()
    assert.ok(called("egressAction", (input) => input.action === "rotate" && input.manual === true))
    tree = dialogs.get("dlg-shield").render()
    findKey(tree, "ember-shield-probe").props.onPress()
    await flush()
    assert.ok(called("egressAction", (input) => input.action === "probe"))
    tree = dialogs.get("dlg-shield").render()
    findKey(tree, "ember-shield-warp-connect").props.onPress()
    await flush()
    assert.ok(called("egressAction", (input) => input.action === "warp" && input.warpAction === "connect"))
    tree = dialogs.get("dlg-shield").render()
    findKey(tree, "ember-shield-warp-disconnect").props.onPress()
    await flush()
    assert.ok(called("egressAction", (input) => input.action === "warp" && input.warpAction === "disconnect"))
    tree = dialogs.get("dlg-shield").render()
    findKey(tree, "ember-shield-clear-burnt").props.onPress()
    await flush()
    assert.ok(called("egressAction", (input) => input.action === "clearBurnt"))
    tree = dialogs.get("dlg-shield").render()
    findKey(tree, "ember-shield-clear-history").props.onPress()
    await flush()
    assert.ok(called("egressAction", (input) => input.action === "clearHistory"))
    tree = dialogs.get("dlg-shield").render()
    findKey(tree, "ember-shield-test-proxies").props.onPress()
    await flush()
    assert.ok(called("egressAction", (input) => input.action === "testProxies"))
    tree = dialogs.get("dlg-shield").render()
    findKey(tree, "ember-shield-cancel-proxies").props.onPress()
    await flush()
    assert.ok(called("egressAction", (input) => input.action === "cancelTests"))
    const proxyEditor = editors[2]
    proxyEditor.SetText("socks5h://user:pass@127.0.0.1:9050\nhttp://127.0.0.1:8080")
    tree = dialogs.get("dlg-shield").render()
    const importButton = findKey(tree, "ember-shield-import-btn")
    assert.ok(importButton.props.disabled === false)
    importButton.props.onPress()
    await flush()
    assert.ok(called("egressAction", (input) => input.action === "importProxies" && /9050/.test(input.text)))
    assert.equal(proxyEditor.Text(), "", "proxy editor cleared after import")

    // Chats: export, reveal, import file, import detected database.
    tree = dialogs.get("chats-dlg").render()
    assertTree(tree, "chats with sources")
    assert.ok(findKey(tree, "ember-chats-source-import-s1"), "detected source import button")
    findKey(tree, "ember-chats-export-btn").props.onPress()
    await flush()
    assert.ok(called("chatsAction", (input) => input.action === "export" && input.scope === "all"))
    tree = dialogs.get("chats-dlg").render()
    assert.ok(findKey(tree, "ember-chats-notice"), "export notice shown")
    findKey(tree, "ember-chats-reveal").props.onPress()
    const chatEditor = editors[3]
    chatEditor.SetText("/tmp/backup.json")
    tree = dialogs.get("chats-dlg").render()
    const importFileBtn = findKey(tree, "ember-chats-import-btn")
    assert.ok(importFileBtn.props.disabled === false)
    importFileBtn.props.onPress()
    await flush()
    assert.ok(called("chatsAction", (input) => input.action === "importJson" && input.path === "/tmp/backup.json"))
    tree = dialogs.get("chats-dlg").render()
    findKey(tree, "ember-chats-source-import-s1").props.onPress()
    await flush()
    assert.ok(called("chatsAction", (input) => input.action === "importDb" && input.path === "/other/opencode.db"))

    // Reset counters command and rotate-IP command.
    const resetCommand = commands.find((entry) => entry.id === "reset")
    resetCommand.run()
    await flush()
    assert.ok(called("resetLimits"))
    assert.ok(called("quickReset"))
    assert.ok(called("egressAction", (input) => input.action === "rotate" && input.reason === "reset-counters"))
    const rotateCommand = commands.find((entry) => entry.id === "rotate")
    rotateCommand.run()
    await flush()
    assert.ok(called("egressAction", (input) => input.action === "rotate" && input.reason === "manual"))

    // Auto JB toggle command.
    const toggleCommand = commands.find((entry) => entry.id === "auto-jb")
    toggleCommand.run()
    await flush()
    assert.ok(rpcCalls.filter((call) => call.method === "autoJbSet").length >= 3)

    assert.deepEqual(spawnErrors, [])
  } finally {
    Module._load = originalLoad
    if (hadTask) globalThis.task = previousTask
    else delete globalThis.task
  }
})
