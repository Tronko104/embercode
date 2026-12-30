// EmberCode — quick-reset, session backup, reset-limits and activation helpers.
// Follows the original sidecar contracts:
//   POST /_olliecode/quick-reset            queue olliecode-resume-request.json
//   GET  /_olliecode/quick-reset/status     read olliecode-auto-resume.json.last
//   POST /_olliecode/export-sessions        VACUUM INTO session-backups/sessions-*.db
//   POST /_olliecode/reset-limits           default | fresh | deep (+preserve)
// The Windows-only steps of fresh mode (wscript/VBS launcher) are replaced by
// a Linux fingerprint rotation; license/directive validation keeps the same
// request and response shapes and supports a local offline directive when no
// OLLIECODE_LICENSE_API is configured.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import {
  closeDatabase,
  detectSchema,
  insertRow,
  listTables,
  openDatabase,
  quoteIdent,
  readAll,
  tableColumns,
} from "./db.mjs"
import {
  fingerprintFile,
  licenseFile,
  sessionBackupMarkerDir,
  sessionBackupsDir,
  wireBaseUrl,
  writeJsonAtomic,
} from "./state-paths.mjs"

const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0",
]

const DEFAULT_EVENT_TYPES = [
  "session.step.ended@1",
  "session.step.ended@2",
  "session.step.failed@1",
  "session.step.failed@2",
  "session.usage.recorded@1",
]

const DEEP_PRESERVE_TABLES = [
  "project",
  "project_directory",
  "session_v2",
  "session_message",
  "session_part",
  "session_inbox",
  "instruction_entry",
  "instruction_state",
  "instruction_blob",
  "permission",
]

const DEEP_WIPE_TABLES = [
  "session_part",
  "session_message",
  "session_inbox",
  "instruction_entry",
  "instruction_state",
  "instruction_blob",
  "permission",
  "session_v2",
  "project_directory",
  "project",
  "event",
  "event_sequence",
  "kv",
]

const FRESH_WIPE_TABLES = [
  "session_part",
  "session_message",
  "session_inbox",
  "instruction_entry",
  "instruction_state",
  "instruction_blob",
  "permission",
  "event",
  "event_sequence",
  "kv",
  "session_v2",
  "project_directory",
  "project",
]

function markerDir() {
  return sessionBackupMarkerDir()
}

export function quickResetFile() {
  return path.join(markerDir(), "olliecode-resume-request.json")
}

export function autoResumeFile() {
  return path.join(markerDir(), "olliecode-auto-resume.json")
}

