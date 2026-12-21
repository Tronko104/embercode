// Network operations for the EmberCode root helper: namespace, WARP tunnel,
// egress verification and rotation. Runs as root; every external command is
// resolved beforehand and passed in through the context.
import fs from "node:fs"
import path from "node:path"
import { buildWgSetConf, egressLeaks, registerWarp, resolveEndpoint } from "./warp.mjs"
import { verifyWgcfFile } from "./wgcf.mjs"
import { stageVerifiedExecutable } from "./guard-sec.mjs"

export function createNetOps(ctx) {
  const { sh, BIN, NS, IFACE, UID, GID, NODE_BIN, EGRESS_CHECK, WGCF, WORK_BASE, TMP_BASE } = ctx

  function cleanupNamespace() {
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
    sh("ip", ["netns", "exec", NS, "ip", "link", "del", "dev", IFACE], { allowFail: true })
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

  // Runs the root-owned egress check inside the namespace as the user and
  // compares IPv4 and IPv6 with the real public IPs recorded on the host
  // before the tunnel existed.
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
    ], { allowFail: true })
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

  async function freshTunnel(baselineHostIps, { attempts = 3 } = {}) {
    let lastError
    for (let attempt = 1; attempt <= attempts; attempt++) {
      // Copy wgcf into a root-owned private folder and verify that copy, so
      // the file the user can write is never the file that runs as root.
      let staged = null
      const workDir = path.join(WORK_BASE, `attempt-${Date.now()}-${attempt}`)
      fs.mkdirSync(workDir, { recursive: true, mode: 0o700 })
      try {
        staged = stageVerifiedExecutable(WGCF, { verify: (file) => verifyWgcfFile(file), baseDir: TMP_BASE })
        const profile = await registerWarp({ wgcfPath: staged.path, workDir })
        const endpoint = await resolveEndpoint()
        installTunnel(profile, endpoint)
        const ip = verifyTunnel(baselineHostIps)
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

  return { cleanupNamespace, installTunnel, verifyTunnel, freshTunnel }
}
