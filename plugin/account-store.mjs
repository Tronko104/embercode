// EmberCode — persistent account stacks for FreePi, FreeCode and Freebuff.
// Each provider keeps an `activeId` plus an array of accounts, matching the
// original auth-file contract, with atomic writes and backup recovery.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"

const HOME = os.homedir()

export function configDir() {
  return process.env.EMBERCODE_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, ".config"), "embercode")
}

export function shareDir() {
  return process.env.EMBERCODE_SHARE_DIR || path.join(HOME, ".local", "share", "opencode")
}

export function stateDirs() {
  const dirs = [configDir(), shareDir()]
  return dirs.filter((dir, i) => dir && dirs.indexOf(dir) === i)
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
  } catch {
    return null
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8")
  fs.renameSync(tmp, file)
}

function backupFile(file) {
  return file.replace(/\.json$/, ".backup.json")
}

function isDpopJwk(value) {
  return Boolean(
    value &&
      value.kty === "EC" &&
      value.crv === "P-256" &&
      typeof value.x === "string" &&
      value.x.length > 10 &&
      typeof value.y === "string" &&
      value.y.length > 10 &&
      typeof value.d === "string" &&
      value.d.length > 10,
  )
}

export const PROVIDERS = ["freepi", "freecode", "freebuff"]
const ID_PREFIX = { freepi: "fp", freecode: "fc", freebuff: "fb" }

function validAccount(kind, account) {
  if (!account || typeof account !== "object" || typeof account.id !== "string" || !account.id) return false
  if (kind === "freepi") return typeof account.token === "string" && account.token.trim().length > 8
  if (kind === "freecode") {
    return (
      typeof account.accessToken === "string" &&
      typeof account.refreshToken === "string" &&
      isDpopJwk(account.dpopPrivateJwk)
    )
  }
  if (kind === "freebuff") return typeof account.authToken === "string" && account.authToken.trim().length >= 8
  return false
}

function normalizeAccount(kind, raw) {
  const account = { ...raw }
  if (kind === "freepi") {
    account.token = String(account.token || account.accessToken || "").trim()
    account.authType = account.authType === "apikey" ? "apikey" : "jwt"
    account.email = typeof account.email === "string" && account.email ? account.email : null
    account.handle = typeof account.handle === "string" && account.handle ? account.handle : null
    account.userId = typeof account.userId === "string" && account.userId ? account.userId : null
    account.label = account.label || account.email || (account.handle ? `@${account.handle}` : `FreePi ${String(account.id).slice(-6)}`)
  } else if (kind === "freecode") {
    account.accessToken = String(account.accessToken || account.token || "").trim()
    account.refreshToken = String(account.refreshToken || "").trim()
    account.token = account.accessToken
    account.email = typeof account.email === "string" && account.email ? account.email : null
    account.userId = typeof account.userId === "string" && account.userId ? account.userId : null
    account.label = account.label || account.email || `FreeCode ${String(account.installationId || account.id).slice(-6)}`
    if (typeof account.installationId !== "string" || !account.installationId) account.installationId = ""
  } else if (kind === "freebuff") {
    account.authToken = String(account.authToken || account.token || "").trim()
    account.token = account.authToken
    account.email = typeof account.email === "string" && account.email ? account.email : null
    account.label = account.label || account.email || `Freebuff ${String(account.id).slice(-6)}`
  }
  if (typeof account.addedAt !== "number") account.addedAt = Date.now()
  if (typeof account.lastUsedAt !== "number") account.lastUsedAt = account.addedAt
  return account
}

export function authFileCandidates(kind) {
  return stateDirs().map((dir) => path.join(dir, `${kind}-auth.json`))
}

function writeTarget(kind) {
  const existing = authFileCandidates(kind).find((file) => fs.existsSync(file))
  if (existing) return existing
  // If a backup from another location exists, recover into that location.
  const withBackup = authFileCandidates(kind).find((file) => fs.existsSync(backupFile(file)))
  return withBackup || authFileCandidates(kind)[0]
}

