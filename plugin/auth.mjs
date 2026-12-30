// EmberCode — interactive provider sign-in flows and authenticated API clients.
// FreePi: connect/start + poll (falls back to GitHub device flow) or API key.
// FreeCode: RFC 8628 device flow with DPoP-bound tokens and refresh.
// Freebuff: CLI fingerprint login + status polling.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { addAccount, configDir, summarize, updateAccount } from "./account-store.mjs"
import { createDpopProof, generateDpopKey, isDpopJwk } from "./dpop.mjs"

const HOME = os.homedir()
const sessions = new Map()
const sequence = { freepi: 0, freecode: 0, freebuff: 0 }
let freecodeClockOffset = 0

function cleanBase(value, fallback) {
  return String(value || fallback).replace(/\/+$/, "")
}

async function httpJson(url, options = {}, timeoutMs = 15000) {
  const { timeoutMs: optTimeout, ...rest } = options
  const ms = optTimeout === undefined ? timeoutMs : optTimeout
  const res = await fetch(url, {
    ...rest,
    ...(rest.signal || ms <= 0 ? {} : { signal: AbortSignal.timeout(ms) }),
  })
  const text = await res.text().catch(() => "")
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { res, text, json }
}

function accepted(provider, extra = {}) {
  return { ok: true, status: "connected", ...summarize(provider), ...extra }
}

function sessionInfo(session) {
  if (!session) return null
  return {
    provider: session.provider,
    status: "waiting",
    mode: session.mode || null,
    loginUrl: session.loginUrl || session.verificationUriComplete || null,
    verificationUri: session.verificationUri || null,
    userCode: session.userCode || null,
    intervalSeconds: session.intervalSeconds || 5,
    expiresAt: session.expiresAt || null,
    startedAt: session.startedAt || null,
  }
}

export function getLoginState(provider) {
  return sessionInfo(sessions.get(provider))
}

export function loginStates() {
  const out = {}
  for (const provider of Object.keys(sequence)) out[provider] = sessionInfo(sessions.get(provider))
  return out
}

// ---------------------------------------------------------------------------
// FreePi
// ---------------------------------------------------------------------------

export function freepiApiBase() {
  return cleanBase(process.env.FREEPI_API_URL, "https://api.freepi.ai")
}

export function freepiInferenceBase() {
  return cleanBase(process.env.FREEPI_INFERENCE_URL || process.env.FREEPI_API_ORIGIN, "https://inference.freepi.ai")
}

function freepiCliVersion() {
  return process.env.FREEPI_CLI_VERSION || "0.6.45"
}

function localeInfo() {
  try {
    const { timeZone, locale } = Intl.DateTimeFormat().resolvedOptions()
    return { ...(timeZone ? { timezone: timeZone } : {}), ...(locale ? { locale } : {}) }
  } catch {
    return {}
  }
}

export function decodeJwtSub(token) {
  try {
    const part = String(token).split(".")[1]
    if (!part) return null
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"))
    return typeof payload.sub === "string" && payload.sub.trim() ? payload.sub.trim() : null
  } catch {
    return null
  }
}

export async function freepiMe(token) {
  const { res, json } = await httpJson(`${freepiApiBase()}/me`, {
    method: "GET",
    headers: { accept: "application/json", authorization: `Bearer ${token}` },
  }, 12000)
  if (!res.ok || !json || typeof json !== "object") return null
  return json
}

async function freepiStartFlow() {
  const base = freepiApiBase()
  const started = await httpJson(
    `${base}/auth/connect/start`,
    {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "x-freepi-signin-exp": "1" },
      body: JSON.stringify({ consent_version: "4", client: { os: "linux", cli_version: freepiCliVersion() } }),
    },
    15000,
  ).catch(() => null)
  if (started?.res.ok && started.json?.session_id && started.json?.connect_url && started.json?.confirm_code) {
    const expiresIn = typeof started.json.expires_in === "number" && started.json.expires_in > 0 ? started.json.expires_in : 600
    return {
      mode: "connect",
      sessionId: started.json.session_id,
      pollSecret: started.json.poll_secret,
      userCode: started.json.confirm_code,
      loginUrl: started.json.connect_url,
      intervalSeconds: typeof started.json.interval === "number" && started.json.interval > 0 ? started.json.interval : 4,
      expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    }
  }
  const device = await httpJson(
    `${base}/auth/github/device`,
    {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ poll_secret: true }),
    },
    15000,
  )
  if (!device.res.ok) throw new Error(`FreePi sign-in failed (HTTP ${device.res.status}): ${device.text.slice(0, 160)}`)
  const data = device.json || {}
  if (!data.session_id || !data.user_code || !data.verification_uri) throw new Error("FreePi device login returned an incomplete response")
  await httpJson(
    `${base}/auth/consent`,
    {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ session_id: data.session_id, consent_version: "4" }),
    },
    10000,
  ).catch(() => null)
  const expiresIn = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 900
  return {
    mode: "device",
    sessionId: data.session_id,
    pollSecret: data.poll_secret,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    loginUrl: data.verification_uri_complete || `${data.verification_uri}?user_code=${encodeURIComponent(data.user_code)}`,
    intervalSeconds: typeof data.interval === "number" && data.interval > 0 ? data.interval : 5,
    expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
  }
}

