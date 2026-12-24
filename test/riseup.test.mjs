import test from "node:test"
import assert from "node:assert/strict"
import { parseRiseupGateways, riseupOvpnConfig, fetchRiseupMaterial } from "../lib/riseup.mjs"

test("riseup gateway list prefers tcp openvpn transports on standard ports", () => {
  const gateways = parseRiseupGateways({
    gateways: [
      {
        host: "vpn01-par.riseup.net",
        ip_address: "51.159.1.1",
        location: "Paris",
        capabilities: { transport: [{ type: "openvpn", protocols: ["tcp"], ports: ["443", "80"] }] }
      },
      {
        host: "vpn02-ams.riseup.net",
        ip_address: "51.15.2.2",
        location: "Amsterdam",
        capabilities: { transport: [{ type: "openvpn", protocols: ["udp"], ports: ["1194"] }] }
      },
      { host: "no-openvpn", ip_address: "192.0.2.9", capabilities: { transport: [{ type: "wireguard", protocols: ["udp"], ports: ["51820"] }] } }
    ]
  })
  assert.equal(gateways.length, 2)
  assert.deepEqual(gateways[0], { host: "vpn01-par.riseup.net", ip: "51.159.1.1", port: "443", proto: "tcp4", location: "Paris" })
  assert.deepEqual(gateways[1], { host: "vpn02-ams.riseup.net", ip: "51.15.2.2", port: "1194", proto: "udp4", location: "Amsterdam" })
})

test("riseup openvpn config points at the gateway and does not pull routes", () => {
  const text = riseupOvpnConfig(
    { host: "vpn01-par.riseup.net", ip: "51.159.1.1", port: "443", proto: "tcp4" },
    { caPath: "/tmp/ca.crt", certPath: "/tmp/cert.pem" }
  )
  assert.match(text, /^proto tcp4$/m)
  assert.match(text, /^remote 51\.159\.1\.1 443$/m)
  assert.match(text, /^route-nopull$/m)
  assert.match(text, /^ca \/tmp\/ca\.crt$/m)
  assert.match(text, /^cert \/tmp\/cert\.pem$/m)
  assert.match(text, /^key \/tmp\/cert\.pem$/m)
})

test("riseup gateways validate ip, host and port and discard injected fields", () => {
  const gw = (overrides = {}) => ({
    host: "vpn01-par.riseup.net",
    ip_address: "51.159.1.1",
    location: "Paris",
    capabilities: { transport: [{ type: "openvpn", protocols: ["tcp"], ports: ["443"] }] },
    ...overrides
  })
  const gateways = parseRiseupGateways({
    gateways: [
      gw({ host: "vpn01.riseup.net\nup /tmp/pwn" }),
      gw({ host: "bad_host.riseup.net" }),
      gw({ ip_address: "51.159.1.2\nscript-security 2" }),
      gw({ capabilities: { transport: [{ type: "openvpn", protocols: ["tcp"], ports: ["443\nup /tmp/pwn", "0", "70000", "abc"] }] } }),
      gw({
        host: "vpn03-ipv6.riseup.net",
        ip_address: "2001:db8::1",
        location: "IPv6",
        capabilities: { transport: [{ type: "openvpn", protocols: ["udp"], ports: ["1194"] }] }
      }),
      gw({
        host: "vpn04-mixed.riseup.net",
        ip_address: "51.159.1.4",
        capabilities: { transport: [{ type: "openvpn", protocols: ["tcp"], ports: ["443\nup /tmp/pwn", "80"] }] }
      })
    ]
  })
  assert.equal(gateways.length, 2)
  assert.deepEqual(gateways[0], {
    host: "vpn03-ipv6.riseup.net",
    ip: "2001:db8::1",
    port: "1194",
    proto: "udp4",
    location: "IPv6"
  })
  assert.equal(gateways[1].host, "vpn04-mixed.riseup.net")
  assert.equal(gateways[1].port, "80")
  for (const g of gateways) {
    assert.doesNotMatch(g.host, /[\r\n]/)
    assert.doesNotMatch(g.ip, /[\r\n]/)
    assert.doesNotMatch(g.port, /[\r\n]/)
  }
})

test("riseup openvpn config rejects injected endpoint values and only emits allowed directives", () => {
  const paths = { caPath: "/tmp/ca.crt", certPath: "/tmp/cert.pem" }
  assert.throws(() => riseupOvpnConfig({ ip: "51.159.1.1\nup /tmp/pwn", port: "443", proto: "tcp4" }, paths), /invalid IP/)
  assert.throws(() => riseupOvpnConfig({ ip: "51.159.1.1", port: "443\nup /tmp/pwn", proto: "tcp4" }, paths), /invalid port/)
  assert.throws(() => riseupOvpnConfig({ ip: "51.159.1.1", port: "443", proto: "tcp4" }, { caPath: "/tmp/ca\nup /tmp/x", certPath: "/tmp/c.pem" }), /path is invalid/)
  const text = riseupOvpnConfig({ ip: "51.159.1.1", port: "443", proto: "tcp4" }, paths)
  assert.match(text, /^remote 51\.159\.1\.1 443$/m)
  assert.doesNotMatch(text, /\nup\s/)
})

test("riseup material rejects a non-json gateway list and a bad certificate", async () => {
  const pem = "-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n"
  const cert = `-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----\n${pem}`
  const okFetch = async (url) => {
    if (url.endsWith("ca.crt")) return new Response(pem)
    if (url.endsWith("/cert")) return new Response(cert)
    return new Response("not json")
  }
  await assert.rejects(() => fetchRiseupMaterial({ fetchImpl: okFetch }), /not JSON/)
  const badCaFetch = async () => new Response("nope")
  await assert.rejects(() => fetchRiseupMaterial({ fetchImpl: badCaFetch }), /CA is not a PEM certificate/)
})
