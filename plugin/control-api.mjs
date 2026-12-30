// EmberCode — local /_olliecode/* HTTP control API.
// Exposes the same routes the original sidecar served to its desktop UI:
// provider stacks (FreePi/FreeCode/Freebuff/Qoder), abliterated (Auto JB),
// quick-reset, session backup, reset-limits, chats, egress and Qoder status.

import http from "node:http"
import {
  activeAccount,
  isConnected,
  loadStack,
  logout,
  removeAccount,
  rotateAccount,
  summarize,
  switchAccount,
} from "./account-store.mjs"
import {
  authCancel,
  authPoll,
  authStart,
  authSubmitToken,
  fetchFreebuffQuota,
  fetchFreecodeUsage,
  fetchFreepiUsage,
} from "./auth.mjs"
import { FREECODE_MODELS, FREEPI_MODELS } from "./bridges.mjs"
import { handleAbliteratedRoute } from "./abliterated.mjs"
import { handleChatsRoute } from "./chats.mjs"
import { handleEgressRoute } from "./egress.mjs"
import { qoderLoginCancel, qoderLoginStart, qoderLoginStatus, qoderLogout, qoderStatus, qoderUsage } from "./qoder.mjs"
import { handleResetRoute } from "./reset.mjs"

const CORS_METHODS = "GET, POST, OPTIONS"
const CORS_HEADERS = "authorization, content-type"
const INVALID_JSON = Symbol("invalid-json")

let controlServer = null
let boundPort = 0

export function controlApiPort() {
  return parseInt(process.env.EMBERCODE_CONTROL_PORT || process.env.OLLIECODE_CONTROL_PORT || "4696", 10) || 4696
}

function baseCors() {
  return {
    "access-control-allow-methods": CORS_METHODS,
    "access-control-allow-headers": CORS_HEADERS,
    "access-control-max-age": "86400",
  }
}

function corsFor(req) {
  const origin = req.headers?.origin
  return origin ? { ...baseCors(), "access-control-allow-origin": origin, vary: "origin" } : baseCors()
}

function sendJson(req, res, status, payload) {
  const body = JSON.stringify(payload === undefined ? {} : payload)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...corsFor(req),
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > 16 * 1024 * 1024) {
        reject(new Error("request body too large"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })
}

function stackAccounts(kind) {
  const summary = summarize(kind)
  const stack = loadStack(kind)
  const accountById = new Map(stack.accounts.map((account) => [account.id, account]))
  return {
    ...summary,
    accounts: summary.accounts.map((entry) => {
      const raw = accountById.get(entry.id)
      return {
        ...entry,
        exhausted: entry.limited,
        exhaustedUntil: entry.limitedUntil,
        lastError: raw?.lastError ?? null,
      }
    }),
  }
}

function modelsFor(provider) {
  if (provider === "freepi") {
    return FREEPI_MODELS.map((model) => ({
      id: model.id,
      name: model.name,
      access: model.access || "free",
      free: model.access === "free",
      usageX: null,
    }))
  }
  if (provider === "freecode") {
    return FREECODE_MODELS.map((model) => ({ id: model.id, name: model.name, promo: Boolean(model.promo) }))
  }
  return []
}

async function providerGet(provider, searchParams) {
  const refresh = Boolean(searchParams?.get?.("refresh") === "1" || searchParams?.toString?.().includes("refresh=1"))
  if (provider === "qoder") {
    const status = await qoderStatus(refresh)
    const usage = status.connected ? await qoderUsage(refresh).catch(() => null) : null
    return { ok: true, connected: Boolean(status.connected), account: status.account ?? null, usage: status.connected ? usage : null }
  }
  const summary = stackAccounts(provider)
  const active = activeAccount(provider)
  const email = active?.email ?? active?.handle ?? active?.label ?? null
  if (!active) {
    if (provider === "freebuff") {
      return { ok: true, connected: false, email: null, activeAccountId: summary.activeAccountId, stackCount: summary.stackCount, accounts: summary.accounts, providerWritten: summary.stackCount > 0, quota: null }
    }
    return {
      ok: true,
      connected: false,
      email: null,
      activeAccountId: summary.activeAccountId,
      stackCount: summary.stackCount,
      accounts: summary.accounts,
      usage: null,
      models: modelsFor(provider),
    }
  }
  if (provider === "freebuff") {
    let quota = null
    try {
      quota = await fetchFreebuffQuota(active, refresh)
    } catch {}
    return {
      ok: true,
      connected: true,
      email,
      activeAccountId: summary.activeAccountId,
      stackCount: summary.stackCount,
      accounts: summary.accounts,
      providerWritten: summary.stackCount > 0,
      quota,
    }
  }
  let usage = null
  try {
    usage = provider === "freepi" ? await fetchFreepiUsage(active, refresh) : await fetchFreecodeUsage(active, refresh)
  } catch {
    usage = null
  }
  return {
    ok: true,
    connected: true,
    email,
    activeAccountId: summary.activeAccountId,
    stackCount: summary.stackCount,
    accounts: summary.accounts,
    usage,
    models: modelsFor(provider),
  }
}