async function freepiCommitToken(rawToken, accountId) {
  const token = String(rawToken || "").trim().replace(/^Bearer\s+/i, "")
  if (token.length < 12) throw new Error("FreePi returned an invalid token")
  const me = await freepiMe(token).catch(() => null)
  const email = typeof me?.email === "string" && me.email.trim() ? me.email.trim() : null
  const handle = typeof me?.handle === "string" && me.handle.trim() ? me.handle.trim() : null
  const userId = (typeof me?.user_id === "string" && me.user_id.trim()) || decodeJwtSub(token) || null
  const label = email || (handle ? `@${handle}` : `FreePi ${crypto.randomUUID().slice(0, 6)}`)
  const account = addAccount("freepi", {
    ...(accountId ? { id: accountId } : {}),
    label,
    email,
    handle,
    userId,
    token,
    authType: "jwt",
  })
  let usage = null
  try {
    usage = await fetchFreepiUsage(account, true)
  } catch {}
  return { account, usage }
}

async function freepiPollFlow(session, shouldCommit) {
  const base = freepiApiBase()
  const endpoint = session.mode === "connect" ? "/auth/connect/poll" : "/auth/token"
  const { res, text, json } = await httpJson(
    `${base}${endpoint}`,
    {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({
        session_id: session.sessionId,
        ...(session.pollSecret ? { poll_secret: session.pollSecret } : {}),
        ...localeInfo(),
      }),
    },
    20000,
  )
  if (!res.ok) {
    const code = String(json?.code || json?.error || "").toLowerCase()
    const message = String(json?.message || json?.error_description || "")
    if ((res.status === 403 && (code === "denied" || /denied/i.test(message))) || code === "access_denied" || /access_denied/.test(message)) {
      return { ok: false, status: "denied", error: message || "Sign-in was denied" }
    }
    if (res.status === 410 || code === "expired" || message === "expired_token" || res.status === 409) {
      return { ok: true, status: "expired" }
    }
    if (res.status === 429) return { ok: true, status: "waiting", slowDown: true }
    throw new Error(`FreePi sign-in poll failed (HTTP ${res.status}): ${(message || code || text).slice(0, 160)}`)
  }
  if (typeof json?.token === "string" && json.token.trim().length > 8) {
    if (shouldCommit && !shouldCommit()) return { ok: true, status: "expired" }
    const { account, usage } = await freepiCommitToken(json.token)
    if (shouldCommit && !shouldCommit()) return { ok: true, status: "expired" }
    return accepted("freepi", { account: { id: account.id, email: account.email, handle: account.handle, label: account.label }, usage })
  }
  return {
    ok: true,
    status: "waiting",
    slowDown: typeof json?.retry_after === "number" && json.retry_after > (session.intervalSeconds || 5),
    opened: json?.opened === true,
  }
}

export async function submitFreepiToken(rawToken) {
  const token = String(rawToken || "").trim().replace(/^Bearer\s+/i, "")
  if (token.length < 12) throw new Error("Paste a valid FreePi API key or token from freepi.ai/dashboard/api.")
  const parts = token.split(".")
  if (parts.length === 3 && parts.every((p) => p.length > 0)) {
    const me = await freepiMe(token)
    if (!me) throw new Error("FreePi rejected that token. Check it or sign in through the browser.")
    return freepiCommitToken(token)
  }
  const { res } = await httpJson(`${freepiInferenceBase()}/v1/models`, {
    method: "GET",
    headers: { accept: "application/json", authorization: `Bearer ${token}` },
  }, 12000)
  if (res.status === 401 || res.status === 403) {
    throw new Error("FreePi rejected that API key (HTTP 401). Copy a valid key from freepi.ai/dashboard/api.")
  }
  const suffix = token.slice(-4)
  const account = addAccount("freepi", {
    label: `FreePi API Key (…${suffix})`,
    email: null,
    handle: `key-${suffix}`,
    userId: null,
    token,
    authType: "apikey",
  })
  return { account, usage: null }
}

