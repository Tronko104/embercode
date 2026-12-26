// Environment for the guarded CLI and the control socket used for rotations.
import fs from "node:fs"
import net from "node:net"
import crypto from "node:crypto"
import path from "node:path"
import { SAFE_PATH } from "./guard-sec.mjs"
import { createSearchTracker, classifyOutcome } from "./quota-search.mjs"
import { createExitPool } from "./exit-pool.mjs"
import { computeTorParallelCount, readHostLoad } from "./load-budget.mjs"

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
  const { socketPath, token, uid, gid, freshTunnel, freshGateTunnel, freshTorTunnel, freshRiseupTunnel, checkTunnel, gateAvailable, torAvailable, riseupAvailable, baselineHostIps, state, oauthForward, markBurned, update, checkUpdate, checkReady, fillPool } = c
  const log = typeof c.log === "function" ? c.log : () => {}
  let rotateChain = Promise.resolve()
  // Persistent reserve pool next to burned-ips.json, scoped to the UTC day.
  const pool = c.pool || createExitPool({ file: c.exitPoolFile || (c.home ? path.join(c.home, "exit-pool.json") : "") })
  let poolFillPromise = null
  const saveExtras = (result, via) => {
    const extras = Array.isArray(result?.extras) ? result.extras : []
    const entries = extras
      .filter((item) => item && item.ip && item.ip !== result.ip && item.ip !== state.ip)
      .map((item) => ({ ip: item.ip, via: item.via || via, server: item.server || null }))
    if (entries.length > 0) pool.addMany(entries)
    return entries.length
  }
  const parseProbe = (raw) =>
    raw && typeof raw === "object" && raw.model
      ? {
          model: String(raw.model),
          sessionID: String(raw.sessionID || ""),
          projectID: String(raw.projectID || ""),
          cwd: String(raw.cwd || "/"),
          timeoutMs: Number(raw.timeoutMs) || 20000
        }
      : null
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
        if (request.cmd === "ui-ready") {
          // The CLI reports that the TUI/session started. From here Ctrl+C is
          // handled by the TUI itself instead of aborting guard startup.
          try {
            if (typeof c.onUiReady === "function") c.onUiReady()
            log("control", "ui-ready received")
            conn.write(JSON.stringify({ ok: true }) + "\n")
          } catch (err) {
            conn.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + "\n")
          }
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
        if (request.cmd === "pool-fill") {
          // Background parallel probes that fill the reserve pool at startup
          // and after rotations. They use isolated temporary namespaces and
          // never disturb the active tunnel; single-flight per helper.
          const reply = (payload) => {
            try {
              conn.write(JSON.stringify(payload) + "\n")
            } catch {
              // connection already closed
            }
          }
          const probe = parseProbe(request.probe)
          if (!probe) {
            reply({ ok: false, error: "pool-fill needs a probe model" })
            continue
          }
          if (typeof fillPool !== "function") {
            reply({ ok: false, error: "background probing is not available in this guard helper" })
            continue
          }
          if (!poolFillPromise) {
            log("pool-fill", `request received: model=${probe.model} active=${state.ip || "none"}`)
            poolFillPromise = (async () => {
              // Lighter than a rotation search: the session is already usable,
              // so the background fill must not load the machine heavily.
              const entries = await fillPool(baselineHostIps, { probe, maxGate: 8, maxTor: 4 })
              // Never queue the exit already active or one that hit the limit.
              const usable = (Array.isArray(entries) ? entries : []).filter((item) => item && item.ip && item.ip !== state.ip)
              const added = pool.addMany(usable.map((item) => ({ ip: item.ip, via: item.via, server: item.server || null })))
              log("pool-fill", `request done: ${added.length} exits added, pool size ${pool.size}`)
              return { ok: true, added: added.length, pool: pool.size }
            })()
              .catch((err) => {
                log("pool-fill", `request failed: ${err?.message || err}`)
                throw err
              })
              .finally(() => {
                poolFillPromise = null
              })
          }
          void (async () => {
            try {
              reply(await poolFillPromise)
            } catch (err) {
              reply({ ok: false, error: err?.message || String(err) })
            }
          })()
          continue
        }
        rotateChain = rotateChain.then(async () => {
          try {
            if (request.cmd === "rotate") {
              const probe = parseProbe(request.probe)
              const excludeCountries = Array.isArray(request.excludeCountries) ? request.excludeCountries : []
              log(
                "rotate",
                `request: mode=${request.mode || "warp"} attempt=${request.attempt || ""} model=${probe?.model || "none"} session=${probe?.sessionID || ""} project=${probe?.projectID || ""} pool=${pool.size} active=${state.ip || "none"} via=${state.via || ""}`
              )
              if (request.mode === "auto") {
                if (request.burnCurrent && typeof markBurned === "function") {
                  markBurned(state.ip, state.server?.ip, state.server?.host)
                }
                // EmberCode quota search: VPN Gate batches first (many servers
                // from a freshly loaded list), then Tor with a fresh circuit,
                // then Riseup as the last reliable reserve. Each exit outcome
                // is tracked as limit, transient network error, region refusal
                // or successful. "All IPs exhausted" is reported only when every
                // probed exit answered the free limit and nothing failed for
                // another reason.
                const tracker = createSearchTracker()
                const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
                let lastError = null
                const sendResult = (result, via, country, countryName) => {
                  state.ip = result.ip
                  state.via = via
                  state.server = result.server || null
                  log("rotate", `selected via=${via} ip=${result.ip} probe=${result.probe?.ok === false ? "failed" : "ok"}`)
                  conn.write(
                    JSON.stringify({
                      ok: true,
                      ip: result.ip,
                      via,
                      country: country || "",
                      countryName: countryName || "",
                      server: result.server || null,
                      probe: result.probe || { ok: true },
                    }) + "\n",
                  )
                }
                const attempt = async (source, available, fn, retries = 1) => {
                  if (!available || typeof fn !== "function") {
                    tracker.addUnavailable(source, "not installed or not supported by this guard helper")
                    return null
                  }
                  let tries = 0
                  let err = null
                  while (tries < Math.max(1, retries)) {
                    tries++
                    try {
                      return await fn()
                    } catch (e) {
                      err = e
                      const outcome = classifyOutcome(e)
                      // Transient failures are retried with backoff; a limit
                      // answer moves on to the next exit provider.
                      if (outcome === "transient" && tries < retries) {
                        // Keep the transient failure on record: even if a retry
                        // later answers limit, an exit failed for a network
                        // reason and "all IPs exhausted" is not 100% proven.
                        tracker.absorb(source, e)
                        await sleep(700 * tries)
                        continue
                      }
                      break
                    }
                  }
                  lastError = err
                  tracker.absorb(source, err)
                  return null
                }
                // 1) Reserve pool first: try saved ok exits before opening any
                // new tunnel. A pooled exit that no longer answers ok (limit,
                // network error or gone) is dropped and the next one is tried.
                const pooled = pool.entries().filter((entry) => entry.ip && entry.ip !== state.ip)
                log("rotate", `pooled exits to try first: ${pooled.length} of ${pool.size}`)
                for (const entry of pooled) {
                  log(
                    "rotate",
                    `trying pooled exit via=${entry.via} ip=${entry.ip}${entry.server?.ip ? ` server=${entry.server.ip}` : ""} (pool size ${pool.size})`
                  )
                  const dropAndRecord = (err) => {
                    log("rotate", `pooled exit ${entry.via} ${entry.ip} failed: ${err?.message || err}`)
                    pool.remove(entry.ip)
                    lastError = err
                    tracker.absorb(entry.via, err)
                  }
                  try {
                    let result = null
                    if (entry.via === "VPN Gate" && gateAvailable && freshGateTunnel) {
                      const serverIp = entry.server?.ip || entry.ip
                      result = await freshGateTunnel(baselineHostIps, {
                        batches: 1,
                        parallel: 1,
                        excludeCountries,
                        probe,
                        preferredServerIps: [serverIp],
                        onlyPreferred: true,
                        collectExtras: false
                      })
                    } else if (entry.via === "Tor" && torAvailable && freshTorTunnel) {
                      result = await freshTorTunnel(baselineHostIps, { probe, preferredIp: entry.ip, collectExtras: false })
                    } else if (entry.via === "Riseup" && riseupAvailable && freshRiseupTunnel) {
                      result = await freshRiseupTunnel(baselineHostIps, {
                        probe,
                        preferHost: entry.server?.host || "",
                        onlyPreferred: true
                      })
                    } else {
                      pool.remove(entry.ip)
                      continue
                    }
                    if (!result || (result.probe && result.probe.ok === false)) {
                      throw new Error(`pooled exit ${entry.ip} did not answer ok`)
                    }
                    pool.remove(entry.ip)
                    log("rotate", `using pooled exit via=${entry.via} ip=${result.ip} (pool size ${pool.size})`)
                    sendResult(result, entry.via, result.server?.countryCode || "", result.server?.country || "")
                    return
                  } catch (err) {
                    dropAndRecord(err)
                  }
                }
                // 2) Fresh parallel VPN Gate batch; keep other ok exits in the pool.
                log("rotate", `starting fresh exit search (pool size ${pool.size})`)
                const gateResult = await attempt(
                  "VPN Gate",
                  gateAvailable && freshGateTunnel,
                  () =>
                    freshGateTunnel(baselineHostIps, {
                      batches: 6,
                      parallel: "auto",
                      excludeCountries,
                      probe,
                      collectExtras: true
                    }),
                  2,
                )
                if (gateResult) {
                  saveExtras(gateResult, "VPN Gate")
                  sendResult(gateResult, "VPN Gate", gateResult.server?.countryCode, gateResult.server?.country)
                  return
                }
                // 3) Parallel Tor exits (several circuits at the same time), extras pooled.
                const torResult = await attempt(
                  "Tor",
                  torAvailable && freshTorTunnel,
                  () =>
                    freshTorTunnel(baselineHostIps, {
                      probe,
                      parallel: computeTorParallelCount(readHostLoad()),
                      collectExtras: true
                    }),
                  2,
                )
                if (torResult) {
                  saveExtras(torResult, "Tor")
                  sendResult(torResult, "Tor", "", "")
                  return
                }
                const riseupResult = await attempt(
                  "Riseup",
                  riseupAvailable && freshRiseupTunnel,
                  () => freshRiseupTunnel(baselineHostIps, { probe }),
                  2,
                )
                if (riseupResult) {
                  sendResult(riseupResult, "Riseup", riseupResult.server?.countryCode, riseupResult.server?.country)
                  return
                }
                conn.write(
                  JSON.stringify({
                    ok: false,
                    error: tracker.formatFailure(lastError?.message || "no VPN Gate, Tor or Riseup exit available"),
                    exhausted: tracker.exhausted,
                    search: tracker.summary(),
                  }) + "\n",
                )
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
                const ip = await checkTunnel(baselineHostIps, { timeoutMs: 20000 })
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
  try {
    const sockStat = fs.lstatSync(socketPath)
    // Only root may start the guard server; tests can pass the current uid.
    const expectedOwner = c.socketOwnerUid ?? 0
    if (!sockStat.isSocket() || sockStat.uid !== expectedOwner) {
      throw new Error("control socket was tampered with while starting")
    }
    fs.chownSync(socketPath, uid, gid)
    fs.chmodSync(socketPath, 0o600)
  } catch (err) {
    // Never leave the server listening (and the process alive) after a failed start.
    try {
      server.close()
    } catch {
      // nothing
    }
    try {
      fs.rmSync(socketPath, { force: true })
    } catch {
      // nothing
    }
    throw err
  }
  return {
    server,
    childEnv: (egressIp, ips) => makeChildEnv(c, egressIp, ips)
  }
}
