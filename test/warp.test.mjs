import test from "node:test"
import assert from "node:assert/strict"
import { buildWgSetConf, egressInfo, egressLeaks, parseWarpProfile, verifyEgress } from "../lib/warp.mjs"

const SAMPLE = `
[Interface]
PrivateKey = aaaa
Address = 172.16.0.2/32, 2606:4700:110:8a00::1/128
DNS = 1.1.1.1
MTU = 1280

[Peer]
PublicKey = bbbb
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = engage.cloudflareclient.com:2408
`

test("parseWarpProfile reads addresses and keys", () => {
  const p = parseWarpProfile(SAMPLE)
  assert.equal(p.interface.privatekey, "aaaa")
  assert.deepEqual(p.addresses, ["172.16.0.2/32", "2606:4700:110:8a00::1/128"])
  assert.equal(p.peer.publickey, "bbbb")
  assert.equal(p.interface.mtu, "1280")
})

test("buildWgSetConf uses endpoint override", () => {
  const p = parseWarpProfile(SAMPLE)
  const conf = buildWgSetConf(p, { endpointOverride: "162.159.192.1:2408" })
  assert.match(conf, /Endpoint = 162\.159\.192\.1:2408/)
  assert.match(conf, /PrivateKey = aaaa/)
  assert.match(conf, /PersistentKeepalive = 25/)
})

test("egressLeaks flags IPv4 and IPv6 matches with the baseline", () => {
  assert.deepEqual(egressLeaks({ ipv4: "198.51.100.7", ipv6: "2001:db8::1" }, ["203.0.113.5", "2001:db8::9"]), [])
  assert.deepEqual(egressLeaks({ ipv4: "203.0.113.5", ipv6: "2001:db8::1" }, ["203.0.113.5"]), ["203.0.113.5"])
  assert.deepEqual(egressLeaks({ ipv4: "198.51.100.7", ipv6: "2001:db8::1" }, ["203.0.113.5", "2001:db8::1"]), ["2001:db8::1"])
})

function fakeFetch(map) {
  return async (url) => {
    for (const [needle, ip] of map) {
      if (url.includes(needle)) {
        return new Response(JSON.stringify({ ip }), { status: 200, headers: { "content-type": "application/json" } })
      }
    }
    return new Response("", { status: 404 })
  }
}

test("egressInfo detects IPv4 and IPv6 separately", async () => {
  const info = await egressInfo(fakeFetch([["api6", "2001:db8::7"], ["v6.ident", "2001:db8::8"], ["api.ipify", "198.51.100.9"], ["ipv4.icanhazip", "198.51.100.9"]]))
  assert.deepEqual(info, { ipv4: "198.51.100.9", ipv6: "2001:db8::7" })
})

test("verifyEgress throws EGRESS_LEAK when the tunnel IP equals the home IP", async () => {
  const fetchImpl = fakeFetch([["api.ipify", "203.0.113.5"], ["api6", "2001:db8::1"], ["v6.ident", "2001:db8::1"]])
  await assert.rejects(
    () => verifyEgress({ baselineIps: ["203.0.113.5", "2001:db8::9"], fetchImpl }),
    (err) => err.code === "EGRESS_LEAK"
  )
  await assert.rejects(
    () => verifyEgress({ baselineIps: ["203.0.113.9", "2001:db8::1"], fetchImpl }),
    (err) => err.code === "EGRESS_LEAK"
  )
})

test("verifyEgress passes when both egress IPs are new", async () => {
  const fetchImpl = fakeFetch([["api.ipify", "198.51.100.7"], ["api6", "2001:db8::7"]])
  const info = await verifyEgress({ baselineIps: ["203.0.113.5", "2001:db8::1"], fetchImpl })
  assert.deepEqual(info, { ipv4: "198.51.100.7", ipv6: "2001:db8::7" })
})