export async function fetchFreepiUsage(account, fresh = false) {
  const current = account || null
  if (!current || current.authType === "apikey") return null
  const me = await freepiMe(current.token || current.accessToken)
  if (!me) return null
  const remainingCredits = typeof me.remaining_credits_today === "number" ? me.remaining_credits_today : null
  const allowance = typeof me.allowance_credits === "number" ? me.allowance_credits : null
  let dailyRemainingPct = null
  if (remainingCredits !== null && allowance && allowance > 0) {
    dailyRemainingPct = Math.max(0, Math.min(100, Math.round((remainingCredits / allowance) * 1000) / 10))
  } else if (typeof me.remaining_usd_today === "number" && typeof me.cap_usd_today === "number" && me.cap_usd_today > 0) {
    dailyRemainingPct = Math.max(0, Math.min(100, Math.round((me.remaining_usd_today / me.cap_usd_today) * 1000) / 10))
  }
  if (current.id && (me.email || me.handle)) {
    const patch = {}
    if (me.email && !current.email) patch.email = me.email
    if (me.handle && !current.handle) patch.handle = me.handle
    if (Object.keys(patch).length) {
      try {
        updateAccount("freepi", current.id, patch)
      } catch {}
    }
  }
  return {
    remainingCreditsToday: remainingCredits,
    allowanceCredits: allowance,
    dailyRemainingPct,
    refillAt: typeof me.refill_at === "string" ? me.refill_at : null,
    bonusCredits: typeof me.bonus_credits === "number" ? me.bonus_credits : null,
    premiumCredits: typeof me.premium_credits === "number" ? me.premium_credits : null,
    tier: typeof me.tier === "string" ? me.tier : null,
    lane: typeof me.lane === "string" ? me.lane : null,
    handle: typeof me.handle === "string" ? me.handle : null,
    email: typeof me.email === "string" ? me.email : null,
    raw: me,
  }
}

export async function fetchFreepiModels(account) {
  const headers = { accept: "application/json" }
  if (account && (account.token || account.accessToken) && (account.authType || "jwt") === "jwt") {
    headers.authorization = `Bearer ${account.token || account.accessToken}`
  }
  try {
    const { res, json } = await httpJson(`${freepiApiBase()}/client-version`, { method: "GET", headers }, 12000)
    if (!res.ok || !json || !Array.isArray(json.models)) return null
    const models = []
    const seen = new Set()
    for (const item of json.models) {
      const id = typeof item?.id === "string" ? item.id.trim() : ""
      if (!id || seen.has(id) || item.unavailable === true || item.section === "private") continue
      seen.add(id)
      const access = item.access === "free_unlimited" || item.free === true ? "free_unlimited" : item.access === "free" ? "free" : "premium_only"
      const rawName = (typeof item.display_name === "string" && item.display_name.trim()) || (typeof item.name === "string" && item.name.trim()) || id
      const name = rawName.split("·")[0].trim()
      models.push({
        id,
        name: name.includes("(FreePi)") ? name : `${name} (FreePi)`,
        context: /deepseek-v4\.1-flash|deepseek-v4-flash|^particle$/i.test(id) ? 262144 : 131072,
        output: 32768,
        reasoning: true,
        vision: item.vision === true,
        access,
        free: access !== "premium_only",
      })
    }
    models.sort((a, b) => (a.access === "free_unlimited" ? 0 : a.access === "free" ? 1 : 2) - (b.access === "free_unlimited" ? 0 : b.access === "free" ? 1 : 2))
    return models.length ? models : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// FreeCode
// ---------------------------------------------------------------------------

const FREECODE_CLIENT = "freecode-cli"
const FREECODE_SCOPE = "openid profile email offline_access freecode:inference"
const FREECODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"

export function freecodeAuthBase() {
  return cleanBase(process.env.FREECODE_AUTH_URL, "https://auth.freecode.sh")
}

export function freecodeApiBase() {
  return cleanBase(process.env.FREECODE_API_URL, "https://api.freecode.sh")
}

function freecodeVersion() {
  return process.env.FREECODE_RELEASE_VERSION || "0.1.0-rc.1989"
}

function freecodeNow() {
  return Date.now() + freecodeClockOffset
}

export async function syncFreecodeClock() {
  try {
    const res = await fetch(`${freecodeAuthBase()}/api/auth/freecode/time`, {
      method: "HEAD",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    })
    if (!res.ok) return
    const serverTime = res.headers.get("x-freecode-server-time")
    if (serverTime && /^\d{13}$/.test(serverTime)) {
      freecodeClockOffset = Number(serverTime) - Date.now()
      return
    }
    const date = res.headers.get("date")
    if (date) {
      const parsed = Date.parse(date)
      if (Number.isFinite(parsed) && Math.abs(parsed - Date.now()) > 2000) freecodeClockOffset = parsed - Date.now()
    }
  } catch {}
}

export function freecodeInstallationId() {
  const envId = process.env.FREECODE_INSTALLATION_ID
  if (typeof envId === "string" && /^h1_[a-f0-9]{64}$/.test(envId.trim())) return envId.trim()
  const file = path.join(configDir(), "freecode-installation.json")
  try {
    if (fs.existsSync(file)) {
      const doc = JSON.parse(fs.readFileSync(file, "utf8"))
      if (doc?.version === 1 && typeof doc.installationId === "string" && /^h1_[a-f0-9]{64}$/.test(doc.installationId)) {
        return doc.installationId
      }
    }
  } catch {}
  const id = `h1_${crypto.createHash("sha256").update(crypto.randomUUID()).digest("hex")}`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ version: 1, installationId: id }, null, 2), "utf8")
  } catch {}
  return id
}

