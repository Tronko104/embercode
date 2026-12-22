import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { dataDir } from "./config.mjs"
import { OPENCODE_GATEWAY_UA, OPENCODE_GATEWAY_CLIENT } from "./opencode-envelope.mjs"

export const IDENTITY_UAS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0"
]

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
export const PUBLIC_AUTH_MS = 15 * 60 * 1000

export function identityPath() {
  return path.join(dataDir(), "fingerprint.json")
}

export function newIdentity() {
  return {
    nonce: crypto.randomBytes(16).toString("hex"),
    ua: IDENTITY_UAS[crypto.randomInt(IDENTITY_UAS.length)],
    clientLabel: "oc-" + crypto.randomBytes(3).toString("hex"),
    stamped: Date.now(),
    publicUntil: 0
  }
}

function readState() {
  try {
    const raw = JSON.parse(fs.readFileSync(identityPath(), "utf8"))
    if (typeof raw?.nonce !== "string" || raw.nonce.length < 16) return null
    return {
      nonce: raw.nonce,
      ua: typeof raw.ua === "string" && raw.ua ? raw.ua : IDENTITY_UAS[0],
      clientLabel: typeof raw.clientLabel === "string" && raw.clientLabel ? raw.clientLabel : "opencode",
      stamped: typeof raw.stamped === "number" && Number.isFinite(raw.stamped) ? raw.stamped : Date.now(),
      publicUntil: typeof raw.publicUntil === "number" && Number.isFinite(raw.publicUntil) ? raw.publicUntil : 0
    }
  } catch {
    return null
  }
}

export function writeIdentity(identity) {
  try {
    fs.mkdirSync(dataDir(), { recursive: true })
    fs.writeFileSync(identityPath(), JSON.stringify(identity, null, 2) + "\n", { mode: 0o600 })
  } catch {
    // best effort: identity still works in memory for this run
  }
  return identity
}

export function loadIdentity({ fresh = false } = {}) {
  const existing = readState()
  if (existing) return fresh ? rotateIdentity(existing) : existing
  return writeIdentity(newIdentity())
}

export function rotateIdentity(previous) {
  const fresh = newIdentity()
  if (previous && previous.publicUntil > Date.now()) fresh.publicUntil = previous.publicUntil
  return writeIdentity(fresh)
}

export function forcePublicAuth(identity, durationMs = PUBLIC_AUTH_MS) {
  identity.publicUntil = Date.now() + durationMs
  return writeIdentity(identity)
}

export function isPublicAuthForced(identity, now = Date.now()) {
  return Boolean(identity && identity.publicUntil > now)
}

export function deriveSessionId(nonce, stamped, seed) {
  const digest = crypto.createHash("sha256").update(`oc-wire-ses:${nonce}:${seed}`).digest()
  const stamp = stamped > 1700000000000 ? stamped : Date.now()
  const age = digest.readUInt16BE(0) % 45000
  const low = digest[2] % 16 + 1
  const value = ~(BigInt(Math.max(1, stamp - age)) * 0x1000n + BigInt(low))
  let hex = ""
  for (let p = 0; p < 6; p++) hex += Number((value >> BigInt(40 - 8 * p)) & 0xffn).toString(16).padStart(2, "0")
  let rand = ""
  for (let p = 0; p < 14; p++) rand += BASE62[digest[3 + p] % 62]
  return `ses_${hex}${rand}`
}

export function deriveProjectId(nonce, seed) {
  return crypto.createHash("sha1").update(`oc-wire-proj:${nonce}:${seed}`).digest("hex")
}

export function isOpencodeHost(baseURL) {
  try {
    const host = new URL(baseURL).hostname.toLowerCase()
    return host === "opencode.ai" || host.endsWith(".opencode.ai") || host === "opencode.com" || host.endsWith(".opencode.com")
  } catch {
    return false
  }
}

export function isQuotaLimitBody(body) {
  return /FreeUsageLimit|GoUsageLimit|free usage limit|usage limit reached|quota/i.test(String(body ?? ""))
}

export function wireHeaders(identity, { baseURL, sessionID, projectID, hop = 0, forcePublicAuth = false, fallbackUa } = {}) {
  const headers = {}
  if (!identity || !isOpencodeHost(baseURL)) return headers
  const suffix = hop > 0 ? `#hop-${hop}` : "#hop"
  const sessionSeed = `${sessionID}${suffix}`
  // The gateway only serves requests that look like the official CLI.
  headers["user-agent"] = OPENCODE_GATEWAY_UA
  headers["x-opencode-client"] = OPENCODE_GATEWAY_CLIENT
  headers["x-opencode-session-id"] = deriveSessionId(identity.nonce, identity.stamped, sessionSeed)
  headers["x-opencode-session"] = deriveSessionId(identity.nonce, identity.stamped, sessionSeed)
  headers["x-session-affinity"] = deriveSessionId(identity.nonce, identity.stamped, sessionSeed)
  headers["x-session-id"] = deriveSessionId(identity.nonce, identity.stamped, sessionSeed)
  headers["x-opencode-project"] = deriveProjectId(identity.nonce, `${projectID}${suffix}`)
  if (forcePublicAuth || identity.publicUntil > Date.now()) headers.authorization = "Bearer public"
  return headers
}
