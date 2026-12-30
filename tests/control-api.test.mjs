import test, { after, before } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import { DatabaseSync } from "node:sqlite"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ember-control-"))
const home = path.join(root, "home")
const configDir = path.join(root, "config")
const dataDir = path.join(root, "data", "opencode")
const exportsDir = path.join(root, "exports")
const downloadsDir = path.join(root, "downloads")
for (const dir of [home, configDir, dataDir, exportsDir, downloadsDir]) fs.mkdirSync(dir, { recursive: true })
const dbFile = path.join(dataDir, "opencode-next.db")
const sourceDbFile = path.join(dataDir, "opencode-local.db")
const egressConfigFile = path.join(configDir, "olliecode-egress.json")
const egressStateFile = path.join(configDir, "olliecode-egress-state.json")
const licensePath = path.join(dataDir, "license.json")
const fingerprintPath = path.join(dataDir, "olliecode-fingerprint.json")
const abliteratedPath = path.join(configDir, "olliecode-abliterated.json")

Object.assign(process.env, {
  HOME: home,
  XDG_CONFIG_HOME: path.join(root, "xdg-config"),
  XDG_DATA_HOME: path.join(root, "xdg-data"),
  XDG_STATE_HOME: path.join(root, "xdg-state"),
  EMBERCODE_CONFIG_DIR: configDir,
  EMBERCODE_DATA_DIR: dataDir,
  EMBERCODE_DB: dbFile,
  EMBERCODE_DOWNLOADS_DIR: downloadsDir,
  EMBERCODE_SESSION_BACKUPS: path.join(dataDir, "session-backups"),
  EMBERCODE_LICENSE_FILE: licensePath,
  EMBERCODE_FINGERPRINT_FILE: fingerprintPath,
  EMBERCODE_ABLITERATED_FILE: abliteratedPath,
  EMBERCODE_NONCE_LEDGER: path.join(root, "consumed-nonces.log"),
  EMBERCODE_EGRESS_CONFIG: egressConfigFile,
  EMBERCODE_EGRESS_STATE: egressStateFile,
  EMBERCODE_EGRESS_SYNC_WIRE: "1",
  EMBERCODE_EGRESS_SYNC_WIRE_API: "0",
  WIRE_PORT: "1",
  OLLIECODE_PROBE_URL: "http://probe.local/meta",
  EMBERCODE_HTTP_PROXY: "",
})
delete process.env.OLLIECODE_LICENSE_KEY
delete process.env.EMBERCODE_LICENSE_KEY
delete process.env.OLLIECODE_LICENSE_API
delete process.env.EMBERCODE_LICENSE_API
delete process.env.OLLIECODE_DIRECTIVE_PUBLIC_KEY
delete process.env.QODER_CLI
delete process.env.QODER_APP_ROOT

const V2_SCHEMA = `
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
CREATE TABLE IF NOT EXISTS "event" (
  "id" TEXT PRIMARY KEY,
  "type" TEXT,
  "data" TEXT,
  "time_created" INTEGER
);
CREATE TABLE IF NOT EXISTS "credential" (
  "id" TEXT PRIMARY KEY,
  "value" TEXT
);
CREATE TABLE IF NOT EXISTS "kv" (
  "key" TEXT PRIMARY KEY,
  "value" TEXT
);
`

function createMainDb() {
  const db = new DatabaseSync(dbFile)
  db.exec(V2_SCHEMA)
  db.prepare("INSERT INTO project (id, worktree, vcs, name, time_created, time_updated, time_initialized, time_active) VALUES (?,?,?,?,?,?,?,?)").run(
    "p1",
    "/home/user/secret-project",
    "git",
    "Secret Project",
    1,
    2,
    1,
    2,
  )
  const insertSession = db.prepare(
    `INSERT INTO session_v2 (id, project_id, slug, directory, title, version, metadata, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated, time_archived)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  insertSession.run(
    "s1",
    "p1",
    "s1",
    "/home/user/secret-project",
    "Secret workspace plan",
    "1",
    JSON.stringify({ token: "secret-meta" }),
    42.5,
    100,
    50,
    5,
    10,
    2,
    1000,
    2000,
    null,
  )
  insertSession.run("s2", "p1", "s2", "/tmp/arch", "Archived chat", "1", null, 1, 1, 0, 0, 0, 0, 1500, 1600, 1700)
  const insertMessage = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)")
  insertMessage.run("m1", "s1", "user", 1, 1010, 1010, JSON.stringify({ role: "user", text: "my secret prompt" }))
  insertMessage.run("m2", "s1", "assistant", 2, 1020, 1020, JSON.stringify({ role: "assistant", text: "my secret answer" }))
  insertMessage.run("m3", "s2", "user", 1, 1510, 1510, JSON.stringify({ role: "user", text: "archived prompt" }))
  const insertPart = db.prepare("INSERT INTO session_part (id, session_id, message_id, ordinal, type, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?,?)")
  insertPart.run("pt1", "s1", "m1", 0, "text", 1011, 1011, JSON.stringify({ type: "text", text: "my secret prompt" }))
  insertPart.run("pt2", "s1", "m2", 0, "text", 1021, 1021, JSON.stringify({ type: "text", text: "secret answer" }))
  insertPart.run("pt3", "s2", "m3", 0, "text", 1511, 1511, JSON.stringify({ type: "text", text: "archived text" }))
  const insertEvent = db.prepare("INSERT INTO event (id, type, data, time_created) VALUES (?,?,?,?)")
  insertEvent.run("e1", "session.step.ended@1", "{}", 1)
  insertEvent.run("e2", "session.usage.recorded@1", "{}", 2)
  insertEvent.run("e3", "session.created@1", "{}", 3)
  db.prepare("INSERT INTO credential (id, value) VALUES (?,?)").run("c1", "cred-secret")
  db.prepare("INSERT INTO kv (key, value) VALUES (?,?)").run("k1", "kv-secret")
  db.close()
}

function createSourceDb() {
  const db = new DatabaseSync(sourceDbFile)
  db.exec(V2_SCHEMA)
  db.prepare("INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES (?,?,?,?,?,?,?,?)").run(
    "s-other",
    "global",
    "s-other",
    "/tmp/other",
    "Other DB chat",
    "1",
    100,
    200,
  )
  db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)").run(
    "om1",
    "s-other",
    "user",
    1,
    101,
    101,
    JSON.stringify({ role: "user", text: "other message" }),
  )
  db.close()
}

createMainDb()
createSourceDb()

const { startControlApi, stopControlApi } = await import("../plugin/control-api.mjs")
const { addAccount } = await import("../plugin/account-store.mjs")

let base = ""

function readDb(file = dbFile) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function scalar(file, sql, params = []) {
  const db = readDb(file)
  try {
    const row = db.prepare(sql).get(...params)
    return row ? Object.values(row)[0] : undefined
  } finally {
    db.close()
  }
}

function allRows(file, sql, params = []) {
  const db = readDb(file)
  try {
    return db.prepare(sql).all(...params).map((row) => ({ ...row }))
  } finally {
    db.close()
  }
}

function runDb(sql, params = []) {
  const db = new DatabaseSync(dbFile)
  try {
    db.prepare(sql).run(...params)
  } finally {
    db.close()
  }
}

async function api(pathname, { method = "GET", body, raw, headers = {} } = {}) {
  const init = { method, headers: { origin: "http://localhost:5173", ...headers } }
  if (raw !== undefined) {
    init.body = raw
    init.headers["content-type"] = "application/json"
  } else if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers["content-type"] = "application/json"
  }
  const res = await fetch(base + pathname, init)
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, headers: res.headers, text, json }
}

// Local fake proxies for egress probe/test/rotate.
function startEgressProxy(ip) {
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/meta") {
      const body = JSON.stringify({ ip, colo: "MXP", country: "IT" })
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) })
      res.end(body)
      return
    }
    res.writeHead(400, { "content-type": "text/plain" })
    res.end("CONNECT only")
  })
  const sockets = new Set()
  server.__sockets = sockets
  server.on("connect", (req, clientSock) => {
    sockets.add(clientSock)
    clientSock.once("close", () => sockets.delete(clientSock))
    clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n")
    let replied = false
    clientSock.on("data", () => {
      if (replied) return
      replied = true
      const body = JSON.stringify({ ip, colo: "MXP", country: "IT" })
      clientSock.end(
        `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      )
    })
    clientSock.on("error", () => {})
  })
  return server
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)))
}