function freecodeMachineIdentity() {
  try {
    const cpus = os.cpus() || []
    const payload = {
      os_machine: crypto.createHash("sha256").update(os.hostname()).digest("base64url"),
      hostname: crypto.createHash("sha256").update(os.hostname()).digest("base64url"),
      system_shape: crypto.createHash("sha256").update(`${os.platform()}:${os.arch()}:${cpus.length}:${Math.round(os.totalmem() / 1024 ** 3)}`).digest("base64url"),
    }
    return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")
  } catch {
    return ""
  }
}

export function freecodeHeaders(installationId) {
  const version = freecodeVersion()
  const headers = {
    "user-agent": `FreeCode/${version}`,
    "x-freecode-version": version,
    "x-freecode-platform": process.platform,
    "x-freecode-architecture": process.arch,
    "x-freecode-device-label": "Free Code on Linux",
    "x-freecode-surface": process.env.FREECODE_SURFACE || "desktop",
  }
  if (installationId) {
    headers["x-freecode-installation"] = installationId
    const machine = freecodeMachineIdentity()
    if (machine) headers["x-freecode-machine-identity"] = machine
  }
  return headers
}

function isoAfter(seconds, fallback = 900) {
  const secs = typeof seconds === "number" && seconds > 0 ? seconds : fallback
  return new Date(Date.now() + secs * 1000).toISOString()
}

async function freecodeStartFlow() {
  const installationId = freecodeInstallationId()
  await syncFreecodeClock()
  const url = `${freecodeAuthBase()}/api/auth/device/code`
  const { res, text, json } = await httpJson(
    url,
    {
      method: "POST",
      headers: { ...freecodeHeaders(installationId), accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ client_id: FREECODE_CLIENT, scope: FREECODE_SCOPE, resource: freecodeApiBase() }),
    },
    15000,
  )
  if (!res.ok) throw new Error(`FreeCode device login failed (HTTP ${res.status}): ${text.slice(0, 160)}`)
  const data = json || {}
  if (!data.device_code || !data.user_code || !data.verification_uri) throw new Error("FreeCode device login returned an incomplete response")
  const dpopPrivateJwk = await generateDpopKey()
  return {
    mode: "device",
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    verificationUriComplete: data.verification_uri_complete || `${data.verification_uri}?user_code=${encodeURIComponent(data.user_code)}`,
    loginUrl: data.verification_uri_complete || `${data.verification_uri}?user_code=${encodeURIComponent(data.user_code)}`,
    intervalSeconds: typeof data.interval === "number" && data.interval > 0 ? data.interval : 5,
    expiresAt: isoAfter(data.expires_in, 900),
    dpopPrivateJwk,
    installationId,
  }
}

async function freecodeGetSession(accessToken, dpopPrivateJwk, installationId) {
  const url = `${freecodeApiBase()}/api/auth/get-session`
  const proof = await createDpopProof({ privateJwk: dpopPrivateJwk, method: "GET", url, accessToken })
  const { res, json } = await httpJson(
    url,
    {
      method: "GET",
      headers: {
        ...freecodeHeaders(installationId),
        accept: "application/json",
        authorization: `DPoP ${accessToken}`,
        dpop: proof,
      },
    },
    10000,
  )
  if (!res.ok || !json?.user) return null
  return {
    id: typeof json.user.id === "string" ? json.user.id : null,
    email: typeof json.user.email === "string" ? json.user.email : null,
    name: typeof json.user.name === "string" ? json.user.name : null,
  }
}

