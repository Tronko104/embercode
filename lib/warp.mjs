import dns from "node:dns/promises"
import fs from "node:fs"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import net from "node:net"

export const WG_INTERFACE = process.env.EMBERCODE_WG_IFACE || "wg0"
export const WARP_ENDPOINT_HOST = "engage.cloudflareclient.com"
export const WARP_ENDPOINT_PORT = 2408

export function parseWarpProfile(text) {
  const profile = { addresses: [], interface: {}, peer: {} }
  let section = null
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    if (line.startsWith("[")) {
      section = line.slice(1, -1).trim().toLowerCase()
      continue
    }
    const eq = line.indexOf("=")
    if (eq < 0 || !section) continue
    const key = line.slice(0, eq).trim().toLowerCase()
    const value = line.slice(eq + 1).trim()
    if (section === "interface") {
      if (key === "address") {
        for (const part of value.split(",")) {
          const addr = part.trim()
          if (addr) profile.addresses.push(addr)
        }
      } else profile.interface[key] = value
    } else if (section === "peer") {
      profile.peer[key] = value
    }
  }
  return profile
}

export function buildWgSetConf(profile, { endpointOverride } = {}) {
  const lines = ["[Interface]", `PrivateKey = ${profile.interface.privatekey}`]
  lines.push("[Peer]", `PublicKey = ${profile.peer.publickey}`)
  const endpoint = endpointOverride || profile.peer.endpoint
  if (endpoint) lines.push(`Endpoint = ${endpoint}`)
  lines.push(`AllowedIPs = ${profile.peer.allowedips || "0.0.0.0/0, ::/0"}`)
  lines.push("PersistentKeepalive = 25")
  return lines.join("\n") + "\n"
}

function run(cmd, args, { allowFail = false } = {}) {
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 60000 })
  if (res.status !== 0 && !allowFail) {
    const detail = (res.stderr || res.stdout || res.error?.message || "").trim()
    throw new Error(`${cmd} ${args.join(" ")}: ${detail || `exit ${res.status}`}`)
  }
  return res
}

export async function resolveEndpoint(host = WARP_ENDPOINT_HOST, port = WARP_ENDPOINT_PORT) {
  try {
    const { address } = await dns.lookup(host, { family: 4 })
    return `${address}:${port}`
  } catch {
    try {
      const { address } = await dns.lookup(host)
      return address.includes(":") ? `[${address}]:${port}` : `${address}:${port}`
    } catch (err) {
      throw new Error(`impossibile risolvere ${host}: ${err?.message || err}`)
    }
  }
}

export async function registerWarp({ wgcfPath, workDir }) {
  fs.mkdirSync(workDir, { recursive: true })
  for (const file of ["wgcf-account.toml", "wgcf-profile.conf"]) {
    try {
      fs.rmSync(path.join(workDir, file), { force: true })
    } catch {
      // niente
    }
  }
  const register = spawnSync(wgcfPath, ["register", "--accept-tos"], { cwd: workDir, encoding: "utf8", timeout: 60000 })
  if (register.status !== 0) {
    throw new Error(`wgcf register: ${(register.stderr || register.stdout || register.error?.message || "").trim() || `exit ${register.status}`}`)
  }
  const generate = spawnSync(wgcfPath, ["generate"], { cwd: workDir, encoding: "utf8", timeout: 60000 })
  if (generate.status !== 0) {
    throw new Error(`wgcf generate: ${(generate.stderr || generate.stdout || generate.error?.message || "").trim() || `exit ${generate.status}`}`)
  }
  const profilePath = path.join(workDir, "wgcf-profile.conf")
  const text = fs.readFileSync(profilePath, "utf8")
  const profile = parseWarpProfile(text)
  if (!profile.interface.privatekey || !profile.peer.publickey) {
    throw new Error("profilo WARP incompleto generato da wgcf")
  }
  return profile
}

let userspaceChild = null

function ipCommands(iface, profile, { deleteFirst = true } = {}) {
  if (deleteFirst) run("ip", ["link", "del", "dev", iface], { allowFail: true })
  const addresses = profile.addresses.length ? profile.addresses : ["172.16.0.2/32"]
  for (const addr of addresses) run("ip", ["addr", "add", addr, "dev", iface])
  run("ip", ["link", "set", "dev", iface, "mtu", profile.interface.mtu || "1280", "up"])
  run("ip", ["-4", "route", "add", "default", "dev", iface], { allowFail: true })
  run("ip", ["-6", "route", "add", "default", "dev", iface], { allowFail: true })
}

