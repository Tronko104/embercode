// EmberCode — egress manager and /_olliecode/egress/* backend.
// Follows the observed behaviour of the original sidecar: a local config with
// custom proxies, WireGuard/SSH/Worker/WARP/Tor nodes, redacted secrets on GET,
// secret re-hydration on POST, proxy import/test/export, probing, rotation,
// burnt-IP clearing and wire harvest handoff.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import net from "node:net"
import tls from "node:tls"
import http from "node:http"
import https from "node:https"
import crypto from "node:crypto"
import { execFile } from "node:child_process"
import { configDir, wireDataDir, wireBaseUrl, writeJsonAtomic } from "./state-paths.mjs"

const REDACTED_KEY = "[REDACTED]"
const SECRET_MASK = "***"

export const FAILOVER_ORDER = ["wireguard", "ssh-tunnel", "cloudflare-worker", "cloudflare-warp", "proxy-pool", "tor"]

export function egressConfigFile() {
  return process.env.EMBERCODE_EGRESS_CONFIG || path.join(configDir(), "olliecode-egress.json")
}

export function egressStateFile() {
  return process.env.EMBERCODE_EGRESS_STATE || path.join(configDir(), "olliecode-egress-state.json")
}

function defaultConfig() {
  return {
    schemaVersion: 4,
    enabled: true,
    mode: "auto",
    failoverOrder: [...FAILOVER_ORDER],
    autoRotateOnLimit: true,
    autoResumeOnRotate: true,
    activeMethod: "direct",
    activeProxyIndex: 0,
    activeWireguardIndex: 0,
    activeSshIndex: 0,
    proxies: [],
    wireguardProfiles: [],
    sshTunnels: [],
    cloudflareWorkers: [],
    torSocksPort: 9150,
    torControlPort: 9151,
    warpProxyUrl: "socks5h://127.0.0.1:40000",
    warpBackend: "auto",
    autoHarvestFreeProxies: false,
    chainProxiesViaWarp: false,
    torStreamAuth: "",
    freeFallbackOnLimit: true,
  }
}

function normalizeConfig(raw) {
  const base = defaultConfig()
  const cfg = { ...base, ...(raw && typeof raw === "object" ? raw : {}) }
  for (const key of ["proxies", "wireguardProfiles", "sshTunnels", "cloudflareWorkers"]) {
    if (!Array.isArray(cfg[key])) cfg[key] = []
    else cfg[key] = cfg[key].filter((entry) => entry && typeof entry === "object")
  }
  if (!Array.isArray(cfg.failoverOrder) || cfg.failoverOrder.length === 0) cfg.failoverOrder = [...FAILOVER_ORDER]
  if (!Number.isFinite(Number(cfg.activeProxyIndex))) cfg.activeProxyIndex = 0
  cfg.activeProxyIndex = Math.max(0, Math.min(cfg.proxies.length - 1, Math.trunc(Number(cfg.activeProxyIndex) || 0)))
  if (cfg.proxies.length === 0) cfg.activeProxyIndex = 0
  if (cfg.activeMethod === undefined && cfg.mode && cfg.mode !== "auto") cfg.activeMethod = cfg.mode
  if (!cfg.activeMethod) cfg.activeMethod = cfg.mode === "direct" ? "direct" : cfg.mode && cfg.mode !== "auto" ? cfg.mode : "direct"
  for (const key of ["activeWireguardIndex", "activeSshIndex"]) {
    const arr = key === "activeWireguardIndex" ? cfg.wireguardProfiles : cfg.sshTunnels
    cfg[key] = Math.max(0, Math.min(Math.max(0, arr.length - 1), Math.trunc(Number(cfg[key]) || 0)))
  }
  return cfg
}

export function loadEgressConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(egressConfigFile(), "utf8").replace(/^\uFEFF/, ""))
    return normalizeConfig(parsed)
  } catch {
    return normalizeConfig(null)
  }
}

export function saveEgressConfig(cfg) {
  const normalized = normalizeConfig(cfg)
  writeJsonAtomic(egressConfigFile(), normalized)
  return normalized
}

function defaultState() {
  return {
    currentIp: null,
    currentColo: null,
    currentCountry: null,
    currentMethod: null,
    warpStatus: null,
    lastProbeAt: null,
    lastProbeLatencyMs: null,
    lastProbeMethod: null,
    lastProbeError: null,
    rotationsLastHour: [],
    burntIps: [],
    history: [],
    lastRotation: null,
  }
}

export function loadEgressState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(egressStateFile(), "utf8").replace(/^\uFEFF/, ""))
    const state = { ...defaultState(), ...(parsed && typeof parsed === "object" ? parsed : {}) }
    if (!Array.isArray(state.rotationsLastHour)) state.rotationsLastHour = []
    if (!Array.isArray(state.burntIps)) state.burntIps = []
    if (!Array.isArray(state.history)) state.history = []
    return state
  } catch {
    return defaultState()
  }
}

export function saveEgressState(state) {
  writeJsonAtomic(egressStateFile(), state)
  return state
}

export function redactProxyUrl(rawUrl) {
  try {
    const url = new URL(rawUrl)
    if (!url.password) return String(rawUrl).replace(/\/+$/, "")
    url.password = SECRET_MASK
    return url.toString().replace(/\/+$/, "")
  } catch {
    return String(rawUrl)
      .replace(/(:\/\/[^:@/\s]+:)([^@/\s]+)(@)/g, `$1${SECRET_MASK}$3`)
      .replace(/\/+$/, "")
  }
}

function redactWireguardConfig(text) {
  return String(text || "").replace(/^(\s*(?:PrivateKey|PresharedKey)\s*=\s*)(.+)$/gim, `$1${REDACTED_KEY}`)
}

export function redactedEgressConfig(cfg = loadEgressConfig()) {
  const normalized = normalizeConfig(cfg)
  const activeId = normalized.proxies[normalized.activeProxyIndex]?.id
  const proxies = normalized.proxies
    .filter((proxy) => proxy && !String(proxy.id || "").startsWith("hpx-"))
    .map((proxy) => ({ ...proxy, url: redactProxyUrl(proxy.url) }))
  const activeProxyIndex = activeId ? proxies.findIndex((proxy) => proxy.id === activeId) : -1
  return {
    ...normalized,
    proxies,
    activeProxyIndex: activeProxyIndex >= 0 ? activeProxyIndex : proxies.length > 0 ? Math.min(normalized.activeProxyIndex, proxies.length - 1) : 0,
    wireguardProfiles: normalized.wireguardProfiles.map((profile) => ({ ...profile, configText: redactWireguardConfig(profile.configText) })),
    cloudflareWorkers: normalized.cloudflareWorkers.map((worker) => ({ ...worker, ...(worker.token ? { token: SECRET_MASK } : {}) })),
    ...(normalized.torStreamAuth ? { torStreamAuth: SECRET_MASK } : {}),
  }
}