async function freecodePollFlow(session, shouldCommit) {
  const url = `${freecodeAuthBase()}/api/auth/oauth2/token`
  const installationId = session.installationId || freecodeInstallationId()
  const pollOnce = async () => {
    const proof = await createDpopProof({ privateJwk: session.dpopPrivateJwk, method: "POST", url })
    const body = new URLSearchParams({
      grant_type: FREECODE_GRANT,
      device_code: session.deviceCode,
      client_id: FREECODE_CLIENT,
    })
    return httpJson(
      url,
      {
        method: "POST",
        headers: {
          ...freecodeHeaders(installationId),
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
          dpop: proof,
        },
        body: body.toString(),
      },
      15000,
    )
  }
  let result = await pollOnce()
  if (result.res.status === 400 && result.json?.error === "invalid_dpop_proof" && result.json?.dpop_reason === "clock_skew") {
    await syncFreecodeClock()
    result = await pollOnce()
  }
  const { res, text, json } = result
  if (!res.ok) {
    const code = String(json?.error || "").toLowerCase()
    const description = String(json?.error_description || json?.error || text || "")
    if (code === "authorization_pending") return { ok: true, status: "waiting" }
    if (code === "slow_down") return { ok: true, status: "waiting", slowDown: true }
    if (code === "access_denied") return { ok: false, status: "denied", error: String(json?.error_description || "Access denied") }
    if (code === "expired_token" || code === "invalid_grant") return { ok: true, status: "expired" }
    throw new Error(`FreeCode token poll failed (HTTP ${res.status}): ${description.slice(0, 160)}`)
  }
  const accessToken = typeof json?.access_token === "string" ? json.access_token : ""
  const refreshToken = typeof json?.refresh_token === "string" ? json.refresh_token : ""
  if (!accessToken || !refreshToken) throw new Error("FreeCode token response missing access or refresh token")
  const user = await freecodeGetSession(accessToken, session.dpopPrivateJwk, installationId).catch(() => null)
  if (shouldCommit && !shouldCommit()) return { ok: true, status: "expired" }
  const expiresIn = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 3600
  const label = user?.email || user?.name || `FreeCode ${installationId.slice(3, 9)}`
  const account = addAccount("freecode", {
    label,
    email: user?.email || null,
    userId: user?.id || null,
    accessToken,
    refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
    dpopPrivateJwk: session.dpopPrivateJwk,
    installationId,
  })
  return accepted("freecode", { account: { id: account.id, email: account.email, label: account.label } })
}

export async function refreshFreecodeAccount(account) {
  if (!account || !account.refreshToken || !isDpopJwk(account.dpopPrivateJwk)) return null
  const url = `${freecodeAuthBase()}/api/auth/oauth2/token`
  const installationId = account.installationId || freecodeInstallationId()
  const attempt = async () => {
    const proof = await createDpopProof({ privateJwk: account.dpopPrivateJwk, method: "POST", url })
    return httpJson(
      url,
      {
        method: "POST",
        headers: {
          ...freecodeHeaders(installationId),
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
          dpop: proof,
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: account.refreshToken,
          client_id: FREECODE_CLIENT,
        }).toString(),
      },
      20000,
    )
  }
  try {
    let result = await attempt()
    if (result.res.status === 400 && result.json?.error === "invalid_dpop_proof" && result.json?.dpop_reason === "clock_skew") {
      await syncFreecodeClock()
      result = await attempt()
    }
    if (!result.res.ok || !result.json?.access_token) return null
    const expiresIn = typeof result.json.expires_in === "number" && result.json.expires_in > 0 ? result.json.expires_in : 3600
    const patch = {
      accessToken: result.json.access_token,
      expiresAt: Date.now() + expiresIn * 1000,
      ...(result.json.refresh_token ? { refreshToken: result.json.refresh_token } : {}),
    }
    const updated = account.id ? updateAccount("freecode", account.id, patch) : null
    return updated || { ...account, ...patch }
  } catch {
    return null
  }
}