export function loadStack(kind, { recover = true } = {}) {
  for (const file of authFileCandidates(kind)) {
    const doc = readJson(file)
    if (!doc || typeof doc !== "object" || !Array.isArray(doc.accounts)) continue
    const accounts = doc.accounts.map((a) => normalizeAccount(kind, a)).filter((a) => validAccount(kind, a))
    const activeId = accounts.some((a) => a.id === doc.activeId) ? doc.activeId : accounts[0]?.id || null
    return { activeId, accounts, _file: file }
  }
  if (recover) {
    for (const file of authFileCandidates(kind)) {
      const doc = readJson(backupFile(file))
      if (!doc || !Array.isArray(doc.accounts)) continue
      const accounts = doc.accounts.map((a) => normalizeAccount(kind, a)).filter((a) => validAccount(kind, a))
      if (!accounts.length) continue
      const activeId = accounts.some((a) => a.id === doc.activeId) ? doc.activeId : accounts[0].id
      const stack = { activeId, accounts, _file: file }
      writeStack(kind, stack)
      return stack
    }
  }
  return { activeId: null, accounts: [], _file: writeTarget(kind) }
}

export function writeStack(kind, stack, { explicitClear = false } = {}) {
  if (!stack.accounts.length && explicitClear) {
    for (const file of authFileCandidates(kind)) {
      for (const f of [file, backupFile(file)]) {
        try {
          if (fs.existsSync(f)) fs.unlinkSync(f)
        } catch {}
      }
    }
    return
  }
  const target = stack._file || writeTarget(kind)
  const doc = { activeId: stack.activeId || stack.accounts[0]?.id || null, accounts: stack.accounts }
  writeJsonAtomic(target, doc)
  try {
    writeJsonAtomic(backupFile(target), doc)
  } catch {}
}

export function activeAccount(kind) {
  const stack = loadStack(kind)
  const account = stack.accounts.find((a) => a.id === stack.activeId) || stack.accounts[0] || null
  if (!account) return null
  return { ...account, token: account.token || account.accessToken || account.authToken, _file: stack._file }
}

export function isConnected(kind) {
  return activeAccount(kind) !== null
}

function sameAccount(a, b) {
  if (b.id && a.id === b.id) return true
  if (b.userId && a.userId && a.userId === b.userId) return true
  if (b.email && a.email && a.email.toLowerCase() === b.email.toLowerCase()) return true
  if (b.handle && a.handle && a.handle.toLowerCase() === b.handle.toLowerCase()) return true
  const ta = a.token || a.accessToken || a.authToken
  const tb = b.token || b.accessToken || b.authToken
  return Boolean(ta && tb && ta === tb)
}

export function addAccount(kind, input) {
  const stack = loadStack(kind)
  const now = Date.now()
  const index = stack.accounts.findIndex((a) => sameAccount(a, input))
  if (index >= 0) {
    const previous = stack.accounts[index]
    const next = normalizeAccount(kind, {
      ...previous,
      ...input,
      id: previous.id,
      addedAt: previous.addedAt,
      lastUsedAt: now,
      limitedUntil: undefined,
    })
    stack.accounts[index] = next
    stack.activeId = next.id
    writeStack(kind, stack)
    return { ...next, created: false }
  }
  const prefix = ID_PREFIX[kind] || kind.slice(0, 2)
  const id = input.id || `${prefix}-${crypto.randomUUID().slice(0, 8)}`
  const account = normalizeAccount(kind, { ...input, id, addedAt: now, lastUsedAt: now })
  stack.accounts.push(account)
  stack.activeId = account.id
  writeStack(kind, stack)
  return { ...account, created: true }
}

export function switchAccount(kind, id) {
  const stack = loadStack(kind)
  const account = stack.accounts.find((a) => a.id === id)
  if (!account) return null
  stack.activeId = account.id
  account.lastUsedAt = Date.now()
  writeStack(kind, stack)
  return account
}

export function markLimited(kind, id, ms) {
  if (!id || !(ms > 0)) return
  const stack = loadStack(kind)
  const account = stack.accounts.find((a) => a.id === id)
  if (!account) return
  account.limitedUntil = Date.now() + ms
  writeStack(kind, stack)
}