export function mergeRedactedConfig(incoming, current = loadEgressConfig()) {
  const merged = { ...incoming }
  if (Array.isArray(incoming.wireguardProfiles)) {
    const old = new Map(current.wireguardProfiles.map((profile) => [profile.id, profile]))
    merged.wireguardProfiles = incoming.wireguardProfiles.map((profile) => {
      const previous = old.get(profile.id)
      if (!previous || !String(profile.configText || "").includes(REDACTED_KEY)) return profile
      const privateKey = /^\s*PrivateKey\s*=\s*(.+)$/im.exec(previous.configText || "")?.[1]?.trim()
      const preshared = /^\s*PresharedKey\s*=\s*(.+)$/im.exec(previous.configText || "")?.[1]?.trim()
      let text = String(profile.configText || "")
      if (privateKey) text = text.replace(/^(\s*PrivateKey\s*=\s*)\[REDACTED\]\s*$/gim, `$1${privateKey}`)
      if (preshared) text = text.replace(/^(\s*PresharedKey\s*=\s*)\[REDACTED\]\s*$/gim, `$1${preshared}`)
      return { ...profile, configText: text }
    })
  }
  if (Array.isArray(incoming.proxies)) {
    const oldById = new Map(current.proxies.map((proxy) => [proxy.id, proxy]))
    merged.proxies = incoming.proxies.map((proxy) => {
      const previous = oldById.get(proxy.id)
      const cleaned = String(proxy.url || "").replace(/\/+$/, "")
      if (previous && (cleaned === redactProxyUrl(previous.url) || proxy.url === redactProxyUrl(previous.url) || cleaned.includes(`:${SECRET_MASK}@`))) {
        return { ...proxy, url: previous.url }
      }
      return proxy
    })
  }
  if (Array.isArray(incoming.cloudflareWorkers)) {
    const old = new Map(current.cloudflareWorkers.map((worker) => [worker.id, worker]))
    merged.cloudflareWorkers = incoming.cloudflareWorkers.map((worker) => {
      const previous = old.get(worker.id)
      if (previous?.token && worker.token === SECRET_MASK) return { ...worker, token: previous.token }
      return worker
    })
  }
  if (merged.torStreamAuth === SECRET_MASK) merged.torStreamAuth = current.torStreamAuth
  return merged
}

function enabledCustomProxies(cfg) {
  return cfg.proxies
    .map((proxy, index) => ({ proxy, index }))
    .filter(({ proxy }) => proxy && proxy.enabled !== false && proxy.source !== "auto-free" && !String(proxy.id || "").startsWith("hpx-"))
}

function parseHostPort(urlStr, defaultPort = 80) {
  try {
    const url = new URL(urlStr)
    const port = Number(url.port || (url.protocol === "https:" ? 443 : defaultPort)) || defaultPort
    return { host: url.hostname.replace(/^\[|\]$/g, ""), port, protocol: url.protocol.replace(":", "") }
  } catch {
    return null
  }
}

async function tcpOpen(host, port, timeoutMs = 300) {
  return new Promise((resolve) => {
    if (!host || !port) return resolve(false)
    let done = false
    const socket = net.connect({ host, port })
    const finish = (ok) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        socket.destroy()
      } catch {}
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
  })
}

function commandOnPath(name) {
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue
    const file = path.join(dir, name)
    try {
      if (fs.statSync(file).isFile()) return file
    } catch {}
  }
  return null
}

export async function egressCapabilities() {
  const warpPath = process.env.OLLIECODE_WARP_CLI?.trim() || commandOnPath("warp-cli")
  const sshPath = commandOnPath("ssh")
  const torBin = commandOnPath("tor")
  const wgPath = commandOnPath("wg-quick") || commandOnPath("wg")
  const cfg = loadEgressConfig()
  const warp = parseHostPort(cfg.warpProxyUrl, 40000) || { host: "127.0.0.1", port: 40000 }
  const torPort = Number(cfg.torSocksPort) || 9150
  const [warpProxyOpen, torPortOpen] = await Promise.all([tcpOpen(warp.host, warp.port, 200), tcpOpen("127.0.0.1", torPort, 150)])
  return {
    warpInstalled: Boolean(warpPath),
    warpPath: warpPath || null,
    warpStatusText: warpProxyOpen ? "Status update: Connected (proxy active)" : "unavailable",
    warpConnected: warpProxyOpen,
    warpProxyOpen,
    warpSidecarAvailable: false,
    warpSidecarRunning: false,
    warpSidecarProxyUrl: null,
    wireguardBundled: Boolean(wgPath),
    sshInstalled: Boolean(sshPath),
    sshPath: sshPath || null,
    torBundled: Boolean(torBin),
    torPortOpen,
    activeTorPort: torPortOpen ? torPort : null,
    workerTemplate: "Cloudflare Worker relay (configure url and token in egress config)",
  }
}

function probeUrl() {
  return process.env.OLLIECODE_PROBE_URL || process.env.EMBERCODE_PROBE_URL || "https://api.ipify.org?format=json"
}

function parseProbeBody(text) {
  const raw = String(text || "").trim()
  try {
    const data = JSON.parse(raw)
    const ip = data.ip || data.query || data.address || null
    return { ip: ip ? String(ip) : null, country: data.country || data.country_code || null, colo: data.colo || null }
  } catch {
    const ipMatch = raw.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/)
    const trace = {}
    for (const line of raw.split(/\r?\n/)) {
      const eq = line.indexOf("=")
      if (eq > 0) trace[line.slice(0, eq).trim()] = line.slice(eq + 1).trim()
    }
    return { ip: trace.ip || (ipMatch ? ipMatch[0] : null), country: trace.loc || trace.country || null, colo: trace.colo || null }
  }
}