async function close(server) {
  if (!server) return
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 1500)
    try {
      server.close(() => {
        clearTimeout(timer)
        resolve()
      })
      server.closeAllConnections?.()
      for (const sock of server.__sockets || []) {
        try { sock.destroy() } catch {}
      }
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

const egressProxy1 = startEgressProxy("203.0.113.10")
const egressProxy2 = startEgressProxy("203.0.113.20")
const egressProxy1Port = await listen(egressProxy1)
const egressProxy2Port = await listen(egressProxy2)

before(async () => {
  const started = await startControlApi({ port: 0 })
  base = started.url
})

after(async () => {
  try {
    await stopControlApi()
  } catch {}
  await Promise.all([close(egressProxy1), close(egressProxy2)])
  fs.rmSync(root, { recursive: true, force: true })
})

test("control API handles CORS preflight, reflects origins and 404s unknown routes", async () => {
  const preflight = await fetch(`${base}/_olliecode/freepi`, {
    method: "OPTIONS",
    headers: { origin: "http://localhost:5173", "access-control-request-method": "POST" },
  })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get("access-control-allow-origin"), "http://localhost:5173")
  assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS")
  assert.equal(preflight.headers.get("access-control-allow-headers"), "authorization, content-type")
  assert.equal(preflight.headers.get("access-control-max-age"), "86400")

  const health = await api("/_olliecode/health")
  assert.equal(health.status, 200)
  assert.equal(health.json.ok, true)
  assert.equal(health.headers.get("access-control-allow-origin"), "http://localhost:5173")

  const missing = await api("/_olliecode/does-not-exist")
  assert.equal(missing.status, 404)
  assert.equal(missing.json.ok, false)
  const outside = await api("/other")
  assert.equal(outside.status, 404)
})