function providerRotateError(provider) {
  if (provider === "freebuff") return "No other ready Freebuff account in the stack"
  if (provider === "freecode") return "Add at least 2 FreeCode accounts to rotate"
  return "Add at least 2 FreePi accounts to rotate"
}

async function providerPost(provider, action, body, searchParams) {
  const payload = body && typeof body === "object" && body !== INVALID_JSON && !Array.isArray(body) ? body : {}
  if (action === "start") {
    try {
      const result = await authStart(provider)
      if (result.status === "expired") return { status: 200, body: { ok: true, status: "expired" } }
      return {
        status: 200,
        body: {
          ok: true,
          status: result.status,
          loginUrl: result.loginUrl,
          ...(result.verificationUri ? { verificationUri: result.verificationUri } : {}),
          ...(result.userCode ? { userCode: result.userCode } : {}),
          ...(result.mode ? { mode: result.mode } : {}),
          intervalSeconds: result.intervalSeconds,
          expiresAt: result.expiresAt,
        },
      }
    } catch (error) {
      return { status: 502, body: { ok: false, error: `${provider} login start failed: ${error instanceof Error ? error.message : String(error)}` } }
    }
  }
  if (action === "status") {
    if (provider === "freebuff" && !isConnected("freebuff")) {
      const result = await authPoll(provider).catch(() => null)
      if (!result || result.status === "idle") {
        return { status: 400, body: { ok: false, error: "start a login first" } }
      }
    }
    let result
    try {
      result = await authPoll(provider)
    } catch (error) {
      return { status: 502, body: { ok: false, error: `${provider} status failed: ${error instanceof Error ? error.message : String(error)}` } }
    }
    if (result.status === "waiting") {
      const login = (await import("./auth.mjs")).getLoginState(provider)
      return { status: 200, body: { ok: true, status: "waiting", slowDown: Boolean(result.slowDown), ...(login?.userCode ? { userCode: login.userCode } : {}) } }
    }
    if (result.status === "expired") return { status: 200, body: { ok: true, status: "expired" } }
    if (result.status === "denied") return { status: 200, body: { ...result, ok: false, status: "denied" } }
    const summary = stackAccounts(provider)
    const connected = Boolean(summary.connected)
    return {
      status: 200,
      body: {
        ...result,
        ok: true,
        status: connected ? "connected" : "idle",
        connected,
        email: summary.email,
        activeAccountId: summary.activeAccountId,
        stackCount: summary.stackCount,
        accounts: summary.accounts,
      },
    }
  }
  if (action === "token") {
    if (provider !== "freepi") return null
    const token = typeof payload.token === "string" ? payload.token : ""
    let result
    try {
      result = await authSubmitToken("freepi", token)
    } catch (error) {
      return { status: 400, body: { ok: false, error: error instanceof Error ? error.message : String(error) } }
    }
    const summary = stackAccounts("freepi")
    let usage = null
    try {
      usage = await fetchFreepiUsage(result.account, true)
    } catch {}
    return {
      status: 200,
      body: {
        ok: true,
        connected: true,
        email: result.account?.email ?? result.account?.handle ?? result.account?.label ?? summary.email,
        ...summary,
        ...(usage ? { usage } : {}),
      },
    }
  }
  if (action === "switch") {
    const id = String(payload.id ?? payload.accountId ?? "").trim()
    if (!id) {
      if (provider === "freebuff") return { status: 400, body: { ok: false, error: "Account id required" } }
      return { status: 404, body: { ok: false, error: "Account not found" } }
    }
    const account = switchAccount(provider, id)
    if (!account) return { status: 404, body: { ok: false, error: provider === "freebuff" ? "Account not found in stack" : "Account not found" } }
    const summary = stackAccounts(provider)
    let usage = null
    if (provider !== "freebuff") {
      try {
        usage = provider === "freepi" ? await fetchFreepiUsage(account, true) : await fetchFreecodeUsage(account, true)
      } catch {}
    }
    return {
      status: 200,
      body: {
        ok: true,
        connected: true,
        email: account.email ?? account.handle ?? account.label ?? null,
        ...summary,
        ...(usage ? { usage } : {}),
      },
    }
  }
  if (action === "rotate") {
    const result = rotateAccount(provider, { reason: "Manual switch" })
    if (!result.rotated) {
      return { status: 400, body: { ok: false, error: providerRotateError(provider), ...stackAccounts(provider) } }
    }
    const fromEmail = result.from?.email ?? result.from?.label ?? null
    const toEmail = result.to?.email ?? result.to?.label ?? null
    return {
      status: 200,
      body: {
        ok: true,
        rotated: true,
        fromEmail,
        toEmail,
        email: toEmail,
        ...stackAccounts(provider),
      },
    }
  }
  if (action === "remove") {
    const id = String(payload.id ?? payload.accountId ?? "").trim()
    if (!id) {
      if (provider === "freebuff") return { status: 400, body: { ok: false, error: "Account id required" } }
      return { status: 400, body: { ok: false, error: "accountId is required" } }
    }
    removeAccount(provider, id)
    const summary = stackAccounts(provider)
    return { status: 200, body: { ok: true, connected: Boolean(summary.connected), email: summary.email, ...summary } }
  }
  if (action === "logout") {
    authCancel(provider)
    logout(provider)
    const summary = stackAccounts(provider)
    return { status: 200, body: { ok: true, connected: false, email: null, ...summary } }
  }
  if (action === "usage" && provider === "qoder") {
    const refresh = Boolean(searchParams?.toString?.().includes("refresh=1"))
    const usage = await qoderUsage(refresh).catch(() => null)
    return { status: 200, body: { ok: true, usage } }
  }
  return null
}

