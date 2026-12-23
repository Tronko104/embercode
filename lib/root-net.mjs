// Network operations for the EmberCode root helper: namespace, WARP tunnel,
// VPN Gate fallback tunnel, egress verification and rotation. Runs as root;
// every external command is resolved beforehand and passed in through the
// context.
import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import { buildWgSetConf, egressLeaks, registerWarp, resolveEndpoint } from "./warp.mjs"
import { VPNGATE_API, createVpnGate, sanitizeOvpnConfig } from "./vpngate.mjs"
import { verifyWgcfFile } from "./wgcf.mjs"
import { SAFE_PATH, stageVerifiedExecutable } from "./guard-sec.mjs"

export function createNetOps(ctx) {
  const { sh, BIN, NS, IFACE, UID, GID, NODE_BIN, EGRESS_CHECK, WGCF, WORK_BASE, TMP_BASE, OPENVPN } = ctx
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  // VPN Gate (OpenVPN) fallback state: running processes, their interfaces and
  // the interface currently carrying the tunnel inside the namespace.
  const gateChildren = new Set()
  const gateDevs = new Set()
  let gateActiveDev = null

  // A fresh network namespace has `lo` DOWN. Loopback is needed for the local
  // gateway proxy (127.0.0.1) and for anything else that binds localhost.
  function ensureLoopback() {
    sh("ip", ["netns", "exec", NS, "ip", "link", "set", "lo", "up"])
  }

  async function cleanupNamespace() {
    await removeGateTunnel()
    try {
      sh("ip", ["netns", "del", NS], { allowFail: true })
    } catch {
      // nothing
    }
    try {
      sh("ip", ["link", "del", "dev", IFACE], { allowFail: true })
    } catch {
      // nothing
    }
  }

  function deleteTunnelInNamespace() {
    if (gateActiveDev) {
      sh("ip", ["netns", "exec", NS, "ip", "link", "del", "dev", gateActiveDev], { allowFail: true })
      gateActiveDev = null
    }
    sh("ip", ["netns", "exec", NS, "ip", "link", "del", "dev", IFACE], { allowFail: true })
  }

  // Kills one OpenVPN process and waits for it to exit, so no orphan keeps
  // running after the tunnel is removed. Escalates to SIGKILL after 3 seconds.
  async function stopGateChild(child, timeoutMs = 3000) {
    if (!child) return
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = () =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve()
        child.once("exit", resolve)
        child.once("error", resolve)
      })
    try {
      child.kill("SIGTERM")
    } catch {
      // already gone
    }
    const done = await Promise.race([exited().then(() => true), sleep(timeoutMs).then(() => false)])
    if (!done) {
      try {
        child.kill("SIGKILL")
      } catch {
        // already gone
      }
      await Promise.race([exited(), sleep(1000)])
    }
  }

  // Stops the OpenVPN processes of the fallback tunnel, if any is running.
  async function stopGateTunnel() {
    const list = [...gateChildren]
    gateChildren.clear()
    await Promise.all(list.map((child) => stopGateChild(child)))
  }

  // Removes the VPN Gate tunnel from both sides: the processes, and whatever
  // is left of their interfaces in the host network or inside the namespace.
  async function removeGateTunnel() {
    await stopGateTunnel()
    for (const dev of gateDevs) {
      sh("ip", ["link", "del", "dev", dev], { allowFail: true })
      sh("ip", ["netns", "exec", NS, "ip", "link", "del", "dev", dev], { allowFail: true })
    }
    gateDevs.clear()
    gateActiveDev = null
  }

  function installTunnel(profile, endpoint) {
    fs.mkdirSync(WORK_BASE, { recursive: true })
    const confPath = path.join(WORK_BASE, `setconf-${process.pid}.conf`)
    fs.writeFileSync(confPath, buildWgSetConf(profile, { endpointOverride: endpoint }), { mode: 0o600 })
    deleteTunnelInNamespace()
    sh("ip", ["link", "del", "dev", IFACE], { allowFail: true })
    sh("ip", ["link", "add", "dev", IFACE, "type", "wireguard"])
    sh("wg", ["setconf", IFACE, confPath])
    try {
      fs.rmSync(confPath, { force: true })
    } catch {
      // nothing
    }
    // From here the tunnel's UDP socket lives on the host network (init namespace).
    sh("ip", ["link", "set", "dev", IFACE, "netns", NS])
    const addresses = profile.addresses.length ? profile.addresses : ["172.16.0.2/32"]
    for (const addr of addresses) sh("ip", ["netns", "exec", NS, "ip", "addr", "add", addr, "dev", IFACE])
    sh("ip", ["netns", "exec", NS, "ip", "link", "set", "dev", IFACE, "mtu", profile.interface.mtu || "1280", "up"])
    sh("ip", ["netns", "exec", NS, "ip", "-4", "route", "add", "default", "dev", IFACE], { allowFail: true })
    sh("ip", ["netns", "exec", NS, "ip", "-6", "route", "add", "default", "dev", IFACE], { allowFail: true })
  }

  // Checks that the tunnel interface and an IPv4 default route are really up
  // inside the namespace before any connectivity probe is sent.
  function routeReady(dev) {
    const link = sh("ip", ["netns", "exec", NS, "ip", "link", "show", "dev", dev || IFACE], { allowFail: true })
    if (link.status !== 0 || !/<[^>]*\bUP\b[^>]*>/.test(link.stdout || "")) return false
    const route = sh("ip", ["netns", "exec", NS, "ip", "-4", "route", "get", "1.1.1.1"], { allowFail: true })
    return route.status === 0 && /\bdev\s+\S+/.test(route.stdout || "")
  }

  // Runs the root-owned egress check inside the namespace as the user and
  // compares IPv4 and IPv6 with the real public IPs recorded on the host
  // before the tunnel existed. The probe uses a short timeout so a dead
  // tunnel is detected quickly.
  function verifyTunnel(baselineHostIps) {
    const res = sh("ip", [
      "netns",
      "exec",
      NS,
      BIN.setpriv,
      "--reuid",
      String(UID),
      "--regid",
      String(GID),
      "--init-groups",
      NODE_BIN,
      EGRESS_CHECK
    ], { allowFail: true, env: { EMBERCODE_EGRESS_TIMEOUT_MS: "2500" } })
    const out = (res.stdout || "").trim()
    let parsed = null
    try {
      parsed = JSON.parse(out)
    } catch {
      // the error is below
    }
    if (res.status !== 0 || !parsed || (!parsed.ipv4 && !parsed.ipv6)) {
      const detail = (res.stderr || res.stdout || "").trim().slice(0, 300)
      throw new Error(`egress check failed inside the namespace: ${detail || "no response"}`)
    }
    if (!parsed.ipv4) {
      throw new Error("no IPv4 egress inside the tunnel")
    }
    const leaks = egressLeaks(parsed, baselineHostIps)
    if (leaks.length > 0) {
      throw new Error(`egress IP ${leaks.join(", ")} matches the home IP: tunnel not active`)
    }
    return parsed.ipv4
  }

  // Waits for link+route, then probes connectivity several times before the
  // tunnel is declared ready. ENETUNREACH during a handshake is normal for a
  // moment; deleting the tunnel on the first failed probe made it worse.
  async function waitForTunnelReady(baselineHostIps, { dev = IFACE, timeoutMs = 15000, probeEveryMs = 700 } = {}) {
    const started = Date.now()
    let lastError = new Error("tunnel is not ready yet")
    while (Date.now() - started < timeoutMs) {
      if (!routeReady(dev)) {
        lastError = new Error(`link or IPv4 route is not up inside the namespace (dev ${dev})`)
        await sleep(200)
        continue
      }
      try {
        return verifyTunnel(baselineHostIps)
      } catch (err) {
        lastError = err
        await sleep(probeEveryMs)
      }
    }
    throw lastError
  }

  async function checkTunnel(baselineHostIps, { timeoutMs = 7000 } = {}) {
    const dev = gateActiveDev || IFACE
    if (!routeReady(dev)) {
      throw new Error(`no working tunnel interface or IPv4 route inside the namespace (dev ${dev})`)
    }
    return waitForTunnelReady(baselineHostIps, { dev, timeoutMs, probeEveryMs: 500 })
  }

  async function freshTunnel(baselineHostIps, { attempts = 3 } = {}) {
    let lastError
    for (let attempt = 1; attempt <= attempts; attempt++) {
      // Copy wgcf into a root-owned private folder and verify that copy, so
      // the file the user can write is never the file that runs as root.
      let staged = null
      const workDir = path.join(WORK_BASE, `attempt-${Date.now()}-${attempt}`)
      fs.mkdirSync(workDir, { recursive: true, mode: 0o700 })
      try {
        await removeGateTunnel()
        deleteTunnelInNamespace()
        staged = stageVerifiedExecutable(WGCF, { verify: (file) => verifyWgcfFile(file), baseDir: TMP_BASE })
        const profile = await registerWarp({ wgcfPath: staged.path, workDir })
        const endpoint = await resolveEndpoint()
        installTunnel(profile, endpoint)
        const ip = await waitForTunnelReady(baselineHostIps, { dev: IFACE, timeoutMs: 15000 })
        return { ip, endpoint, profile }
      } catch (err) {
        lastError = err
        try {
          deleteTunnelInNamespace()
        } catch {
          // nothing
        }
        await new Promise((r) => setTimeout(r, 1000 * attempt))
      } finally {
        try {
          staged?.cleanup()
        } catch {
          // nothing
        }
        try {
          fs.rmSync(workDir, { recursive: true, force: true })
        } catch {
          // nothing
        }
      }
    }
    throw lastError
  }

  // Slow but reliable fallback exit: a public VPN Gate server over OpenVPN.
  // Several servers are tried at the same time (separate tun devices born on
  // the host network, like the WARP interface); the first one that completes
  // the handshake is moved into the isolated namespace and the others are
  // stopped. The address pushed by the server is read from the OpenVPN log.
  let gate = null
  function vpnGate() {
    if (!gate) {
      gate = createVpnGate({
        fetchList: async () => {
          const res = await fetch(VPNGATE_API, {
            headers: { "User-Agent": "Mozilla/5.0" },
            signal: AbortSignal.timeout(20000)
          })
          if (!res.ok) throw new Error(`VPN Gate list failed: HTTP ${res.status}`)
          return res.text()
        }
      })
    }
    return gate
  }

  function gateDevName(k) {
    return k === 0 ? IFACE : `${IFACE.slice(0, 9)}g${k}`
  }

  async function freshGateTunnel(baselineHostIps, { batches = 3, parallel = 20, excludeCountries = [] } = {}) {
    if (!OPENVPN) throw new Error("VPN Gate needs openvpn, which is not installed")
    let lastError
    for (let batch = 1; batch <= batches; batch++) {
      let servers
      try {
        servers = await vpnGate().nextBatch(parallel, excludeCountries)
      } catch (err) {
        lastError = err
        break
      }
      await removeGateTunnel()
      deleteTunnelInNamespace()
      const stamp = `${process.pid}-${Date.now()}`
      const procs = []
      for (let k = 0; k < servers.length; k++) {
        const server = servers[k]
        const dev = gateDevName(k)
        const confPath = path.join(WORK_BASE, `openvpn-${stamp}-${k}.conf`)
        const logPath = path.join(WORK_BASE, `openvpn-${stamp}-${k}.log`)
        try {
          fs.writeFileSync(confPath, sanitizeOvpnConfig(server.config), { mode: 0o600 })
          fs.rmSync(logPath, { force: true })
          gateDevs.add(dev)
          const child = spawn(
            OPENVPN,
            [
              "--config", confPath,
              "--dev", dev,
              "--dev-type", "tun",
              "--route-nopull",
              "--cd", WORK_BASE,
              "--log", logPath,
              "--auth-nocache"
            ],
            { stdio: "ignore", env: { PATH: SAFE_PATH, HOME: "/root", LANG: "C.UTF-8" } }
          )
          gateChildren.add(child)
          const proc = { server, dev, confPath, logPath, child, log: "", failed: false }
          child.on("error", (err) => {
            proc.failed = true
            proc.error = err
            lastError = err
            gateChildren.delete(child)
          })
          child.on("exit", () => {
            gateChildren.delete(child)
          })
          procs.push(proc)
        } catch (err) {
          lastError = err
        }
      }
      try {
        let winner = null
        const deadline = Date.now() + 12000
        while (Date.now() < deadline && procs.length > 0) {
          await sleep(150)
          for (const p of procs) {
            if (p.failed) continue
            try {
              p.log = fs.readFileSync(p.logPath, "utf8")
            } catch {
              // log not written yet
            }
            if (p.log.includes("Initialization Sequence Completed")) {
              winner = p
              break
            }
            if (/AUTH_FAILED|process exiting|Exiting due to/i.test(p.log) || p.child.exitCode !== null) {
              p.failed = true
            }
          }
          if (winner) break
          if (procs.every((p) => p.failed)) break
        }
        if (!winner) {
          const refused = procs.filter((p) => p.failed).length
          throw new Error(`no VPN Gate server opened a tunnel in time (${refused}/${procs.length} refused)`)
        }
        for (const p of procs) {
          if (p === winner) continue
          gateChildren.delete(p.child)
          await stopGateChild(p.child)
          sh("ip", ["link", "del", "dev", p.dev], { allowFail: true })
          gateDevs.delete(p.dev)
        }
        // Only the winner stays in the process set.
        gateChildren.add(winner.child)
        const addr = [...winner.log.matchAll(/ifconfig\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+)/g)].pop()
        if (!addr) throw new Error("openvpn did not report the tunnel addresses")
        sh("ip", ["link", "set", "dev", winner.dev, "netns", NS])
        gateActiveDev = winner.dev
        sh("ip", ["netns", "exec", NS, "ip", "addr", "add", addr[1], "peer", addr[2], "dev", winner.dev])
        sh("ip", ["netns", "exec", NS, "ip", "link", "set", "dev", winner.dev, "mtu", "1500", "up"])
        sh("ip", ["netns", "exec", NS, "ip", "-4", "route", "replace", "default", "dev", winner.dev])
        const ip = await waitForTunnelReady(baselineHostIps, { dev: winner.dev, timeoutMs: 15000 })
        return { ip, server: winner.server }
      } catch (err) {
        lastError = err
        await removeGateTunnel()
      } finally {
        for (const p of procs) {
          try {
            fs.rmSync(p.confPath, { force: true })
          } catch {
            // nothing
          }
          try {
            fs.rmSync(p.logPath, { force: true })
          } catch {
            // nothing
          }
        }
      }
    }
    throw lastError || new Error("VPN Gate tunnel failed")
  }

  return { cleanupNamespace, ensureLoopback, installTunnel, verifyTunnel, checkTunnel, waitForTunnelReady, freshTunnel, freshGateTunnel }
}
