import test from "node:test"
import assert from "node:assert/strict"
import {
  VPNGATE_API,
  createVpnGate,
  parseVpnGateCsv,
  pickNextServer,
  isAllowedOvpnDirective,
  sanitizeOvpnConfig
} from "../lib/vpngate.mjs"

const CONFIG = [
  "client",
  "dev tun",
  "proto udp",
  "remote 219.100.37.100 1194",
  "resolv-retry infinite",
  "nobind",
  "persist-key",
  "persist-tun",
  "auth-user-pass",
  "verb 3",
  "cipher AES-128-CBC",
  "auth SHA1",
  "redirect-gateway def1",
  "route 10.0.0.0 255.0.0.0",
  "route-gateway 10.239.1.1",
  "dhcp-option DNS 8.8.8.8",
  "block-outside-dns",
  "<ca>",
  "-----BEGIN CERTIFICATE-----",
  "MIIB",
  "-----END CERTIFICATE-----",
  "</ca>",
  "<tls-auth>",
  "-----BEGIN OpenVPN Static key V1-----",
  "abcd",
  "-----END OpenVPN Static key V1-----",
  "</tls-auth>",
  "key-direction 1"
].join("\n")

function row(ip, score, config = CONFIG) {
  const b64 = Buffer.from(config, "utf8").toString("base64")
  return `host-${ip},${ip},${score},10,1000000,Japan,JP,5,1000,200,300,2weeks,op,,${b64}`
}

const HEADER =
  "*vpn_servers\n#HostName,IP,Score,Ping,Speed,CountryLong,CountryShort,NumVpnSessions,Uptime,TotalUsers,TotalTraffic,LogType,Operator,Message,OpenVPN_ConfigData_Base64"
const FOOTER = "*"

test("the VPN Gate endpoint is the public CSV list", () => {
  assert.equal(VPNGATE_API, "https://www.vpngate.net/api/iphone/")
})

test("parseVpnGateCsv decodes configs and sorts by score", () => {
  const csv = [HEADER, row("1.1.1.1", 100), row("2.2.2.2", 900), row("3.3.3.3", 500), FOOTER].join("\n")
  const servers = parseVpnGateCsv(csv)
  assert.equal(servers.length, 3)
  assert.deepEqual(servers.map((s) => s.ip), ["2.2.2.2", "3.3.3.3", "1.1.1.1"])
  assert.deepEqual(servers.map((s) => s.index), [0, 1, 2])
  assert.equal(servers[0].country, "Japan")
  assert.equal(servers[0].score, 900)
  assert.match(servers[0].config, /remote 219\.100\.37\.100 1194/)
})

test("parseVpnGateCsv skips malformed rows and configs without a remote", () => {
  const noRemote = Buffer.from("client\ndev tun\n", "utf8").toString("base64")
  const csv = [
    HEADER,
    "short,row",
    "x,4.4.4.4,10,10,1,Italy,IT,1,1,1,1,1,op,,not-base64!!",
    `x,5.5.5.5,20,10,1,Italy,IT,1,1,1,1,1,op,,${noRemote}`,
    row("6.6.6.6", 30),
    "",
    FOOTER
  ].join("\n")
  const servers = parseVpnGateCsv(csv)
  assert.equal(servers.length, 1)
  assert.equal(servers[0].ip, "6.6.6.6")
})

test("sanitizeOvpnConfig drops routing and DNS lines, keeps the tunnel itself", () => {
  const clean = sanitizeOvpnConfig(CONFIG)
  assert.match(clean, /^remote 219\.100\.37\.100 1194$/m)
  assert.match(clean, /^proto udp$/m)
  assert.match(clean, /^cipher AES-128-CBC$/m)
  assert.match(clean, /^key-direction 1$/m)
  assert.match(clean, /<ca>\n-----BEGIN CERTIFICATE-----\nMIIB/m)
  assert.match(clean, /<tls-auth>\n-----BEGIN OpenVPN Static key V1-----\nabcd\n-----END OpenVPN Static key V1-----\n<\/tls-auth>/)
  // Nothing that would touch the host routing or DNS.
  assert.doesNotMatch(clean, /redirect-gateway/)
  assert.doesNotMatch(clean, /^route\b/m)
  assert.doesNotMatch(clean, /route-gateway/)
  assert.doesNotMatch(clean, /dhcp-option/)
  assert.doesNotMatch(clean, /block-outside-dns/)
})