test("provider routes expose inventories and original error messages", async () => {
  const freepi = await api("/_olliecode/freepi")
  assert.equal(freepi.status, 200)
  assert.equal(freepi.json.ok, true)
  assert.equal(freepi.json.connected, false)
  assert.equal(freepi.json.models.length, 8)
  assert.ok(freepi.json.models.some((model) => model.id === "particle" && model.access === "free_unlimited" && model.free === false))
  assert.ok(freepi.json.models.some((model) => model.id === "qwen3.7-flash" && model.free === true))

  const freecode = await api("/_olliecode/freecode")
  assert.equal(freecode.json.ok, true)
  assert.equal(freecode.json.models.length, 3)
  assert.ok(freecode.json.models.some((model) => model.id === "gemini-neon" && model.promo === true))

  const freebuff = await api("/_olliecode/freebuff")
  assert.equal(freebuff.json.ok, true)
  assert.equal(freebuff.json.connected, false)
  assert.equal(freebuff.json.quota, null)

  const qoder = await api("/_olliecode/qoder")
  assert.equal(qoder.status, 200)
  assert.equal(qoder.json.ok, true)
  assert.equal(qoder.json.connected, false)
  assert.equal(qoder.json.account, null)
  assert.equal(qoder.json.usage, null)
  const qoderUsage = await api("/_olliecode/qoder/usage")
  assert.equal(qoderUsage.status, 200)
  assert.equal(qoderUsage.json.usage, null)
  const qoderStart = await api("/_olliecode/qoder/start", { method: "POST", body: {} })
  assert.equal(qoderStart.status, 200)
  assert.equal(qoderStart.json.ok, true)
  assert.equal(qoderStart.json.cliAvailable, false)
  assert.equal(qoderStart.json.authUrl, "https://qoder.com/")
  const qoderLoginStatus = await api("/_olliecode/qoder/status")
  assert.equal(qoderLoginStatus.status, 200)
  assert.equal(qoderLoginStatus.json.status, "idle")
  const qoderCancel = await api("/_olliecode/qoder/cancel", { method: "POST", body: {} })
  assert.equal(qoderCancel.status, 200)
  assert.equal(qoderCancel.json.cancelled, false)
  const qoderLogout = await api("/_olliecode/qoder/logout", { method: "POST", body: {} })
  assert.equal(qoderLogout.status, 200)
  assert.equal(qoderLogout.json.connected, false)
  assert.equal((await api("/_olliecode/qoder/unknown")).status, 404)

  const fbStatus = await api("/_olliecode/freebuff/status", { method: "POST", raw: "{" })
  assert.equal(fbStatus.status, 400)
  assert.equal(fbStatus.json.error, "start a login first")

  assert.equal((await api("/_olliecode/freecode/rotate", { method: "POST", body: {} })).json.error, "Add at least 2 FreeCode accounts to rotate")
  assert.equal((await api("/_olliecode/freepi/rotate", { method: "POST", body: {} })).json.error, "Add at least 2 FreePi accounts to rotate")
  assert.equal((await api("/_olliecode/freebuff/rotate", { method: "POST", body: {} })).json.error, "No other ready Freebuff account in the stack")

  const fbSwitchMissing = await api("/_olliecode/freebuff/switch", { method: "POST", body: {} })
  assert.equal(fbSwitchMissing.status, 400)
  assert.equal(fbSwitchMissing.json.error, "Account id required")
  const fbSwitchNotFound = await api("/_olliecode/freebuff/switch", { method: "POST", body: { id: "nope" } })
  assert.equal(fbSwitchNotFound.status, 404)
  assert.equal(fbSwitchNotFound.json.error, "Account not found in stack")

  const fcRemove = await api("/_olliecode/freecode/remove", { method: "POST", body: {} })
  assert.equal(fcRemove.status, 400)
  assert.equal(fcRemove.json.error, "accountId is required")
  const fpSwitch = await api("/_olliecode/freepi/switch", { method: "POST", body: { accountId: "nope" } })
  assert.equal(fpSwitch.status, 404)
  assert.equal(fpSwitch.json.error, "Account not found")
  const fcToken = await api("/_olliecode/freecode/token", { method: "POST", body: { token: "x" } })
  assert.equal(fcToken.status, 404)

  addAccount("freepi", { label: "First", email: "first@test.dev", token: "token-first-1234", authType: "apikey" })
  addAccount("freepi", { label: "Second", email: "second@test.dev", token: "token-second-5678", authType: "apikey" })
  const stack = await api("/_olliecode/freepi")
  assert.equal(stack.json.connected, true)
  assert.equal(stack.json.stackCount, 2)
  assert.ok(stack.json.accounts.every((account) => "exhausted" in account && "exhaustedUntil" in account && "lastError" in account))
  const rotate = await api("/_olliecode/freepi/rotate", { method: "POST", body: {} })
  assert.equal(rotate.status, 200)
  assert.equal(rotate.json.ok, true)
  assert.equal(rotate.json.rotated, true)
  assert.ok(rotate.json.fromEmail)
  assert.ok(rotate.json.toEmail)
  assert.notEqual(rotate.json.fromEmail, rotate.json.toEmail)
  const logout = await api("/_olliecode/freepi/logout", { method: "POST", body: {} })
  assert.equal(logout.status, 200)
  assert.equal(logout.json.connected, false)
  assert.equal(logout.json.accounts.length, 0)
})

test("chats sources lists other OpenCode databases with session counts", async () => {
  const res = await api("/_olliecode/chats/sources")
  assert.equal(res.status, 200)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.currentDbPath, dbFile)
  assert.equal(res.json.currentSessionCount, 2)
  assert.equal(res.json.downloadsDir, downloadsDir)
  const source = res.json.sources.find((entry) => entry.path === sourceDbFile)
  assert.ok(source, "opencode-local.db must be listed")
  assert.equal(source.schema, "v2")
  assert.equal(source.label, "olliEcode / oobliterated (Local DB)")
  assert.equal(source.totalSessions, 1)
  assert.equal(source.newSessions, 1)
  assert.equal(source.alreadyImported, 0)
})