export async function freecodeFetch(account, pathOrUrl, options = {}) {
  if (!account) throw new Error("FreeCode account is missing")
  let current = account
  // Refresh shortly before expiry, as the reference client does.
  if (current.expiresAt && current.expiresAt - freecodeNow() < 300000 && current.refreshToken) {
    const refreshed = await refreshFreecodeAccount(current)
    if (refreshed) current = { ...current, ...refreshed, token: refreshed.accessToken }
  }
  const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${freecodeApiBase()}${pathOrUrl}`
  const method = String(options.method || "GET").toUpperCase()
  const perform = async (acc) => {
    const proof = await createDpopProof({
      privateJwk: acc.dpopPrivateJwk,
      method,
      url,
      accessToken: acc.accessToken || acc.token,
    })
    const headers = {
      ...freecodeHeaders(acc.installationId || freecodeInstallationId()),
      accept: options.accept || "application/json",
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(options.headers || {}),
      authorization: `DPoP ${acc.accessToken || acc.token}`,
      dpop: proof,
    }
    const ms = options.timeoutMs || 20000
    return fetch(url, {
      method,
      headers,
      ...(options.body !== undefined ? { body: options.body } : {}),
      ...(options.signal ? { signal: options.signal } : ms > 0 ? { signal: AbortSignal.timeout(ms) } : {}),
    })
  }
  const inspect = async (res) => {
    if (res.status !== 400) return null
    const text = await res.clone().text().catch(() => "")
    try {
      return JSON.parse(text)
    } catch {
      return null
    }
  }
  let res = await perform(current)
  let err = await inspect(res)
  if (err?.error === "invalid_dpop_proof" && err?.dpop_reason === "clock_skew") {
    await syncFreecodeClock()
    res = await perform(current)
  }
  if (res.status === 401 && current.refreshToken) {
    const refreshed = await refreshFreecodeAccount(current)
    if (refreshed) {
      current = { ...current, ...refreshed, token: refreshed.accessToken }
      res = await perform(current)
    }
  }
  return { res, account: current }
}

export async function freecodeApiFetch(account, pathOrUrl, options = {}) {
  const { res, account: current } = await freecodeFetch(account, pathOrUrl, options)
  const text = await res.text().catch(() => "")
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { res, text, json, account: current }
}

export async function fetchFreecodeUsage(account) {
  if (!account) return null
  try {
    const { res, json } = await freecodeApiFetch(account, "/api/workspace/usage?view=today", { method: "GET", timeoutMs: 12000 })
    if (!res.ok || !json) return null
    const usage = json.usage && typeof json.usage === "object" ? json.usage : json
    const today = usage.today && typeof usage.today === "object" ? usage.today : null
    let dailyRemainingPct = null
    if (today && typeof today.usedRatio === "number" && Number.isFinite(today.usedRatio)) {
      dailyRemainingPct = Math.max(0, Math.min(100, Math.round((1 - today.usedRatio) * 1000) / 10))
    }
    return {
      dailyRemainingPct,
      dailyResetAt: typeof today?.resetsAt === "string" ? today.resetsAt : null,
      allowances: Array.isArray(usage.allowances) ? usage.allowances : [],
      raw: usage,
    }
  } catch {
    return null
  }
}

export async function fetchFreecodeModels(account) {
  if (!account) return null
  try {
    const { res, json } = await freecodeApiFetch(account, "/api/workspace/funded-models", {
      method: "GET",
      headers: { "x-freecode-ember-fallback-v1": "1" },
      timeoutMs: 12000,
    })
    if (!res.ok || !json) return null
    const list = Array.isArray(json) ? json : Array.isArray(json.models) ? json.models : Array.isArray(json.choices) ? json.choices : []
    const models = []
    const seen = new Set()
    for (const item of list) {
      const id = typeof item?.id === "string" ? item.id.trim().replace(/^freecode\//, "") : ""
      if (!id || seen.has(id)) continue
      seen.add(id)
      const label = (typeof item.label === "string" && item.label.trim()) || (typeof item.name === "string" && item.name.trim()) || id
      models.push({
        id,
        name: label.includes("(FreeCode)") ? label : `${label} (FreeCode)`,
        context: 1000000,
        output: 32768,
        reasoning: true,
        vision: true,
        promo: Boolean(item.promo),
        efforts: ["low", "medium", "high", "max"],
      })
    }
    return models.length ? models : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Freebuff
// ---------------------------------------------------------------------------

export function freebuffAuthBase() {
  return cleanBase(process.env.FREEBUFF_APP_URL, "https://freebuff.com")
}

export function freebuffApiBase() {
  return cleanBase(process.env.FREEBUFF_API_URL, "https://www.codebuff.com")
}

async function freebuffStartFlow() {
  const fingerprintId = crypto.randomUUID()
  const { res, text, json } = await httpJson(
    `${freebuffAuthBase()}/api/auth/cli/code`,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ fingerprintId }),
    },
    15000,
  )
  if (!res.ok) throw new Error(`Freebuff login code failed: HTTP ${res.status}`)
  const data = json || {}
  if (!data.loginUrl || !data.fingerprintHash || !data.expiresAt) throw new Error("Freebuff login code response was incomplete")
  return {
    mode: "cli-code",
    fingerprintId,
    fingerprintHash: data.fingerprintHash,
    expiresAt: data.expiresAt,
    loginUrl: data.loginUrl,
    intervalSeconds: 3,
  }
}

async function freebuffPollFlow(session, shouldCommit) {
  const url = new URL("/api/auth/cli/status", freebuffAuthBase())
  url.searchParams.set("fingerprintId", session.fingerprintId)
  url.searchParams.set("fingerprintHash", session.fingerprintHash)
  url.searchParams.set("expiresAt", session.expiresAt)
  let result
  try {
    result = await httpJson(url.toString(), { method: "GET", headers: { accept: "application/json" } }, 15000)
  } catch (error) {
    throw new Error(`Freebuff status unreachable: ${error instanceof Error ? error.message : String(error)}`)
  }
  const { res, json } = result
  if (!res.ok) return { ok: true, status: "waiting" }
  const token = json?.user?.authToken
  if (!json?.user || typeof token !== "string" || token.length < 16) return { ok: true, status: "waiting" }
  if (shouldCommit && !shouldCommit()) return { ok: true, status: "expired" }
  const user = json.user
  const account = addAccount("freebuff", {
    label: user.email || `Freebuff ${fingerprintIdShort(session.fingerprintId)}`,
    email: typeof user.email === "string" ? user.email : null,
    authToken: token,
    user: { id: user.id || null, email: user.email || null, name: user.name || null },
  })
  return accepted("freebuff", { account: { id: account.id, email: account.email, label: account.label } })
}

function fingerprintIdShort(id) {
  return String(id || "").replace(/-/g, "").slice(0, 6)
}

export async function submitFreebuffToken(rawToken) {
  const token = String(rawToken || "").trim().replace(/^Bearer\s+/i, "")
  if (token.length < 16) throw new Error("Paste a valid Freebuff auth token.")
  const { res, json } = await httpJson(
    `${freebuffApiBase()}/api/v1/freebuff/session`,
    { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" } },
    12000,
  )
  if (res.status === 401 || res.status === 403) throw new Error("Freebuff rejected that token.")
  const email = typeof json?.user?.email === "string" ? json.user.email : typeof json?.email === "string" ? json.email : null
  const account = addAccount("freebuff", {
    label: email || `Freebuff ${token.slice(-6)}`,
    email,
    authToken: token,
  })
  return { account, usage: parseFreebuffQuota(json) }
}

function parseFreebuffQuota(data) {
  if (!data || typeof data !== "object") return null
  const freebucks = data.freebucks?.daily
  const limit = typeof freebucks?.limit === "number" ? freebucks.limit : null
  const remaining = typeof freebucks?.remaining === "number" ? freebucks.remaining : typeof data.freebucks?.balance === "number" ? data.freebucks.balance : null
  const spent = typeof freebucks?.spent === "number" ? freebucks.spent : limit !== null && remaining !== null ? Math.max(0, limit - remaining) : null
  const round = (n) => (typeof n === "number" && Number.isFinite(n) ? Math.round(Math.max(0, n) / 5 * 10) / 10 : null)
  return {
    hoursRemaining: round(remaining),
    hoursUsed: round(spent),
    hoursLimit: round(limit),
    freebucksRemaining: remaining,
    freebucksSpent: spent,
    freebucksLimit: limit,
    resetAt: typeof freebucks?.resetAt === "string" ? freebucks.resetAt : null,
    sessionStatus: typeof data.status === "string" ? data.status : null,
    sessionRemainingMs: typeof data.remainingMs === "number" ? data.remainingMs : null,
    freeWindowsDayUsed: typeof data.freeWindows?.dayUsed === "number" ? data.freeWindows.dayUsed : null,
    freeWindowsDayLimit: typeof data.freeWindows?.dayLimit === "number" ? data.freeWindows.dayLimit : null,
    dayResetAt: typeof data.freeWindows?.dayResetAt === "string" ? data.freeWindows.dayResetAt : null,
    accessTier: typeof data.accessTier === "string" ? data.accessTier : null,
  }
}

export async function fetchFreebuffQuota(account) {
  if (!account) return null
  try {
    const { res, json } = await httpJson(
      `${freebuffApiBase()}/api/v1/freebuff/session`,
      { method: "GET", headers: { authorization: `Bearer ${account.authToken || account.token}`, accept: "application/json" } },
      8000,
    )
    if (!res.ok) return null
    return parseFreebuffQuota(json)
  } catch {
    return null
  }
}

const INSTANCE_ID = `embercode-${crypto.randomUUID()}`

export async function freebuffFetch(account, pathOrUrl, options = {}) {
  if (!account) throw new Error("Freebuff account is missing")
  const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${freebuffApiBase()}${pathOrUrl}`
  const method = String(options.method || "GET").toUpperCase()
  let model = null
  if (typeof options.body === "string") {
    try {
      model = JSON.parse(options.body)?.model || null
    } catch {}
  }
  const headers = {
    authorization: `Bearer ${account.authToken || account.token}`,
    accept: options.accept || "application/json",
    "user-agent": "Codebuff-CLI/1.0.0",
    "x-freebuff-instance-id": INSTANCE_ID,
    "x-freebuff-multi-session": "1",
    ...(model ? { "x-freebuff-model": String(model) } : {}),
    ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    ...(options.headers || {}),
  }
  const ms = options.timeoutMs || 20000
  const res = await fetch(url, {
    method,
    headers,
    ...(options.body !== undefined ? { body: options.body } : {}),
    ...(options.signal ? { signal: options.signal } : ms > 0 ? { signal: AbortSignal.timeout(ms) } : {}),
  })
  return { res, account }
}

