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
    EMBERCODE_EGRESS_VIA: c.state?.via || "WARP",
    EMBERCODE_EGRESS_COUNTRY: c.state?.country || "",
    EMBERCODE_EGRESS_SERVER: JSON.stringify(c.state?.server || null),
    EMBERCODE_HOST_IPS: baselineHostIps.join(","),
    EMBERCODE_CONTROL_SOCK: c.socketPath,
    EMBERCODE_CONTROL_TOKEN: c.token,
    EMBERCODE_GATE_AVAILABLE: c.gateAvailable ? "1" : "0"
  }
  if (c.xdg) env.XDG_RUNTIME_DIR = c.xdg
  if (c.dbus) env.DBUS_SESSION_BUS_ADDRESS = c.dbus
  else if (c.xdg) env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${c.xdg}/bus`
  return env
}

export async function createControlServer(c) {
  const { socketPath, token, uid, gid, freshTunnel, freshGateTunnel, freshTorTunnel, freshRiseupTunnel, checkTunnel, gateAvailable, torAvailable, riseupAvailable, baselineHostIps, state, oauthForward, markBurned, update, checkUpdate, checkReady } = c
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
      if (buffer.length > 65536 && !buffer.includes("\n")) {
        try {
          conn.write(JSON.stringify({ ok: false, error: "request too large" }) + "\n")
        } catch {
          // connection already closed
        }
        conn.destroy()
        return
      }
      let idx
      while ((idx = buffer.indexOf("\n")) >= 0) {
        if (idx > 65536) {
          try {
            conn.write(JSON.stringify({ ok: false, error: "request too large" }) + "\n")
          } catch {
            // connection already closed
          }
          conn.destroy()
          return
        }
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        let request = null
        try {
          request = JSON.parse(line)
        } catch {
          conn.write(JSON.stringify({ ok: false, error: "invalid request" }) + "\n")
          continue
        }
        const supplied = Buffer.from(String(request?.token || ""), "utf8")
        const expected = Buffer.from(token, "utf8")
        if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
          conn.write(JSON.stringify({ ok: false, error: "authentication failed" }) + "\n")
          continue
        }
        if (request.cmd === "oauth-forward" || request.cmd === "oauth-close" || request.cmd === "pair-forward" || request.cmd === "pair-close") {
          // OAuth and pairing loopback forwarding must not wait behind a long tunnel rotation.
          const isPair = request.cmd === "pair-forward" || request.cmd === "pair-close"
          const reply = (payload) => {
            try {
              conn.write(JSON.stringify(payload) + "\n")
            } catch {
              // connection already closed
            }
          }
          void (async () => {
            try {
              if (!oauthForward) throw new Error("OAuth forwarding is not available")
              if (request.cmd === "oauth-forward" || request.cmd === "pair-forward") {
                // Pairing stays open while the guarded pairing session runs; the
                // guard cleanup closes every forward when the session exits.
                const result = await oauthForward.open(request.port, isPair ? { ttlMs: 0 } : undefined)
                reply({ ok: true, port: result.port, host: "127.0.0.1" })
              } else {
                reply({ ok: true, closed: oauthForward.close(request.port) })
              }
            } catch (err) {
              reply({ ok: false, error: err?.message || String(err) })
            }
          })()
          continue
        }
        if (request.cmd === "update" || request.cmd === "update-check" || request.cmd === "update-ready") {
          // The update runs on the host network (outside the guard namespace), so
          // a broken WARP DNS cannot stop it. It does not wait behind rotations.
          const reply = (payload) => {
            try {
              conn.write(JSON.stringify(payload) + "\n")
            } catch {
              // connection already closed
            }
          }
          void (async () => {
            try {
              if (request.cmd === "update") {
                if (typeof update !== "function") throw new Error("update is not available in this guard helper")
                const result = await update(String(request.version || ""))
                reply({ ok: true, version: result?.version || String(request.version || ""), helperUpdated: Boolean(result?.helperUpdated) })
              } else if (request.cmd === "update-check") {
                if (typeof checkUpdate !== "function") throw new Error("update is not available in this guard helper")
                const latest = await checkUpdate()
                reply({ ok: true, latest })
              } else {
                if (typeof checkReady !== "function") throw new Error("update is not available in this guard helper")
                const ready = await checkReady(String(request.version || ""))
                reply({ ok: true, ready: Boolean(ready) })
              }
            } catch (err) {
              reply({ ok: false, error: err?.message || String(err) })
            }
          })()
          continue
        }
        rotateChain = rotateChain.then(async () => {
          try {
            if (request.cmd === "rotate") {
              const probe = request.probe && typeof request.probe === "object" && request.probe.model
                ? {
                    model: String(request.probe.model),
                    sessionID: String(request.probe.sessionID || ""),
                    projectID: String(request.probe.projectID || ""),
                    cwd: String(request.probe.cwd || "/"),
                    timeoutMs: Number(request.probe.timeoutMs) || 20000,
                  }
                : null
              const excludeCountries = Array.isArray(request.excludeCountries) ? request.excludeCountries : []
              if (request.mode === "auto") {
                if (request.burnCurrent && typeof markBurned === "function") {
                  markBurned(state.ip, state.server?.ip, state.server?.host)
                }
                // EmberCode quota search: VPN Gate batches first (thousands of
                // exits), then Tor with a fresh circuit, then Riseup as the
                // last reliable reserve (16 gateways, each a fresh IP in
                // seconds). Burned addresses are skipped by the helper cache.
                let lastError = null
                if (gateAvailable && freshGateTunnel) {
                  try {
                    const result = await freshGateTunnel(baselineHostIps, {
                      batches: 6,
                      parallel: "auto",
                      excludeCountries,
                      probe,
                    })
                    state.ip = result.ip
                    state.via = "VPN Gate"
                    state.server = result.server || null
                    conn.write(
                      JSON.stringify({
                        ok: true,
                        ip: result.ip,
                        via: "VPN Gate",
                        country: result.server?.countryCode || "",
                        countryName: result.server?.country || "",
                        server: result.server || null,
                        probe: result.probe || { ok: true },
                      }) + "\n",
                    )
                    return
                  } catch (err) {
                    lastError = err
                  }
                }
                if (torAvailable && freshTorTunnel) {
                  try {
                    const result = await freshTorTunnel(baselineHostIps, { probe })
                    state.ip = result.ip
                    state.via = "Tor"
                    state.server = result.server || null
                    conn.write(
                      JSON.stringify({
                        ok: true,
                        ip: result.ip,
                        via: "Tor",
                        country: "",
                        countryName: "",
                        server: result.server || null,
                        probe: result.probe || { ok: true },
                      }) + "\n",
                    )
                    return
                  } catch (err) {
                    lastError = new Error([lastError?.message, err?.message].filter(Boolean).join("; "))
                  }
                }
                if (riseupAvailable && freshRiseupTunnel) {
                  try {
                    const result = await freshRiseupTunnel(baselineHostIps, { probe })
                    state.ip = result.ip
                    state.via = "Riseup"
                    state.server = result.server || null
                    conn.write(
                      JSON.stringify({
                        ok: true,
                        ip: result.ip,
                        via: "Riseup",
                        country: result.server?.countryCode || "",
                        countryName: result.server?.country || "",
                        server: result.server || null,
                        probe: result.probe || { ok: true },
                      }) + "\n",
                    )
                    return
                  } catch (err) {
                    lastError = new Error([lastError?.message, err?.message].filter(Boolean).join("; "))
                  }
                }
                conn.write(JSON.stringify({ ok: false, error: lastError?.message || "no VPN Gate, Tor or Riseup exit available" }) + "\n")
                return
              }
              if (request.mode === "riseup") {
                if (!riseupAvailable || !freshRiseupTunnel) {
                  conn.write(JSON.stringify({ ok: false, error: "Riseup is not available: openvpn is not installed or the helper has no Riseup support" }) + "\n")
                  return
                }
                try {
                  const result = await freshRiseupTunnel(baselineHostIps, { probe })
                  state.ip = result.ip
                  state.via = "Riseup"
                  state.server = result.server || null
                  conn.write(
                    JSON.stringify({
                      ok: true,
                      ip: result.ip,
                      via: "Riseup",
                      country: result.server?.countryCode || "",
                      countryName: result.server?.country || "",
                      server: result.server || null,
                      probe: result.probe || { ok: true },
                    }) + "\n",
                  )
                } catch (err) {
                  conn.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + "\n")
                }
                return
              }
              if (request.mode === "tor") {
                if (!torAvailable || !freshTorTunnel) {
                  conn.write(JSON.stringify({ ok: false, error: "Tor is not available: tor or nft is not installed" }) + "\n")
                  return
                }
                try {
                  const result = await freshTorTunnel(baselineHostIps, { probe })
                  state.ip = result.ip
                  state.via = "Tor"
                  state.server = result.server || null
                  conn.write(
                    JSON.stringify({
                      ok: true,
                      ip: result.ip,
                      via: "Tor",
                      country: "",
                      countryName: "",
                      server: result.server || null,
                      probe: result.probe || { ok: true },
                    }) + "\n",
                  )
                } catch (err) {
                  conn.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + "\n")
                }
                return
              }
              // mode "gate" asks for the VPN Gate fallback exit; anything else
              // (or a missing openvpn) rotates WARP.
              const useGate = request.mode === "gate" && gateAvailable && freshGateTunnel
              if (request.mode === "gate" && !useGate) {
                conn.write(JSON.stringify({ ok: false, error: "VPN Gate is not available: openvpn is not installed" }) + "\n")
                return
              }
              let result
              let via
              let probeResult = { ok: true }
              if (useGate) {
                try {
                  result = await freshGateTunnel(baselineHostIps, {
                    batches: 3,
                    parallel: request.gateParallel === "auto" ? "auto" : Number(request.gateParallel) || 20,
                    excludeCountries,
                    probe,
                  })
                  via = "VPN Gate"
                  probeResult = result.probe || { ok: true }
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
              state.server = result.server || null
              conn.write(
                JSON.stringify({
                  ok: true,
                  ip: result.ip,
                  via,
                  country: result.server?.countryCode || "",
                  countryName: result.server?.country || "",
                  server: result.server || null,
                  probe: probeResult,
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
                  try {
                    if (!gateAvailable || !freshGateTunnel) throw checkErr
                    result = await freshGateTunnel(baselineHostIps, { attempts: 2 })
                    via = "VPN Gate"
                  } catch (gateErr) {
                    try {
                      if (!torAvailable || !freshTorTunnel) throw checkErr
                      result = await freshTorTunnel(baselineHostIps, {})
                      via = "Tor"
                    } catch (torErr) {
                      if (!riseupAvailable || !freshRiseupTunnel) throw checkErr
                      result = await freshRiseupTunnel(baselineHostIps, {})
                      via = "Riseup"
                    }
                  }
                }
                state.ip = result.ip
                state.via = via
                state.server = result.server || null
                conn.write(JSON.stringify({ ok: true, ip: result.ip, via, server: result.server || null, recovered: true }) + "\n")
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
