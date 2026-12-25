// VPN Gate: public volunteer OpenVPN servers (vpngate.net). Used as the slow
// but reliable fallback exit when WARP hands out addresses that the free
// gateway already limits. Nothing here touches the network: the code parses
// the public server list and cleans the OpenVPN configurations it contains.

export const VPNGATE_API = "https://www.vpngate.net/api/iphone/"

// Allowlist of OpenVPN directives a VPN Gate config may use. OpenVPN runs as
// root, so any directive that can run programs (up, down, plugin, script-security,
// route-up, ipchange, learn-address, client-connect, ...) or change host routing
// and DNS is dropped. Unknown directives and blocks are dropped too.
const ALLOWED_DIRECTIVES = new Set([
  "client",
  "dev",
  "proto",
  "remote",
  "resolv-retry",
  "nobind",
  "persist-key",
  "persist-tun",
  "ca",
  "cert",
  "key",
  "tls-auth",
  "tls-crypt",
  "tls-crypt-v2",
  "peer-fingerprint",
  "cipher",
  "data-ciphers",
  "data-ciphers-fallback",
  "auth",
  "auth-nocache",
  "verb",
  "mute",
  "reneg-sec",
  "key-direction",
  "remote-cert-tls",
  "explicit-exit-notify",
  "connect-retry",
  "connect-retry-max",
  "connect-timeout",
  "hand-window",
  "tun-mtu",
  "topo",
  "remote-random",
  "float",
  "pull",
  "fast-io",
  "comp-lzo",
  "no-comp",
  // Safe directives used by the RiseupVPN generated client config.
  "dev-type",
  "tls-cipher",
  "tls-version-min",
  "route-nopull",
  "ping",
  "ping-restart"
])

/** True when the line's first word is on the OpenVPN directive allowlist. */
export function isAllowedOvpnDirective(line) {
  const tag = String(line || "").trim().split(/\s+/)[0].toLowerCase()
  return ALLOWED_DIRECTIVES.has(tag)
}

// Inline blocks that carry TLS material only.
const INLINE_BLOCKS = new Set(["ca", "cert", "key", "tls-auth", "tls-crypt", "tls-crypt-v2", "peer-fingerprint"])
const BASE64_LINE = /^[A-Za-z0-9+/=]+$/
const PEM_LINE = /^-----(BEGIN|END) [A-Za-z0-9 ]+-----$/

/**
 * Parses the VPN Gate CSV list (api/iphone format) into server objects,
 * best score first. Each server carries its decoded OpenVPN config.
 */
export function parseVpnGateCsv(text) {
  const servers = []
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.replace(/\r$/, "")
    if (!line || line.startsWith("*") || line.startsWith("#")) continue
    const cols = line.split(",")
    if (cols.length < 15) continue
    const b64 = cols[14].trim()
    if (!b64) continue
    let config = ""
    try {
      config = Buffer.from(b64, "base64").toString("utf8")
    } catch {
      continue
    }
    if (!/^\s*remote\s+\S+/m.test(config)) continue
    const score = Number.parseInt(cols[2] || "0", 10) || 0
    servers.push({
      host: cols[0] || "",
      ip: cols[1] || "",
      score,
      ping: Number.parseInt(cols[3] || "0", 10) || 0,
      country: cols[5] || "",
      countryCode: cols[6] || "",
      config
    })
  }
  servers.sort((a, b) => b.score - a.score || a.ping - b.ping)
  servers.forEach((server, index) => {
    server.index = index
  })
  return servers
}

/**
 * Keeps only what is needed to open the tunnel: remote endpoints, TLS keys and
 * certificates (inline, base64 only) and protocol options from an allowlist.
 * Any other directive or block is dropped. Rejects a config without <ca>,
 * client or remote.
 */