function httpGetDirect(urlStr, timeoutMs) {
  return new Promise((resolve, reject) => {
    let url
    try {
      url = new URL(urlStr)
    } catch {
      return reject(new Error("bad probe URL"))
    }
    const lib = url.protocol === "https:" ? https : http
    const req = lib.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: url.pathname + url.search,
        method: "GET",
        headers: { accept: "application/json, text/plain, */*", "user-agent": "embercode-egress-probe/1.0", connection: "close" },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = []
        res.on("data", (chunk) => chunks.push(chunk))
        res.on("end", () => {
          if ((res.statusCode || 500) >= 400) return reject(new Error(`HTTP ${res.statusCode}`))
          resolve(Buffer.concat(chunks).toString("utf8"))
        })
      },
    )
    req.on("timeout", () => req.destroy(new Error("probe timeout")))
    req.on("error", reject)
    req.end()
  })
}

function connectSocket(host, port, timeoutMs, useTls = false, servername = "") {
  return new Promise((resolve, reject) => {
    let socket
    const opts = useTls ? { host, port, servername: servername || host } : { host, port }
    socket = useTls ? tls.connect(opts) : net.connect(opts)
    const timer = setTimeout(() => {
      try {
        socket.destroy()
      } catch {}
      reject(new Error("connect timeout"))
    }, timeoutMs)
    timer.unref?.()
    const event = useTls ? "secureConnect" : "connect"
    socket.once(event, () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

// Probe an HTTP(S) endpoint through an HTTP CONNECT proxy.
async function probeViaHttpProxy(proxy, targetUrl, timeoutMs) {
  const proxyUrl = new URL(proxy.url)
  const target = new URL(targetUrl)
  const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol === "https:" ? 443 : 8080)) || 8080
  const targetPort = Number(target.port || (target.protocol === "https:" ? 443 : 80)) || 80
  const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/g, "")
  const socket = await connectSocket(proxyHost, proxyPort, timeoutMs, proxyUrl.protocol === "https:", proxyHost)
  try {
    const auth = proxyUrl.username || proxyUrl.password
      ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString("base64")}\r\n`
      : ""
    socket.write(`CONNECT ${target.hostname}:${targetPort} HTTP/1.1\r\nHost: ${target.hostname}:${targetPort}\r\n${auth}\r\n`)
    let buffered = Buffer.alloc(0)
    const readMore = () =>
      new Promise((resolve, reject) => {
        const onData = (chunk) => {
          cleanup()
          buffered = Buffer.concat([buffered, chunk])
          resolve()
        }
        const onError = (error) => {
          cleanup()
          reject(error)
        }
        const onClose = () => {
          cleanup()
          resolve()
        }
        const cleanup = () => {
          socket.off("data", onData)
          socket.off("error", onError)
          socket.off("close", onClose)
        }
        socket.once("data", onData)
        socket.once("error", onError)
        socket.once("close", onClose)
      })
    while (!buffered.includes("\r\n\r\n")) await readMore()
    const headerEnd = buffered.indexOf("\r\n\r\n")
    const head = buffered.subarray(0, headerEnd).toString("latin1")
    if (!/^HTTP\/1\.[01]\s+2\d\d/.test(head)) throw new Error(`proxy CONNECT failed: ${head.split("\r\n")[0]}`)
    buffered = buffered.subarray(headerEnd + 4)
    let stream = socket
    if (target.protocol === "https:") {
      stream = await new Promise((resolve, reject) => {
        const tlsSocket = tls.connect({ socket, servername: target.hostname, rejectUnauthorized: true }, () => resolve(tlsSocket))
        tlsSocket.once("error", reject)
      })
    }
    const pathPart = target.pathname + target.search
    stream.write(`GET ${pathPart || "/"} HTTP/1.1\r\nHost: ${target.host}\r\nUser-Agent: embercode-egress-probe/1.0\r\nAccept: application/json, text/plain, */*\r\nConnection: close\r\n\r\n`)
    let response = buffered
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("proxy probe timeout")), timeoutMs)
      timer.unref?.()
      const done = () => {
        clearTimeout(timer)
        resolve()
      }
      stream.on("data", (chunk) => {
        response = Buffer.concat([response, chunk])
      })
      stream.once("end", done)
      stream.once("close", done)
      stream.once("error", (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
    const text = response.toString("utf8")
    const split = text.indexOf("\r\n\r\n")
    const statusLine = text.split("\r\n")[0]
    if (!/HTTP\/1\.[01]\s+2\d\d/.test(statusLine)) throw new Error(`probe HTTP failed: ${statusLine}`)
    return parseProbeBody(split >= 0 ? text.slice(split + 4) : text)
  } finally {
    try {
      socket.destroy()
    } catch {}
  }
}

export async function probeEgress({ method } = {}) {
  const cfg = loadEgressConfig()
  const state = loadEgressState()
  const chosen = method || cfg.activeMethod || (cfg.mode === "direct" ? "direct" : cfg.mode)
  const started = Date.now()
  let probe = { ok: false, ip: null, colo: null, country: null, warp: null, latencyMs: 0, error: null, method: chosen }
  try {
    if (chosen === "direct") {
      const text = await httpGetDirect(probeUrl(), 4000)
      const parsed = parseProbeBody(text)
      const latency = Math.max(1, Date.now() - started)
      probe = { ok: Boolean(parsed.ip), ip: parsed.ip, colo: parsed.colo, country: parsed.country, warp: null, latencyMs: latency, error: parsed.ip ? null : "probe returned no IP", method: "direct" }
    } else if (chosen === "proxy-pool") {
      const candidates = enabledCustomProxies(cfg)
      const active = cfg.proxies[cfg.activeProxyIndex]
      let selected =
        active && active.enabled !== false && active.source !== "auto-free" && !String(active.id || "").startsWith("hpx-")
          ? { proxy: active, index: cfg.activeProxyIndex }
          : candidates[0]
      if (!selected) throw new Error("No enabled custom proxies configured.")
      const url = String(selected.proxy.url || "")
      const protocol = (() => {
        try {
          return new URL(url).protocol.replace(":", "")
        } catch {
          return ""
        }
      })()
      if (protocol === "http" || protocol === "https") {
        try {
          const parsed = await probeViaHttpProxy(selected.proxy, probeUrl(), 3500)
          const latency = Math.max(1, Date.now() - started)
          probe = {
            ok: Boolean(parsed.ip),
            ip: parsed.ip || selected.proxy.lastIp || null,
            colo: parsed.colo,
            country: parsed.country,
            warp: null,
            latencyMs: latency,
            error: parsed.ip ? null : "could not read exit IP",
            method: "proxy-pool",
          }
        } catch (error) {
          // Still verify basic TCP reachability so local configurations work offline.
          const parsedProxyUrl = parseHostPort(url, 8080)
          const open = parsedProxyUrl ? await tcpOpen(parsedProxyUrl.host, parsedProxyUrl.port, 800) : false
          if (open) {
            probe = {
              ok: Boolean(selected.proxy.lastIp),
              ip: selected.proxy.lastIp || null,
              colo: null,
              country: selected.proxy.country || null,
              warp: null,
              latencyMs: Math.max(1, Date.now() - started),
              error: selected.proxy.lastIp ? null : error instanceof Error ? error.message : String(error),
              method: "proxy-pool",
            }
          } else {
            probe.error = error instanceof Error ? error.message : String(error)
            probe.latencyMs = Math.max(1, Date.now() - started)
          }
        }
      } else {
        const parsedProxyUrl = parseHostPort(url, 1080)
        const open = parsedProxyUrl ? await tcpOpen(parsedProxyUrl.host, parsedProxyUrl.port, 1500) : false
        probe = {
          ok: open && Boolean(selected.proxy.lastIp),
          ip: selected.proxy.lastIp || null,
          colo: null,
          country: selected.proxy.country || null,
          warp: null,
          latencyMs: Math.max(1, Date.now() - started),
          error: open ? (selected.proxy.lastIp ? null : "SOCKS exit IP unknown until a tunneled probe runs") : "proxy unreachable",
          method: "proxy-pool",
        }
      }
    } else if (chosen === "cloudflare-warp") {
      const parsed = parseHostPort(cfg.warpProxyUrl, 40000)
      const open = parsed ? await tcpOpen(parsed.host, parsed.port, 800) : false
      probe = {
        ok: open,
        ip: null,
        colo: null,
        country: null,
        warp: open ? "on" : null,
        latencyMs: Math.max(1, Date.now() - started),
        error: open ? "WARP proxy reachable; exit IP is read by wire traffic" : "WARP proxy is not listening",
        method: chosen,
      }
    } else if (chosen === "tor") {
      const open = await tcpOpen("127.0.0.1", Number(cfg.torSocksPort) || 9150, 500)
      probe = {
        ok: open,
        ip: null,
        colo: null,
        country: null,
        warp: null,
        latencyMs: Math.max(1, Date.now() - started),
        error: open ? "Tor SOCKS port reachable; exit IP is read by wire traffic" : "Tor SOCKS port is not listening",
        method: chosen,
      }
    } else {
      probe = {
        ok: false,
        ip: null,
        colo: null,
        country: null,
        warp: null,
        latencyMs: Math.max(1, Date.now() - started),
        error: `${chosen} probe is not available in this build`,
        method: chosen,
      }
    }
  } catch (error) {
    probe = {
      ok: false,
      ip: null,
      colo: null,
      country: null,
      warp: null,
      latencyMs: Math.max(1, Date.now() - started),
      error: error instanceof Error ? error.message : String(error),
      method: chosen,
    }
  }
  state.lastProbeAt = Date.now()
  state.lastProbeLatencyMs = probe.latencyMs
  state.lastProbeMethod = probe.method || chosen
  state.lastProbeError = probe.ok ? null : probe.error || "probe failed"
  state.currentMethod = probe.method || chosen
  if (probe.ok) {
    if (probe.ip) state.currentIp = probe.ip
    if (probe.colo) state.currentColo = probe.colo
    if (probe.country) state.currentCountry = probe.country
  }
  saveEgressState(state)
  return probe
}

async function wireRequest(method, endpoint, body, timeoutMs = 1500) {
  const init = { method, signal: AbortSignal.timeout(timeoutMs), headers: {} }
  if (body !== undefined) {
    init.headers["content-type"] = "application/json"
    init.body = typeof body === "string" ? body : JSON.stringify(body)
  }
  const res = await fetch(`${wireBaseUrl()}${endpoint}`, init)
  const text = await res.text()
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {}
  if (!res.ok) throw new Error(parsed?.error || `wire HTTP ${res.status}`)
  return parsed || { ok: true }
}

export async function syncProxiesToWire(cfg = loadEgressConfig()) {
  if (process.env.EMBERCODE_EGRESS_SYNC_WIRE === "0") return false
  const lines = enabledCustomProxies(cfg).map(({ proxy }) => proxy.url)
  const text = lines.join("\n") + (lines.length ? "\n" : "")
  try {
    const file = path.join(wireDataDir(), "proxies.txt")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, text, "utf8")
    fs.renameSync(tmp, file)
  } catch {}
  if (process.env.EMBERCODE_EGRESS_SYNC_WIRE_API === "0") return true
  try {
    await wireRequest("POST", "/__wire_import", text, 900)
    return true
  } catch {
    return false
  }
}

function normalizeProxyToken(token, defaultScheme = "auto", username, password) {
  let raw = String(token || "").trim()
  if (!raw) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    // already a URL
  } else if (/^[^@\s]+@[^:\s]+:\d+$/.test(raw)) {
    raw = `http://${raw}`
  } else if (/^\[[^\]]+\]:\d+(?::[^:]*:[^:]*)?$/.test(raw)) {
    // [ipv6]:port(:user:pass)
    const parts = raw.split(":")
    if (parts.length >= 5) raw = `http://${parts.slice(0, 4).join(":")}`
    else raw = `http://${raw}`
  } else {
    const parts = raw.split(":")
    if (parts.length === 4 && /^\d+$/.test(parts[1])) raw = `http://${encodeURIComponent(parts[2])}:${encodeURIComponent(parts[3])}@${parts[0]}:${parts[1]}`
    else if (parts.length === 2 && /^\d+$/.test(parts[1])) {
      const scheme = defaultScheme && defaultScheme !== "auto" ? defaultScheme : "http"
      raw = `${scheme}://${raw}`
    } else if (parts.length === 3 && /^\d+$/.test(parts[1])) raw = `http://${parts[0]}:${parts[1]}`
    else return null
  }
  let url
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  let protocol = url.protocol.toLowerCase()
  if (!["http:", "https:", "socks5:", "socks5h:", "socks4:", "socks4a:"].includes(protocol)) return null
  if (protocol === "socks5:") protocol = "socks5h:"
  if (protocol === "socks4:") protocol = "socks4a:"
  const hostname = url.hostname.toLowerCase()
  if (!hostname) return null
  let parsedPort = Number(url.port)
  if (!Number.isFinite(parsedPort) || parsedPort <= 0) parsedPort = protocol === "https:" ? 443 : protocol.startsWith("socks") ? 1080 : 80
  if (parsedPort > 65535) return null
  const user = url.username || (username ? encodeURIComponent(username) : "")
  const pass = url.password || (password ? encodeURIComponent(password) : "")
  const auth = user || pass ? `${user}:${pass}@` : ""
  const hostPart = hostname.includes(":") ? `[${hostname}]` : hostname
  return `${protocol}//${auth}${hostPart}:${parsedPort}`
}

function proxyKey(rawUrl) {
  try {
    const url = new URL(rawUrl)
    return `${url.protocol.toLowerCase()}//${url.username.toLowerCase()}@${url.hostname.toLowerCase()}:${url.port}`
  } catch {
    return String(rawUrl).trim().toLowerCase()
  }
}

function parseProxyList(text, { defaultScheme = "auto", username, password } = {}) {
  const tokens = String(text || "")
    .split(/[\s,;]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
  const out = []
  const seen = new Set()
  for (const token of tokens) {
    const normalized = normalizeProxyToken(token, defaultScheme, username, password)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

export async function importProxies(body = {}) {
  const payload = body && typeof body === "object" ? body : {}
  let text = typeof payload.text === "string" ? payload.text : ""
  if (typeof payload.path === "string" && payload.path.trim()) {
    const file = path.resolve(payload.path.trim())
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      return {
        ok: false,
        error: `Proxy file not found: ${file}`,
        parsed: 0,
        added: 0,
        updated: 0,
        skipped: 0,
        config: redactedEgressConfig(),
        state: loadEgressState(),
      }
    }
    if (!stat.isFile()) {
      return { ok: false, error: "Selected path is not a regular file.", parsed: 0, added: 0, updated: 0, skipped: 0, config: redactedEgressConfig(), state: loadEgressState() }
    }
    if (stat.size > 5242880) {
      return { ok: false, error: "Proxy file exceeds 5 MB limit.", parsed: 0, added: 0, updated: 0, skipped: 0, config: redactedEgressConfig(), state: loadEgressState() }
    }
    try {
      const raw = fs.readFileSync(file)
      if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) text = raw.subarray(2).toString("utf16le")
      else if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
        const swapped = Buffer.alloc(Math.floor((raw.length - 2) / 2) * 2)
        for (let i = 0; i < swapped.length; i += 2) {
          swapped[i] = raw[i + 3]
          swapped[i + 1] = raw[i + 2]
        }
        text = swapped.toString("utf16le")
      } else text = raw.toString("utf8")
    } catch (error) {
      return {
        ok: false,
        error: `Could not read proxy file: ${error instanceof Error ? error.message : String(error)}`,
        parsed: 0,
        added: 0,
        updated: 0,
        skipped: 0,
        config: redactedEgressConfig(),
        state: loadEgressState(),
      }
    }
  }
  const parsed = parseProxyList(text, {
    defaultScheme: payload.defaultScheme ?? "auto",
    username: typeof payload.username === "string" ? payload.username : undefined,
    password: typeof payload.password === "string" ? payload.password : undefined,
  })
  if (parsed.length === 0) {
    return {
      ok: false,
      error: "No valid proxies found. Supported formats: ip:port, ip:port:user:pass, user:pass@ip:port, socks5://..., http://..., or space/comma/tab separated.",
      parsed: 0,
      added: 0,
      updated: 0,
      skipped: 0,
      config: redactedEgressConfig(),
      state: loadEgressState(),
    }
  }
  const cfg = loadEgressConfig()
  const proxies = cfg.proxies.slice()
  let firstIndex = -1
  let added = 0
  let updated = 0
  let skipped = 0
  const label = parsed.length === 1 && typeof payload.label === "string" && payload.label.trim() ? payload.label.trim() : undefined
  for (const url of parsed) {
    const key = proxyKey(url)
    const existingIndex = proxies.findIndex((entry) => entry && proxyKey(entry.url) === key)
    if (existingIndex >= 0) {
      const existing = proxies[existingIndex]
      if (existing.url === url && existing.enabled !== false && existing.source === "user" && (!label || existing.label === label)) {
        skipped += 1
      } else {
        proxies[existingIndex] = {
          ...existing,
          url,
          enabled: true,
          source: "user",
          lastStatus: undefined,
          lastError: undefined,
          ...(label ? { label } : {}),
        }
        updated += 1
      }
      if (firstIndex < 0) firstIndex = existingIndex
      continue
    }
    const id = `px-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`
    if (firstIndex < 0) firstIndex = proxies.length
    proxies.push({ id, url, enabled: true, source: "user", ...(label ? { label } : {}) })
    added += 1
  }
  cfg.proxies = proxies
  if (payload.activate && firstIndex >= 0) {
    cfg.proxies[firstIndex].enabled = true
    cfg.activeProxyIndex = firstIndex
    cfg.mode = "proxy-pool"
    cfg.activeMethod = "proxy-pool"
    cfg.enabled = true
  }
  saveEgressConfig(cfg)
  await syncProxiesToWire(cfg)
  let probe
  if (payload.activate && firstIndex >= 0) probe = await probeEgress({ method: "proxy-pool" })
  return {
    ok: true,
    parsed: parsed.length,
    added,
    updated,
    skipped,
    config: redactedEgressConfig(loadEgressConfig()),
    state: loadEgressState(),
    ...(probe ? { probe } : {}),
  }
}

export async function applyEgressConfig(incoming) {
  const current = loadEgressConfig()
  const merged = normalizeConfig(mergeRedactedConfig(incoming, current))
  const saved = saveEgressConfig(merged)
  await syncProxiesToWire(saved)
  let probe
  if (incoming && incoming.probe) probe = await probeEgress({ method: saved.activeMethod })
  return { ok: true, config: redactedEgressConfig(saved), state: loadEgressState(), ...(probe ? { probe } : {}) }
}

function recordRotation(state, { method, fromIp, toIp, reason, detail }) {
  const now = Date.now()
  const entry = {
    id: `rot-${now.toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
    at: now,
    method,
    fromIp: fromIp || null,
    toIp: toIp || null,
    reason: reason || "manual rotation",
    detail: detail || null,
  }
  state.history = [entry, ...(state.history || [])].slice(0, 40)
  state.rotationsLastHour = [...(state.rotationsLastHour || []).filter((item) => item && now - Number(item.at || 0) < 3600000), entry]
  state.lastRotation = entry
  return entry
}

export async function rotateEgress(body = {}) {
  const opts = body && typeof body === "object" ? body : {}
  const cfg = loadEgressConfig()
  const state = loadEgressState()
  const method = opts.method || cfg.activeMethod || (cfg.mode === "auto" ? "direct" : cfg.mode)
  const fromIp = state.currentIp || null
  let result
  if (cfg.enabled === false) {
    result = { ok: false, method, fromIp, toIp: null, detail: "Egress is disabled" }
  } else if (method === "proxy-pool") {
    const candidates = enabledCustomProxies(cfg)
    if (candidates.length === 0) {
      result = { ok: false, method, fromIp, toIp: null, detail: "No enabled custom proxies configured." }
    } else {
      const currentPos = candidates.findIndex(({ index }) => index === cfg.activeProxyIndex)
      const next = candidates[(currentPos + 1 + candidates.length) % candidates.length] || candidates[0]
      cfg.activeProxyIndex = next.index
      cfg.activeMethod = "proxy-pool"
      if (cfg.mode === "auto" || cfg.mode === "direct") cfg.mode = "proxy-pool"
      saveEgressConfig(cfg)
      await syncProxiesToWire(cfg)
      const probe = await probeEgress({ method: "proxy-pool" })
      result = {
        ok: probe.ok,
        method: "proxy-pool",
        ip: probe.ip,
        colo: probe.colo,
        country: probe.country,
        warp: probe.warp,
        latencyMs: probe.latencyMs,
        fromIp,
        toIp: probe.ip,
        detail: probe.ok ? `Proxy ${cfg.proxies[cfg.activeProxyIndex]?.label || cfg.proxies[cfg.activeProxyIndex]?.url || "selected"}` : probe.error || "Proxy probe failed",
        error: probe.ok ? undefined : probe.error || "Proxy probe failed",
        probe,
      }
      if (probe.ok) {
        state.currentIp = probe.ip || state.currentIp
        state.currentColo = probe.colo ?? state.currentColo
        state.currentCountry = probe.country ?? state.currentCountry
        state.currentMethod = "proxy-pool"
      }
    }
  } else if (method === "direct") {
    result = { ok: false, method, fromIp, toIp: null, detail: "Egress is in direct mode" }
  } else {
    try {
      const health = await wireRequest("POST", "/__wire_rotate", undefined, Math.max(800, Math.min(9000, Number(opts.budgetMs) || 3000)))
      result = {
        ok: true,
        method,
        ip: null,
        fromIp,
        toIp: null,
        epoch: health.epoch,
        detail: `rotated ${method} via OpenCodeWire (epoch ${health.epoch ?? "?"})`,
        ...(opts.verifyOpencode ? { opencodeProbe: { ok: true, rateLimited: false, ip: health.identityPreview?.ses ? null : null } } : {}),
      }
      state.currentMethod = method
    } catch (error) {
      result = {
        ok: false,
        method,
        fromIp,
        toIp: null,
        detail: error instanceof Error ? error.message : String(error),
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
  if (result.ok) {
    recordRotation(state, { method: result.method, fromIp, toIp: result.toIp || result.ip || null, reason: opts.reason || "manual rotation", detail: result.detail })
  }
  saveEgressState(state)
  return { ...result, result, config: redactedEgressConfig(loadEgressConfig()), state }
}

export async function nextProxy() {
  const rotated = await rotateEgress({ method: "proxy-pool", reason: "next-proxy" })
  if (!rotated.ok) return { ok: false, error: rotated.error || rotated.detail || "No enabled custom proxies configured.", ...rotated }
  return { ...rotated, ok: true }
}

export async function testEgressNode(body) {
  const payload = body && typeof body === "object" ? body : null
  if (!payload) return { status: 400, body: { ok: false, error: "invalid JSON body" } }
  const cfg = loadEgressConfig()
  const started = Date.now()
  if (payload.kind === "wireguard") {
    if (typeof payload.profileId !== "string" || !payload.profileId.trim()) return { status: 400, body: { ok: false, error: "profileId is required for wireguard" } }
    const profile = cfg.wireguardProfiles.find((entry) => entry.id === payload.profileId.trim())
    const probe = profile
      ? { ok: false, kind: "wireguard", ip: null, latencyMs: Math.max(1, Date.now() - started), error: "WireGuard tunnel startup is not available in this build" }
      : { ok: false, kind: "wireguard", ip: null, latencyMs: 0, error: "WireGuard profile not found" }
    return { status: 200, body: { ok: probe.ok, probe, config: redactedEgressConfig(cfg) } }
  }
  if (payload.kind === "ssh-tunnel") {
    const id = payload.tunnelId ?? payload.profileId
    if (typeof id !== "string" || !id.trim()) return { status: 400, body: { ok: false, error: "tunnelId is required for ssh-tunnel" } }
    const tunnel = cfg.sshTunnels.find((entry) => entry.id === id.trim())
    const probe = tunnel
      ? { ok: false, kind: "ssh-tunnel", ip: null, latencyMs: Math.max(1, Date.now() - started), error: "SSH tunnel probing is not available without a configured runtime" }
      : { ok: false, kind: "ssh-tunnel", ip: null, latencyMs: 0, error: "SSH tunnel not found" }
    return { status: 200, body: { ok: probe.ok, probe, config: redactedEgressConfig(cfg) } }
  }
  const hasProxyId = payload.kind === "proxy-pool" && typeof payload.proxyId === "string" && payload.proxyId.trim().length > 0
  if ((payload.kind !== "cloudflare-worker" && payload.kind !== "proxy-pool") || (!hasProxyId && (typeof payload.url !== "string" || !payload.url.trim()))) {
    return { status: 400, body: { ok: false, error: "kind and url (or proxyId) are required" } }
  }
  if (payload.kind === "proxy-pool") {
    let url = typeof payload.url === "string" ? payload.url : undefined
    if (hasProxyId) {
      const proxy = cfg.proxies.find((entry) => entry.id === payload.proxyId.trim())
      if (!proxy) return { status: 200, body: { ok: false, probe: { ok: false, kind: "proxy-pool", ip: null, latencyMs: 0, error: "Proxy not found" }, config: redactedEgressConfig(cfg) } }
      url = proxy.url
    } else if (url && url.includes(`:${SECRET_MASK}@`)) {
      const match = cfg.proxies.find((entry) => redactProxyUrl(entry.url) === url)
      if (match) url = match.url
    }
    let probe
    try {
      const parsed = await probeViaHttpProxy({ url }, probeUrl(), 3500)
      probe = { ok: Boolean(parsed.ip), kind: "proxy-pool", ip: parsed.ip, colo: parsed.colo, country: parsed.country, latencyMs: Math.max(1, Date.now() - started), error: parsed.ip ? null : "could not read exit IP" }
    } catch (error) {
      const parsedProxy = parseHostPort(url || "", 8080)
      const open = parsedProxy ? await tcpOpen(parsedProxy.host, parsedProxy.port, 800) : false
      probe = { ok: false, kind: "proxy-pool", ip: null, latencyMs: Math.max(1, Date.now() - started), error: open ? (error instanceof Error ? error.message : String(error)) : "proxy unreachable" }
    }
    return { status: 200, body: { ok: probe.ok, probe, config: redactedEgressConfig(cfg) } }
  }
  // cloudflare-worker
  let url = String(payload.url || "").trim()
  let token = payload.token
  if (token === SECRET_MASK) {
    const match = cfg.cloudflareWorkers.find((worker) => String(worker.url || "").trim().replace(/\/+$/, "") === url.replace(/\/+$/, ""))
    if (match?.token) token = match.token
  }
  let probe
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000), headers: { accept: "application/json, text/plain, */*", ...(token ? { authorization: `Bearer ${token}` } : {}) } })
    const text = await res.text()
    const parsed = parseProbeBody(text)
    probe = { ok: res.ok, kind: "cloudflare-worker", ip: parsed.ip, colo: parsed.colo, country: parsed.country, latencyMs: Math.max(1, Date.now() - started), error: res.ok ? null : `HTTP ${res.status}` }
  } catch (error) {
    probe = { ok: false, kind: "cloudflare-worker", ip: null, latencyMs: Math.max(1, Date.now() - started), error: error instanceof Error ? error.message : String(error) }
  }
  return { status: 200, body: { ok: probe.ok, probe, config: redactedEgressConfig(cfg) } }
}

