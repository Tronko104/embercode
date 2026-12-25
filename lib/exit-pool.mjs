// Persistent reserve pool of exit addresses that answered ok during a parallel
// search. One exit is used immediately and the others are saved here so the
// next free limit tries them before opening new tunnels. Entries belong to the
// current UTC day only: at OpenCode's daily reset (00:00 UTC) old entries are
// discarded automatically.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { isIpAddress, isHostName, utcDay } from "./burned-cache.mjs"
import { EXIT_VIAS, normalizeExitServer } from "./last-egress.mjs"

export const POOL_LIMIT = 64

/** UTC midnight that starts the next day (the daily reset). */
export function nextUtcReset(nowMs = Date.now()) {
  const date = new Date(nowMs)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1, 0, 0, 0, 0)
}

export function msUntilUtcReset(nowMs = Date.now()) {
  return Math.max(0, nextUtcReset(nowMs) - nowMs)
}

export function normalizePoolEntry(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const ip = typeof raw.ip === "string" ? raw.ip.trim().toLowerCase() : ""
  if (!isIpAddress(ip) && !isHostName(ip)) return null
  const via = typeof raw.via === "string" ? raw.via : ""
  if (!EXIT_VIAS.includes(via)) return null
  const addedAt = Number(raw.addedAt ?? raw.at)
  const at = Number.isFinite(addedAt) && addedAt > 0 ? addedAt : nowMs
  const day = typeof raw.day === "string" && raw.day ? raw.day : utcDay(at)
  const server = normalizeExitServer(raw.server)
  return { ip, via, addedAt: at, day, server }
}

export function parsePool(raw, nowMs = Date.now()) {
  const today = utcDay(nowMs)
  const entries = []
  const seen = new Set()
  const list = Array.isArray(raw?.entries) ? raw.entries : []
  for (const item of list) {
    const entry = normalizePoolEntry(item, nowMs)
    if (!entry) continue
    // Entries saved before today's 00:00 UTC reset are no longer valid.
    if (entry.day !== today) continue
    if (seen.has(entry.ip)) continue
    seen.add(entry.ip)
    if (entries.length < POOL_LIMIT) entries.push(entry)
  }
  return entries
}

export function createExitPool({ file = "", now = () => Date.now(), limit = POOL_LIMIT } = {}) {
  let entries = []
  let loadedDay = null
  let loaded = false

  function load() {
    const today = utcDay(now())
    if (loaded && loadedDay === today) return
    loadedDay = today
    loaded = true
    if (!file) {
      entries = []
      return
    }
    try {
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 262144) {
        entries = []
        return
      }
      const raw = JSON.parse(fs.readFileSync(file, "utf8"))
      entries = parsePool(raw, now())
    } catch {
      entries = []
    }
  }

  function save() {
    if (!file) return
    let tmp = ""
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      tmp = path.join(path.dirname(file), `.exit-pool-${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`)
      const fd = fs.openSync(tmp, "wx", 0o600)
      try {
        fs.writeSync(fd, JSON.stringify({ day: utcDay(now()), entries }, null, 0))
      } finally {
        fs.closeSync(fd)
      }
      fs.renameSync(tmp, file)
    } catch {
      if (tmp) {
        try {
          fs.rmSync(tmp, { force: true })
        } catch {
          // ignore
        }
      }
    }
  }

  function refresh() {
    const today = utcDay(now())
    if (loaded && loadedDay !== today) {
      // Daily reset happened: previous entries are discarded automatically.
      entries = []
      loadedDay = today
      save()
      return
    }
    load()
    // Drop entries from an older day even if the in-memory list was loaded with another clock.
    const filtered = entries.filter((entry) => entry.day === today)
    if (filtered.length !== entries.length) {
      entries = filtered
      save()
    }
  }

  return {
    file,
    entries() {
      refresh()
      return entries.map((entry) => ({ ...entry, server: entry.server ? { ...entry.server } : null }))
    },
    add(raw) {
      refresh()
      const entry = normalizePoolEntry(raw, now())
      if (!entry) return false
      const today = utcDay(now())
      entry.day = today
      if (entries.some((item) => item.ip === entry.ip)) return false
      if (entries.length >= limit) entries.shift()
      entries.push(entry)
      save()
      return true
    },
    addMany(list) {
      const added = []
      for (const item of Array.isArray(list) ? list : []) {
        if (this.add(item)) added.push(item)
      }
      return added
    },
    remove(ip) {
      refresh()
      const key = String(ip || "").trim().toLowerCase()
      const before = entries.length
      entries = entries.filter((entry) => entry.ip !== key)
      if (entries.length !== before) save()
      return entries.length !== before
    },
    clear() {
      entries = []
      loadedDay = utcDay(now())
      loaded = true
      save()
    },
    get size() {
      refresh()
      return entries.length
    },
    get day() {
      return utcDay(now())
    }
  }
}