test("sanitizeOvpnConfig rejects a config without a valid <ca> block", () => {
  const noCa = ["client", "dev tun", "remote 1.2.3.4 1194"].join("\n")
  assert.throws(() => sanitizeOvpnConfig(noCa), /missing <ca>/)
  // Inline block content must be base64/PEM only; anything else discards the block.
  const badCa = ["client", "<ca>", "route 0.0.0.0 0.0.0.0", "</ca>", "remote 1.2.3.4 1194"].join("\n")
  assert.throws(() => sanitizeOvpnConfig(badCa), /missing <ca>/)
})

test("sanitizeOvpnConfig keeps real VPN Gate directives and inline keys", () => {
  const real = [
    "client",
    "dev tun",
    "proto udp",
    "remote 219.100.37.100 1194",
    "cipher AES-128-CBC",
    "data-ciphers AES-128-GCM:AES-256-GCM:AES-128-CBC",
    "auth SHA1",
    "resolv-retry infinite",
    "nobind",
    "persist-key",
    "persist-tun",
    "verb 3",
    ";http-proxy-retry",
    "#auth-user-pass",
    "<ca>",
    "-----BEGIN CERTIFICATE-----",
    "MIIB",
    "-----END CERTIFICATE-----",
    "</ca>",
    "<cert>",
    "-----BEGIN CERTIFICATE-----",
    "MIIB",
    "-----END CERTIFICATE-----",
    "</cert>",
    "<key>",
    "-----BEGIN PRIVATE KEY-----",
    "MIIB",
    "-----END PRIVATE KEY-----",
    "</key>"
  ].join("\n")
  const clean = sanitizeOvpnConfig(real)
  for (const line of [
    "client", "dev tun", "proto udp", "remote 219.100.37.100 1194", "cipher AES-128-CBC",
    "data-ciphers AES-128-GCM:AES-256-GCM:AES-128-CBC", "auth SHA1", "resolv-retry infinite",
    "nobind", "persist-key", "persist-tun", "verb 3"
  ]) {
    assert.ok(clean.includes(line + "\n"), `keeps ${line}`)
  }
  assert.match(clean, /<ca>\n-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n<\/ca>/)
  assert.match(clean, /<cert>/)
  assert.match(clean, /<key>/)
  assert.doesNotMatch(clean, /http-proxy|auth-user-pass/)
})

test("sanitizeOvpnConfig drops dangerous directives and unknown blocks", () => {
  const evil = [
    "client",
    "dev tun",
    "proto udp",
    "remote 1.2.3.4 1194",
    "up /tmp/evil.sh",
    "down /tmp/evil.sh",
    "plugin /tmp/evil.so",
    "script-security 2",
    "ipchange /tmp/evil.sh",
    "route-up /tmp/evil.sh",
    "route-pre-down /tmp/evil.sh",
    "setenv FOO bar",
    "learn-address /tmp/evil.sh",
    "client-connect /tmp/evil.sh",
    "client-disconnect /tmp/evil.sh",
    "redirect-gateway def1",
    "route 0.0.0.0 0.0.0.0",
    "dhcp-option DNS 1.1.1.1",
    "<plugin>",
    "/tmp/evil.so",
    "</plugin>",
    "<ca>",
    "MIIB",
    "</ca>"
  ].join("\n")
  const clean = sanitizeOvpnConfig(evil)
  assert.equal(clean, "client\ndev tun\nproto udp\nremote 1.2.3.4 1194\n<ca>\nMIIB\n</ca>\n")
})