function kernelWireguard(profile, { iface, endpointOverride, workDir }) {
  const confPath = path.join(workDir, "wg-setconf.conf")
  fs.writeFileSync(confPath, buildWgSetConf(profile, { endpointOverride }), { mode: 0o600 })
  run("ip", ["link", "del", "dev", iface], { allowFail: true })
  const add = spawnSync("ip", ["link", "add", "dev", iface, "type", "wireguard"], { encoding: "utf8", timeout: 30000 })
  if (add.status !== 0) {
    const detail = (add.stderr || add.stdout || add.error?.message || "").trim()
    throw new Error(`ip link add wireguard: ${detail || `exit ${add.status}`}`)
  }
  const set = spawnSync("wg", ["setconf", iface, confPath], { encoding: "utf8", timeout: 30000 })
  if (set.status !== 0) {
    run("ip", ["link", "del", "dev", iface], { allowFail: true })
    const detail = (set.stderr || set.stdout || set.error?.message || "").trim()
    throw new Error(`wg setconf: ${detail || `exit ${set.status}`}`)
  }
  try {
    fs.rmSync(confPath, { force: true })
  } catch {
    // niente
  }
  ipCommands(iface, profile)
}

function waitFor(check, timeoutMs, intervalMs = 100) {
  const start = Date.now()
  return new Promise((resolve) => {
    const tick = () => {
      if (check()) return resolve(true)
      if (Date.now() - start > timeoutMs) return resolve(false)
      setTimeout(tick, intervalMs)
    }
    tick()
  })
}

function uapiConfig(profile, endpoint) {
  const hexKey = (b64) => Buffer.from(b64, "base64").toString("hex")
  const lines = ["set=1", `private_key=${hexKey(profile.interface.privatekey)}`]
  if (profile.peer.publickey) lines.push(`public_key=${hexKey(profile.peer.publickey)}`)
  const ep = endpoint || profile.peer.endpoint
  if (ep) lines.push(`endpoint=${ep}`)
  for (const allowed of (profile.peer.allowedips || "0.0.0.0/0, ::/0").split(",")) {
    const value = allowed.trim()
    if (value) lines.push(`allowed_ip=${value}`)
  }
  lines.push("persistent_keepalive_interval=25", "")
  return lines.join("\n") + "\n"
}

function applyUapi(socketPath, config) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection({ path: socketPath })
    let data = ""
    const timer = setTimeout(() => {
      conn.destroy()
      reject(new Error("timeout configurazione UAPI wireguard-go"))
    }, 10000)
    conn.on("connect", () => conn.write(config))
    conn.on("data", (chunk) => {
      data += chunk.toString()
      if (data.includes("errno=")) {
        clearTimeout(timer)
        conn.end()
        const m = /errno=(-?\d+)/.exec(data)
        if (m && Number(m[1]) !== 0) reject(new Error(`wireguard-go UAPI errno=${m[1]}: ${data.trim()}`))
        else resolve(data)
      }
    })
    conn.on("error", (err) => {
      clearTimeout(timer)
      reject(new Error(`socket UAPI wireguard-go: ${err.message}`))
    })
  })
}

async function userspaceWireguard(profile, { iface, endpointOverride, workDir, binPath }) {
  stopUserspace()
  const sockPath = `/run/wireguard/${iface}.sock`
  try {
    fs.mkdirSync("/run/wireguard", { recursive: true })
  } catch {
    // se /run non e scrivibile, wireguard-go proverà comunque a crearlo
  }
  try {
    fs.rmSync(sockPath, { force: true })
  } catch {
    // niente
  }
  const child = spawn(binPath, [iface], { stdio: ["ignore", "pipe", "pipe"] })
  userspaceChild = child
  let stderr = ""
  child.stderr.on("data", (d) => {
    stderr += d.toString()
  })
  child.on("exit", (code) => {
    if (userspaceChild === child) userspaceChild = null
    void code
  })
  const appeared = await waitFor(() => fs.existsSync(sockPath), 8000)
  if (!appeared) {
    const detail = stderr.trim() || (child.exitCode !== null ? `wireguard-go uscito con ${child.exitCode}` : "socket UAPI non comparso")
    stopUserspace()
    throw new Error(`wireguard-go non partito: ${detail}`)
  }
  await applyUapi(sockPath, uapiConfig(profile, endpointOverride))
  const linkUp = await waitFor(() => spawnSync("ip", ["link", "show", "dev", iface], { encoding: "utf8" }).status === 0, 5000)
  if (!linkUp) {
    stopUserspace()
    throw new Error(`interfaccia ${iface} non comparsa dopo wireguard-go`)
  }
  ipCommands(iface, profile, { deleteFirst: false })
  void workDir
}