export function sanitizeOvpnConfig(config) {
  const lines = String(config || "").replace(/\r/g, "").split("\n")
  const kept = []
  let hasCa = false
  let hasClient = false
  let hasRemote = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    if (line.startsWith("#") || line.startsWith(";")) continue
    const open = line.match(/^<([a-z0-9-]+)>$/i)
    if (open) {
      const tag = open[1].toLowerCase()
      const body = []
      let closed = false
      let j = i + 1
      for (; j < lines.length; j++) {
        if (lines[j].trim() === `</${tag}>`) {
          closed = true
          break
        }
        body.push(lines[j])
      }
      i = j
      if (!closed || !INLINE_BLOCKS.has(tag)) continue
      const valid = body.every((raw) => {
        const text = raw.trim()
        if (!text) return true
        return BASE64_LINE.test(text) || PEM_LINE.test(text)
      })
      if (!valid) continue
      kept.push(`<${tag}>`, ...body, `</${tag}>`)
      if (tag === "ca") hasCa = true
      continue
    }
    const tag = line.split(/\s+/)[0].toLowerCase()
    if (!ALLOWED_DIRECTIVES.has(tag)) continue
    if (/[\0\r\n]/.test(line)) continue
    if (tag === "client") hasClient = true
    if (tag === "remote") hasRemote = true
    kept.push(line)
  }
  if (!hasCa) throw new Error("OpenVPN config rejected: missing <ca>")
  if (!hasClient || !hasRemote) throw new Error("OpenVPN config rejected: missing client or remote")
  return kept.join("\n") + "\n"
}

/** First server in the list that has not been tried yet (new list first). */
export function pickNextServer(servers, usedIndexes) {
  for (const server of servers) {
    if (!usedIndexes.has(server.index)) return server
  }
  return null
}

/**
 * Small stateful chooser over a fetched list. `list` is fetched once per run
 * and reused; `used` remembers servers already tried so a rotation never
 * lands on the same address twice.
 */
export function createVpnGate({
  fetchList,
  maxServers = 400,
  retries = 3,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
} = {}) {
  let servers = null
  const used = new Set()

  async function load() {
    if (servers) return servers
    const max = Math.max(1, Number(retries) || 1)
    let lastError = null
    for (let attempt = 1; attempt <= max; attempt++) {
      try {
        const text = await fetchList()
        // The top-score servers are the most shared and often already used up:
        // start from the lesser-known ones at the bottom of the list.
        const list = [...parseVpnGateCsv(text)].reverse().slice(0, maxServers)
        if (list.length === 0) throw new Error("VPN Gate list is empty")
        servers = list
        return servers
      } catch (err) {
        lastError = err
        if (attempt < max) await sleep(500 * attempt)
      }
    }
    if (lastError && typeof lastError === "object") lastError.transient = true
    throw lastError || new Error("VPN Gate list failed")
  }

  return {
    async next() {
      return (await this.nextBatch(1))[0]
    },
    // Announces the next `count` untried servers; the tunnel tries them at the
    // same time and keeps the first that opens.
    async nextBatch(count = 1, excludeCountries = [], preferredIps = [], onlyPreferred = false) {
      const list = await load()
      const blocked = new Set(
        [...(excludeCountries || [])]
          .map((code) => String(code || "").trim().toUpperCase())
          .filter(Boolean),
      )
      const preferred = new Set(
        [...(preferredIps || [])].map((ip) => String(ip || "").trim().toLowerCase()).filter(Boolean),
      )
      let skippedBlocked = 0
      const out = []
      const take = (server) => {
        if (out.length >= Math.max(1, count)) return false
        if (used.has(server.index)) return true
        if (blocked.has(String(server.countryCode || "").trim().toUpperCase())) {
          skippedBlocked++
          return true
        }
        used.add(server.index)
        out.push(server)
        return true
      }
      for (const server of list) {
        if (out.length >= Math.max(1, count)) break
        if (!preferred.has(String(server.ip || "").trim().toLowerCase())) continue
        take(server)
      }
      if (!onlyPreferred) {
        for (const server of list) {
          if (out.length >= Math.max(1, count)) break
          take(server)
        }
      }
      if (out.length === 0) {
        throw new Error(
          skippedBlocked > 0 ? "no VPN Gate server left outside the blocked countries" : "no VPN Gate server left to try",
        )
      }
      return out
    },
    markUsed(index) {
      used.add(index)
    },
    /** Makes every server in the cached list available again (transient retry). */
    resetUsed() {
      used.clear()
    },
    /** Drops the cached list so the next call fetches it again. */
    reload() {
      servers = null
      used.clear()
    },
    get usedCount() {
      return used.size
    },
    get listSize() {
      return servers ? servers.length : 0
    }
  }
}