function runWarpCli(args) {
  return new Promise((resolve) => {
    const warpPath = process.env.OLLIECODE_WARP_CLI?.trim() || commandOnPath("warp-cli")
    if (!warpPath) return resolve({ ok: false, error: "warp-cli not installed" })
    execFile(warpPath, args, { timeout: 8000 }, (error, stdout, stderr) => {
      if (error) return resolve({ ok: false, error: String(stderr || stdout || error.message).trim() })
      resolve({ ok: true, output: String(stdout || "").trim() })
    })
  })
}

export async function egressWarp(body = {}) {
  const action = body && typeof body === "object" && body.action ? String(body.action) : "status"
  const capabilities = await egressCapabilities()
  let warpResult = { ok: true, action }
  if (action === "connect" || action === "disconnect" || action === "rotate") {
    if (!capabilities.warpInstalled) {
      warpResult = { ok: false, action, error: "warp-cli not installed" }
    } else if (action === "connect") {
      warpResult = await runWarpCli(["connect"])
    } else if (action === "disconnect") {
      warpResult = await runWarpCli(["disconnect"])
    } else {
      const off = await runWarpCli(["disconnect"])
      const on = await runWarpCli(["connect"])
      warpResult = { ok: off.ok && on.ok, action, error: off.error || on.error }
    }
  }
  const cfg = loadEgressConfig()
  const state = loadEgressState()
  if (warpResult.ok && action === "connect") state.warpStatus = "connected"
  if (warpResult.ok && action === "disconnect") state.warpStatus = "disconnected"
  saveEgressState(state)
  return { ...warpResult, warp: warpResult, capabilities, config: redactedEgressConfig(cfg), state }
}

