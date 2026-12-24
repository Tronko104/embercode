import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createNetOps } from "../lib/root-net.mjs"

function script(file, body) {
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return file
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

function baseCtx(root, { sh, ip = "/bin/true", tor = "/bin/true", nft = "/usr/sbin/nft" } = {}) {
  const workBase = path.join(root, "work")
  const tmpBase = path.join(root, "tmp")
  fs.mkdirSync(workBase, { recursive: true })
  fs.mkdirSync(tmpBase, { recursive: true })
  return {
    sh,
    BIN: { ip, setpriv: "/bin/true", mount: "/bin/true", unshare: "/bin/true", bash: "/bin/true", nft },
    NS: "embcode-test",
    IFACE: "embtest0",
    UID: 1000,
    GID: 1000,
    NODE_BIN: "/usr/bin/node",
    EGRESS_CHECK: "/x/egress-check.mjs",
    WGCF: "/x/wgcf",
    WORK_BASE: workBase,
    TMP_BASE: tmpBase,
    OPENVPN: null,
    ROOT: root,
    USER_HOME: root,
    BUN: "/bin/true",
    TOR: tor,
    NFT: nft,
    PROBE_SCRIPT: path.join(root, "quota-probe.mjs"),
    BURNED_FILE: path.join(root, "burned.json")
  }
}

function makeTorHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-rootnet-test-"))
  const orderLog = path.join(root, "order.log")
  fs.writeFileSync(orderLog, "")
  fs.writeFileSync(path.join(root, "quota-probe.mjs"), "// probe\n")
  const egress = script(
    path.join(root, "fake-ip"),
    `case "$*" in
  *quota-probe*) printf '%s\\n' '{"ok":false,"kind":"limit","error":"test probe failure"}' ;;
  *) printf '%s\\n' '{"ipv4":"198.51.100.9"}' ;;
esac`
  )
  const setpriv = script(
    path.join(root, "fake-setpriv"),
    `while [ "$#" -gt 0 ] && [ "$1" != "--init-groups" ]; do shift; done
[ "$#" -gt 0 ] && shift
exec "$@"`
  )
  const tor = script(
    path.join(root, "fake-tor"),
    `torrc=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-f" ]; then torrc="$2"; shift 2; else shift; fi
done
printf 'TOR_START\\n' >> ${shellQuote(orderLog)}
if [ -n "$torrc" ] && [ -r "$torrc" ]; then
  log=$(sed -n 's/^Log notice file //p' "$torrc")
  [ -n "$log" ] && printf 'Bootstrapped 100%%\\n' > "$log"
fi
exec sleep 30`
  )
  const calls = []
  const sh = (cmd, args) => {
    calls.push({ cmd, args: [...args] })
    fs.appendFileSync(orderLog, `SH:${cmd} ${args.join(" ")}\n`)
    return { status: 0, stdout: "", stderr: "" }
  }
  const ctx = baseCtx(root, { sh, ip: egress, tor })
  ctx.BIN.setpriv = setpriv
  const ops = createNetOps(ctx)
  return { root, tmpBase: ctx.TMP_BASE, orderLog, calls, ops }
}