export function rotateAccount(kind, options = {}) {
  const { excludeIds = [], markPreviousMs = 0, reason = "manual" } = options
  const stack = loadStack(kind)
  if (!stack.accounts.length) return { rotated: false, reason: "no accounts", ...summarize(kind) }
  const exclude = excludeIds instanceof Set ? excludeIds : new Set(excludeIds)
  const now = Date.now()
  const currentId = stack.activeId || stack.accounts[0].id
  const currentIndex = Math.max(0, stack.accounts.findIndex((a) => a.id === currentId))
  const current = stack.accounts[currentIndex]
  if (markPreviousMs > 0 && current) current.limitedUntil = now + markPreviousMs

  const candidates = []
  for (let i = 1; i < stack.accounts.length; i++) {
    const account = stack.accounts[(currentIndex + i) % stack.accounts.length]
    if (account.id === currentId || exclude.has(account.id)) continue
    candidates.push(account)
  }
  const ready = candidates.find((a) => !a.limitedUntil || a.limitedUntil <= now)
  const fallback = candidates[0]
  const next = ready || fallback || null
  if (!next) {
    if (markPreviousMs > 0) writeStack(kind, stack)
    return { rotated: false, reason: "no other ready account", from: current || null, ...summarize(kind) }
  }
  stack.activeId = next.id
  next.lastUsedAt = now
  writeStack(kind, stack)
  return {
    rotated: true,
    reason,
    from: current ? { id: current.id, email: current.email, label: current.label } : null,
    to: { id: next.id, email: next.email, label: next.label },
    ...summarize(kind),
  }
}

export function removeAccount(kind, id) {
  const stack = loadStack(kind)
  const next = stack.accounts.filter((a) => a.id !== id)
  const removed = next.length !== stack.accounts.length
  stack.accounts = next
  if (stack.activeId === id) stack.activeId = next[0]?.id || null
  writeStack(kind, stack, { explicitClear: next.length === 0 })
  return { removed, ...summarize(kind) }
}

export function logout(kind) {
  const stack = loadStack(kind)
  stack.accounts = []
  stack.activeId = null
  writeStack(kind, stack, { explicitClear: true })
  return summarize(kind)
}

export function summarize(kind) {
  const stack = loadStack(kind)
  const now = Date.now()
  const active = stack.accounts.find((a) => a.id === stack.activeId) || stack.accounts[0] || null
  return {
    connected: Boolean(active),
    activeAccountId: active?.id || null,
    email: active?.email || active?.handle || active?.label || null,
    stackCount: stack.accounts.length,
    accounts: stack.accounts.map((a) => ({
      id: a.id,
      label: a.label,
      email: a.email,
      handle: a.handle,
      authType: a.authType || null,
      active: Boolean(active && a.id === active.id),
      limited: Boolean(a.limitedUntil && a.limitedUntil > now),
      limitedUntil: a.limitedUntil && a.limitedUntil > now ? a.limitedUntil : null,
      addedAt: a.addedAt,
      lastUsedAt: a.lastUsedAt,
    })),
  }
}

export function allSummaries() {
  return Object.fromEntries(PROVIDERS.map((kind) => [kind, summarize(kind)]))
}

export function resetLimits(kind) {
  const kinds = kind ? [kind] : PROVIDERS
  let cleared = 0
  for (const k of kinds) {
    if (!PROVIDERS.includes(k)) continue
    const stack = loadStack(k)
    let changed = false
    for (const account of stack.accounts) {
      if (account.limitedUntil) {
        delete account.limitedUntil
        cleared += 1
        changed = true
      }
    }
    if (changed) writeStack(k, stack)
  }
  return { ok: true, cleared }
}

export function updateAccount(kind, id, patch) {
  const stack = loadStack(kind)
  const index = stack.accounts.findIndex((a) => a.id === id)
  if (index < 0) return null
  stack.accounts[index] = normalizeAccount(kind, { ...stack.accounts[index], ...patch, id: stack.accounts[index].id })
  writeStack(kind, stack)
  return stack.accounts[index]
}