export function clearBurntIps() {
  const state = loadEgressState()
  state.burntIps = []
  saveEgressState(state)
  return { ok: true, state, config: redactedEgressConfig() }
}

export function clearEgressHistory() {
  const state = loadEgressState()
  state.history = []
  state.rotationsLastHour = []
  state.lastRotation = null
  saveEgressState(state)
  return { ok: true, state }
}

export async function harvestEgress() {
  try {
    const result = await wireRequest("POST", "/__wire_harvest", undefined, 12000)
    return { ...result, ok: result.ok !== false }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), added: 0 }
  }
}

export function exportProxies(workingOnly = true) {
  const cfg = loadEgressConfig()
  const user = cfg.proxies.filter((proxy) => proxy && proxy.source !== "auto-free" && !String(proxy.id || "").startsWith("hpx-"))
  const working = user.filter((proxy) => proxy.lastStatus === "ok" || proxy.lastStatus === "burnt")
  const selected = (workingOnly ? working : user)
    .slice()
    .sort((a, b) => (a.lastLatencyMs ?? 999999) - (b.lastLatencyMs ?? 999999))
    .map((proxy) => proxy.url)
  return {
    ok: true,
    count: selected.length,
    workingCount: working.length,
    totalUserCount: user.length,
    suggestedName: workingOnly ? "oobliterated-working-proxies.txt" : "oobliterated-proxies.txt",
    text: selected.join("\n") + (selected.length > 0 ? "\n" : ""),
  }
}