async function dispatch(req, res) {
  const rawUrl = req.url || "/"
  const url = new URL(rawUrl, "http://localhost")
  const pathname = url.pathname
  const method = String(req.method || "GET").toUpperCase()

  if (!pathname.startsWith("/_olliecode/")) {
    return sendJson(req, res, 404, { ok: false, error: "not found" })
  }
  if (method === "OPTIONS") {
    res.writeHead(204, corsFor(req))
    res.end()
    return
  }

  let raw
  try {
    raw = await readBody(req)
  } catch (error) {
    return sendJson(req, res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
  let body = {}
  if (raw.length > 0) {
    try {
      body = JSON.parse(raw.toString("utf8"))
    } catch {
      body = INVALID_JSON
    }
  }

  // Qoder routes
  if (method === "GET" && pathname === "/_olliecode/qoder") {
    return sendJson(req, res, 200, await providerGet("qoder", url.searchParams))
  }
  if (method === "GET" && pathname === "/_olliecode/qoder/usage") {
    const refresh = url.searchParams.get("refresh") === "1"
    const usage = await qoderUsage(refresh).catch(() => null)
    return sendJson(req, res, 200, { ok: true, usage })
  }
  if (pathname.startsWith("/_olliecode/qoder/")) {
    const action = pathname.slice("/_olliecode/qoder/".length)
    if (method === "POST" && action === "start") {
      return sendJson(req, res, 200, await qoderLoginStart())
    }
    if ((method === "POST" || method === "GET") && action === "status") {
      return sendJson(req, res, 200, await qoderLoginStatus())
    }
    if (method === "POST" && action === "cancel") {
      return sendJson(req, res, 200, { ok: true, cancelled: qoderLoginCancel() })
    }
    if (method === "POST" && action === "logout") {
      return sendJson(req, res, 200, await qoderLogout())
    }
    if (method === "POST" && action === "usage") {
      const refresh = url.searchParams.get("refresh") === "1"
      const usage = await qoderUsage(refresh).catch(() => null)
      return sendJson(req, res, 200, { ok: true, usage })
    }
    return sendJson(req, res, 404, { ok: false, error: "not found" })
  }

  // Provider routes (GET root, POST actions)
  const providerMatch = /^\/_olliecode\/(freepi|freecode|freebuff)(?:\/([a-z-]+))?$/.exec(pathname)
  if (providerMatch) {
    const provider = providerMatch[1]
    const action = providerMatch[2] || ""
    if (!action && method === "GET") {
      return sendJson(req, res, 200, await providerGet(provider, url.searchParams))
    }
    if (method === "POST") {
      const result = await providerPost(provider, action || "status", body, url.searchParams)
      if (result) return sendJson(req, res, result.status, result.body)
    }
    return sendJson(req, res, 404, { ok: false, error: "not found" })
  }

  // Qoder POST usage alias is not part of the reference API; GET only above.

  // Auto JB / abliterated
  if (pathname === "/_olliecode/abliterated" || pathname === "/_olliecode/abliterated/content") {
    const result = handleAbliteratedRoute(method, pathname, url.searchParams, body === INVALID_JSON ? INVALID_JSON : body)
    if (result) return sendJson(req, res, result.status, result.body)
  }

  // Quick reset / export sessions / reset limits
  const resetResult = await handleResetRoute(method, pathname, url.searchParams, body === INVALID_JSON ? {} : body, req.headers, rawUrl)
  if (resetResult) return sendJson(req, res, resetResult.status, resetResult.body)

  // Egress
  if (pathname === "/_olliecode/egress" || pathname.startsWith("/_olliecode/egress/")) {
    const egressBody = body === INVALID_JSON ? INVALID_JSON : body
    if (egressBody === INVALID_JSON && method === "POST" && ["/_olliecode/egress/config", "/_olliecode/egress/test-node", "/_olliecode/egress/import-proxies"].includes(pathname)) {
      return sendJson(req, res, 400, { ok: false, error: "invalid JSON body" })
    }
    const result = await handleEgressRoute(method, pathname, url.searchParams, egressBody === INVALID_JSON ? {} : egressBody)
    if (result) return sendJson(req, res, result.status, result.body)
  }

  // Chats
  if (pathname === "/_olliecode/chats/sources" || pathname.startsWith("/_olliecode/chats/")) {
    const chatsBody = body === INVALID_JSON ? {} : body
    const result = await handleChatsRoute(method, pathname, url.searchParams, chatsBody)
    if (result) return sendJson(req, res, result.status, result.body)
  }

  // Extra compatibility: export-sessions under chats namespace is not in the reference.
  if (method === "GET" && pathname === "/_olliecode/health") {
    return sendJson(req, res, 200, { ok: true, service: "embercode-control", port: boundPort })
  }
  return sendJson(req, res, 404, { ok: false, error: "not found" })
}

export async function startControlApi({ port, host = "127.0.0.1" } = {}) {
  if (controlServer) return { port: boundPort, url: `http://${host}:${boundPort}` }
  const listenPort = port !== undefined ? port : controlApiPort()
  const server = http.createServer((req, res) => {
    dispatch(req, res).catch((error) => {
      if (!res.headersSent) sendJson(req, res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      else {
        try {
          res.end()
        } catch {}
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(listenPort, host, () => resolve())
  })
  controlServer = server
  boundPort = server.address()?.port || listenPort
  return { port: boundPort, url: `http://${host}:${boundPort}` }
}

export async function stopControlApi() {
  if (!controlServer) return
  const server = controlServer
  controlServer = null
  boundPort = 0
  await new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (!done) {
        done = true
        resolve()
      }
    }
    try {
      server.close(finish)
      server.closeAllConnections?.()
    } catch {
      finish()
    }
    setTimeout(finish, 500).unref?.()
  })
}