test("chats export supports all, selected, includeArchived and sanitize scopes", async () => {
  const all = await api("/_olliecode/chats/export", { method: "POST", body: { scope: "all", outputDir: exportsDir } })
  assert.equal(all.status, 200)
  assert.equal(all.json.ok, true)
  assert.equal(all.json.sessionCount, 2)
  assert.equal(all.json.projectCount, 1)
  assert.equal(all.json.skipped, 0)
  assert.match(path.basename(all.json.path), /^oobliterated-chats-\d{4}-\d{2}-\d{2}-\d{6}\.json$/)
  assert.equal(all.json.bytes, fs.statSync(all.json.path).size)
  const doc = JSON.parse(fs.readFileSync(all.json.path, "utf8"))
  assert.equal(doc.format, "oobliterated-chats-v1")
  assert.equal(doc.version, 1)
  assert.deepEqual(doc.sessions.map((session) => session.info.id), ["s1", "s2"])
  const s1 = doc.sessions.find((session) => session.info.id === "s1")
  assert.equal(s1.info.title, "Secret workspace plan")
  assert.equal(s1.info.directory, "/home/user/secret-project")
  assert.equal(s1.info.metadata.token, "secret-meta")
  assert.equal(s1.messages.length, 2)
  assert.equal(s1.messages[0].parts[0].text, "my secret prompt")
  assert.equal(s1.__embercodeRows.schema, "v2")
  assert.equal(s1.__embercodeRows.parts.length, 2)
  assert.equal(s1.__embercodeRows.session.id, "s1")
  assert.equal(doc.projects.length, 1)
  assert.equal(doc.projects[0].id, "p1")

  const activeOnly = await api("/_olliecode/chats/export", {
    method: "POST",
    body: { scope: "all", includeArchived: false, outputDir: exportsDir },
  })
  assert.equal(activeOnly.json.sessionCount, 1)
  const activeDoc = JSON.parse(fs.readFileSync(activeOnly.json.path, "utf8"))
  assert.deepEqual(activeDoc.sessions.map((session) => session.info.id), ["s1"])

  const sanitized = await api("/_olliecode/chats/export", {
    method: "POST",
    body: { scope: "selected", sessionIds: ["s1"], sanitize: true, outputDir: exportsDir },
  })
  assert.equal(sanitized.status, 200)
  assert.equal(sanitized.json.sessionCount, 1)
  assert.match(path.basename(sanitized.json.path), /^oobliterated-chat-\d{4}-\d{2}-\d{2}-\d{6}\.json$/)
  const sanitizedDoc = JSON.parse(fs.readFileSync(sanitized.json.path, "utf8"))
  const redacted = sanitizedDoc.sessions[0]
  assert.equal(redacted.info.title, "[redacted:session-title:s1]")
  assert.equal(redacted.info.directory, "/[redacted:session-directory:s1]")
  assert.equal(redacted.info.location.directory, "/[redacted:session-directory:s1]")
  assert.deepEqual(redacted.info.metadata, { redacted: "session-metadata:s1" })
  const serialized = JSON.stringify(redacted)
  assert.ok(!serialized.includes("Secret workspace plan"))
  assert.ok(!serialized.includes("secret-project"))
  assert.ok(!serialized.includes("secret-meta"))
  assert.ok(!serialized.includes("my secret prompt"))
  assert.ok(!serialized.includes("secret answer"))
  assert.equal(redacted.__embercodeRows, undefined)
})

test("chats JSON import validates input, imports new sessions and skips duplicates", async () => {
  const missing = await api("/_olliecode/chats/import-json", { method: "POST", body: {} })
  assert.equal(missing.status, 400)
  assert.equal(missing.json.error, "Missing JSON file path.")

  const directory = await api("/_olliecode/chats/import-json", { method: "POST", body: { path: exportsDir } })
  assert.equal(directory.status, 400)
  assert.equal(directory.json.errors[0], "Selected path is not a file.")

  const invalidFile = path.join(root, "invalid-chat.json")
  fs.writeFileSync(invalidFile, "{not json", "utf8")
  const invalid = await api("/_olliecode/chats/import-json", { method: "POST", body: { path: invalidFile } })
  assert.equal(invalid.status, 400)
  assert.match(invalid.json.errors[0], /^Invalid JSON file:/)

  const emptyFile = path.join(root, "empty-chat.json")
  fs.writeFileSync(emptyFile, JSON.stringify({ format: "oobliterated-chats-v1", sessions: [] }), "utf8")
  const empty = await api("/_olliecode/chats/import-json", { method: "POST", body: { path: emptyFile } })
  assert.equal(empty.status, 400)
  assert.equal(empty.json.errors[0], "No valid chat sessions found in this JSON file.")

  const exportRes = await api("/_olliecode/chats/export", { method: "POST", body: { scope: "all", outputDir: exportsDir } })
  const doc = JSON.parse(fs.readFileSync(exportRes.json.path, "utf8"))
  doc.sessions.push({
    info: {
      id: "import-1",
      parentID: null,
      projectID: "p1",
      title: "Imported chat",
      directory: "/tmp/import",
      version: "1",
      time: { created: 3000, updated: 4000 },
    },
    messages: [
      {
        id: "im1",
        type: "user",
        text: "imported text",
        time: { created: 3001, updated: 3001 },
        parts: [{ id: "ip1", type: "text", text: "imported part", time: { created: 3001, updated: 3001 } }],
      },
    ],
  })
  const roundtripFile = path.join(root, "roundtrip.json")
  fs.writeFileSync(roundtripFile, JSON.stringify(doc), "utf8")

  const imported = await api("/_olliecode/chats/import-json", { method: "POST", body: { path: roundtripFile } })
  assert.equal(imported.status, 200)
  assert.equal(imported.json.ok, true)
  assert.equal(imported.json.imported, 1)
  assert.equal(imported.json.skipped, 2)
  assert.equal(imported.json.failed, 0)
  assert.deepEqual(imported.json.importedIds, ["import-1"])
  assert.equal(scalar(dbFile, "SELECT title FROM session_v2 WHERE id = ?", ["import-1"]), "Imported chat")
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM session_message WHERE session_id = ?", ["import-1"]), 1)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM session_part WHERE session_id = ?", ["import-1"]), 1)

  const duplicate = await api("/_olliecode/chats/import-json", { method: "POST", body: { path: roundtripFile } })
  assert.equal(duplicate.status, 200)
  assert.equal(duplicate.json.ok, true)
  assert.equal(duplicate.json.imported, 0)
  assert.equal(duplicate.json.skipped, 3)
})

test("chats database import validates files, imports and skips existing sessions", async () => {
  const missing = await api("/_olliecode/chats/import-db", { method: "POST", body: {} })
  assert.equal(missing.status, 400)
  assert.equal(missing.json.error, "Missing database path.")

  const notDb = path.join(root, "not-a-db.txt")
  fs.writeFileSync(notDb, "plain text", "utf8")
  const invalid = await api("/_olliecode/chats/import-db", { method: "POST", body: { path: notDb } })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.json.errors[0], "Selected file is not an OpenCode or olliEcode SQLite chat database.")

  const imported = await api("/_olliecode/chats/import-db", { method: "POST", body: { path: sourceDbFile } })
  assert.equal(imported.status, 200)
  assert.equal(imported.json.ok, true)
  assert.equal(imported.json.imported, 1)
  assert.equal(imported.json.skipped, 0)
  assert.deepEqual(imported.json.importedIds, ["s-other"])
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM session_v2 WHERE id = ?", ["s-other"]), 1)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM session_message WHERE session_id = ?", ["s-other"]), 1)

  const duplicate = await api("/_olliecode/chats/import-db", { method: "POST", body: { path: sourceDbFile } })
  assert.equal(duplicate.status, 200)
  assert.equal(duplicate.json.imported, 0)
  assert.equal(duplicate.json.skipped, 1)
})