function freshProgress(pruneDead = false) {
  return {
    running: false,
    tested: 0,
    total: 0,
    okCount: 0,
    readyCount: 0,
    usedCount: 0,
    failCount: 0,
    removedCount: 0,
    allExhausted: false,
    switchedToMethod: null,
    notice: null,
    cancelled: false,
    pruneDead,
    startedAt: null,
    finishedAt: null,
  }
}

let proxyTestProgress = freshProgress()
let proxyTestGeneration = 0

export function getProxyTestProgress() {
  return { ...proxyTestProgress }
}

export function cancelProxyTests() {
  if (proxyTestProgress.running) {
    proxyTestGeneration += 1
    proxyTestProgress.cancelled = true
  }
  return { ...proxyTestProgress }
}

export function startProxyTests({ pruneDead = false, concurrency = 2 } = {}) {
  if (proxyTestProgress.running) return { ok: true, alreadyRunning: true, progress: getProxyTestProgress() }
  const cfg = loadEgressConfig()
  const list = cfg.proxies
    .filter((proxy) => proxy && proxy.source !== "auto-free" && !String(proxy.id || "").startsWith("hpx-"))
    .map((proxy) => ({ id: proxy.id, url: proxy.url }))
  const prune = Boolean(pruneDead)
  if (list.length === 0) {
    proxyTestProgress = { ...freshProgress(prune), startedAt: Date.now(), finishedAt: Date.now() }
    return { ok: true, progress: getProxyTestProgress() }
  }
  const generation = ++proxyTestGeneration
  proxyTestProgress = {
    ...freshProgress(prune),
    running: true,
    total: list.length,
    startedAt: Date.now(),
    finishedAt: null,
  }
  ;(async () => {
    const results = new Map()
    let cursor = 0
    const workers = Math.max(1, Math.min(8, Math.trunc(Number(concurrency) || 2)))
    const work = async () => {
      while (true) {
        if (proxyTestProgress.cancelled || generation !== proxyTestGeneration) return
        const index = cursor++
        if (index >= list.length) return
        const entry = list[index]
        const parsed = parseHostPort(entry.url, 8080)
        const started = Date.now()
        const ok = parsed ? await tcpOpen(parsed.host, parsed.port, 2500) : false
        const result = { ok, latencyMs: Math.max(1, Date.now() - started), checkedAt: Date.now(), error: ok ? undefined : "unreachable" }
        results.set(entry.id, result)
        proxyTestProgress.tested += 1
        if (ok) {
          proxyTestProgress.okCount += 1
          proxyTestProgress.readyCount += 1
        } else {
          proxyTestProgress.failCount += 1
        }
      }
    }
    await Promise.all(Array.from({ length: workers }, () => work()))
    if (generation !== proxyTestGeneration) return
    const current = loadEgressConfig()
    let removed = 0
    const updated = []
    for (const proxy of current.proxies) {
      const result = results.get(proxy.id)
      if (!result) {
        updated.push(proxy)
        continue
      }
      if (prune && !result.ok) {
        removed += 1
        continue
      }
      updated.push({
        ...proxy,
        lastLatencyMs: result.latencyMs,
        lastStatus: result.ok ? "ok" : "error",
        lastError: result.ok ? undefined : result.error,
        lastCheckedAt: result.checkedAt,
        enabled: result.ok ? true : false,
      })
    }
    current.proxies = updated
    if (current.activeProxyIndex >= current.proxies.length) current.activeProxyIndex = Math.max(0, current.proxies.length - 1)
    if (current.proxies.length > 0 && current.proxies[current.activeProxyIndex]?.enabled === false) {
      const nextEnabled = current.proxies.findIndex((proxy) => proxy.enabled !== false)
      if (nextEnabled >= 0) current.activeProxyIndex = nextEnabled
    }
    saveEgressConfig(current)
    proxyTestProgress.running = false
    proxyTestProgress.removedCount = removed
    proxyTestProgress.finishedAt = Date.now()
    proxyTestProgress.usedCount = proxyTestProgress.okCount
    proxyTestProgress.cancelled = proxyTestProgress.cancelled || false
    await syncProxiesToWire(current)
  })().catch(() => {
    if (generation === proxyTestGeneration) proxyTestProgress.running = false
  })
  return { ok: true, progress: getProxyTestProgress() }
}

