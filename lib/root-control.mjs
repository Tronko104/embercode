// Environment for the guarded CLI and the control socket used for rotations.
import fs from "node:fs"
import net from "node:net"
import crypto from "node:crypto"
import { SAFE_PATH } from "./guard-sec.mjs"

export function makeChildEnv(c, egressIp, baselineHostIps) {
  const env = {
    PATH: SAFE_PATH,
    HOME: process.env.EMBERCODE_USER_HOME || c.userHome,
    USER: c.user || "user",
    LOGNAME: c.user || "user",
    SHELL: "/bin/bash",
    TERM: c.term,
    LANG: c.lang,
    EMBERCODE_ROOT: c.root,
    EMBERCODE_HOME: c.home,
    EMBERCODE_IN_GUARD: "1",
    EMBERCODE_EGRESS_IP: egressIp,
    EMBERCODE_EGRESS_VIA: c.via || "WARP",
    EMBERCODE_HOST_IPS: baselineHostIps.join(","),
    EMBERCODE_CONTROL_SOCK: c.socketPath,
    EMBERCODE_CONTROL_TOKEN: c.token,
    EMBERCODE_GATE_AVAILABLE: c.gateAvailable ? "1" : "0"
  }
  if (c.xdg) env.XDG_RUNTIME_DIR = c.xdg
  return env
}

export async function createControlServer(c) {
  const { socketPath, token, uid, gid, freshTunnel, freshGateTunnel, checkTunnel, gateAvailable, baselineHostIps, state } = c
  let rotateChain = Promise.resolve()
  // socketPath is inside a root-owned folder (mode 0711) created by the
  // helper, so the user cannot remove or replace the socket entry.
  try {
    const old = fs.lstatSync(socketPath)
    if (!old.isSocket()) throw new Error("refusing to replace a non-socket file at the control socket path")
    fs.unlinkSync(socketPath)
  } catch (err) {
    if (err?.code !== "ENOENT") throw err
  }
  const server = net.createServer((conn) => {
    let buffer = ""
    conn.on("data", (chunk) => {
      buffer += chunk.toString()
      let idx
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        rotateChain = rotateChain.then(async () => {
          let request = null
          try {
            request = JSON.parse(line)
          } catch {
            conn.write(JSON.stringify({ ok: false, error: "invalid request" }) + "\n")
            return
          }
          const supplied = Buffer.from(String(request?.token || ""), "utf8")
          const expected = Buffer.from(token, "utf8")
          if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
            conn.write(JSON.stringify({ ok: false, error: "authentication failed" }) + "\n")
            return
          }
          try {
            if (request.cmd === "rotate") {
              // mode "gate" asks for the VPN Gate fallback exit; anything else
              // (or a missing openvpn) rotates WARP.
              const useGate = request.mode === "gate" && gateAvailable && freshGateTunnel
              if (request.mode === "gate" && !useGate) {
                conn.write(JSON.stringify({ ok: false, error: "VPN Gate is not available: openvpn is not installed" }) + "\n")
                return
              }
              let result
              let via
              if (useGate) {
                try {
                  result = await freshGateTunnel(baselineHostIps, {
                    batches: 3,
                    parallel: Number(request.gateParallel) || 20,
                    excludeCountries: Array.isArray(request.excludeCountries) ? request.excludeCountries : [],
                  })
                  via = "VPN Gate"
                } catch (gateErr) {
                  // VPN Gate could not give a working tunnel: put WARP back so
                  // the guard is never left without a network.
                  result = await freshTunnel(baselineHostIps, { attempts: 2 })
                  via = "WARP"
                }
              } else {
                result = await freshTunnel(baselineHostIps, { attempts: 2 })
                via = "WARP"
              }
              state.ip = result.ip
              state.via = via
              conn.write(
                JSON.stringify({
                  ok: true,
                  ip: result.ip,
                  via,
                  country: result.server?.countryCode || "",
                  countryName: result.server?.country || "",
                }) + "\n",
              )
            } else if (request.cmd === "check") {
              // Verify interface, route and real connectivity. If the probe
              // fails, recreate the tunnel instead of letting the proxy retry
              // forever on ENETUNREACH.
              try {
                const ip = await checkTunnel(baselineHostIps, { timeoutMs: 7000 })
                state.ip = ip
                conn.write(JSON.stringify({ ok: true, ip, via: state.via || "WARP" }) + "\n")
              } catch (checkErr) {
                let result
                let via
                try {
                  result = await freshTunnel(baselineHostIps, { attempts: 2 })
                  via = "WARP"
                } catch (warpErr) {
                  if (!gateAvailable || !freshGateTunnel) throw checkErr
                  result = await freshGateTunnel(baselineHostIps, { attempts: 2 })
                  via = "VPN Gate"
                }
                state.ip = result.ip
                state.via = via
                conn.write(JSON.stringify({ ok: true, ip: result.ip, via, recovered: true }) + "\n")
              }
            } else {
              conn.write(JSON.stringify({ ok: false, error: "unknown command" }) + "\n")
            }
          } catch (err) {
            conn.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + "\n")
          }
        })
      }
    })
    conn.on("error", () => {})
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, () => resolve())
  })
  const sockStat = fs.lstatSync(socketPath)
  // Only root may start the guard server; tests can pass the current uid.
  const expectedOwner = c.socketOwnerUid ?? 0
  if (!sockStat.isSocket() || sockStat.uid !== expectedOwner) {
    throw new Error("control socket was tampered with while starting")
  }
  fs.chownSync(socketPath, uid, gid)
  fs.chmodSync(socketPath, 0o600)
  return {
    server,
    childEnv: (egressIp, ips) => makeChildEnv(c, egressIp, ips)
  }
}