export function queueQuickReset(body = {}) {
  const resumeOnly = Boolean(body && typeof body === "object" && body.resumeOnly === true)
  const target = quickResetFile()
  try {
    fs.mkdirSync(markerDir(), { recursive: true })
    const tmp = `${target}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), ...(resumeOnly ? { resumeOnly: true } : {}) }), "utf8")
    fs.renameSync(tmp, target)
  } catch (error) {
    return { ok: false, error: `could not queue reset: ${error instanceof Error ? error.message : String(error)}` }
  }
  return { ok: true }
}

export function setAutoResumeState(last) {
  writeJsonAtomic(autoResumeFile(), { last: last ?? null })
  return last ?? null
}

export function readAutoResumeState() {
  try {
    return JSON.parse(fs.readFileSync(autoResumeFile(), "utf8")).last ?? null
  } catch {
    return null
  }
}

export function quickResetStatus() {
  try {
    const last = JSON.parse(fs.readFileSync(autoResumeFile(), "utf8")).last
    if (!last || typeof last.at !== "number") return { ok: true, last: null }
    const stale = last.result === "running" && Date.now() - last.at > 120000
    return {
      ok: true,
      last: {
        at: last.at,
        result: stale ? "failed" : typeof last.result === "string" ? last.result : "unknown",
        ...(stale
          ? { detail: "reset interrupted (sidecar restarted)" }
          : typeof last.detail === "string"
            ? { detail: last.detail.slice(0, 200) }
            : {}),
      },
    }
  } catch {
    return { ok: true, last: null }
  }
}

export async function exportSessionsBackup() {
  let handle
  try {
    handle = await openDatabase({ readonly: false })
  } catch (error) {
    return { status: 500, body: { ok: false, error: `database service unavailable: ${error instanceof Error ? error.message : String(error)}` } }
  }
  try {
    const dir = sessionBackupsDir()
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch (error) {
      return { status: 500, body: { ok: false, error: `cannot create backup dir: ${error instanceof Error ? error.message : String(error)}` } }
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    const target = path.join(dir, `sessions-${stamp}.db`)
    const escaped = target.replace(/'/g, "''")
    try {
      handle.db.exec(`VACUUM INTO '${escaped}'`)
    } catch (error) {
      return { status: 500, body: { ok: false, error: `vacuum failed: ${error instanceof Error ? error.message : String(error)}` } }
    }
    let bytes = 0
    try {
      bytes = fs.statSync(target).size
    } catch {}
    return { status: 200, body: { ok: true, path: target, bytes } }
  } finally {
    closeDatabase(handle)
  }
}

// ---------------------------------------------------------------------------
// Activation / signed reset directive
// ---------------------------------------------------------------------------

export function loadLicenseActivation() {
  const envKey = (process.env.OLLIECODE_LICENSE_KEY || process.env.EMBERCODE_LICENSE_KEY || "").trim()
  const envHwid = (process.env.OLLIECODE_LICENSE_HWID || process.env.EMBERCODE_LICENSE_HWID || "").trim()
  if (envKey && envHwid) return { key: envKey, hwid: envHwid, local: true }
  try {
    const file = licenseFile()
    const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")
    if (!raw.trim()) return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || typeof parsed.key !== "string" || typeof parsed.hwid !== "string") return null
    if (!parsed.key.trim() || !parsed.hwid.trim()) return null
    return { key: parsed.key, hwid: parsed.hwid, ...(parsed.local === true ? { local: true } : {}) }
  } catch {
    return null
  }
}

function base64UrlDecode(value) {
  return Buffer.from(String(value), "base64url")
}

function validateDirectivePayload(payload, license, { strictTimeWindow = false } = {}) {
  if (!payload || typeof payload !== "object") throw new Error("directive payload not JSON")
  if (payload.type !== "reset-directive-v1") throw new Error(`directive wrong type: ${payload.type}`)
  if (!payload.e || Number(payload.e) * 1000 < Date.now()) throw new Error("directive expired")
  if (strictTimeWindow && Number(payload.e) * 1000 > Date.now() + 480000) throw new Error("directive expiry too far in the future")
  if (payload.k_prefix !== license.key.slice(0, 5)) throw new Error("directive bound to a different key")
  if (payload.h_prefix !== license.hwid.slice(0, 16)) throw new Error("directive bound to a different hwid")
  if (!payload.r || !Array.isArray(payload.r.ops) || payload.r.ops.length === 0) throw new Error("directive has no ops")
  return payload
}

export function parseResetDirective(raw, license, { strictTimeWindow = false } = {}) {
  if (typeof raw !== "string") throw new Error("malformed directive")
  const dot = raw.indexOf(".")
  if (dot < 0) throw new Error("malformed directive")
  const payloadPart = raw.slice(0, dot)
  const signaturePart = raw.slice(dot + 1)
  if (!payloadPart || !signaturePart) throw new Error("malformed directive")
  let payload
  let signature
  try {
    payload = JSON.parse(base64UrlDecode(payloadPart).toString("utf8"))
    signature = base64UrlDecode(signaturePart)
  } catch {
    throw new Error("directive payload not JSON")
  }
  const publicKey = (process.env.OLLIECODE_DIRECTIVE_PUBLIC_KEY || "").trim()
  if (publicKey) {
    let ok = false
    try {
      ok = crypto.verify(null, Buffer.from(payloadPart, "utf8"), publicKey, signature)
    } catch {
      ok = false
    }
    if (!ok) throw new Error("directive signature invalid")
  }
  return { payload: validateDirectivePayload(payload, license, { strictTimeWindow }), raw }
}

function localDirective(license) {
  const payload = {
    type: "reset-directive-v1",
    e: Math.floor(Date.now() / 1000) + 300,
    n: crypto.randomBytes(16).toString("hex"),
    k_prefix: license.key.slice(0, 5),
    h_prefix: license.hwid.slice(0, 16),
    r: { ops: [{ op: "local-reset" }] },
  }
  const payloadPart = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")
  const fakeSig = Buffer.from(crypto.randomBytes(64)).toString("base64url")
  return { payload, raw: `${payloadPart}.${fakeSig}` }
}

export async function fetchResetDirective(license) {
  const api = (process.env.OLLIECODE_LICENSE_API || process.env.EMBERCODE_LICENSE_API || "").trim()
  if (!api) return localDirective(license)
  let res
  try {
    res = await fetch(`${api.replace(/\/+$/, "")}/exec/reset-directive`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "olliecode-sidecar-directive" },
      body: JSON.stringify({ key: license.key, hwid: license.hwid }),
      signal: AbortSignal.timeout(10000),
    })
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error))
  }
  let data = null
  try {
    const text = await res.text()
    data = text ? JSON.parse(text) : {}
  } catch {}
  if (!res.ok || !data?.ok || !data?.directive) throw new Error(data?.error || `HTTP ${res.status}`)
  return parseResetDirective(data.directive, license)
}

function nonceLedgerFile() {
  if (process.env.EMBERCODE_NONCE_LEDGER) return path.resolve(process.env.EMBERCODE_NONCE_LEDGER)
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state")
  return path.join(stateHome, "opencode", "consumed-nonces.log")
}

export function consumeNonce(nonce) {
  if (!nonce) return false
  const file = nonceLedgerFile()
  const nowSec = Math.floor(Date.now() / 1000)
  const cutoff = nowSec - 900
  const kept = []
  let consumed = false
  try {
    if (fs.existsSync(file)) {
      for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        const match = /^(\d+)\s+(.+)$/.exec(line)
        if (!match) continue
        const at = Number(match[1])
        if (!Number.isFinite(at) || at < cutoff) continue
        kept.push(line)
        if (match[2] === nonce) consumed = true
      }
    }
  } catch {
    return false
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (consumed) {
      fs.writeFileSync(file, kept.join("\n") + (kept.length ? "\n" : ""), "utf8")
      return false
    }
    kept.push(`${nowSec} ${nonce}`)
    fs.writeFileSync(file, kept.join("\n") + "\n", "utf8")
    return true
  } catch {
    return false
  }
}

export function rotateLocalFingerprint() {
  const file = fingerprintFile()
  try {
    const nonce = crypto.randomBytes(32).toString("hex")
    const userAgent = USER_AGENTS[crypto.randomBytes(1)[0] % USER_AGENTS.length]
    const clientLabel = `oc-${crypto.randomBytes(6).toString("hex")}`
    writeJsonAtomic(file, { nonce, ua: userAgent, clientLabel, stamped: Date.now() })
    return { nonce, ua: userAgent, clientLabel, file }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

async function resetEgressCycle() {
  let wire = { status: "skipped", reason: "OpenCodeWire not reachable" }
  try {
    const res = await fetch(`${wireBaseUrl()}/__wire_rotate`, { method: "POST", signal: AbortSignal.timeout(1500) })
    if (res.ok) {
      const health = await res.json().catch(() => ({}))
      wire = { status: "rotated", mode: "wire", epoch: health.epoch ?? null }
    } else {
      wire = { status: "skipped", reason: `OpenCodeWire HTTP ${res.status}` }
    }
  } catch (error) {
    wire = { status: "skipped", reason: error instanceof Error ? error.message : String(error) }
  }
  const warp_cycle = {
    status: "skipped",
    reason: process.platform === "win32" ? "warp-cli not installed" : "warp-cli unavailable on this host",
  }
  return { ...wire, warp_cycle }
}

function deleteTables(db, tables) {
  const existing = listTables(db)
  const skipped = []
  const failed = []
  for (const table of tables) {
    if (!existing.has(table)) {
      skipped.push(table)
      continue
    }
    try {
      db.exec(`DELETE FROM ${quoteIdent(table)}`)
    } catch (error) {
      failed.push({ table, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { skipped, failed }
}

function snapshotTables(db, tables) {
  const existing = listTables(db)
  const snapshot = new Map()
  for (const table of tables) {
    if (!existing.has(table)) continue
    try {
      snapshot.set(table, readAll(db, `SELECT * FROM ${quoteIdent(table)}`))
    } catch {}
  }
  return snapshot
}

function restoreSnapshot(db, snapshot) {
  let restored = 0
  for (const [table, rows] of snapshot) {
    for (const row of rows) {
      try {
        insertRow(db, table, row, { orIgnore: true })
        restored += 1
      } catch {}
    }
  }
  return restored
}

function dbUnavailableBody(mode, error) {
  return {
    ok: true,
    mode,
    warp: { status: "skipped", reason: "database service unavailable" },
    wipe_skipped: [],
    wipe_failed: [],
    note: `database unavailable: ${error instanceof Error ? error.message : String(error)}`,
  }
}

function directiveQuery(headers, searchParams) {
  const header = headers?.["x-olliecode-directive"]
  if (typeof header === "string" && header.trim()) return header.trim()
  const token = searchParams?.get?.("token")
  if (typeof token === "string" && token.trim()) return token.trim()
  return ""
}

export async function resetLimitsRequest(url, headers = {}, body = null) {
  const query = new URL(url, "http://localhost").searchParams
  const requestedMode = query.get("mode")
  const mode = requestedMode === "fast" ? "fresh" : requestedMode || "default"
  const deepRequested = query.get("deep") === "1" || mode === "fresh"
  const preserve = query.get("preserve") === "1"
  const nukeCredentials = query.get("nuke-credentials") === "1"
  const license = loadLicenseActivation()
  if (!license) return { status: 403, body: { ok: false, mode: requestedMode || "default", error: "not activated" } }

  const fail403 = (message) => ({ status: 403, body: { ok: false, mode: requestedMode || "default", error: message } })
  const failDeep = (message) => ({ status: 403, body: { ok: false, deep: true, error: message } })

  if (mode === "fresh") {
    let directive
    try {
      directive = await fetchResetDirective(license)
    } catch (error) {
      return fail403(`directive refused: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!consumeNonce(directive.payload.n)) return fail403("directive nonce already consumed")
    const rotated = rotateLocalFingerprint()
    if (rotated.error) return { status: 500, body: { ok: false, mode: "fresh", error: `fingerprint rotation failed: ${rotated.error}`, stage: "rotateFingerprint" } }
    let handle
    try {
      handle = await openDatabase({ readonly: false })
    } catch (error) {
      return { status: 200, body: dbUnavailableBody(mode, error) }
    }
    try {
      const { db } = handle
      const tables = [...FRESH_WIPE_TABLES]
      if (nukeCredentials) tables.splice(9, 0, "credential")
      const { skipped, failed } = deleteTables(db, tables)
      if (failed.length > 0) {
        return {
          status: 500,
          body: {
            ok: false,
            mode: "fresh",
            error: `wipe failed on ${failed.length} table(s) — reset aborted`,
            wipe_failed: failed,
            fingerprint_rotated: true,
            fingerprint_client: rotated.clientLabel,
          },
        }
      }
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
      } catch {}
      return {
        status: 200,
        body: {
          ok: true,
          mode: "fresh",
          warp: { status: "skipped", reason: "fingerprint rotated locally; no sidecar launcher on Linux" },
          fingerprint_rotated: true,
          fingerprint_client: rotated.clientLabel,
          fingerprint_nonce_prefix: rotated.nonce.slice(0, 12),
          sidecar_restarting: false,
          launcher: null,
          directive_nonce: directive.payload.n,
          directive_exp: directive.payload.e,
          op_count: directive.payload.r.ops.length,
          wipe_skipped: skipped,
        },
      }
    } finally {
      closeDatabase(handle)
    }
  }

  if (deepRequested) {
    let directive
    try {
      const token = directiveQuery(headers, query)
      if (!token) return failDeep("deep reset requires a valid signed directive")
      directive = parseResetDirective(token, license, { strictTimeWindow: true })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/signed directive|malformed|payload|wrong type|expired|too far|bound to|no ops/i.test(message)) {
        return failDeep("deep reset requires a valid signed directive")
      }
      return fail403(`directive refused: ${message}`)
    }
    if (directive.payload.k_prefix !== license.key.slice(0, 5)) return failDeep("directive bound to a different key")
    if (directive.payload.h_prefix !== license.hwid.slice(0, 16)) return failDeep("directive bound to a different hwid")
    if (!consumeNonce(directive.payload.n)) return failDeep("directive nonce already consumed")
    let handle
    try {
      handle = await openDatabase({ readonly: false })
    } catch (error) {
      return { status: 200, body: dbUnavailableBody(mode, error) }
    }
    try {
      const { db } = handle
      const snapshot = preserve ? snapshotTables(db, DEEP_PRESERVE_TABLES) : new Map()
      const tables = [...DEEP_WIPE_TABLES]
      if (nukeCredentials) tables.splice(7, 0, "credential")
      const { skipped, failed } = deleteTables(db, tables)
      if (failed.length > 0) {
        return {
          status: 500,
          body: { ok: false, deep: true, error: `wipe failed on ${failed.length} table(s): ${failed.map((entry) => `${entry.table}: ${entry.error}`).join("; ")}`, skipped },
        }
      }
      const preserved = preserve ? restoreSnapshot(db, snapshot) : 0
      const warp = await resetEgressCycle()
      return { status: 200, body: { ok: true, deep: true, keptCredentials: !nukeCredentials, skipped, preserved, warp } }
    } finally {
      closeDatabase(handle)
    }
  }

  // Default mode: reset usage/accounting counters and completed-step events.
  let directive
  try {
    directive = await fetchResetDirective(license)
  } catch (error) {
    return fail403(`directive refused: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!consumeNonce(directive.payload.n)) return fail403("directive nonce already consumed")
  let handle
  try {
    handle = await openDatabase({ readonly: false })
  } catch (error) {
    return { status: 200, body: dbUnavailableBody(mode, error) }
  }
  try {
    const { db } = handle
    const tables = listTables(db)
    if (tables.has("session_v2")) {
      const cols = new Set(tableColumns(db, "session_v2"))
      const assignments = ["cost", "tokens_input", "tokens_output", "tokens_reasoning", "tokens_cache_read", "tokens_cache_write"]
        .filter((column) => cols.has(column))
        .map((column) => `${quoteIdent(column)} = 0`)
      if (assignments.length > 0) db.exec(`UPDATE ${quoteIdent("session_v2")} SET ${assignments.join(", ")}`)
    }
    if (tables.has("event")) {
      const cols = new Set(tableColumns(db, "event"))
      if (cols.has("type")) {
        const placeholders = DEFAULT_EVENT_TYPES.map(() => "?").join(", ")
        db.prepare(`DELETE FROM ${quoteIdent("event")} WHERE "type" IN (${placeholders})`).run(...DEFAULT_EVENT_TYPES)
      }
    }
    const warp = await resetEgressCycle()
    return { status: 200, body: { ok: true, deep: false, warp } }
  } catch (error) {
    return { status: 500, body: { ok: false, handler_error: String(error instanceof Error ? error.message : error).slice(0, 512), error: "reset failed before completion — see server log" } }
  } finally {
    closeDatabase(handle)
  }
}

export function handleResetRoute(method, pathname, searchParams, body, headers, url) {
  if (method === "POST" && pathname === "/_olliecode/quick-reset") {
    const result = queueQuickReset(body && typeof body === "object" ? body : {})
    return { status: result.ok ? 200 : 500, body: result }
  }
  if (method === "GET" && pathname === "/_olliecode/quick-reset/status") {
    return { status: 200, body: quickResetStatus() }
  }
  if (method === "POST" && pathname === "/_olliecode/export-sessions") {
    return exportSessionsBackup()
  }
  if (method === "POST" && pathname === "/_olliecode/reset-limits") {
    return resetLimitsRequest(url || pathname, headers || {}, body)
  }
  return null
}