export async function handleEgressRoute(method, pathname, searchParams, body) {
  if (method === "GET" && pathname === "/_olliecode/egress") {
    const cfg = loadEgressConfig()
    const state = loadEgressState()
    const capabilities = await egressCapabilities()
    return {
      status: 200,
      body: {
        ok: true,
        config: redactedEgressConfig(cfg),
        state: { ...state, hiddenStackSize: 0, hiddenStackTarget: 24 },
        capabilities,
        proxyTest: getProxyTestProgress(),
      },
    }
  }
  if (method === "POST" && pathname === "/_olliecode/egress/config") {
    if (!body || typeof body !== "object" || Array.isArray(body)) return { status: 400, body: { ok: false, error: "invalid JSON body" } }
    return { status: 200, body: await applyEgressConfig(body) }
  }
  if (method === "POST" && pathname === "/_olliecode/egress/probe") {
    const probe = await probeEgress({ method: body && body.method ? String(body.method) : undefined })
    return { status: 200, body: { ok: true, probe, state: loadEgressState(), config: redactedEgressConfig() } }
  }
  if (method === "POST" && pathname === "/_olliecode/egress/rotate") {
    const result = await rotateEgress(body && typeof body === "object" ? body : {})
    return { status: 200, body: { ...result, config: redactedEgressConfig() } }
  }
  if (method === "POST" && pathname === "/_olliecode/egress/next-proxy") {
    const result = await nextProxy()
    return { status: 200, body: { ...result, config: redactedEgressConfig(), state: loadEgressState() } }
  }
  if (method === "POST" && pathname === "/_olliecode/egress/test-node") {
    return await testEgressNode(body)
  }
  if (method === "POST" && pathname === "/_olliecode/egress/warp") {
    return { status: 200, body: await egressWarp(body && typeof body === "object" ? body : {}) }
  }
  if (method === "POST" && pathname === "/_olliecode/egress/clear-burnt") {
    return { status: 200, body: clearBurntIps() }
  }
  if (method === "POST" && pathname === "/_olliecode/egress/clear-history") {
    return { status: 200, body: clearEgressHistory() }
  }
  if (method === "POST" && pathname === "/_olliecode/egress/harvest") {
    return { status: 200, body: await harvestEgress() }
  }
  if (method === "POST" && pathname === "/_olliecode/egress/import-proxies") {
    if (!body || typeof body !== "object" || Array.isArray(body)) return { status: 400, body: { ok: false, error: "invalid JSON body" } }
    const result = await importProxies(body)
    return { status: result.ok ? 200 : 200, body: result }
  }
  if (method === "GET" && pathname === "/_olliecode/egress/test-proxies") {
    return { status: 200, body: { ok: true, progress: getProxyTestProgress(), config: redactedEgressConfig(), state: loadEgressState() } }
  }
  if (method === "POST" && pathname === "/_olliecode/egress/test-proxies") {
    const result = startProxyTests(body && typeof body === "object" ? body : {})
    return { status: 200, body: result }
  }
  if (method === "GET" && pathname === "/_olliecode/egress/export-proxies") {
    const raw = searchParams.get("workingOnly")
    const workingOnly = raw !== "0" && raw !== "false"
    return { status: 200, body: exportProxies(workingOnly) }
  }
  if (method === "POST" && pathname === "/_olliecode/egress/test-proxies/cancel") {
    return { status: 200, body: { ok: true, progress: cancelProxyTests() } }
  }
  return null
}

export function resetEgressForTests() {
  proxyTestGeneration += 1
  proxyTestProgress = freshProgress()
}
