// EmberCode — OpenCode/Rune SQLite helpers shared by chats, backups and reset.
// Node's built-in node:sqlite is used lazily so older Node runtimes can still
// load the plugin without opening a database.

import fs from "node:fs"
import path from "node:path"
import { opencodeDataDir } from "./state-paths.mjs"

export function resolveDbPath() {
  if (process.env.EMBERCODE_DB) return path.resolve(process.env.EMBERCODE_DB)
  const dir = opencodeDataDir()
  const candidates = ["opencode-next.db", "opencode-local.db", "opencode.db"]
  for (const name of candidates) {
    const file = path.join(dir, name)
    if (fs.existsSync(file)) return file
  }
  return path.join(dir, "opencode-next.db")
}

export function dbFileExists() {
  try {
    return fs.statSync(resolveDbPath()).isFile()
  } catch {
    return false
  }
}

export async function openDatabase({ readonly = false, create = false } = {}) {
  const file = resolveDbPath()
  if (!fs.existsSync(file)) {
    if (!create || readonly) throw new Error(`database not found: ${file}`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
  }
  let sqlite
  try {
    sqlite = await import("node:sqlite")
  } catch (error) {
    throw new Error(`node:sqlite is unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  const db = new sqlite.DatabaseSync(file, { readOnly: readonly })
  if (!readonly) {
    try {
      db.exec("PRAGMA busy_timeout = 5000")
    } catch {}
  }
  return { db, file }
}

export function closeDatabase(handle) {
  try {
    handle?.db?.close()
  } catch {}
}

export function listTables(db) {
  try {
    return new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => String(row.name)),
    )
  } catch {
    return new Set()
  }
}

export function tableColumns(db, table) {
  try {
    const escaped = String(table).replace(/"/g, '""')
    return db
      .prepare(`PRAGMA table_info("${escaped}")`)
      .all()
      .map((row) => String(row.name))
  } catch {
    return []
  }
}

export function tableExists(db, table) {
  return listTables(db).has(table)
}

export function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`
}

export function readAll(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params).map((row) => ({ ...row }))
  } catch {
    return []
  }
}

export function readOne(db, sql, params = []) {
  try {
    const row = db.prepare(sql).get(...params)
    return row ? { ...row } : null
  } catch {
    return null
  }
}

export function runSql(db, sql, params = []) {
  return db.prepare(sql).run(...params)
}

export function execSql(db, sql) {
  db.exec(sql)
}

export function detectSchema(tables) {
  const set = tables instanceof Set ? tables : new Set(tables || [])
  if (set.has("session_v2") && set.has("session_message")) return { schema: "v2", sessionTable: "session_v2", messageTable: "session_message", partTable: set.has("session_part") ? "session_part" : null }
  if (set.has("session") && set.has("message")) return { schema: "v1", sessionTable: "session", messageTable: "message", partTable: set.has("part") ? "part" : null }
  return null
}

export function detectSchemaForFile(file) {
  let db
  try {
    const sqlite = requireSqliteSync()
    db = new sqlite.DatabaseSync(file, { readOnly: true })
    const detected = detectSchema(listTables(db))
    return detected ? detected.schema : null
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

// Small synchronous loader used only when a file must be inspected synchronously.
import { createRequire } from "node:module"
const require = createRequire(import.meta.url)
function requireSqliteSync() {
  return require("node:sqlite")
}

// Values returned from SQLite are made JSON-safe (BLOBs become a tagged base64
// object and restore back to Uint8Array when imported).
export function encodeValue(value) {
  if (typeof value === "bigint") return { __embercodeBigInt: value.toString() }
  if (value instanceof Uint8Array) return { __embercodeB64: Buffer.from(value).toString("base64") }
  if (value instanceof ArrayBuffer) return { __embercodeB64: Buffer.from(new Uint8Array(value)).toString("base64") }
  if (Array.isArray(value)) return value.map(encodeValue)
  if (value && typeof value === "object") {
    const out = {}
    for (const [key, entry] of Object.entries(value)) out[key] = encodeValue(entry)
    return out
  }
  return value
}

export function decodeValue(value) {
  if (Array.isArray(value)) return value.map(decodeValue)
  if (value && typeof value === "object") {
    if (typeof value.__embercodeB64 === "string" && Object.keys(value).length === 1) {
      return new Uint8Array(Buffer.from(value.__embercodeB64, "base64"))
    }
    if (typeof value.__embercodeBigInt === "string" && Object.keys(value).length === 1) {
      try {
        return BigInt(value.__embercodeBigInt)
      } catch {
        return value.__embercodeBigInt
      }
    }
    const out = {}
    for (const [key, entry] of Object.entries(value)) out[key] = decodeValue(entry)
    return out
  }
  return value
}

export function encodeRow(row) {
  const out = {}
  for (const [key, value] of Object.entries(row || {})) out[key] = encodeValue(value)
  return out
}

export function insertRow(db, table, row, { orIgnore = false } = {}) {
  const available = new Set(tableColumns(db, table))
  const keys = Object.keys(row || {}).filter((key) => available.has(key))
  if (keys.length === 0) throw new Error(`no matching columns for ${table}`)
  const sql = `INSERT ${orIgnore ? "OR IGNORE " : ""}INTO ${quoteIdent(table)} (${keys.map(quoteIdent).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`
  const values = keys.map((key) => {
    const value = decodeValue(row[key])
    return value === undefined ? null : value
  })
  return db.prepare(sql).run(...values)
}

export function parseJsonColumn(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}
