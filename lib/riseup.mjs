// RiseupVPN free anonymous OpenVPN gateways: any device can download a client
// certificate and the gateway list with no account, and each gateway is a
// different public exit address. The OpenCode free gateway meters requests per
// exit IP, so moving to the next Riseup gateway is an instant quota reset.
import net from "node:net"
import { isAllowedOvpnDirective } from "./vpngate.mjs"

export const RISEUP_CA_URL = "https://black.riseup.net/ca.crt"
export const RISEUP_CERT_URL = "https://api.black.riseup.net/3/cert"
export const RISEUP_EIP_URL = "https://api.black.riseup.net/3/config/eip-service.json"

const HOSTNAME_RE = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/

function validHostname(value) {
  return typeof value === "string" && HOSTNAME_RE.test(value)
}

function validPort(value) {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 1 || value > 65535) return null
    return String(value)
  }
  if (typeof value !== "string" || !/^\d{1,5}$/.test(value)) return null
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return String(port)
}

function cleanLocation(value) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120) : ""
}

export function parseRiseupGateways(eip) {
  const list = Array.isArray(eip?.gateways) ? eip.gateways : []
  const out = []
  for (const gw of list) {
    const host = gw?.host
    if (!validHostname(host)) continue
    let ip = ""
    if (gw?.ip_address !== undefined && gw?.ip_address !== null) {
      if (typeof gw.ip_address !== "string" || net.isIP(gw.ip_address) === 0) continue
      ip = gw.ip_address
    } else if (net.isIP(host) !== 0) {
      ip = host
    } else {
      continue
    }
    const transports = Array.isArray(gw?.capabilities?.transport) ? gw.capabilities.transport : []
    const openvpn = transports.filter((t) => t?.type === "openvpn")
    if (openvpn.length === 0) continue
    const tcp = openvpn.find((t) => Array.isArray(t.protocols) && t.protocols.includes("tcp"))
    const chosen = tcp || openvpn[0]
    const ports = (Array.isArray(chosen.ports) ? chosen.ports : []).map(validPort).filter(Boolean)
    if (ports.length === 0) continue
    const port = ["443", "80", "1194", "53"].find((p) => ports.includes(p)) || ports[0]
    const proto = tcp ? "tcp4" : "udp4"
    out.push({ host, ip, port, proto, location: cleanLocation(gw?.location) })
  }
  return out
}

export function riseupOvpnConfig(gw, { caPath, certPath }) {
  const ip = typeof gw?.ip === "string" ? gw.ip : ""
  if (net.isIP(ip) === 0) throw new Error("Riseup gateway has an invalid IP address")
  const port = validPort(gw?.port)
  if (!port) throw new Error("Riseup gateway has an invalid port")
  const proto = gw?.proto === "tcp4" || gw?.proto === "udp4" ? gw.proto : "udp4"
  for (const value of [caPath, certPath]) {
    if (typeof value !== "string" || !value || /[\u0000\r\n]/.test(value)) {
      throw new Error("Riseup certificate path is invalid")
    }
  }
  const lines = [
    "client",
    "dev tun",
    "dev-type tun",
    `proto ${proto}`,
    `remote ${ip} ${port}`,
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
    "ping-restart 60"
  ]
  for (const line of lines) {
    if (!isAllowedOvpnDirective(line)) throw new Error(`OpenVPN directive not allowed: ${line.split(/\s+/)[0]}`)
  }
  return lines.join("\n") + "\n"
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