export async function freebuffApiFetch(account, pathOrUrl, options = {}) {
  const { res, account: current } = await freebuffFetch(account, pathOrUrl, options)
  const text = await res.text().catch(() => "")
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { res, text, json, account: current }
}

// ---------------------------------------------------------------------------
// Unified login session API
// ---------------------------------------------------------------------------

export async function authStart(provider) {
  if (!(provider in sequence)) throw new Error(`Unknown provider: ${provider}`)
  const current = sessions.get(provider)
  if (current) sessions.delete(provider)
  const id = ++sequence[provider]
  let session
  if (provider === "freepi") session = await freepiStartFlow()
  else if (provider === "freecode") session = await freecodeStartFlow()
  else session = await freebuffStartFlow()
  const stored = { ...session, provider, startedAt: Date.now(), id }
  if (sequence[provider] !== id) return { ok: true, status: "expired" }
  sessions.set(provider, stored)
  return { ok: true, status: "waiting", ...sessionInfo(stored) }
}

export async function authPoll(provider) {
  if (!(provider in sequence)) throw new Error(`Unknown provider: ${provider}`)
  const session = sessions.get(provider)
  if (!session) {
    const summary = summarize(provider)
    return { ok: true, status: summary.connected ? "connected" : "idle", ...summary }
  }
  const currentSeq = sequence[provider]
  const sessionId = session.id
  const shouldCommit = () => sessions.get(provider)?.id === sessionId && sequence[provider] === currentSeq
  const expiresMs = Date.parse(session.expiresAt)
  const hardLimit = provider === "freebuff" ? Math.min(session.startedAt + 300000, Number.isFinite(expiresMs) ? expiresMs : Infinity) : Number.isFinite(expiresMs) ? expiresMs : session.startedAt + 900000
  if (Date.now() > hardLimit) {
    if (shouldCommit()) sessions.delete(provider)
    return { ok: true, status: "expired" }
  }
  let result
  if (provider === "freepi") result = await freepiPollFlow(session, shouldCommit)
  else if (provider === "freecode") result = await freecodePollFlow(session, shouldCommit)
  else result = await freebuffPollFlow(session, shouldCommit)
  if (result.status === "waiting") return result
  if (shouldCommit()) sessions.delete(provider)
  if (result.status === "expired") return { ok: true, status: "expired" }
  if (result.status === "denied") return { ok: false, ...result }
  return { ...result, ...summarize(provider) }
}

export function authCancel(provider) {
  if (!(provider in sequence)) return false
  sequence[provider] += 1
  sessions.delete(provider)
  return true
}

export async function authSubmitToken(provider, token) {
  if (provider === "freepi") return submitFreepiToken(token)
  if (provider === "freebuff") return submitFreebuffToken(token)
  throw new Error(`Token sign-in is not supported for ${provider}; use the device flow`)
}
