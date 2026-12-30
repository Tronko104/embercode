// EmberCode — chat database export/import and /_olliecode/chats/* routes.
// Supports both OpenCode V2 (session_v2/session_message/session_part) and the
// legacy V1 (session/message/part) SQLite schemas and the
// "oobliterated-chats-v1" JSON interchange format.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import {
  closeDatabase,
  detectSchema,
  encodeRow,
  insertRow,
  listTables,
  openDatabase,
  parseJsonColumn,
  quoteIdent,
  readAll,
  resolveDbPath,
  tableColumns,
} from "./db.mjs"
import { downloadsDir, opencodeDataDir, sessionBackupsDir } from "./state-paths.mjs"

export const CHATS_FORMAT = "oobliterated-chats-v1"
const MAX_JSON_BYTES = 536870912

async function openAt(file, { readonly = false } = {}) {
  const sqlite = await import("node:sqlite")
  const db = new sqlite.DatabaseSync(file, { readOnly: readonly })
  if (!readonly) {
    try {
      db.exec("PRAGMA busy_timeout = 5000")
    } catch {}
  }
  return db
}

function pathKey(file) {
  return path.resolve(file).toLowerCase()
}

function sourceLabel(file, schema) {
  const base = path.basename(file).toLowerCase()
  if (path.basename(path.dirname(file)).toLowerCase() === "session-backups") return `Session Backup (${path.basename(file)})`
  if (base === "opencode.db") return schema === "v1" ? "OpenCode (Legacy V1)" : "OpenCode (Main DB)"
  if (base === "opencode-local.db") return "olliEcode / oobliterated (Local DB)"
  if (base === "opencode-next.db") return "OpenCode / olliEcode (Next DB)"
  if (base.startsWith("opencode-")) return `OpenCode (${path.basename(file)})`
  return path.basename(file)
}

function sourceDirs() {
  const dirs = new Set()
  const home = os.homedir()
  dirs.add(path.join(home, ".local", "share", "opencode"))
  if (process.env.LOCALAPPDATA) dirs.add(path.join(process.env.LOCALAPPDATA, "opencode"))
  if (process.env.XDG_DATA_HOME) dirs.add(path.join(process.env.XDG_DATA_HOME, "opencode"))
  dirs.add(opencodeDataDir())
  if (process.env.EMBERCODE_CHATS_DIRS) {
    for (const entry of process.env.EMBERCODE_CHATS_DIRS.split(path.delimiter)) {
      if (entry.trim()) dirs.add(path.resolve(entry.trim()))
    }
  }
  return [...dirs]
}