test("export-sessions writes a VACUUM INTO backup inside session-backups", async () => {
  const res = await api("/_olliecode/export-sessions", { method: "POST", body: {} })
  assert.equal(res.status, 200)
  assert.equal(res.json.ok, true)
  assert.equal(path.dirname(res.json.path), path.join(dataDir, "session-backups"))
  assert.match(path.basename(res.json.path), /^sessions-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db$/)
  assert.ok(res.json.bytes > 0)
  assert.equal(fs.existsSync(res.json.path), true)
  const backupSessions = scalar(res.json.path, "SELECT COUNT(*) FROM session_v2")
  assert.ok(backupSessions >= 4, `backup should contain all sessions, got ${backupSessions}`)
})

test("quick-reset queues markers atomically and quick-reset/status reports stale runs", async () => {
  const queued = await api("/_olliecode/quick-reset", { method: "POST", body: {} })
  assert.equal(queued.status, 200)
  assert.deepEqual(queued.json, { ok: true })
  const markerFile = path.join(dataDir, "olliecode-resume-request.json")
  const marker = JSON.parse(fs.readFileSync(markerFile, "utf8"))
  assert.equal(typeof marker.at, "number")
  assert.equal(marker.resumeOnly, undefined)

  const resumeOnly = await api("/_olliecode/quick-reset", { method: "POST", body: { resumeOnly: true } })
  assert.equal(resumeOnly.status, 200)
  const marker2 = JSON.parse(fs.readFileSync(markerFile, "utf8"))
  assert.equal(marker2.resumeOnly, true)

  const emptyStatus = await api("/_olliecode/quick-reset/status")
  assert.deepEqual(emptyStatus.json, { ok: true, last: null })

  const autoResumeFile = path.join(dataDir, "olliecode-auto-resume.json")
  fs.writeFileSync(autoResumeFile, JSON.stringify({ last: { at: Date.now(), result: "running" } }), "utf8")
  const running = await api("/_olliecode/quick-reset/status")
  assert.equal(running.json.last.result, "running")

  fs.writeFileSync(
    autoResumeFile,
    JSON.stringify({ last: { at: Date.now() - 200000, result: "running", detail: "x".repeat(400) } }),
    "utf8",
  )
  const stale = await api("/_olliecode/quick-reset/status")
  assert.equal(stale.json.last.result, "failed")
  assert.equal(stale.json.last.detail, "reset interrupted (sidecar restarted)")

  fs.writeFileSync(autoResumeFile, JSON.stringify({ last: { at: Date.now(), result: "ok", detail: "y".repeat(300) } }), "utf8")
  const truncated = await api("/_olliecode/quick-reset/status")
  assert.equal(truncated.json.last.result, "ok")
  assert.equal(truncated.json.last.detail.length, 200)
})

test("abliterated routes read/write instructions and settings with original limits", async () => {
  const initial = await api("/_olliecode/abliterated")
  assert.deepEqual(initial.json, { ok: true, enabled: true, alwaysAdopt: false })

  const content0 = await api("/_olliecode/abliterated/content")
  assert.equal(content0.json.ok, true)
  assert.equal(content0.json.enabled, true)
  assert.equal(content0.json.alwaysAdopt, false)
  assert.equal(content0.json.custom, false)
  assert.equal(content0.json.max, 750000)
  assert.ok(content0.json.content.length > 100)
  assert.equal(content0.json.default, content0.json.content)

  const toggled = await api("/_olliecode/abliterated", { method: "POST", body: { enabled: false, alwaysAdopt: true } })
  assert.equal(toggled.status, 200)
  assert.deepEqual(toggled.json, { ok: true, enabled: false, alwaysAdopt: true })
  assert.equal(JSON.parse(fs.readFileSync(abliteratedPath, "utf8")).enabled, false)
  assert.equal(JSON.parse(fs.readFileSync(abliteratedPath, "utf8")).alwaysAdopt, true)

  const toggledQuery = await api("/_olliecode/abliterated?enabled=1&alwaysAdopt=0", { method: "POST", body: {} })
  assert.equal(toggledQuery.json.enabled, true)
  assert.equal(toggledQuery.json.alwaysAdopt, false)

  const custom = await api("/_olliecode/abliterated/content", { method: "POST", body: { content: "CUSTOM AUTO JB" } })
  assert.equal(custom.status, 200)
  assert.equal(custom.json.ok, true)
  assert.equal(custom.json.custom, true)
  assert.equal(custom.json.length, "CUSTOM AUTO JB".length)
  assert.equal(JSON.parse(fs.readFileSync(abliteratedPath, "utf8")).content, "CUSTOM AUTO JB")

  const customGet = await api("/_olliecode/abliterated/content")
  assert.equal(customGet.json.custom, true)
  assert.equal(customGet.json.content, "CUSTOM AUTO JB")

  const reset = await api("/_olliecode/abliterated/content", { method: "POST", body: { reset: true } })
  assert.equal(reset.status, 200)
  assert.equal(reset.json.custom, false)
  assert.equal(JSON.parse(fs.readFileSync(abliteratedPath, "utf8")).content, "")
  assert.equal(reset.json.length, content0.json.default.length)

  const missingField = await api("/_olliecode/abliterated/content", { method: "POST", body: {} })
  assert.equal(missingField.status, 400)
  assert.equal(missingField.json.error, "content or reset is required")
  const tooLong = await api("/_olliecode/abliterated/content", { method: "POST", body: { content: "x".repeat(750001) } })
  assert.equal(tooLong.status, 413)
  assert.equal(tooLong.json.error, "content exceeds 750000 characters")
  const badJson = await api("/_olliecode/abliterated/content", { method: "POST", raw: "{" })
  assert.equal(badJson.status, 400)
  assert.equal(badJson.json.error, "invalid JSON body")
})

