// RiseupVPN free anonymous OpenVPN gateways: any device can download a client
// certificate and the gateway list with no account, and each gateway is a
// different public exit address. The OpenCode free gateway meters requests per
// exit IP, so moving to the next Riseup gateway is an instant quota reset.
export const RISEUP_CA_URL = "https://black.riseup.net/ca.crt"
export const RISEUP_CERT_URL = "https://api.black.riseup.net/3/cert"
export const RISEUP_EIP_URL = "https://api.black.riseup.net/3/config/eip-service.json"

export function parseRiseupGateways(eip) {
  const list = Array.isArray(eip?.gateways) ? eip.gateways : []
  const out = []
  for (const gw of list) {
    const transports = Array.isArray(gw?.capabilities?.transport) ? gw.capabilities.transport : []
    const openvpn = transports.filter((t) => t?.type === "openvpn")
    if (openvpn.length === 0) continue
    const tcp = openvpn.find((t) => Array.isArray(t.protocols) && t.protocols.includes("tcp"))
    const chosen = tcp || openvpn[0]
    const ports = (Array.isArray(chosen.ports) ? chosen.ports : []).map(String).filter(Boolean)
    if (ports.length === 0) continue
    const port = ["443", "80", "1194", "53"].find((p) => ports.includes(p)) || ports[0]
    const proto = tcp ? "tcp4" : "udp4"
    const host = String(gw?.host || "")
    const ip = String(gw?.ip_address || host)
    if (!ip) continue
    out.push({ host, ip, port, proto, location: String(gw?.location || "") })
  }
  return out
}

export function riseupOvpnConfig(gw, { caPath, certPath }) {
  return [
    "client",
    "dev tun",
    "dev-type tun",
    `proto ${gw.proto || "tcp4"}`,
    `remote ${gw.ip} ${gw.port}`,
    "nobind",
    "remote-cert-tls server",
    "auth SHA512",
    "cipher AES-256-GCM",
    "data-ciphers AES-256-GCM",
    "tls-cipher TLS-ECDHE-ECDSA-WITH-AES-256-GCM-SHA384",
    "tls-version-min 1.2",
    "auth-nocache",
    "verb 3",
    `ca ${caPath}`,
    `cert ${certPath}`,
    `key ${certPath}`,
    "route-nopull",
    "ping 10",
    "ping-restart 60",
    ""
  ].join("\n")
}

export async function fetchRiseupMaterial({ fetchImpl = fetch, timeoutMs = 20000 } = {}) {
  const get = async (url) => {
    const res = await fetchImpl(url, {
      headers: { accept: "*/*", "user-agent": "embercode" },
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (!res.ok) throw new Error(`Riseup ${url}: HTTP ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  }
  const [caRaw, certRaw, eipRaw] = await Promise.all([get(RISEUP_CA_URL), get(RISEUP_CERT_URL), get(RISEUP_EIP_URL)])
  const ca = caRaw.toString("utf8")
  const cert = certRaw.toString("utf8")
  if (!ca.includes("BEGIN CERTIFICATE")) throw new Error("Riseup CA is not a PEM certificate")
  if (!cert.includes("PRIVATE KEY") || !cert.includes("BEGIN CERTIFICATE")) {
    throw new Error("Riseup client bundle must contain a private key and a certificate")
  }
  let eip
  try {
    eip = JSON.parse(eipRaw.toString("utf8"))
  } catch {
    throw new Error("Riseup gateway list is not JSON")
  }
  const gateways = parseRiseupGateways(eip)
  if (gateways.length === 0) throw new Error("Riseup returned no OpenVPN gateways")
  return { ca, cert, gateways }
}