function discoverDbFiles() {
  const files = []
  const seen = new Set()
  const add = (file) => {
    const key = pathKey(file)
    if (seen.has(key)) return
    seen.add(key)
    files.push(path.resolve(file))
  }
  for (const dir of sourceDirs()) {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const lower = entry.name.toLowerCase()
      if (!lower.endsWith(".db") && !lower.endsWith(".sqlite")) continue
      add(path.join(dir, entry.name))
    }
    const backupDir = path.join(dir, "session-backups")
    let backups
    try {
      backups = fs.readdirSync(backupDir, { withFileTypes: true })
    } catch {
      backups = []
    }
    const recent = backups
      .filter((entry) => entry.isFile() && (entry.name.toLowerCase().endsWith(".db") || entry.name.toLowerCase().endsWith(".sqlite")))
      .map((entry) => {
        const full = path.join(backupDir, entry.name)
        let mtime = 0
        try {
          mtime = fs.statSync(full).mtimeMs
        } catch {}
        return { full, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 12)
    for (const backup of recent) add(backup.full)
  }
  return files
}

async function inspectSource(file, existingIds) {
  let db
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size === 0) return null
    db = await openAt(file, { readonly: true })
    const detected = detectSchema(listTables(db))
    if (!detected) return null
    const rows = readAll(db, `SELECT id FROM ${quoteIdent(detected.sessionTable)}`)
    let newSessions = 0
    for (const row of rows) if (row.id && !existingIds.has(String(row.id))) newSessions += 1
    return {
      id: pathKey(file),
      path: path.resolve(file),
      name: path.basename(file),
      label: sourceLabel(file, detected.schema),
      schema: detected.schema,
      sizeBytes: stat.size,
      modifiedMs: Math.round(stat.mtimeMs),
      totalSessions: rows.length,
      newSessions,
      alreadyImported: Math.max(0, rows.length - newSessions),
    }
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

function readExistingSessionIds(db, detected) {
  return new Set(readAll(db, `SELECT id FROM ${quoteIdent(detected.sessionTable)}`).map((row) => String(row.id)))
}

function timestampSuffix(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function numberOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string" && value.trim()) {
    if (/^\d+$/.test(value.trim())) return Number(value.trim())
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function timeValue(time, key) {
  if (!time || typeof time !== "object") return numberOrNull(time)
  return numberOrNull(time[key])
}

function sessionInfoFromRow(row, schema) {
  const dir = row.directory ?? row.location_directory ?? "/"
  const created = numberOrNull(row.time_created) ?? 0
  const updated = numberOrNull(row.time_updated) ?? created
  const archived = numberOrNull(row.time_archived)
  const info = {
    id: String(row.id),
    parentID: row.parent_id ?? row.parentID ?? null,
    projectID: row.project_id ?? row.projectID ?? "global",
    title: row.title ?? null,
    directory: dir,
    location: { directory: dir },
    version: row.version ?? null,
    time: {
      created,
      updated,
      ...(archived !== null ? { archived } : {}),
    },
    metadata: parseJsonColumn(row.metadata),
  }
  if (row.slug !== undefined) info.slug = row.slug
  if (row.agent !== undefined) info.agent = row.agent
  if (row.model !== undefined) info.model = row.model
  if (row.share_url !== undefined) info.shareURL = row.share_url
  if (row.summary_additions !== undefined) info.summaryAdditions = row.summary_additions
  if (row.summary_deletions !== undefined) info.summaryDeletions = row.summary_deletions
  if (row.summary_files !== undefined) info.summaryFiles = row.summary_files
  if (row.summary_diffs !== undefined) info.summaryDiffs = parseJsonColumn(row.summary_diffs)
  if (row.revert !== undefined) info.revert = parseJsonColumn(row.revert)
  if (row.permission !== undefined) info.permission = parseJsonColumn(row.permission)
  return info
}

function messageFromRow(row, parts, schema) {
  const data = parseJsonColumn(row.data)
  const dataObj = data && typeof data === "object" && !Array.isArray(data) ? data : {}
  const { id: _ignoredId, type: _ignoredType, time: dataTime, ...rest } = dataObj
  const created = numberOrNull(row.time_created) ?? timeValue(dataTime, "created") ?? 0
  const updated = numberOrNull(row.time_updated) ?? timeValue(dataTime, "updated") ?? created
  const message = {
    ...rest,
    id: String(row.id),
    type: row.type ?? dataObj.type ?? dataObj.role ?? "user",
    time: { created, updated },
  }
  if (parts.length > 0) message.parts = parts
  return message
}

function partFromRow(row, schema) {
  const data = parseJsonColumn(row.data)
  const dataObj = data && typeof data === "object" && !Array.isArray(data) ? data : {}
  const created = numberOrNull(row.time_created) ?? 0
  const updated = numberOrNull(row.time_updated) ?? created
  return {
    ...dataObj,
    id: String(row.id),
    ...(row.message_id !== undefined ? { messageID: row.message_id } : {}),
    ...(row.session_id !== undefined ? { sessionID: row.session_id } : {}),
    type: row.type ?? dataObj.type ?? "text",
    ...(row.ordinal !== undefined ? { ordinal: row.ordinal } : {}),
    time: { created, updated },
  }
}

function readSessionDetails(db, detected, sessionId) {
  const schema = detected.schema
  const messageTable = detected.messageTable
  const messageCols = tableColumns(db, messageTable)
  const order = messageCols.includes("seq") ? 'ORDER BY "seq" ASC' : "ORDER BY rowid ASC"
  const messageRows = messageCols.includes("session_id") ? readAll(db, `SELECT * FROM ${quoteIdent(messageTable)} WHERE "session_id" = ? ${order}`, [sessionId]) : []
  let partMap = new Map()
  if (detected.partTable) {
    const partCols = tableColumns(db, detected.partTable)
    const partOrder = partCols.includes("message_id")
      ? partCols.includes("ordinal")
        ? 'ORDER BY "message_id" ASC, "ordinal" ASC'
        : 'ORDER BY "message_id" ASC, rowid ASC'
      : "ORDER BY rowid ASC"
    const partRows = partCols.includes("session_id")
      ? readAll(db, `SELECT * FROM ${quoteIdent(detected.partTable)} WHERE "session_id" = ? ${partOrder}`, [sessionId])
      : []
    partMap = new Map()
    for (const row of partRows) {
      const key = row.message_id !== undefined ? String(row.message_id) : ""
      if (!key) continue
      if (!partMap.has(key)) partMap.set(key, [])
      partMap.get(key).push(partFromRow(row, schema))
    }
  }
  const rawParts = detected.partTable && tableColumns(db, detected.partTable).includes("session_id")
    ? readAll(db, `SELECT * FROM ${quoteIdent(detected.partTable)} WHERE "session_id" = ?`, [sessionId])
    : []
  const messages = messageRows.map((row) => messageFromRow(row, partMap.get(String(row.id)) || [], schema))
  return { messageRows, rawParts, messages }
}

function redactText(label, id, value) {
  if (typeof value !== "string") return value
  return value.trim() ? `[redacted:${label}:${id}]` : value
}

function redactDeep(value, id) {
  if (typeof value === "string") return value.trim() ? `[redacted:text:${id}]` : value
  if (Array.isArray(value)) return value.map((entry) => redactDeep(entry, id))
  if (value && typeof value === "object") {
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      if (["id", "type", "time", "messageID", "sessionID", "ordinal", "mime", "filename"].includes(key)) out[key] = entry
      else out[key] = redactDeep(entry, id)
    }
    return out
  }
  return value
}

function sanitizeSession(session) {
  const id = String(session.info?.id || "session")
  const info = { ...(session.info || {}) }
  if (info.title !== undefined && info.title !== null) info.title = redactText("session-title", id, info.title)
  if (info.metadata && typeof info.metadata === "object" && Object.keys(info.metadata).length > 0) info.metadata = { redacted: `session-metadata:${id}` }
  const redactedDirectory = `/[redacted:session-directory:${id}]`
  if (info.location && typeof info.location === "object") info.location = { ...info.location, directory: redactedDirectory }
  if (info.directory !== undefined && info.directory !== null) info.directory = redactedDirectory
  if (info.revert && Array.isArray(info.revert.files)) {
    info.revert = {
      ...info.revert,
      files: info.revert.files.map((file, index) => ({
        ...file,
        file: redactText("revert-file", String(index), file.file),
        patch: redactText("revert-patch", String(index), file.patch),
      })),
    }
  }
  const messages = (Array.isArray(session.messages) ? session.messages : []).map((raw) => {
    const message = { ...raw }
    const messageId = String(message.id || "message")
    if (message.metadata && typeof message.metadata === "object" && Object.keys(message.metadata).length > 0) {
      message.metadata = { redacted: `message-metadata:${messageId}` }
    }
    if (typeof message.text === "string") message.text = redactText("text", messageId, message.text)
    if (Array.isArray(message.files)) {
      message.files = message.files.map((file, index) => ({
        ...file,
        data: "",
        source: { type: "inline" },
        ...(file.name !== undefined ? { name: redactText("file-name", String(index), file.name) } : {}),
        ...(file.description !== undefined ? { description: redactText("file-description", String(index), file.description) } : {}),
        ...(file.mention ? { mention: { ...file.mention, text: redactText("file-mention", String(index), file.mention.text) } } : {}),
      }))
    }
    if (Array.isArray(message.agents)) {
      message.agents = message.agents.map((agent, index) => ({
        ...agent,
        name: redactText("agent-name", String(index), agent.name),
        ...(agent.mention ? { mention: { ...agent.mention, text: redactText("agent-mention", String(index), agent.mention.text) } } : {}),
      }))
    }
    if (Array.isArray(message.skills)) {
      message.skills = message.skills.map((skill, index) => ({
        ...skill,
        name: redactText("skill-name", String(index), skill.name),
        ...(skill.mention ? { mention: { ...skill.mention, text: redactText("skill-mention", String(index), skill.mention.text) } } : {}),
      }))
    }
    for (const key of ["content", "parts", "input", "output", "patch", "summary", "result", "arguments"]) {
      if (message[key] !== undefined) message[key] = redactDeep(message[key], messageId)
    }
    return message
  })
  return { ...session, info, messages }
}

function collectProjects(db, projectIds, sanitize = false) {
  if (!tableColumns(db, "project").length) return []
  if (projectIds.size === 0) return []
  const placeholders = [...projectIds].map(() => "?").join(", ")
  const rows = readAll(db, `SELECT * FROM "project" WHERE "id" IN (${placeholders})`, [...projectIds])
  return rows.map((row) => encodeRow(row))
}

export function sessionTransferTopoSort(items) {
  const map = new Map(items.map((item) => [item.id, item]))
  const done = new Set()
  const visiting = new Set()
  const out = []
  const visit = (item) => {
    if (!item || done.has(item.id) || visiting.has(item.id)) return
    visiting.add(item.id)
    if (item.parent_id && item.parent_id !== item.id) {
      const parent = map.get(item.parent_id)
      if (parent) visit(parent)
    }
    visiting.delete(item.id)
    done.add(item.id)
    out.push(item)
  }
  for (const item of items) visit(item)
  return out
}

async function collectSessionsForExport(db, detected, { scope, sessionIds, includeArchived, sanitize }) {
  const selected = scope === "selected" && Array.isArray(sessionIds) && sessionIds.length > 0 ? new Set(sessionIds.map(String)) : null
  const sessionCols = tableColumns(db, detected.sessionTable)
  const order = sessionCols.includes("time_created") ? 'ORDER BY "time_created" ASC' : "ORDER BY rowid ASC"
  let rows = readAll(db, `SELECT * FROM ${quoteIdent(detected.sessionTable)} ${order}`)
  rows = rows.filter((row) => {
    const id = String(row.id)
    if (selected && !selected.has(id)) return false
    if (!includeArchived && row.time_archived !== null && row.time_archived !== undefined) return false
    return true
  })
  const sessions = []
  const skippedRows = []
  const projectIds = new Set()
  for (const row of rows) {
    try {
      const id = String(row.id)
      const details = readSessionDetails(db, detected, id)
      const raw = {
        info: sessionInfoFromRow(row, detected.schema),
        messages: details.messages,
      }
      const projectID = raw.info.projectID ? String(raw.info.projectID) : "global"
      projectIds.add(projectID)
      let exported = sanitize ? sanitizeSession(raw) : raw
      if (!sanitize) {
        Object.defineProperty(exported, "__embercodeRows", {
          value: {
            schema: detected.schema,
            session: encodeRow(row),
            messages: details.messageRows.map(encodeRow),
            parts: details.rawParts.map(encodeRow),
          },
          enumerable: true,
          configurable: true,
          writable: true,
        })
      }
      sessions.push(exported)
    } catch (error) {
      skippedRows.push(`${row.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { sessions, skippedRows, projectIds }
}

export async function exportChats(body = {}) {
  let handle
  try {
    handle = await openDatabase({ readonly: true })
  } catch (error) {
    throw new Error(`database service unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    const { db } = handle
    const detected = detectSchema(listTables(db))
    if (!detected) throw new Error("current database has no OpenCode chat tables")
    const payload = body && typeof body === "object" ? body : {}
    const scope = payload.scope === "selected" ? "selected" : "all"
    const sessionIds = Array.isArray(payload.sessionIds) ? payload.sessionIds.filter((entry) => typeof entry === "string") : undefined
    const includeArchived = payload.includeArchived !== false
    const sanitize = Boolean(payload.sanitize)
    const outputDir = typeof payload.outputDir === "string" && payload.outputDir.trim() ? path.resolve(payload.outputDir.trim()) : downloadsDir()
    const { sessions, skippedRows, projectIds } = await collectSessionsForExport(db, detected, {
      scope,
      sessionIds,
      includeArchived,
      sanitize,
    })
    const projects = collectProjects(db, projectIds, sanitize)
    const doc = {
      format: CHATS_FORMAT,
      version: 1,
      exportedAt: new Date().toISOString(),
      appVersion: "1.0.0",
      projects,
      sessions,
    }
    fs.mkdirSync(outputDir, { recursive: true })
    const stamp = timestampSuffix(new Date())
    const selectedSingle = scope === "selected" && sessionIds && sessionIds.length === 1
    const filename = selectedSingle ? `oobliterated-chat-${stamp}.json` : `oobliterated-chats-${stamp}.json`
    const target = path.join(outputDir, filename)
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
    const text = JSON.stringify(doc, null, 2)
    fs.writeFileSync(tmp, text, "utf8")
    fs.renameSync(tmp, target)
    return {
      ok: true,
      path: target,
      bytes: Buffer.byteLength(text, "utf8"),
      sessionCount: sessions.length,
      projectCount: projects.length,
      skipped: skippedRows.length,
      errors: skippedRows.slice(0, 20),
    }
  } finally {
    closeDatabase(handle)
  }
}

async function ensureTargetSchema(db) {
  let detected = detectSchema(listTables(db))
  if (detected) return detected
  db.exec(`
    CREATE TABLE IF NOT EXISTS "session_v2" (
      "id" TEXT PRIMARY KEY,
      "project_id" TEXT,
      "workspace_id" TEXT,
      "parent_id" TEXT,
      "fork_session_id" TEXT,
      "fork_boundary" TEXT,
      "slug" TEXT,
      "directory" TEXT,
      "path" TEXT,
      "title" TEXT,
      "version" TEXT,
      "share_url" TEXT,
      "summary_additions" INTEGER,
      "summary_deletions" INTEGER,
      "summary_files" INTEGER,
      "summary_diffs" TEXT,
      "metadata" TEXT,
      "cost" REAL DEFAULT 0,
      "tokens_input" INTEGER DEFAULT 0,
      "tokens_output" INTEGER DEFAULT 0,
      "tokens_reasoning" INTEGER DEFAULT 0,
      "tokens_cache_read" INTEGER DEFAULT 0,
      "tokens_cache_write" INTEGER DEFAULT 0,
      "revert" TEXT,
      "permission" TEXT,
      "agent" TEXT,
      "model" TEXT,
      "time_created" INTEGER,
      "time_updated" INTEGER,
      "time_busy" INTEGER,
      "time_idle" INTEGER,
      "time_viewed" INTEGER,
      "idle_outcome" TEXT,
      "time_compacting" INTEGER,
      "time_archived" INTEGER,
      "time_suspended" INTEGER,
      "resume_attempts" INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS "session_message" (
      "id" TEXT PRIMARY KEY,
      "session_id" TEXT,
      "type" TEXT,
      "seq" INTEGER,
      "time_created" INTEGER,
      "time_updated" INTEGER,
      "data" TEXT
    );
    CREATE TABLE IF NOT EXISTS "session_part" (
      "id" TEXT PRIMARY KEY,
      "session_id" TEXT,
      "message_id" TEXT,
      "ordinal" INTEGER,
      "type" TEXT,
      "time_created" INTEGER,
      "time_updated" INTEGER,
      "data" TEXT
    );
    CREATE TABLE IF NOT EXISTS "project" (
      "id" TEXT PRIMARY KEY,
      "worktree" TEXT,
      "vcs" TEXT,
      "name" TEXT,
      "icon_url" TEXT,
      "icon_url_override" TEXT,
      "icon_color" TEXT,
      "time_created" INTEGER,
      "time_updated" INTEGER,
      "time_initialized" INTEGER,
      "time_active" INTEGER,
      "sandboxes" TEXT
    );
  `)
  detected = detectSchema(listTables(db))
  if (!detected) throw new Error("could not initialize chat database schema")
  return detected
}

function jsonOrNull(value) {
  if (value === undefined || value === null) return null
  if (typeof value === "string") return value
  return JSON.stringify(value)
}

function normalizePartForInsert(part, messageId, sessionId, index, messageTime) {
  const obj = part && typeof part === "object" ? { ...part } : { text: String(part ?? "") }
  const partId = typeof obj.id === "string" && obj.id ? obj.id : `${messageId}-p${index}`
  const partType = typeof obj.type === "string" && obj.type ? obj.type : "text"
  const time = obj.time && typeof obj.time === "object" ? obj.time : {}
  const created = numberOrNull(time.created) ?? messageTime.created ?? Date.now()
  const updated = numberOrNull(time.updated) ?? messageTime.updated ?? created
  const { id: _id, messageID: _messageID, sessionID: _sessionID, type: _type, ordinal: _ordinal, time: _time, ...rest } = obj
  return {
    id: partId,
    message_id: messageId,
    session_id: sessionId,
    ordinal: typeof obj.ordinal === "number" ? obj.ordinal : index,
    type: partType,
    time_created: created,
    time_updated: updated,
    data: JSON.stringify(rest),
  }
}

function buildTargetRows(entry, targetSchema, { targetDirectory, existingIds, importedIds }) {
  const info = entry.info && typeof entry.info === "object" ? entry.info : {}
  const id = String(info.id)
  const rawParent = info.parentID ?? info.parent_id ?? null
  const parentID = rawParent && (existingIds.has(String(rawParent)) || importedIds.has(String(rawParent))) ? String(rawParent) : null
  const created = numberOrNull(info.time?.created ?? info.time_created) ?? Date.now()
  const updated = numberOrNull(info.time?.updated ?? info.time_updated) ?? created
  const archived = numberOrNull(info.time?.archived ?? info.time_archived)
  const directory = targetDirectory || info.location?.directory || info.directory || os.homedir()
  const messages = Array.isArray(entry.messages) ? entry.messages : []
  const out = { session: null, messages: [], parts: [], schema: targetSchema.schema }
  if (targetSchema.schema === "v2") {
    out.session = {
      id,
      project_id: info.projectID ?? info.project_id ?? "global",
      workspace_id: null,
      parent_id: parentID,
      fork_session_id: null,
      fork_boundary: null,
      slug: typeof info.slug === "string" && info.slug ? info.slug : id.slice(-8),
      directory: String(directory),
      path: null,
      title: typeof info.title === "string" ? info.title : null,
      version: typeof info.version === "string" && info.version ? info.version : "v1-imported",
      share_url: typeof info.shareURL === "string" ? info.shareURL : typeof info.share_url === "string" ? info.share_url : null,
      summary_additions: typeof info.summaryAdditions === "number" ? info.summaryAdditions : null,
      summary_deletions: typeof info.summaryDeletions === "number" ? info.summaryDeletions : null,
      summary_files: typeof info.summaryFiles === "number" ? info.summaryFiles : null,
      summary_diffs: jsonOrNull(info.summaryDiffs ?? null),
      metadata: jsonOrNull(info.metadata ?? null),
      cost: 0,
      tokens_input: 0,
      tokens_output: 0,
      tokens_reasoning: 0,
      tokens_cache_read: 0,
      tokens_cache_write: 0,
      revert: jsonOrNull(info.revert ?? null),
      permission: jsonOrNull(info.permission ?? null),
      agent: typeof info.agent === "string" ? info.agent : null,
      model: jsonOrNull(info.model ?? null),
      time_created: created,
      time_updated: updated,
      time_busy: null,
      time_idle: null,
      time_viewed: null,
      idle_outcome: null,
      time_compacting: null,
      time_archived: archived,
      time_suspended: null,
      resume_attempts: 0,
    }
  } else {
    out.session = {
      id,
      project_id: info.projectID ?? info.project_id ?? "global",
      parent_id: parentID,
      slug: typeof info.slug === "string" && info.slug ? info.slug : id.slice(-8),
      directory: String(directory),
      title: typeof info.title === "string" ? info.title : null,
      version: typeof info.version === "string" && info.version ? info.version : "v1-imported",
      time_created: created,
      time_updated: updated,
      time_archived: archived,
    }
  }
  messages.forEach((rawMessage, index) => {
    const message = rawMessage && typeof rawMessage === "object" ? rawMessage : {}
    const messageId = typeof message.id === "string" && message.id ? message.id : `${id}-m${index + 1}`
    const type = message.type ?? message.role ?? "user"
    const mt = message.time && typeof message.time === "object" ? message.time : {}
    const mCreated = numberOrNull(mt.created ?? message.time_created) ?? updated
    const mUpdated = numberOrNull(mt.updated ?? message.time_updated) ?? mCreated
    const { id: _id, type: _type, role: _role, time: _time, parts, ...data } = message
    out.messages.push({
      id: messageId,
      session_id: id,
      type,
      seq: index + 1,
      time_created: mCreated,
      time_updated: mUpdated,
      data: JSON.stringify(data),
    })
    const partsList = Array.isArray(parts) ? parts : []
    partsList.forEach((part, partIndex) => {
      out.parts.push(normalizePartForInsert(part, messageId, id, partIndex, { created: mCreated, updated: mUpdated }))
    })
  })
  return out
}

function insertBuiltSession(db, targetSchema, built) {
  insertRow(db, targetSchema.sessionTable, built.session, { orIgnore: true })
  for (const message of built.messages) insertRow(db, targetSchema.messageTable, message, { orIgnore: true })
  if (targetSchema.partTable) for (const part of built.parts) insertRow(db, targetSchema.partTable, part, { orIgnore: true })
}

function rawRowsForEntry(entry) {
  const raw = entry && typeof entry === "object" ? entry.__embercodeRows : null
  if (!raw || typeof raw !== "object") return null
  if (!raw.session || !Array.isArray(raw.messages) || !Array.isArray(raw.parts)) return null
  return raw
}

function importRawRows(db, targetSchema, rawRows) {
  if (rawRows.schema !== targetSchema.schema) return false
  insertRow(db, targetSchema.sessionTable, rawRows.session, { orIgnore: true })
  for (const message of rawRows.messages) insertRow(db, targetSchema.messageTable, message, { orIgnore: true })
  if (targetSchema.partTable) for (const part of rawRows.parts) insertRow(db, targetSchema.partTable, part, { orIgnore: true })
  return true
}

export async function importJsonChats(body = {}) {
  const payload = body && typeof body === "object" ? body : {}
  const requested = typeof payload.path === "string" ? payload.path.trim() : ""
  if (!requested) return { ok: false, error: "Missing JSON file path." }
  const file = path.resolve(requested)
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    return { ok: false, imported: 0, skipped: 0, failed: 1, errors: [`JSON file not found: ${file}`], importedIds: [] }
  }
  if (!stat.isFile()) return { ok: false, imported: 0, skipped: 0, failed: 1, errors: ["Selected path is not a file."], importedIds: [] }
  if (stat.size > MAX_JSON_BYTES) return { ok: false, imported: 0, skipped: 0, failed: 1, errors: ["JSON file exceeds 512 MB limit."], importedIds: [] }
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch (error) {
    return { ok: false, imported: 0, skipped: 0, failed: 1, errors: [`Invalid JSON file: ${error instanceof Error ? error.message : String(error)}`], importedIds: [] }
  }
  let entries = []
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    if (Array.isArray(parsed.sessions)) entries = parsed.sessions
    else if (parsed.info && Array.isArray(parsed.messages)) entries = [parsed]
  } else if (Array.isArray(parsed)) entries = parsed
  if (entries.length === 0) return { ok: false, imported: 0, skipped: 0, failed: 1, errors: ["No valid chat sessions found in this JSON file."], importedIds: [] }

  const valid = []
  let failed = 0
  const errors = []
  entries.forEach((entry, index) => {
    try {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("session entry is not an object")
      const info = entry.info
      if (!info || typeof info !== "object" || typeof info.id !== "string" || !info.id.trim()) throw new Error("session info.id is missing")
      if (!Array.isArray(entry.messages)) throw new Error("session messages is missing")
      const parent = info.parentID ?? info.parent_id ?? null
      valid.push({ id: info.id, parent_id: typeof parent === "string" ? parent : null, entry })
    } catch (error) {
      failed += 1
      if (errors.length < 20) errors.push(`Entry #${index + 1}: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
  if (valid.length === 0) {
    return { ok: false, imported: 0, skipped: 0, failed, errors, importedIds: [] }
  }

  let handle
  try {
    handle = await openDatabase({ readonly: false, create: true })
  } catch (error) {
    return { ok: false, imported: 0, skipped: 0, failed: failed + valid.length, errors: [...errors, `database unavailable: ${error instanceof Error ? error.message : String(error)}`], importedIds: [] }
  }
  try {
    const { db } = handle
    const targetSchema = await ensureTargetSchema(db)
    const existingIds = readExistingSessionIds(db, targetSchema)
    const importedIds = []
    const set = new Set()
    let imported = 0
    let skipped = 0
    const targetDirectory = typeof payload.targetDirectory === "string" && payload.targetDirectory.trim() ? path.resolve(payload.targetDirectory.trim()) : undefined
    const sorted = sessionTransferTopoSort(valid)
    for (const item of sorted) {
      if (existingIds.has(item.id)) {
        skipped += 1
        continue
      }
      try {
        const raw = rawRowsForEntry(item.entry)
        let insertedRaw = false
        if (raw) insertedRaw = importRawRows(db, targetSchema, raw)
        if (!insertedRaw) {
          const built = buildTargetRows(item.entry, targetSchema, { targetDirectory, existingIds, importedIds: set })
          insertBuiltSession(db, targetSchema, built)
        }
        existingIds.add(item.id)
        set.add(item.id)
        imported += 1
        importedIds.push(item.id)
      } catch (error) {
        failed += 1
        if (errors.length < 20) errors.push(`Session ${item.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { ok: failed === 0 || imported > 0, imported, skipped, failed, errors, importedIds }
  } finally {
    closeDatabase(handle)
  }
}

function copyRawTableRows(db, targetSchema, sourceDB, detected, sessionId, targetSessionTable = targetSchema.sessionTable) {
  const sessionRow = readAll(sourceDB, `SELECT * FROM ${quoteIdent(detected.sessionTable)} WHERE "id" = ?`, [sessionId])[0]
  if (!sessionRow) throw new Error("session row disappeared")
  insertRow(db, targetSchema.sessionTable, sessionRow, { orIgnore: true })
  const messageCols = tableColumns(sourceDB, detected.messageTable)
  const messageOrder = messageCols.includes("seq") ? 'ORDER BY "seq" ASC' : "ORDER BY rowid ASC"
  const messages = messageCols.includes("session_id") ? readAll(sourceDB, `SELECT * FROM ${quoteIdent(detected.messageTable)} WHERE "session_id" = ? ${messageOrder}`, [sessionId]) : []
  for (const message of messages) insertRow(db, targetSchema.messageTable, message, { orIgnore: true })
  if (detected.partTable && targetSchema.partTable) {
    const partCols = tableColumns(sourceDB, detected.partTable)
    if (partCols.includes("session_id")) {
      const parts = readAll(sourceDB, `SELECT * FROM ${quoteIdent(detected.partTable)} WHERE "session_id" = ?`, [sessionId])
      for (const part of parts) insertRow(db, targetSchema.partTable, part, { orIgnore: true })
    }
  }
  return { sessionRow, messages }
}

function convertLegacySessionToTarget(sourceDB, detected, sessionRow, targetSchema, targetDirectory, existingIds, importedIds) {
  const id = String(sessionRow.id)
  const details = readSessionDetails(sourceDB, detected, id)
  const entry = {
    info: sessionInfoFromRow(sessionRow, "v1"),
    messages: details.messages,
  }
  if (targetDirectory) entry.info.location = { directory: targetDirectory }
  return buildTargetRows(entry, targetSchema, { targetDirectory, existingIds, importedIds })
}

export async function importDbChats(body = {}) {
  const payload = body && typeof body === "object" ? body : {}
  const requested = typeof payload.path === "string" ? payload.path.trim() : ""
  if (!requested) return { ok: false, error: "Missing database path." }
  const file = path.resolve(requested)
  const invalid = { ok: false, imported: 0, skipped: 0, failed: 1, errors: ["Selected file is not an OpenCode or olliEcode SQLite chat database."], importedIds: [] }
  let sourceDB
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size === 0) return invalid
    sourceDB = await openAt(file, { readonly: true })
    const detected = detectSchema(listTables(sourceDB))
    if (!detected) return invalid
    const sessionCols = tableColumns(sourceDB, detected.sessionTable)
    const order = sessionCols.includes("time_created") ? 'ORDER BY "time_created" ASC' : "ORDER BY rowid ASC"
    let rows = readAll(sourceDB, `SELECT * FROM ${quoteIdent(detected.sessionTable)} ${order}`)
    const selected = Array.isArray(payload.sessionIds) ? new Set(payload.sessionIds.filter((entry) => typeof entry === "string")) : null
    const includeArchived = payload.includeArchived !== false
    rows = rows.filter((row) => {
      if (selected && !selected.has(String(row.id))) return false
      if (!includeArchived && row.time_archived !== null && row.time_archived !== undefined) return false
      return row.id !== undefined && row.id !== null && String(row.id).length > 0
    })
    const items = sessionTransferTopoSort(
      rows.map((row) => ({ id: String(row.id), parent_id: typeof row.parent_id === "string" ? row.parent_id : null, row })),
    )

    let handle
    try {
      handle = await openDatabase({ readonly: false, create: true })
    } catch (error) {
      return { ...invalid, errors: [`database unavailable: ${error instanceof Error ? error.message : String(error)}`] }
    }
    try {
      const { db } = handle
      const targetSchema = await ensureTargetSchema(db)
      const existingIds = readExistingSessionIds(db, targetSchema)
      const importedIds = []
      const set = new Set()
      let imported = 0
      let skipped = 0
      let failed = 0
      const errors = []
      for (const item of items) {
        if (existingIds.has(item.id)) {
          skipped += 1
          continue
        }
        try {
          if (detected.schema === targetSchema.schema) {
            copyRawTableRows(db, targetSchema, sourceDB, detected, item.id)
          } else {
            const built = convertLegacySessionToTarget(sourceDB, detected, item.row, targetSchema, undefined, existingIds, set)
            insertBuiltSession(db, targetSchema, built)
          }
          existingIds.add(item.id)
          set.add(item.id)
          imported += 1
          importedIds.push(item.id)
        } catch (error) {
          failed += 1
          if (errors.length < 20) errors.push(`Session ${item.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return { ok: failed === 0 || imported > 0, imported, skipped, failed, errors, importedIds }
    } finally {
      closeDatabase(handle)
    }
  } catch {
    return invalid
  } finally {
    try {
      sourceDB?.close()
    } catch {}
  }
}

export async function chatsSources() {
  let handle
  try {
    handle = await openDatabase({ readonly: true })
  } catch (error) {
    return { status: 500, body: { ok: false, error: `database service unavailable: ${error instanceof Error ? error.message : String(error)}` } }
  }
  try {
    const { db, file } = handle
    const detected = detectSchema(listTables(db))
    if (!detected) return { status: 500, body: { ok: false, error: "database service unavailable: current database has no OpenCode tables" } }
    const ids = readExistingSessionIds(db, detected)
    const currentKey = pathKey(file)
    const sources = []
    for (const candidate of discoverDbFiles()) {
      const key = pathKey(candidate)
      if (key === currentKey) continue
      const info = await inspectSource(candidate, ids)
      if (info && info.totalSessions > 0) sources.push(info)
    }
    sources.sort((a, b) => {
      if (b.newSessions !== a.newSessions) return b.newSessions - a.newSessions
      return b.modifiedMs - a.modifiedMs
    })
    return {
      status: 200,
      body: {
        ok: true,
        currentDbPath: file,
        currentSessionCount: ids.size,
        downloadsDir: downloadsDir(),
        sources,
      },
    }
  } finally {
    closeDatabase(handle)
  }
}

export async function handleChatsRoute(method, pathname, searchParams, body) {
  if (method === "GET" && pathname === "/_olliecode/chats/sources") {
    return await chatsSources()
  }
  if (method === "POST" && pathname === "/_olliecode/chats/import-db") {
    const result = await importDbChats(body || {})
    return { status: result.ok ? 200 : 400, body: result }
  }
  if (method === "POST" && pathname === "/_olliecode/chats/export") {
    try {
      const result = await exportChats(body || {})
      return { status: result.ok ? 200 : 500, body: result }
    } catch (error) {
      return { status: 500, body: { ok: false, error: `Export failed: ${error instanceof Error ? error.message : String(error)}` } }
    }
  }
  if (method === "POST" && pathname === "/_olliecode/chats/import-json") {
    const result = await importJsonChats(body || {})
    return { status: result.ok ? 200 : 400, body: result }
  }
  return null
}

export { resolveDbPath, sessionBackupsDir }