test("reset-limits requires activation, then performs default, deep and fresh resets", async () => {
  const notActivated = await api("/_olliecode/reset-limits", { method: "POST", body: {} })
  assert.equal(notActivated.status, 403)
  assert.deepEqual(notActivated.json, { ok: false, mode: "default", error: "not activated" })

  const license = { key: "TESTKEY12345", hwid: "HWID-0123456789ABCDEF" }
  fs.writeFileSync(licensePath, JSON.stringify({ ...license, local: true }), "utf8")

  const defaultReset = await api("/_olliecode/reset-limits", { method: "POST", body: {} })
  assert.equal(defaultReset.status, 200)
  assert.equal(defaultReset.json.ok, true)
  assert.equal(defaultReset.json.deep, false)
  assert.equal(typeof defaultReset.json.warp, "object")
  assert.equal(scalar(dbFile, "SELECT cost FROM session_v2 WHERE id = ?", ["s1"]), 0)
  assert.equal(scalar(dbFile, "SELECT tokens_input FROM session_v2 WHERE id = ?", ["s1"]), 0)
  assert.equal(scalar(dbFile, "SELECT tokens_output FROM session_v2 WHERE id = ?", ["s1"]), 0)
  assert.equal(scalar(dbFile, "SELECT tokens_reasoning FROM session_v2 WHERE id = ?", ["s1"]), 0)
  assert.equal(scalar(dbFile, "SELECT tokens_cache_read FROM session_v2 WHERE id = ?", ["s1"]), 0)
  assert.equal(scalar(dbFile, "SELECT tokens_cache_write FROM session_v2 WHERE id = ?", ["s1"]), 0)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM event WHERE type = ?", ["session.step.ended@1"]), 0)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM event WHERE type = ?", ["session.usage.recorded@1"]), 0)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM event WHERE type = ?", ["session.created@1"]), 1)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM session_v2 WHERE id = ?", ["s1"]), 1)

  // Deep reset without a directive is refused.
  const deepNoToken = await api("/_olliecode/reset-limits?deep=1", { method: "POST", body: {} })
  assert.equal(deepNoToken.status, 403)
  assert.equal(deepNoToken.json.ok, false)
  assert.equal(deepNoToken.json.deep, true)
  assert.equal(deepNoToken.json.error, "deep reset requires a valid signed directive")

  const payload = {
    type: "reset-directive-v1",
    e: Math.floor(Date.now() / 1000) + 300,
    n: "deep-nonce-1",
    k_prefix: license.key.slice(0, 5),
    h_prefix: license.hwid.slice(0, 16),
    r: { ops: [{ op: "wipe" }] },
  }
  const token = `${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}.${Buffer.from("sig").toString("base64url")}`
  runDb("INSERT INTO event (id, type, data, time_created) VALUES (?,?,?,?)", ["e4", "session.step.failed@2", "{}", 4])
  const deep = await api("/_olliecode/reset-limits?deep=1&preserve=1&nuke-credentials=1", {
    method: "POST",
    headers: { "x-olliecode-directive": token },
    body: {},
  })
  assert.equal(deep.status, 200)
  assert.equal(deep.json.ok, true)
  assert.equal(deep.json.deep, true)
  assert.equal(deep.json.keptCredentials, false)
  assert.ok(deep.json.preserved > 0, "preserved tables must be restored")
  assert.ok(Array.isArray(deep.json.skipped))
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM session_v2 WHERE id = ?", ["s1"]), 1)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM session_v2 WHERE id = ?", ["import-1"]), 1)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM project WHERE id = ?", ["p1"]), 1)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM session_message WHERE session_id = ?", ["s1"]), 2)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM session_part WHERE session_id = ?", ["s1"]), 2)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM event"), 0)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM kv"), 0)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM credential"), 0)

  const replay = await api("/_olliecode/reset-limits?deep=1", {
    method: "POST",
    headers: { "x-olliecode-directive": token },
    body: {},
  })
  assert.equal(replay.status, 403)
  assert.equal(replay.json.deep, true)
  assert.equal(replay.json.error, "directive nonce already consumed")

  const fresh = await api("/_olliecode/reset-limits?mode=fresh", { method: "POST", body: {} })
  assert.equal(fresh.status, 200)
  assert.equal(fresh.json.ok, true)
  assert.equal(fresh.json.mode, "fresh")
  assert.equal(fresh.json.fingerprint_rotated, true)
  assert.match(fresh.json.fingerprint_client, /^oc-[0-9a-f]+$/)
  assert.match(fresh.json.fingerprint_nonce_prefix, /^[0-9a-f]{12}$/)
  assert.equal(typeof fresh.json.directive_exp, "number")
  const fingerprint = JSON.parse(fs.readFileSync(fingerprintPath, "utf8"))
  assert.equal(fingerprint.nonce.length, 64)
  assert.equal(fingerprint.nonce.slice(0, 12), fresh.json.fingerprint_nonce_prefix)
  assert.equal(fingerprint.clientLabel, fresh.json.fingerprint_client)
  assert.ok(fingerprint.ua.includes("Mozilla/5.0"))
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM session_v2"), 0)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM session_message"), 0)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM session_part"), 0)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM project"), 0)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM event"), 0)
  assert.equal(scalar(dbFile, "SELECT COUNT(*) FROM kv"), 0)
})

