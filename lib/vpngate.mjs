// VPN Gate: public volunteer OpenVPN servers (vpngate.net). Used as the slow
// but reliable fallback exit when WARP hands out addresses that the free
// gateway already limits. Nothing here touches the network: the code parses
// the public server list and cleans the OpenVPN configurations it contains.

export const VPNGATE_API = "https://www.vpngate.net/api/iphone/"

// Lines from a VPN Gate OpenVPN config that would change the host routing or
// DNS: removed before the config is used. The tunnel is configured by hand
// inside the isolated namespace instead. Everything else (remote, proto,
// cipher and the inline keys) stays.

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
 * certificates (inline) and protocol options. Routing, DNS, scripts and
 * process options are dropped because the namespace script handles them.
 */
export function sanitizeOvpnConfig(config) {
  const drop = /^\s*(redirect-gateway|route-gateway|route-ipv6|route|dhcp-option|block-outside-dns)\b/i
  const kept = []
  let inline = null
  for (const raw of String(config || "").split(/\r?\n/)) {
    const line = raw.replace(/\r$/, "")
    if (inline) {
      kept.push(line)
      if (line.trim() === `</${inline}>`) inline = null
      continue
    }
    const tag = line.trim().match(/^<([a-z-]+)>$/i)
    if (tag) {
      inline = tag[1].toLowerCase()
      kept.push(line)
      continue
    }
    if (drop.test(line)) continue
    kept.push(line)
  }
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
export function createVpnGate({ fetchList, maxServers = 100 } = {}) {
  let servers = null
  const used = new Set()

  async function load() {
    if (servers) return servers
    const text = await fetchList()
    // The top-score servers are the most shared and often already used up:
    // start from the lesser-known ones at the bottom of the list.
    const list = [...parseVpnGateCsv(text)].reverse().slice(0, maxServers)
    if (list.length === 0) throw new Error("VPN Gate list is empty")
    servers = list
    return servers
  }

  return {
    async next() {
      return (await this.nextBatch(1))[0]
    },
    // Announces the next `count` untried servers; the tunnel tries them at the
    // same time and keeps the first that opens.
    async nextBatch(count = 1) {
      const list = await load()
      const out = []
      for (const server of list) {
        if (out.length >= Math.max(1, count)) break
        if (used.has(server.index)) continue
        used.add(server.index)
        out.push(server)
      }
      if (out.length === 0) throw new Error("no VPN Gate server left to try")
      return out
    },
    markUsed(index) {
      used.add(index)
    },
    get usedCount() {
      return used.size
    }
  }
}