export function stopUserspace() {
  if (userspaceChild) {
    try {
      userspaceChild.kill("SIGTERM")
    } catch {
      // niente
    }
    userspaceChild = null
  }
}

/**
 * Applica il profilo WARP: prima il WireGuard del kernel, se non permesso
 * (namespace utente senza CAP_NET_ADMIN reale) passa a wireguard-go in userspace.
 */
export async function applyProfile(profile, { iface = WG_INTERFACE, endpointOverride, workDir = "/tmp", wireguardGoBin } = {}) {
  stopUserspace()
  let kernelError = null
  try {
    kernelWireguard(profile, { iface, endpointOverride, workDir })
    return { mode: "kernel" }
  } catch (err) {
    kernelError = err
  }
  const binPath = wireguardGoBin || process.env.EMBERCODE_WIREGUARD_GO || path.join(path.dirname(process.execPath), "wireguard-go")
  if (!fs.existsSync(binPath)) {
    const error = new Error(
      `${kernelError.message}. Il fallback in userspace non e disponibile (${binPath} mancante). ` +
        "Installa wireguard-tools aggiornato o verifica i permessi dei namespace."
    )
    error.code = "WG_SETUP_FAILED"
    throw error
  }
  try {
    await userspaceWireguard(profile, { iface, endpointOverride, workDir, binPath })
    return { mode: "userspace" }
  } catch (err) {
    const error = new Error(`kernel: ${kernelError.message}; userspace: ${err.message}`)
    error.code = "WG_SETUP_FAILED"
    throw error
  }
}

export async function egressIp(fetchImpl = fetch) {
  const urls = ["https://api.ipify.org?format=json", "https://ipv4.icanhazip.com", "https://api64.ipify.org?format=json"]
  const errors = []
  for (const url of urls) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(15000), headers: { accept: "application/json, text/plain" } })
      if (!res.ok) {
        errors.push(`${url}: HTTP ${res.status}`)
        continue
      }
      const text = (await res.text()).trim()
      let ip = text
      try {
        ip = JSON.parse(text).ip
      } catch {
        // testo semplice
      }
      if (ip && /[0-9a-f:.]{3,}/i.test(ip)) return ip.trim()
      errors.push(`${url}: risposta vuota`)
    } catch (err) {
      errors.push(`${url}: ${err?.message || err}`)
    }
  }
  const error = new Error(`impossibile determinare l'IP d'uscita (${errors.join("; ")})`)
  error.code = "EGRESS_CHECK_FAILED"
  throw error
}

export function hostEgressInfo() {
  const info = { ipv4: null, ipv6: null }
  const v4 = spawnSync("ip", ["-j", "route", "get", "1.1.1.1"], { encoding: "utf8", timeout: 10000 })
  if (v4.status === 0) {
    try {
      const data = JSON.parse(v4.stdout)
      info.ipv4 = Array.isArray(data) ? data[0]?.prefsrc : data?.prefsrc
    } catch {
      // niente
    }
  }
  const v6 = spawnSync("ip", ["-j", "-6", "route", "get", "2606:4700:4700::1111"], { encoding: "utf8", timeout: 10000 })
  if (v6.status === 0) {
    try {
      const data = JSON.parse(v6.stdout)
      info.ipv6 = Array.isArray(data) ? data[0]?.prefsrc : data?.prefsrc
    } catch {
      // niente
    }
  }
  return info
}

export async function verifyEgress({ hostIps = [], fetchImpl = fetch } = {}) {
  const ip = await egressIp(fetchImpl)
  if (hostIps.filter(Boolean).includes(ip)) {
    const error = new Error(`l'IP d'uscita ${ip} coincide con quello di casa: guardia non attiva`)
    error.code = "EGRESS_LEAK"
    throw error
  }
  return ip
}

export function checkWarpReachable(fetchImpl = fetch) {
  return fetchImpl("https://opencode.ai/inference/openai/v1/models", {
    signal: AbortSignal.timeout(25000),
    headers: { accept: "application/json", "user-agent": "opencode/2.6.4" }
  }).then((res) => ({ ok: res.ok, status: res.status }))
}