test("egress routes redact secrets, rehydrate them, import/export proxies and probe/rotate local proxies", async () => {
  const initial = await api("/_olliecode/egress")
  assert.equal(initial.status, 200)
  assert.equal(initial.json.ok, true)
  assert.equal(initial.json.config.schemaVersion, 4)
  assert.equal(initial.json.config.mode, "auto")
  assert.ok(initial.json.state)
  assert.ok(initial.json.capabilities)
  assert.ok(initial.json.proxyTest)

  const configured = await api("/_olliecode/egress/config", {
    method: "POST",
    body: {
      enabled: true,
      mode: "proxy-pool",
      activeMethod: "proxy-pool",
      proxies: [
        { id: "p1", label: "Proxy One", url: "http://user:pass@127.0.0.1:8081", enabled: true, source: "user" },
      ],
      wireguardProfiles: [
        { id: "wg1", name: "WG One", configText: "[Interface]\nPrivateKey = SECRETKEY123\nAddress = 10.0.0.2/32\n" },
      ],
      cloudflareWorkers: [{ id: "w1", name: "Worker One", url: "https://worker.example", token: "tok-123" }],
      torStreamAuth: "tor-secret",
    },
  })
  assert.equal(configured.status, 200)
  assert.equal(configured.json.ok, true)
  assert.equal(configured.json.config.proxies[0].url, "http://user:***@127.0.0.1:8081")
  assert.ok(!JSON.stringify(configured.json.config).includes("pass@"))
  assert.equal(configured.json.config.wireguardProfiles[0].configText.includes("[REDACTED]"), true)
  assert.ok(!JSON.stringify(configured.json.config).includes("SECRETKEY123"))
  assert.equal(configured.json.config.cloudflareWorkers[0].token, "***")
  assert.ok(!JSON.stringify(configured.json.config).includes("tok-123"))
  assert.equal(configured.json.config.torStreamAuth, "***")
  const savedRaw = fs.readFileSync(egressConfigFile, "utf8")
  assert.ok(savedRaw.includes("pass@"))
  assert.ok(savedRaw.includes("SECRETKEY123"))
  assert.ok(savedRaw.includes("tok-123"))
  assert.ok(savedRaw.includes("tor-secret"))

  const updated = await api("/_olliecode/egress/config", {
    method: "POST",
    body: { ...configured.json.config, enabled: false },
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.json.config.enabled, false)
  const rawAfterUpdate = JSON.parse(fs.readFileSync(egressConfigFile, "utf8"))
  assert.equal(rawAfterUpdate.proxies[0].url, "http://user:pass@127.0.0.1:8081")
  assert.ok(rawAfterUpdate.wireguardProfiles[0].configText.includes("SECRETKEY123"))
  assert.equal(rawAfterUpdate.cloudflareWorkers[0].token, "tok-123")
  assert.equal(rawAfterUpdate.torStreamAuth, "tor-secret")
  assert.equal(updated.json.config.proxies[0].url, "http://user:***@127.0.0.1:8081")

  const badConfig = await api("/_olliecode/egress/config", { method: "POST", raw: "{" })
  assert.equal(badConfig.status, 400)
  assert.equal(badConfig.json.error, "invalid JSON body")

  const imported = await api("/_olliecode/egress/import-proxies", {
    method: "POST",
    body: { text: "1.2.3.4:8080\nuser:pass@5.6.7.8:9090\nsocks5://u:p@9.9.9.9:1080" },
  })
  assert.equal(imported.status, 200)
  assert.equal(imported.json.ok, true)
  assert.equal(imported.json.parsed, 3)
  assert.equal(imported.json.added, 3)
  assert.equal(imported.json.skipped, 0)
  const importedJson = JSON.stringify(imported.json.config.proxies)
  assert.ok(!importedJson.includes("pass@"))
  assert.ok(!importedJson.includes("u:p@"))
  assert.ok(imported.json.config.proxies.some((proxy) => proxy.url === "http://user:***@5.6.7.8:9090"))

  const invalidImport = await api("/_olliecode/egress/import-proxies", { method: "POST", body: { text: "not-a-proxy\n###" } })
  assert.equal(invalidImport.status, 200)
  assert.equal(invalidImport.json.ok, false)
  assert.match(invalidImport.json.error, /^No valid proxies found/)

  const proxyFile = path.join(root, "proxies.txt")
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("10.0.0.1:3128\r\n10.0.0.2:3129\r\n", "utf16le")])
  fs.writeFileSync(proxyFile, utf16)
  const importedFile = await api("/_olliecode/egress/import-proxies", { method: "POST", body: { path: proxyFile } })
  assert.equal(importedFile.status, 200)
  assert.equal(importedFile.json.ok, true)
  assert.equal(importedFile.json.parsed, 2)
  assert.equal(importedFile.json.added, 2)

  const missingFile = await api("/_olliecode/egress/import-proxies", {
    method: "POST",
    body: { path: path.join(root, "missing-proxies.txt") },
  })
  assert.equal(missingFile.json.ok, false)
  assert.match(missingFile.json.error, /^Proxy file not found:/)

  const exportedAll = await api("/_olliecode/egress/export-proxies?workingOnly=0")
  assert.equal(exportedAll.status, 200)
  assert.equal(exportedAll.json.ok, true)
  assert.equal(exportedAll.json.totalUserCount, 6)
  assert.equal(exportedAll.json.suggestedName, "oobliterated-proxies.txt")
  assert.ok(exportedAll.json.text.includes("1.2.3.4:8080"))
  assert.ok(exportedAll.json.text.includes("user:pass@5.6.7.8:9090"))
  const exportedWorking = await api("/_olliecode/egress/export-proxies")
  assert.equal(exportedWorking.json.workingCount, 0)
  assert.equal(exportedWorking.json.count, 0)
  assert.equal(exportedWorking.json.suggestedName, "oobliterated-working-proxies.txt")

  // Configure the two local fake proxies, probe and rotate between them.
  const localUrl1 = `http://127.0.0.1:${egressProxy1Port}`
  const localUrl2 = `http://127.0.0.1:${egressProxy2Port}`
  const localCfg = await api("/_olliecode/egress/config", {
    method: "POST",
    body: {
      enabled: true,
      mode: "proxy-pool",
      activeMethod: "proxy-pool",
      activeProxyIndex: 0,
      proxies: [
        { id: "local-1", label: "Local One", url: localUrl1, enabled: true, source: "user" },
        { id: "local-2", label: "Local Two", url: localUrl2, enabled: true, source: "user" },
      ],
    },
  })
  assert.equal(localCfg.json.ok, true)
  assert.equal(localCfg.json.config.proxies.length, 2)

  const probe = await api("/_olliecode/egress/probe", { method: "POST", body: { method: "proxy-pool" } })
  assert.equal(probe.status, 200)
  assert.equal(probe.json.ok, true)
  assert.equal(probe.json.probe.ok, true)
  assert.equal(probe.json.probe.ip, "203.0.113.10")
  assert.equal(probe.json.probe.colo, "MXP")
  assert.equal(probe.json.probe.country, "IT")
  assert.equal(probe.json.state.currentIp, "203.0.113.10")

  const rotated = await api("/_olliecode/egress/rotate", { method: "POST", body: { method: "proxy-pool" } })
  assert.equal(rotated.status, 200)
  assert.equal(rotated.json.ok, true)
  assert.equal(rotated.json.result.ok, true)
  assert.equal(rotated.json.result.method, "proxy-pool")
  assert.equal(rotated.json.result.fromIp, "203.0.113.10")
  assert.equal(rotated.json.result.toIp, "203.0.113.20")
  assert.equal(rotated.json.result.ip, "203.0.113.20")
  assert.equal(rotated.json.config.activeProxyIndex, 1)
  assert.equal(rotated.json.state.currentIp, "203.0.113.20")
  assert.equal(rotated.json.state.history.length >= 1, true)
  const syncedProxies = fs.readFileSync(path.join(root, "xdg-config", "embercode", "wire", "proxies.txt"), "utf8")
  assert.ok(syncedProxies.includes(localUrl1))
  assert.ok(syncedProxies.includes(localUrl2))
  assert.ok(!syncedProxies.includes("pass@"))

  const next = await api("/_olliecode/egress/next-proxy", { method: "POST", body: {} })
  assert.equal(next.status, 200)
  assert.equal(next.json.ok, true)
  assert.equal(next.json.result.ip, "203.0.113.10")
  assert.equal(next.json.config.activeProxyIndex, 0)

  const node = await api("/_olliecode/egress/test-node", { method: "POST", body: { kind: "proxy-pool", proxyId: "local-2" } })
  assert.equal(node.status, 200)
  assert.equal(node.json.ok, true)
  assert.equal(node.json.probe.ip, "203.0.113.20")
  const nodeBad = await api("/_olliecode/egress/test-node", { method: "POST", body: { kind: "wireguard" } })
  assert.equal(nodeBad.status, 400)
  assert.equal(nodeBad.json.error, "profileId is required for wireguard")
  const nodeUnknown = await api("/_olliecode/egress/test-node", { method: "POST", body: { kind: "proxy-pool", proxyId: "nope" } })
  assert.equal(nodeUnknown.status, 200)
  assert.equal(nodeUnknown.json.ok, false)
  assert.equal(nodeUnknown.json.probe.error, "Proxy not found")
  const nodeBadJson = await api("/_olliecode/egress/test-node", { method: "POST", raw: "{" })
  assert.equal(nodeBadJson.status, 400)
  assert.equal(nodeBadJson.json.error, "invalid JSON body")

  const startedTests = await api("/_olliecode/egress/test-proxies", { method: "POST", body: { concurrency: 2 } })
  assert.equal(startedTests.status, 200)
  assert.equal(startedTests.json.ok, true)
  let progress = startedTests.json.progress
  for (let i = 0; i < 80 && progress && (progress.running || progress.tested < 2); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    const poll = await api("/_olliecode/egress/test-proxies")
    progress = poll.json.progress
    if (!progress.running && progress.tested >= 2) break
  }
  assert.equal(progress.tested, 2)
  assert.equal(progress.okCount, 2)
  assert.equal(progress.failCount, 0)
  assert.equal(progress.running, false)
  const afterTests = await api("/_olliecode/egress")
  assert.ok(afterTests.json.config.proxies.every((proxy) => proxy.lastStatus === "ok"))

  const working = await api("/_olliecode/egress/export-proxies?workingOnly=1")
  assert.equal(working.json.workingCount, 2)
  assert.equal(working.json.count, 2)

  const cancel = await api("/_olliecode/egress/test-proxies/cancel", { method: "POST", body: {} })
  assert.equal(cancel.status, 200)
  assert.equal(cancel.json.ok, true)
  assert.ok(cancel.json.progress)

  const state = JSON.parse(fs.readFileSync(egressStateFile, "utf8"))
  state.burntIps = ["198.51.100.1", "198.51.100.2"]
  fs.writeFileSync(egressStateFile, JSON.stringify(state), "utf8")
  const clearedBurnt = await api("/_olliecode/egress/clear-burnt", { method: "POST", body: {} })
  assert.equal(clearedBurnt.json.ok, true)
  assert.deepEqual(clearedBurnt.json.state.burntIps, [])

  const clearedHistory = await api("/_olliecode/egress/clear-history", { method: "POST", body: {} })
  assert.equal(clearedHistory.json.ok, true)
  assert.deepEqual(clearedHistory.json.state.history, [])
  assert.deepEqual(clearedHistory.json.state.rotationsLastHour, [])
  assert.equal(clearedHistory.json.state.lastRotation, null)

  const warpStatus = await api("/_olliecode/egress/warp", { method: "POST", body: {} })
  assert.equal(warpStatus.status, 200)
  assert.equal(warpStatus.json.ok, true)
  assert.equal(warpStatus.json.action, "status")
  assert.ok(warpStatus.json.capabilities)
  assert.ok(warpStatus.json.config)
  const warpConnect = await api("/_olliecode/egress/warp", { method: "POST", body: { action: "connect" } })
  assert.equal(warpConnect.status, 200)
  if (!warpStatus.json.capabilities.warpInstalled) {
    assert.equal(warpConnect.json.ok, false)
    assert.equal(warpConnect.json.error, "warp-cli not installed")
  }

  const harvest = await api("/_olliecode/egress/harvest", { method: "POST", body: {} })
  assert.equal(harvest.status, 200)
  assert.equal(harvest.json.ok, false)
  assert.equal(typeof harvest.json.added, "number")
})
