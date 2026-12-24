// Persistent memory of exit addresses that already answered the free limit.
// Entries are scoped to the current UTC day, matching OpenCode's daily reset
// at 00:00 UTC: after that the cache starts empty again.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/
const IPV6 = /^[0-9a-f:.]{2,45}$/i
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i

export function isIpAddress(value) {
  if (typeof value !== "string") return false
  if (IPV4.test(value)) return value.split(".").every((part) => Number(part) >= 0 && Number(part) <= 255)
  return IPV6.test(value) && value.includes(":")
}

export function isHostName(value) {
  return typeof value === "string" && HOST.test(value)
}

export function utcDay(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10)
}

export function createBurnedCache({ file = "", now = () => Date.now(), limit = 4000 } = {}) {
  let day = null
  const ips = new Set()
  const hosts = new Set()
  let loaded = false

  function load() {
    if (!file) return
    let raw
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8"))
    } catch {
      return
    }
    if (raw?.date !== day || !Array.isArray(raw.entries)) return
    for (const entry of raw.entries) {
      if (typeof entry !== "string") continue
      if (isIpAddress(entry)) {
        if (ips.size < limit) ips.add(entry.toLowerCase())
      } else if (isHostName(entry)) {
        if (hosts.size < limit) hosts.add(entry.toLowerCase())
      }
    }
  }

  function refresh() {
    const today = utcDay(now())
    if (today === day && loaded) return
    day = today
    ips.clear()
    hosts.clear()
    loaded = true
    load()
  }

  function save() {
    if (!file) return
    let tmp = ""
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      tmp = path.join(path.dirname(file), `.burned-${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`)
      const fd = fs.openSync(tmp, "wx", 0o600)
      try {
        fs.writeSync(fd, JSON.stringify({ date: day, entries: [...hosts, ...ips] }))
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

  function kindOf(value) {
    if (typeof value !== "string") return null
    const key = value.trim().toLowerCase()
    if (!key) return null
    if (isIpAddress(key)) return { key, set: ips }
    if (isHostName(key)) return { key, set: hosts }
    return null
  }

  return {
    isBurned(...values) {
      refresh()
      return values.some((value) => {
        const item = kindOf(value)
        return Boolean(item && item.set.has(item.key))
      })
    },
    markBurned(...values) {
      refresh()
      let changed = false
      for (const value of values) {
        const item = kindOf(value)
        if (!item || item.set.has(item.key)) continue
        if (ips.size + hosts.size >= limit) continue
        item.set.add(item.key)
        changed = true
      }
      if (changed) save()
    },
    get size() {
      refresh()
      return ips.size + hosts.size
    },
    get date() {
      refresh()
      return day
    }
  }
}
