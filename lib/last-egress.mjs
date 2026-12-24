// Last working exit remembered across runs. If a session ends before the free
// limit of its exit IP is used up, the next launch in the same UTC day (before
// the daily reset) tries that same exit first.
import fs from "node:fs"
import { isIpAddress, isHostName, utcDay } from "./burned-cache.mjs"

export const EXIT_VIAS = ["WARP", "VPN Gate", "Tor", "Riseup"]

export function normalizeExitServer(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const out = {}
  if (isIpAddress(raw.ip)) out.ip = raw.ip.toLowerCase()
  if (isHostName(raw.host)) out.host = raw.host.toLowerCase()
  if (typeof raw.fingerprint === "string" && /^[0-9a-f]{40}$/i.test(raw.fingerprint)) {
    out.fingerprint = raw.fingerprint.toUpperCase()
  }
  if (typeof raw.country === "string" && raw.country) out.country = raw.country.slice(0, 64)
  if (typeof raw.countryCode === "string" && raw.countryCode) out.countryCode = raw.countryCode.slice(0, 8)
  return Object.keys(out).length ? out : null
}

export function parseLastEgress(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const ip = typeof raw.ip === "string" ? raw.ip.trim().toLowerCase() : ""
  if (!isIpAddress(ip)) return null
  const via = typeof raw.via === "string" ? raw.via : ""
  if (!EXIT_VIAS.includes(via)) return null
  const at = Number(raw.at)
  if (!Number.isFinite(at) || at <= 0) return null
  const exhausted = raw.exhausted === true
  const server = normalizeExitServer(raw.server)
  return {
    ip,
    via,
    at,
    exhausted,
    server,
    sameDay: utcDay(at) === utcDay(now)
  }
}

export function readLastEgress(file, now = Date.now()) {
  if (!file) return null
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) return null
    const raw = JSON.parse(fs.readFileSync(file, "utf8"))
    return parseLastEgress(raw, now)
  } catch {
    return null
  }
}

// A usable preferred exit: saved today (no daily reset yet) and not exhausted.
export function preferredExit(file, now = Date.now()) {
  const record = readLastEgress(file, now)
  if (!record || record.exhausted || !record.sameDay) return null
  return record
}