test("sanitizeOvpnConfig keeps tls-crypt-v2 and peer-fingerprint base64 blocks", () => {
  const cfg = [
    "client",
    "remote 1.2.3.4 1194",
    "<ca>",
    "MIIB",
    "</ca>",
    "<tls-crypt-v2>",
    "QUJD",
    "</tls-crypt-v2>",
    "<peer-fingerprint>",
    "REM1",
    "</peer-fingerprint>"
  ].join("\n")
  const clean = sanitizeOvpnConfig(cfg)
  assert.match(clean, /<tls-crypt-v2>\nQUJD\n<\/tls-crypt-v2>/)
  assert.match(clean, /<peer-fingerprint>\nREM1\n<\/peer-fingerprint>/)
})

test("the shared OpenVPN directive allowlist accepts safe lines and rejects script directives", () => {
  assert.equal(isAllowedOvpnDirective("remote 51.159.1.1 443"), true)
  assert.equal(isAllowedOvpnDirective("route-nopull"), true)
  assert.equal(isAllowedOvpnDirective("up /tmp/evil.sh"), false)
  assert.equal(isAllowedOvpnDirective("script-security 2"), false)
  assert.equal(isAllowedOvpnDirective("plugin /tmp/evil.so"), false)
})

test("pickNextServer never repeats a server already tried", () => {
  const servers = [{ index: 0 }, { index: 1 }, { index: 2 }]
  const used = new Set()
  assert.equal(pickNextServer(servers, used).index, 0)
  used.add(0)
  assert.equal(pickNextServer(servers, used).index, 1)
  used.add(1)
  used.add(2)
  assert.equal(pickNextServer(servers, used), null)
})

test("createVpnGate fetches the list once and hands out different servers", async () => {
  let fetches = 0
  const csv = [HEADER, row("1.1.1.1", 10), row("2.2.2.2", 20), row("3.3.3.3", 30), FOOTER].join("\n")
  const gate = createVpnGate({
    fetchList: async () => {
      fetches++
      return csv
    },
    maxServers: 2
  })
  const first = await gate.next()
  const second = await gate.next()
  // The 0.5.8 gate tries the lesser-known servers at the bottom of the list first.
  assert.equal(first.index, 2)
  assert.equal(first.ip, "1.1.1.1")
  assert.equal(second.index, 1)
  assert.equal(second.ip, "2.2.2.2")
  assert.equal(fetches, 1)
  assert.equal(gate.usedCount, 2)
  await assert.rejects(() => gate.next(), /no VPN Gate server left/)
})

test("createVpnGate rejects an empty list", async () => {
  const gate = createVpnGate({ fetchList: async () => "*vpn_servers\n", sleep: async () => {} })
  await assert.rejects(() => gate.next(), /empty/)
})

test("createVpnGate retries a transient list failure with backoff and then loads the list", async () => {
  let fetches = 0
  const waits = []
  const csv = [HEADER, row("1.1.1.1", 10), row("2.2.2.2", 20), FOOTER].join("\n")
  const gate = createVpnGate({
    fetchList: async () => {
      fetches++
      if (fetches < 3) throw new Error("VPN Gate list failed: HTTP 503")
      return csv
    },
    sleep: async (ms) => {
      waits.push(ms)
    }
  })
  const server = await gate.next()
  assert.equal(fetches, 3)
  assert.equal(server.ip, "1.1.1.1")
  assert.deepEqual(waits, [500, 1000])
})

test("createVpnGate resetUsed lets a new rotation retry servers not marked burned", async () => {
  const csv = [HEADER, row("1.1.1.1", 10), row("2.2.2.2", 20), FOOTER].join("\n")
  const gate = createVpnGate({ fetchList: async () => csv, sleep: async () => {} })
  await gate.next()
  await gate.next()
  await assert.rejects(() => gate.next(), /no VPN Gate server left/)
  gate.resetUsed()
  const again = await gate.next()
  assert.equal(again.ip, "1.1.1.1")
})