test("Tor installs the namespace filter before the default route and before Tor starts", async () => {
  const { root, orderLog, calls, ops } = makeTorHarness()
  try {
    const tor = await ops.freshTorTunnel([])
    const order = fs.readFileSync(orderLog, "utf8").split("\n")
    const filterIdx = order.findIndex((line) => line.includes("nft.rules"))
    const routeIdx = order.findIndex((line) => line.includes("route replace default via"))
    const torIdx = order.indexOf("TOR_START")
    assert.ok(filterIdx >= 0, "namespace filter must be applied")
    assert.ok(routeIdx >= 0, "default route must be set")
    assert.ok(torIdx >= 0, "Tor must start")
    assert.ok(filterIdx < routeIdx, "namespace filter must be installed before the default route")
    assert.ok(filterIdx < torIdx, "namespace filter must be installed before Tor starts")
    const torDir = tor.torDir
    await ops.removeTorTunnel()
    assert.equal(fs.existsSync(torDir), false)
    assert.ok(calls.some((call) => call.cmd === "nft" && call.args[0] === "delete"), "host nft tables must be removed")
    assert.ok(
      calls.some((call) => call.cmd === "ip" && call.args.join(" ").includes("link del dev embtestt")),
      "Tor host veth must be removed"
    )
    assert.ok(
      calls.some((call) => call.cmd === "ip" && call.args.join(" ").includes("link del dev embtestp")),
      "Tor namespace veth must be removed"
    )
  } finally {
    await ops.removeTorTunnel().catch(() => {})
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("freshTorTunnel removes the Tor tunnel and state when the probe fails after startup", async () => {
  const { root, tmpBase, orderLog, calls, ops } = makeTorHarness()
  try {
    await assert.rejects(
      () => ops.freshTorTunnel([], { probe: { model: "opencode/big-pickle" } }),
      (err) => {
        assert.match(err.message, /Tor exit 198\.51\.100\.9/)
        assert.equal(err.probe.kind, "limit")
        return true
      }
    )
    assert.deepEqual(
      fs.readdirSync(tmpBase).filter((name) => name.startsWith("embercode-tor-")),
      [],
      "Tor temp folder must be removed on probe failure"
    )
    const order = fs.readFileSync(orderLog, "utf8")
    assert.match(order, /flush ruleset/)
    assert.ok(calls.some((call) => call.cmd === "nft" && call.args[0] === "delete"))
    assert.ok(calls.some((call) => call.cmd === "ip" && call.args.join(" ").includes("link del dev embtestt")))
    assert.ok(calls.some((call) => call.cmd === "ip" && call.args.join(" ").includes("link del dev embtestp")))
  } finally {
    await ops.removeTorTunnel().catch(() => {})
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("routeReady requires the route dev to match the requested interface", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-route-test-"))
  const egress = script(path.join(root, "fake-ip"), `printf '%s\\n' '{"ipv4":"198.51.100.7"}'`)
  let routeDev = "wg0"
  const calls = []
  const sh = (cmd, args) => {
    const joined = args.join(" ")
    calls.push(joined)
    if (joined.includes("link show dev")) {
      return { status: 0, stdout: "5: dev <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500\n", stderr: "" }
    }
    if (joined.includes("route get")) {
      return { status: 0, stdout: `1.1.1.1 via 10.0.0.1 dev ${routeDev} src 10.0.0.2 uid 0\n`, stderr: "" }
    }
    return { status: 0, stdout: "", stderr: "" }
  }
  const ops = createNetOps(baseCtx(root, { sh, ip: egress }))
  try {
    await assert.rejects(
      () => ops.waitForTunnelReady([], { dev: "emb123p", timeoutMs: 120, probeEveryMs: 20 }),
      /link or IPv4 route is not up inside the namespace \(dev emb123p\)/
    )
    routeDev = "emb123p"
    const ip = await ops.waitForTunnelReady([], { dev: "emb123p", timeoutMs: 1000, probeEveryMs: 20 })
    assert.equal(ip, "198.51.100.7")
    assert.ok(calls.some((call) => call.includes("link show dev emb123p")))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("checkTunnel includes Tor and VPN Gate winner is claimed before touching the main namespace", () => {
  const src = fs.readFileSync("lib/root-net.mjs", "utf8")
  assert.match(
    src,
    /const dev = riseupActiveDev \|\| gateActiveDev \|\| \(tor\?\.nsDev && tor\.child\?\.exitCode === null \? tor\.nsDev : null\) \|\| IFACE/
  )
  const start = src.indexOf("const testCandidate = async (p) => {")
  const end = src.indexOf("for (let k = 0; k < servers.length; k++)", start)
  assert.ok(start > 0 && end > start, "testCandidate not found")
  const body = src.slice(start, end)
  const claim = body.indexOf("claimed = true")
  const move = body.indexOf('sh("ip", ["netns", "exec", p.tmpNs, "ip", "link", "set", "dev", p.dev, "netns", NS])')
  const route = body.indexOf('sh("ip", ["netns", "exec", NS, "ip", "-4", "route", "replace", "default", "dev", p.dev])')
  assert.ok(claim >= 0, "winner claim missing")
  assert.ok(move > claim, "winner must be claimed before moving its dev into the main namespace")
  assert.ok(route > claim, "winner must be claimed before replacing the shared route")
  assert.match(body, /if \(accepted \|\| claimed\) return/)
})
