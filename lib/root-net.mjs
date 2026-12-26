// Network operations for the EmberCode root helper: namespace, WARP tunnel,
// VPN Gate fallback tunnel, egress verification and rotation. Runs as root;
// every external command is resolved beforehand and passed in through the
// context.
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { buildWgSetConf, egressLeaks, registerWarp, resolveEndpoint } from "./warp.mjs"
import { VPNGATE_API, createVpnGate, sanitizeOvpnConfig } from "./vpngate.mjs"
import { fetchRiseupMaterial, riseupOvpnConfig } from "./riseup.mjs"
import { createBurnedCache } from "./burned-cache.mjs"
import { verifyWgcfFile } from "./wgcf.mjs"
import { SAFE_PATH, stageVerifiedExecutable } from "./guard-sec.mjs"
import { withTimeout } from "./guard-log.mjs"
import { MAX_TOR_PARALLEL, computeGateBatchSize, computeTestConcurrency, computeTorParallelCount, readHostLoad } from "./load-budget.mjs"

export function createNetOps(ctx) {
  const { sh, BIN, NS, IFACE, UID, GID, NODE_BIN, EGRESS_CHECK, WGCF, WORK_BASE, TMP_BASE, OPENVPN } = ctx
  const { ROOT, USER_HOME, BUN, TOR, NFT, PROBE_SCRIPT, BURNED_FILE } = ctx
  const log = typeof ctx.log === "function" ? ctx.log : () => {}
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const netConnect = (host, port) => net.createConnection({ host, port })
  // OpenVPN / Tor processes of background pool-fill probes. They are tracked
  // here so guard cleanup can kill them even when a pool-fill is still running.
  const isolatedChildren = new Set()
  const asyncGroups = new Set()
  const tempNamespaces = new Set()
  let shuttingDown = false
  async function stopIsolatedProcesses() {
    if (asyncGroups.size > 0 || isolatedChildren.size > 0) {
      log("cleanup", `stopping ${asyncGroups.size} probe process groups and ${isolatedChildren.size} background tunnels`)
    }
    for (const child of asyncGroups) {
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch {
        // group already gone
      }
      try {
        child.kill("SIGKILL")
      } catch {
        // already gone
      }
    }
    asyncGroups.clear()
    const list = [...isolatedChildren]
    isolatedChildren.clear()
    await Promise.all(list.map((child) => stopGateChild(child)))
  }
  function runAsync(cmd, args, { env = {}, timeoutMs = 0, killTree = false } = {}) {
    return new Promise((resolve) => {
      let stdout = ""
      let stderr = ""
      let settled = false
      let timedOut = false
      const child = spawn(cmd, args, {
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
        detached: killTree
      })
      if (killTree) asyncGroups.add(child)
      let timer = null
      const done = () => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        asyncGroups.delete(child)
        resolve({
          status: timedOut ? 124 : (child.exitCode ?? 128),
          stdout,
          stderr: timedOut ? `${stderr} timed out after ${timeoutMs}ms`.trim() : stderr,
          timedOut
        })
      }
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true
          // A probe runs as `ip netns exec ... setpriv ... bun`: killing only
          // `ip` would leave Bun alive inside the namespace. Kill the whole
          // process group when requested.
          if (killTree) {
            try {
              process.kill(-child.pid, "SIGKILL")
            } catch {
              // group already gone
            }
          }
          try {
            child.kill("SIGKILL")
          } catch {
            // already gone
          }
          done()
        }, timeoutMs)
      }
      child.stdout.on("data", (d) => {
        stdout += d
      })
      child.stderr.on("data", (d) => {
        stderr += d
      })
      child.on("error", (err) => {
        stderr += String(err?.message || err)
        done()
      })
      child.on("close", () => done())
    })
  }

  // VPN Gate (OpenVPN) fallback state: running processes, their interfaces and
  // the interface currently carrying the tunnel inside the namespace.
  const gateChildren = new Set()
  const gateDevs = new Set()
  let gateActiveDev = null
  const riseupChildren = new Set()
  const riseupDevs = new Set()
  let riseupActiveDev = null
  let riseupActiveHost = ""
  // Riseup gateways whose exit already answered "limit" in this run: skipped
  // on the next rotation so every switch lands on a fresh address.
  const riseupBurned = new Set()
  // Exit IPs and servers that answered the free limit today (UTC): persisted
  // across runs until the next daily reset so parallel batches never retest
  // the same address twice.
  const burned = createBurnedCache({ file: BURNED_FILE || "" })
  let tor = null
  let torDir = null
  let torNewnymAt = 0
  let torFirst = true

  // A fresh network namespace has `lo` DOWN. Loopback is needed for the local
  // gateway proxy (127.0.0.1) and for anything else that binds localhost.
  function ensureLoopback() {
    sh("ip", ["netns", "exec", NS, "ip", "link", "set", "lo", "up"])
  }

  // Kill every process still running in the namespace (for example the
  // background service started by `embercode pair`) before the namespace is
  // deleted, so nothing stays behind after the guard exits.
  async function killNamespaceProcesses() {
    let pids = []
    try {
      const res = sh("ip", ["netns", "pids", NS], { allowFail: true })
      pids = String(res?.stdout || "")
        .split(/\s+/)
        .map(Number)
        .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid)
    } catch {
      pids = []
    }
    if (pids.length === 0) return
    const alive = (pid) => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGTERM")
      } catch {
        // already gone
      }
    }
    const deadline = Date.now() + 500
    while (Date.now() < deadline && pids.some(alive)) await sleep(50)
    for (const pid of pids) {
      if (!alive(pid)) continue
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // already gone
      }
    }
    await sleep(50)
  }

  async function cleanupNamespace() {
    shuttingDown = true
    log("cleanup", `namespace cleanup start (${tempNamespaces.size} temporary namespaces)`)
    await stopIsolatedProcesses()
    for (const tmpNs of [...tempNamespaces]) {
      try {
        sh("ip", ["netns", "del", tmpNs], { allowFail: true })
      } catch {
        // nothing
      }
    }
    tempNamespaces.clear()
    await removeTorTunnel()
    await removeGateTunnel()
    await removeRiseupTunnel()
    await killNamespaceProcesses()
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
    if (riseupActiveDev) {
      sh("ip", ["netns", "exec", NS, "ip", "link", "del", "dev", riseupActiveDev], { allowFail: true })
      riseupActiveDev = null
    }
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
  function routeReady(dev, ns = NS) {
    const wanted = dev || IFACE
    const link = sh("ip", ["netns", "exec", ns, "ip", "link", "show", "dev", wanted], { allowFail: true })
    if (link.status !== 0 || !/<[^>]*\bUP\b[^>]*>/.test(link.stdout || "")) return false
    const route = sh("ip", ["netns", "exec", ns, "ip", "-4", "route", "get", "1.1.1.1"], { allowFail: true })
    const match = /\bdev\s+(\S+)/.exec(route.stdout || "")
    return route.status === 0 && Boolean(match) && match[1] === wanted
  }

  // Runs the root-owned egress check inside the namespace as the user and
  // compares IPv4 and IPv6 with the real public IPs recorded on the host
  // before the tunnel existed. The probe uses a short timeout so a dead
  // tunnel is detected quickly.
  async function verifyTunnel(baselineHostIps, ns = NS, { egressTimeoutMs = 5000, commandTimeoutMs = 9000 } = {}) {
    const res = await runAsync(BIN.ip, [
      "netns",
      "exec",
      ns,
      BIN.setpriv,
      "--reuid",
      String(UID),
      "--regid",
      String(GID),
      "--init-groups",
      NODE_BIN,
      EGRESS_CHECK
    ], { env: { EMBERCODE_EGRESS_TIMEOUT_MS: String(egressTimeoutMs), PATH: SAFE_PATH, LANG: "C.UTF-8", HOME: USER_HOME || "/tmp" }, timeoutMs: commandTimeoutMs })
    const out = (res.stdout || "").trim()
    let parsed = null
    try {
      parsed = JSON.parse(out)
    } catch {
      // the error is below
    }
    if (res.status !== 0 || !parsed || (!parsed.ipv4 && !parsed.ipv6)) {
      const detail = (res.stderr || res.stdout || "").trim().replace(/\s+/g, " ").slice(0, 400)
      const why = res.timedOut
        ? `timed out after ${commandTimeoutMs}ms (${detail || "no output"})`
        : detail || (res.status !== 0 ? `exit ${res.status}` : "no response")
      throw new Error(`egress check failed inside the namespace: ${why}`)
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
  async function waitForTunnelReady(baselineHostIps, { dev = IFACE, timeoutMs = 15000, probeEveryMs = 700, ns = NS } = {}) {
    const started = Date.now()
    let lastError = new Error("tunnel is not ready yet")
    while (Date.now() - started < timeoutMs) {
      if (!routeReady(dev, ns)) {
        lastError = new Error(`link or IPv4 route is not up inside the namespace (dev ${dev})`)
        await sleep(200)
        continue
      }
      try {
        // Clamp the command timeout to the remaining wait so the loop can
        // really retry inside its deadline instead of overrunning it once.
        const remaining = Math.max(1200, timeoutMs - (Date.now() - started))
        const commandTimeoutMs = Math.min(9000, remaining)
        const egressTimeoutMs = Math.min(5000, Math.max(1000, commandTimeoutMs - 1500))
        return await verifyTunnel(baselineHostIps, ns, { egressTimeoutMs, commandTimeoutMs })
      } catch (err) {
        lastError = err
        await sleep(probeEveryMs)
      }
    }
    throw lastError
  }

  // After a VPN Gate winner is moved into the main namespace, its egress check
  // can time out even though the quota probe just succeeded through the same
  // tunnel. Retry the check a few times; the caller accepts the exit on probe
  // ok when the route is up but the echo service still fails.
  async function confirmMovedGateTunnel(baselineHostIps, dev, { attempts = 3 } = {}) {
    let lastError = null
    let routeOk = false
    for (let attempt = 1; attempt <= attempts; attempt++) {
      routeOk = routeReady(dev, NS)
      if (!routeOk) {
        lastError = new Error(`link or IPv4 route is not up inside the namespace (dev ${dev})`)
      } else {
        try {
          const ip = await verifyTunnel(baselineHostIps, NS, { egressTimeoutMs: 2500, commandTimeoutMs: 5000 })
          return { ok: true, ip, routeOk: true }
        } catch (err) {
          lastError = err
        }
      }
      log(
        "vpn-gate",
        `final egress check after moving ${dev} failed (${attempt}/${attempts}): ${lastError?.message || lastError}`
      )
      if (attempt < attempts) await sleep(800)
    }
    return { ok: false, routeOk, error: lastError || new Error("egress check failed") }
  }

  async function checkTunnel(baselineHostIps, { timeoutMs = 15000 } = {}) {
    const dev = riseupActiveDev || gateActiveDev || (tor?.nsDev && tor.child?.exitCode === null ? tor.nsDev : null) || IFACE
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
        log("warp", `attempt ${attempt}/${attempts}: starting`)
        await removeTorTunnel()
        await removeGateTunnel()
        await removeRiseupTunnel()
        deleteTunnelInNamespace()
        staged = stageVerifiedExecutable(WGCF, { verify: (file) => verifyWgcfFile(file), baseDir: TMP_BASE })
        log("warp", `attempt ${attempt}/${attempts}: registering WARP account with wgcf`)
        const profile = await registerWarp({ wgcfPath: staged.path, workDir })
        log("warp", `attempt ${attempt}/${attempts}: resolving WARP endpoint`)
        const endpoint = await resolveEndpoint()
        log("warp", `attempt ${attempt}/${attempts}: endpoint ${endpoint}, installing tunnel ${IFACE}`)
        installTunnel(profile, endpoint)
        const ip = await waitForTunnelReady(baselineHostIps, { dev: IFACE, timeoutMs: 20000 })
        if (burned.isBurned(ip)) throw new Error(`WARP exit ${ip} already answered the free limit today`)
        log("warp", `attempt ${attempt}/${attempts}: tunnel ready, exit IP ${ip}`)
        return { ip, endpoint, profile }
      } catch (err) {
        lastError = err
        log("warp", `attempt ${attempt}/${attempts}: failed: ${err?.message || err}`)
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

  // Runs the user-side quota probe inside the namespace as the user with Bun.
  // Returns { ok: true } when the exit answers (or when no probe runtime is available).
  async function runProbeInNs(probe, ns = NS) {
    if (!probe || !probe.model) return { ok: true, skipped: true }
    if (!BUN || !PROBE_SCRIPT || !fs.existsSync(PROBE_SCRIPT)) return { ok: true, skipped: true }
    const timeoutMs = Math.max(3000, Math.min(9000, Number(probe.timeoutMs) || 9000))
    const started = Date.now()
    const args = [
      "netns", "exec", ns,
      BIN.setpriv, "--reuid", String(UID), "--regid", String(GID), "--init-groups",
      BUN, PROBE_SCRIPT,
      String(probe.model || "opencode/big-pickle"),
      String(probe.cwd || "/"),
      String(probe.sessionID || ""),
      String(probe.projectID || "")
    ]
    log(
      "probe",
      `start ns=${ns} model=${probe.model} session=${probe.sessionID || ""} project=${probe.projectID || ""} cwd=${probe.cwd || "/"} timeout=${timeoutMs}ms (hard limit ${timeoutMs + 3000}ms)`
    )
    let res
    try {
      res = await withTimeout(
        runAsync(BIN.ip, args, {
          timeoutMs: timeoutMs + 1500,
          killTree: true,
          env: {
            PATH: SAFE_PATH,
            HOME: USER_HOME || "/tmp",
            LANG: "C.UTF-8",
            EMBERCODE_PROBE_TIMEOUT_MS: String(timeoutMs),
            XDG_CACHE_HOME: path.join(USER_HOME || "/tmp", ".cache"),
            XDG_CONFIG_HOME: path.join(USER_HOME || "/tmp", ".config"),
            XDG_DATA_HOME: path.join(USER_HOME || "/tmp", ".local", "share"),
            XDG_STATE_HOME: path.join(USER_HOME || "/tmp", ".local", "state")
          }
        }),
        timeoutMs + 3000,
        `quota probe in ${ns}`,
        log
      )
    } catch (err) {
      const result = { ok: false, kind: "error", error: err?.message || String(err) }
      log("probe", `done ns=${ns} in ${Date.now() - started}ms (overall timeout): ${result.error}`)
      return result
    }
    const lines = String(res.stdout || "").trim().split(/\r?\n/).filter(Boolean)
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(lines[i])
        if (typeof parsed?.ok === "boolean") {
          log("probe", `done ns=${ns} in ${Date.now() - started}ms ok=${parsed.ok} kind=${parsed.kind || ""} error=${String(parsed.error || "").slice(0, 120)}`)
          const trace = parsed.trace
          if (trace && typeof trace === "object") {
            const headersJson = JSON.stringify(trace.headers || {})
            const errorBody = trace.errorBody ? String(trace.errorBody).replace(/\s+/g, " ").slice(0, 220) : ""
            log(
              "probe",
              `trace ns=${ns} model=${trace.model || probe.model} session=${trace.sessionID || ""} project=${trace.projectID || ""} identity=${trace.identity?.nonce || ""}/${trace.identity?.clientLabel || ""} events=${(trace.eventTypes || []).join(",") || "none"} textLen=${trace.textLength || 0} reasoningLen=${trace.reasoningLength || 0} finish=${trace.finishReason || ""} elapsedMs=${trace.elapsedMs || 0}${trace.timedOut ? " timedOut=true" : ""}${trace.retryAfter ? ` retryAfter=${trace.retryAfter}` : ""} headers=${headersJson}${errorBody ? ` body=${errorBody}` : ""}`
            )
          }
          return parsed
        }
      } catch {
        // keep looking
      }
    }
    const err = String(res.stderr || "").trim().slice(0, 200)
    const result = { ok: false, kind: "error", error: err || `probe failed (exit ${res.status}${res.timedOut ? ", timeout" : ""})` }
    log("probe", `done ns=${ns} in ${Date.now() - started}ms: ${result.error}`)
    return result
  }

  // Slow but reliable fallback exit: a public VPN Gate server over OpenVPN.
  // Several servers are tried at the same time (separate tun devices born on
  // the host network, like the WARP interface); every handshake that completes
  // is then checked against the gateway quota probe and the first exit that
  // answers ok is kept. The others are stopped.
  async function fetchVpnGateList() {
    if (typeof ctx.fetchVpnGateList === "function") return ctx.fetchVpnGateList()
    const res = await fetch(VPNGATE_API, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(20000)
    })
    if (!res.ok) throw new Error(`VPN Gate list failed: HTTP ${res.status}`)
    return res.text()
  }
  function makeVpnGate() {
    return createVpnGate({ fetchList: fetchVpnGateList })
  }
  let gate = null
  function vpnGate() {
    if (!gate) gate = makeVpnGate()
    return gate
  }
  // Background pool fill has its own chooser: main rotations reset or consume
  // the main chooser's used list, and sharing it made the fill see every
  // server as already tried ("no VPN Gate server left to try").
  let poolGate = null
  function poolVpnGate() {
    if (!poolGate) poolGate = makeVpnGate()
    return poolGate
  }

  function gateDevName(k) {
    return k === 0 ? IFACE : `${IFACE.slice(0, 9)}g${k}`
  }

  const probeBlocked = new Set()

  async function cleanupProc(p) {
    gateChildren.delete(p.child)
    await stopGateChild(p.child)
    for (const ns of [p.tmpNs, NS]) {
      if (!ns) continue
      try {
        sh("ip", ["netns", "exec", ns, "ip", "link", "del", "dev", p.dev], { allowFail: true })
      } catch {
        // nothing
      }
    }
    try {
      sh("ip", ["link", "del", "dev", p.dev], { allowFail: true })
    } catch {
      // nothing
    }
    if (p.tmpNs) {
      try {
        sh("ip", ["netns", "del", p.tmpNs], { allowFail: true })
      } catch {
        // nothing
      }
      tempNamespaces.delete(p.tmpNs)
      p.tmpNs = null
    }
    gateDevs.delete(p.dev)
  }

  async function freshGateTunnel(baselineHostIps, { batches = 3, parallel = 20, excludeCountries = [], probe = null, preferredServerIps = [], onlyPreferred = false, collectExtras = false, maxExtras = 8 } = {}) {
    if (!OPENVPN) {
      const err = new Error("VPN Gate needs openvpn, which is not installed")
      err.search = { limited: 0, transient: 0, region: 0, unavailable: 1 }
      err.outcome = "unavailable"
      throw err
    }
    let lastError = null
    const search = { limited: 0, transient: 0, region: 0, unavailable: 0 }
    const recordCandidate = (p, outcome) => {
      if (p.outcomeCounted) return
      p.outcomeCounted = true
      if (outcome === "limit") search.limited++
      else if (outcome === "region") search.region++
      else search.transient++
    }
    const maxBatches = Math.max(1, Number(batches) || 3)
    log("vpn-gate", `start batches=${maxBatches} parallel=${parallel} preferred=${(preferredServerIps || []).join(",") || "none"} probe=${Boolean(probe && probe.model)}`)
    for (let batch = 1; batch <= maxBatches; batch++) {
      // Auto scaling: 20, then 50, then 200 tunnels in parallel, but only
      // while the host load shows that the machine is not lagging.
      const size =
        parallel === "auto" || parallel === undefined
          ? computeGateBatchSize({ batch, ...readHostLoad() })
          : Math.max(1, Number(parallel) || 20)
      log("vpn-gate", `batch ${batch}/${maxBatches}: requesting ${size} servers from the VPN Gate list`)
      const exclude = [
        ...new Set(
          [...(excludeCountries || []), ...probeBlocked]
            .map((c) => String(c || "").trim().toUpperCase())
            .filter(Boolean),
        ),
      ]
      let servers = null
      try {
        const chooser = vpnGate()
        // A new rotation gets every server in the list again. Burned addresses
        // (real limit answers) are still skipped by the burned cache.
        if (batch === 1) chooser.resetUsed()
        servers = await chooser.nextBatch(size, exclude, preferredServerIps, onlyPreferred)
      } catch (err) {
        const message = err?.message || String(err)
        if (/no VPN Gate server left/i.test(message)) {
          if (batch === 1) {
            // Nothing tried yet from the cached list: reload the list once, it
            // may contain new servers.
            vpnGate().reload()
            try {
              servers = await vpnGate().nextBatch(size, exclude, preferredServerIps, onlyPreferred)
            } catch (err2) {
              lastError = err2
              search.transient++
              break
            }
          } else {
            // Keep the outcomes and the last error of the servers already tried.
            break
          }
        } else {
          // List loading or another transient failure: back off and retry.
          lastError = err
          search.transient++
          if (batch < maxBatches) {
            await sleep(Math.min(3000, 500 * batch))
            continue
          }
          break
        }
      }
      if (!servers) continue
      const selected = servers
      servers = selected.filter((server) => !burned.isBurned(server.ip))
      log("vpn-gate", `batch ${batch}/${maxBatches}: ${selected.length} servers selected, ${servers.length} not burned today`)
      if (servers.length === 0) {
        // Every selected server already answered the free limit today.
        search.limited += selected.length
        lastError = new Error("every VPN Gate server tried already answered the free limit today")
        continue
      }
      const outcomesBefore = search.limited + search.transient + search.region
      const transientBefore = search.transient
      // Switching away from Tor: remove its rules/process before VPN Gate.
      await removeTorTunnel()
      await removeGateTunnel()
      await removeRiseupTunnel()
      deleteTunnelInNamespace()
      const stamp = `${process.pid}-${Date.now()}`
      const procs = []
      let accepted = null
      let claimed = false
      let acceptedIp = null
      let acceptedProbe = { ok: true }
      const testCandidate = async (p) => {
        if (accepted || claimed) return
        const addr = [...p.log.matchAll(/ifconfig\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+)/g)].pop()
        if (!addr) throw new Error("openvpn did not report the tunnel addresses")
        p.tmpNs = `tc${process.pid % 10000}k${p.idx}`.slice(0, 15)
        try {
          sh("ip", ["netns", "add", p.tmpNs])
          tempNamespaces.add(p.tmpNs)
                      sh("ip", ["netns", "exec", p.tmpNs, "ip", "link", "set", "lo", "up"], { allowFail: true })
          if (accepted || claimed) return
          sh("ip", ["link", "set", "dev", p.dev, "netns", p.tmpNs])
          sh("ip", ["netns", "exec", p.tmpNs, "ip", "addr", "add", addr[1], "peer", addr[2], "dev", p.dev])
          sh("ip", ["netns", "exec", p.tmpNs, "ip", "link", "set", "dev", p.dev, "mtu", "1500", "up"])
          sh("ip", ["netns", "exec", p.tmpNs, "ip", "-4", "route", "replace", "default", "dev", p.dev])
          const ip = await waitForTunnelReady(baselineHostIps, { dev: p.dev, timeoutMs: 12000, probeEveryMs: 500, ns: p.tmpNs })
          if (accepted || claimed) return
          let probeResult = { ok: true, skipped: true }
          if (burned.isBurned(ip)) probeResult = { ok: false, kind: "limit", error: "already answered the free limit today" }
          else if (probe && probe.model) probeResult = await runProbeInNs(probe, p.tmpNs)
          if (probeResult.ok) {
            if (accepted || claimed) return
            // Claim the winner before touching the shared main namespace: only
            // this worker may move its dev and replace the default route.
            claimed = true
            try {
              // Move the winning tunnel back into the main guard namespace.
              sh("ip", ["netns", "exec", p.tmpNs, "ip", "link", "set", "dev", p.dev, "netns", NS])
              sh("ip", ["netns", "exec", NS, "ip", "link", "set", "dev", p.dev, "mtu", "1500", "up"])
              sh("ip", ["netns", "exec", NS, "ip", "-4", "route", "replace", "default", "dev", p.dev])
              const finalCheck = await confirmMovedGateTunnel(baselineHostIps, p.dev)
              if (accepted) return
              if (!finalCheck.ok) {
                const reason = finalCheck.error?.message || String(finalCheck.error || "egress check failed")
                // Route missing or a reported leak is a real failure: reject it.
                if (!finalCheck.routeOk) throw new Error(`route not ready after moving tunnel: ${reason}`)
                if (/matches the home IP|home IP/i.test(reason)) throw new Error(`final egress check reports a leak: ${reason}`)
                // The quota probe just opened a real TLS stream through this
                // tunnel, so the exit works. Keep it and log the failed check.
                log(
                  "vpn-gate",
                  `accepted ${p.server.countryCode || "exit"} ${ip} (${p.dev}) with quota probe ok although the final egress check failed: ${reason}; exit IP is the one verified before the probe`
                )
              }
              accepted = p
              acceptedIp = finalCheck.ok ? finalCheck.ip : ip || p.server?.ip || ""
              acceptedProbe = probeResult
              gateActiveDev = p.dev
              return
            } catch (err) {
              claimed = false
              throw err
            }
          }
          if (probeResult.kind === "limit") burned.markBurned(p.server.ip, ip)
          recordCandidate(p, probeResult.kind === "limit" ? "limit" : probeResult.kind === "region" ? "region" : "transient")
          lastError = new Error(`${p.server.countryCode || "exit"} ${ip}: ${probeResult.kind || "probe"} ${probeResult.error || ""}`.trim())
          if (probeResult.kind === "region" && p.server.countryCode) probeBlocked.add(String(p.server.countryCode).toUpperCase())
        } catch (err) {
          if (claimed && accepted !== p) claimed = false
          recordCandidate(p, "transient")
          lastError = err
        } finally {
          if (accepted !== p) {
            await cleanupProc(p)
          } else if (p.tmpNs) {
            try {
              sh("ip", ["netns", "del", p.tmpNs], { allowFail: true })
            } catch {
              // nothing
            }
            tempNamespaces.delete(p.tmpNs)
            p.tmpNs = null
          }
        }
      }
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
          const proc = { idx: k, server, dev, confPath, logPath, child, log: "", failed: false }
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
        const completed = new Set()
        const ready = []
        const deadline = Date.now() + 12000
        while (Date.now() < deadline) {
          await sleep(150)
          for (const p of procs) {
            if (p.failed) continue
            try {
              p.log = fs.readFileSync(p.logPath, "utf8")
            } catch {
              // log not written yet
            }
            if (!completed.has(p) && p.log.includes("Initialization Sequence Completed")) {
              completed.add(p)
              ready.push(p)
            }
            if (/AUTH_FAILED|process exiting|Exiting due to/i.test(p.log) || p.child.exitCode !== null) {
              p.failed = true
            }
          }
          if (procs.every((p) => p.failed || completed.has(p))) break
        }
        let cursor = 0
        const concurrency = computeTestConcurrency({ ...readHostLoad(), ready: ready.length })
        log("vpn-gate", `batch ${batch}/${maxBatches}: ${ready.length}/${procs.length} tunnels open, probing with ${concurrency} workers`)
        const worker = async () => {
          while (!accepted && !claimed && cursor < ready.length) {
            const p = ready[cursor++]
            if (p.failed) continue
            await testCandidate(p)
          }
        }
        await Promise.all(Array.from({ length: concurrency }, () => worker()))
        if (!accepted) {
          log("vpn-gate", `batch ${batch}/${maxBatches}: no working exit (${search.limited} limit, ${search.transient} transient, ${search.region} region): ${lastError?.message || "unknown"}`)
          const refused = procs.filter((p) => p.failed).length
          const after = search.limited + search.transient + search.region
          if (after === outcomesBefore) search.transient++
          throw lastError instanceof Error && /probe|quota|limit|country|unavailable|exit/i.test(lastError.message)
            ? lastError
            : new Error(`no VPN Gate server opened a tunnel in time (${refused}/${procs.length} refused)`)
        }
        // Extra exits: keep probing the remaining ready candidates (bounded)
        // so the other ok addresses can be saved in the reserve pool. They are
        // probed in their own temporary namespaces and never touch the winner.
        const extras = []
        if (collectExtras) {
          const remaining = ready.filter((p) => p !== accepted && !p.failed && !p.outcomeCounted && !p.tmpNs)
          let extraCursor = 0
          const testExtra = async (p) => {
            if (extras.length >= maxExtras) return null
            const addr = [...p.log.matchAll(/ifconfig\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+)/g)].pop()
            if (!addr) return null
            p.tmpNs = `xe${process.pid % 10000}k${p.idx}`.slice(0, 15)
            try {
              sh("ip", ["netns", "add", p.tmpNs], { allowFail: true })
              tempNamespaces.add(p.tmpNs)
              sh("ip", ["netns", "exec", p.tmpNs, "ip", "link", "set", "lo", "up"], { allowFail: true })
              sh("ip", ["link", "set", "dev", p.dev, "netns", p.tmpNs], { allowFail: true })
              sh("ip", ["netns", "exec", p.tmpNs, "ip", "addr", "add", addr[1], "peer", addr[2], "dev", p.dev], { allowFail: true })
              sh("ip", ["netns", "exec", p.tmpNs, "ip", "link", "set", "dev", p.dev, "mtu", "1500", "up"], { allowFail: true })
              sh("ip", ["netns", "exec", p.tmpNs, "ip", "-4", "route", "replace", "default", "dev", p.dev], { allowFail: true })
              const ip = await waitForTunnelReady(baselineHostIps, { dev: p.dev, timeoutMs: 12000, probeEveryMs: 500, ns: p.tmpNs })
              let probeResult = { ok: true, skipped: true }
              if (burned.isBurned(ip)) probeResult = { ok: false, kind: "limit", error: "already answered the free limit today" }
              else if (probe && probe.model) probeResult = await runProbeInNs(probe, p.tmpNs)
              if (probeResult.ok) {
                return { ip, via: "VPN Gate", server: p.server }
              }
              if (probeResult.kind === "limit") burned.markBurned(p.server.ip, ip)
              return null
            } catch {
              return null
            } finally {
              await cleanupProc(p)
            }
          }
          const extraConcurrency = Math.min(4, Math.max(1, remaining.length))
          const extraWorker = async () => {
            while (extraCursor < remaining.length && extras.length < maxExtras) {
              const p = remaining[extraCursor++]
              const entry = await testExtra(p)
              if (entry) extras.push(entry)
            }
          }
          await Promise.all(Array.from({ length: extraConcurrency }, () => extraWorker()))
        }
        // Keep only the accepted tunnel.
        for (const p of procs) {
          if (p === accepted) continue
          await cleanupProc(p)
        }
        gateChildren.add(accepted.child)
        gateDevs.clear()
        gateDevs.add(accepted.dev)
        log("vpn-gate", `batch ${batch}/${maxBatches}: accepted ${accepted.server.countryCode || "exit"} ${acceptedIp} (${accepted.dev}), ${extras.length} extra ok exits`)
        return { ip: acceptedIp, server: accepted.server, probe: acceptedProbe, extras }
      } catch (err) {
        lastError = err
        await removeGateTunnel()
        if (batch < maxBatches && search.transient > transientBefore) {
          await sleep(Math.min(3000, 700 * batch))
        }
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
    const err = lastError instanceof Error ? lastError : new Error("VPN Gate tunnel failed")
    err.search = { ...search }
    err.outcome =
      search.transient > 0 ? "transient" : search.region > 0 ? "region" : search.limited > 0 ? "limit" : "transient"
    throw err
  }

  // ---- Tor exit ---------------------------------------------------------
  // Tor runs on the host network and exposes a transparent port to a private
  // veth pair that only exists between the host and our namespace. Inside the
  // namespace nftables redirects all TCP and DNS to Tor and drops everything
  // else, so nothing can leak outside Tor.
  const TOR_HOST_IP = "10.213.77.1"
  const TOR_NS_IP = "10.213.77.2"
  const TOR_TRANS_PORT = 9040
  const TOR_DNS_PORT = 5353
  const TOR_CTL_PORT = 9051

  async function removeTorTunnel() {
    if (!tor && !torDir) return
    try {
      sh("ip", ["netns", "exec", NS, NFT || "nft", "flush", "ruleset"], { allowFail: true })
    } catch {
      // nothing
    }
    if (tor?.natName && NFT) {
      try { sh("nft", ["delete", "table", "ip", tor.natName], { allowFail: true }) } catch {}
      try { sh("nft", ["delete", "table", "ip", tor.filtName], { allowFail: true }) } catch {}
      try { sh("nft", ["delete", "table", "ip6", tor.filt6Name], { allowFail: true }) } catch {}
    }
    try {
      if (tor?.child) {
        tor.child.kill("SIGTERM")
        await Promise.race([
          new Promise((resolve) => tor.child.once("exit", resolve)),
          sleep(1500)
        ])
        if (tor.child.exitCode === null) {
          try {
            tor.child.kill("SIGKILL")
          } catch {
            // gone
          }
        }
      }
    } catch {
      // nothing
    }
    try {
      sh("ip", ["link", "del", "dev", tor?.hostDev || `${IFACE.slice(0, 7)}t`], { allowFail: true })
    } catch {
      // nothing
    }
    try {
      sh("ip", ["netns", "exec", NS, "ip", "link", "del", "dev", tor?.nsDev || `${IFACE.slice(0, 7)}p`], { allowFail: true })
    } catch {
      // nothing
    }
    if (torDir) {
      try {
        fs.rmSync(torDir, { recursive: true, force: true })
      } catch {
        // nothing
      }
    }
    tor = null
    torDir = null
    torNewnymAt = 0
    torFirst = true
  }

  async function torControl(cmd) {
    const cookie = fs.readFileSync(tor.cookiePath).toString("hex")
    return await new Promise((resolve, reject) => {
      const sock = netConnect(tor.hostIp || TOR_HOST_IP, tor.ctlPort || TOR_CTL_PORT)
      let data = ""
      let sent = false
      let sentSignal = false
      const timer = setTimeout(() => {
        try { sock.destroy() } catch {}
        reject(new Error("Tor control timeout"))
      }, 5000)
      const done = (err) => {
        clearTimeout(timer)
        try { sock.destroy() } catch {}
        if (err) reject(err)
        else resolve()
      }
      sock.on("connect", () => {
        sock.write(`AUTHENTICATE ${cookie}\r\n`)
      })
      sock.on("data", (chunk) => {
        data += chunk.toString()
        if (!sent && data.includes("250 OK")) {
          sent = true
          sock.write(`${cmd}\r\nQUIT\r\n`)
        } else if (sent && !sentSignal && data.includes("250 OK")) {
          sentSignal = true
          done()
        }
      })
      sock.on("error", (err) => done(err))
      sock.on("close", () => {
        if (sent) done()
        else done(new Error("Tor control closed early"))
      })
    })
  }

  async function torEgress(baselineHostIps) {
    return verifyTunnel(baselineHostIps)
  }

  async function ensureTorStarted(baselineHostIps, { preferredIp = "" } = {}) {
    if (!TOR || !NFT) throw new Error("Tor needs tor and nft, which are not installed")
    if (tor?.child && tor.child.exitCode === null) {
      // A pooled Tor exit pins the relay: restart Tor when the active process
      // was started without that pin or with another pinned relay.
      if (!preferredIp || (tor.preferredIp || "") === preferredIp) return tor
      await removeTorTunnel()
    } else {
      await removeTorTunnel()
    }
    await removeGateTunnel()
    await removeRiseupTunnel()
    deleteTunnelInNamespace()
    try { sh("ip", ["link", "del", "dev", IFACE], { allowFail: true }) } catch {}
    try {
    // Tor drops privileges to a system user, so its folder must not live under
    // the root-only WORK_BASE (0700): it gets its own 0700 folder in /tmp.
    torDir = fs.mkdtempSync(path.join(TMP_BASE, "embercode-tor-"))
    fs.chmodSync(torDir, 0o700)
    const hostDev = `${IFACE.slice(0, 7)}t`
    const nsDev = `${IFACE.slice(0, 7)}p`
    const cookiePath = path.join(torDir, "control-cookie")
    const logPath = path.join(torDir, "tor.log")
    const dataDir = path.join(torDir, "data")
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    const torrcMenu = path.join(torDir, "torrc")
    const torrc = [
      `DataDirectory ${dataDir}`,
      "SocksPort 0",
      `TransPort ${TOR_HOST_IP}:${TOR_TRANS_PORT}`,
      `DNSPort ${TOR_HOST_IP}:${TOR_DNS_PORT}`,
      `ControlPort ${TOR_HOST_IP}:${TOR_CTL_PORT}`,
      "CookieAuthentication 1",
      `CookieAuthFile ${cookiePath}`,
      `Log notice file ${logPath}`,
      ...(preferredIp ? [`ExitNodes ${preferredIp}/32`, "StrictNodes 1"] : []),
      "ClientOnly 1"
    ].join("\n") + "\n"
    fs.writeFileSync(torrcMenu, torrc, { mode: 0o600 })
    const tag = `${process.pid}${IFACE}`
    const natName = `em_tor_nat_${tag}`.slice(0, 60)
    const filtName = `em_tor_filt_${tag}`.slice(0, 60)
    const filt6Name = `em_tor_filt6_${tag}`.slice(0, 60)
    const nsFilter = [
      "table ip emfilter {",
      "  chain out {",
      "    type filter hook output priority 0; policy drop;",
      "    oifname \"lo\" accept;",
      `    ip daddr ${TOR_HOST_IP} accept;`,
      `    oifname \"${nsDev}\" accept;`,
      "    ct state established,related accept;",
      "  }",
      "}",
      "table ip6 emfilter6 {",
      "  chain out {",
      "    type filter hook output priority 0; policy drop;",
      "    oifname \"lo\" accept;",
      "  }",
      "}",
    ].join("\n") + "\n"
    const hostNat = [
      `table ip ${natName} {`,
      "  chain prerouting {",
      "    type nat hook prerouting priority -100; policy accept;",
      `    iifname \"${hostDev}\" meta l4proto tcp dnat to ${TOR_HOST_IP}:${TOR_TRANS_PORT};`,
      `    iifname \"${hostDev}\" udp dport 53 dnat to ${TOR_HOST_IP}:${TOR_DNS_PORT};`,
      "  }",
      "}",
      `table ip ${filtName} {`,
      "  chain forward {",
      "    type filter hook forward priority 0; policy accept;",
      `    iifname \"${hostDev}\" drop;`,
      "  }",
      "  chain input {",
      "    type filter hook input priority 0; policy accept;",
      `    iifname \"${hostDev}\" ip daddr ${TOR_HOST_IP} tcp dport ${TOR_TRANS_PORT} accept;`,
      `    iifname \"${hostDev}\" ip daddr ${TOR_HOST_IP} udp dport ${TOR_DNS_PORT} accept;`,
      `    iifname \"${hostDev}\" drop;`,
      "  }",
      "}",
      `table ip6 ${filt6Name} {`,
      "  chain forward {",
      "    type filter hook forward priority 0; policy accept;",
      `    iifname \"${hostDev}\" drop;`,
      "  }",
      "  chain input {",
      "    type filter hook input priority 0; policy accept;",
      `    iifname \"${hostDev}\" drop;`,
      "  }",
      "}",
    ].join("\n") + "\n"
    const nftFile = path.join(torDir, "nft.rules")
    const hostNftFile = path.join(torDir, "host-nft.rules")
    fs.writeFileSync(nftFile, nsFilter, { mode: 0o600 })
    fs.writeFileSync(hostNftFile, hostNat, { mode: 0o600 })
    tor = { child: null, hostDev, nsDev, cookiePath, logPath, torDir, natName, filtName, filt6Name, hostIp: TOR_HOST_IP, transPort: TOR_TRANS_PORT, ctlPort: TOR_CTL_PORT, preferredIp: preferredIp || "" }
    sh("ip", ["link", "add", hostDev, "type", "veth", "peer", "name", nsDev])
    sh("ip", ["addr", "add", `${TOR_HOST_IP}/30`, "dev", hostDev])
    sh("ip", ["link", "set", hostDev, "up"])
    sh("ip", ["link", "set", nsDev, "netns", NS])
    sh("ip", ["netns", "exec", NS, "ip", "addr", "add", `${TOR_NS_IP}/30`, "dev", nsDev])
    sh("ip", ["netns", "exec", NS, "ip", "link", "set", nsDev, "up"])
    // Install the namespace filter before the default route exists and before
    // Tor starts, so traffic can never leave the namespace unfiltered.
    try {
      sh("ip", ["netns", "exec", NS, NFT, "-f", nftFile])
    } catch (err) {
      throw new Error(`cannot set Tor transparent rules: ${err?.message || err}`)
    }
    try {
      // The NAT happens on the host side (same conntrack as Tor), so Tor can
      // recover the original destination; the host forward/input chains drop
      // anything from the namespace that is not the Tor transparent port.
      sh("nft", ["-f", hostNftFile])
    } catch (err) {
      throw new Error(`cannot set host Tor redirect rules: ${err?.message || err}`)
    }
    sh("ip", ["netns", "exec", NS, "ip", "route", "replace", "default", "via", TOR_HOST_IP, "dev", nsDev])
    // Tor refuses to run as root unless it can drop privileges itself, so run
    // it as its own system user when present (falling back to nobody/daemon).
    let torUid = 0
    let torGid = 0
    let torUser = "root"
    try {
      const passwd = fs.readFileSync("/etc/passwd", "utf8").split("\n")
      for (const name of ["tor", "nobody", "daemon"]) {
        const row = passwd.find((line) => line.split(":")[0] === name)
        if (!row) continue
        const cols = row.split(":")
        if (Number(cols[2]) > 0) {
          torUid = Number(cols[2])
          torGid = Number(cols[3])
          torUser = name
          break
        }
      }
    } catch {
      // keep root
    }
    if (torUid > 0) {
      try {
        const walk = (dir) => {
          fs.chownSync(dir, torUid, torGid)
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, ent.name)
            if (ent.isDirectory()) walk(full)
            else fs.chownSync(full, torUid, torGid)
          }
        }
        walk(torDir)
      } catch {
        // best effort
      }
    }
    const torEnv = { PATH: SAFE_PATH, HOME: torUid > 0 ? "/tmp" : "/root", LANG: "C.UTF-8" }
    const child = torUid > 0
      ? spawn(
          BIN.setpriv,
          ["--reuid", String(torUid), "--regid", String(torGid), "--init-groups", TOR, "-f", torrcMenu],
          { stdio: ["ignore", "ignore", "pipe"], env: torEnv }
        )
      : spawn(TOR, ["-f", torrcMenu], { stdio: ["ignore", "ignore", "pipe"], env: torEnv })
    let torStderr = ""
    child.stderr?.on("data", (chunk) => {
      if (torStderr.length < 2000) torStderr += chunk.toString()
    })
    child.on("error", () => {})
    tor.child = child
    const bootstrapDeadline = Date.now() + 90000
    let bootstrapped = false
    while (Date.now() < bootstrapDeadline) {
      if (child.exitCode !== null) {
        let detail = ""
        try { detail = fs.readFileSync(logPath, "utf8").trim().split("\n").slice(-2).join(" ") } catch {}
        if (!detail) detail = torStderr.trim().split("\n").slice(-3).join(" ")
        throw new Error(`tor exited during startup (code ${child.exitCode}; ${(torStderr || detail || "no output").replace(/\s+/g, " ").slice(0, 300)})`)
      }
      try {
        if (fs.readFileSync(logPath, "utf8").includes("Bootstrapped 100%")) {
          bootstrapped = true
          break
        }
      } catch {
        // log not ready
      }
      await sleep(300)
    }
    if (!bootstrapped) throw new Error("Tor did not finish bootstrapping in time")
    // Wait for a first egress through Tor. A preferred exit gets a shorter
    // window so a dead relay cannot hold startup forever.
    const deadline = Date.now() + (preferredIp ? 30000 : 90000)
    let ip = null
    let lastEgressErr = ""
    while (Date.now() < deadline) {
      try {
        ip = await torEgress(baselineHostIps)
        if (ip) break
      } catch (err) {
        lastEgressErr = err?.message || String(err)
      }
      await sleep(1200)
    }
    if (!ip) {
      let torTail = ""
      try { torTail = fs.readFileSync(logPath, "utf8").trim().split("\n").slice(-3).join(" | ") } catch {}
      throw new Error(`Tor gave no egress IP (${lastEgressErr.slice(0, 200)}; ${torTail.slice(0, 250)})`)
    }
    tor.currentIp = ip
    tor.lastNewnym = Date.now()
    torNewnymAt = Date.now()
    torFirst = true
    return tor
    } catch (err) {
      await removeTorTunnel()
      throw err
    }
  }

  // RiseupVPN: free anonymous OpenVPN gateways, each with its own public exit
  // address. Switching gateway gives a fresh OpenCode free quota in seconds.
  let riseupTrialSeq = 0
  function riseupDevName(k) {
    // Temporary trial name that cannot collide with the previously active tunnel.
    const seq = (riseupTrialSeq++ % 1000).toString(36)
    return `${IFACE.slice(0, 7)}x${seq}${k % 10}`.slice(0, 15)
  }

  async function stopRiseupTunnel() {
    const list = [...riseupChildren]
    riseupChildren.clear()
    await Promise.all(list.map((child) => stopGateChild(child)))
  }

  async function removeRiseupTunnel() {
    await stopRiseupTunnel()
    for (const dev of riseupDevs) {
      sh("ip", ["link", "del", "dev", dev], { allowFail: true })
      sh("ip", ["netns", "exec", NS, "ip", "link", "del", "dev", dev], { allowFail: true })
    }
    riseupDevs.clear()
    riseupActiveDev = null
    riseupActiveHost = ""
  }

  async function freshRiseupTunnel(baselineHostIps, { probe = null, preferHost = "", onlyPreferred = false } = {}) {
    const search = { limited: 0, transient: 0, region: 0, unavailable: 0 }
    const failWith = (base, message) => {
      const err = base instanceof Error ? base : new Error(message || "no Riseup gateway answered ok")
      err.search = { ...search }
      err.outcome =
        search.transient > 0 ? "transient" : search.region > 0 ? "region" : search.limited > 0 ? "limit" : "transient"
      return err
    }
    if (!OPENVPN) {
      search.unavailable = 1
      throw failWith(null, "Riseup needs openvpn, which is not installed")
    }
    let material
    try {
      material = await fetchRiseupMaterial()
    } catch (err) {
      search.transient = 1
      throw failWith(null, `Riseup gateway list failed: ${err?.message || err}`)
    }
    const excludedByLimit = material.gateways.filter((gw) => riseupBurned.has(gw.host) || burned.isBurned(gw.host, gw.ip)).length
    const excludedCurrent = material.gateways.filter(
      (gw) => !riseupBurned.has(gw.host) && !burned.isBurned(gw.host, gw.ip) && gw.host === riseupActiveHost
    ).length
    let candidates = material.gateways.filter(
      (gw) => !riseupBurned.has(gw.host) && !burned.isBurned(gw.host, gw.ip) && gw.host !== riseupActiveHost
    )
    const wantedHost = typeof preferHost === "string" ? preferHost.trim().toLowerCase() : ""
    if (wantedHost) {
      const match = candidates.find((gw) => String(gw.host || "").toLowerCase() === wantedHost)
      candidates = onlyPreferred ? (match ? [match] : []) : match ? [match, ...candidates.filter((gw) => gw !== match)] : candidates
    }
    if (candidates.length === 0) {
      if (excludedByLimit > 0 && excludedCurrent === 0) {
        search.limited = excludedByLimit
        throw failWith(null, "every Riseup gateway already answered the free limit")
      }
      if (excludedByLimit > 0 && excludedCurrent > 0) {
        // The only gateway left is the active one: it is not proven exhausted.
        search.limited = excludedByLimit
        search.transient = 1
        throw failWith(null, "every other Riseup gateway already answered the free limit; the current gateway is still active")
      }
      search.transient = 1
      throw failWith(null, "no Riseup gateway available to try")
    }
    const workDir = path.join(WORK_BASE, `riseup-${Date.now()}`)
    fs.mkdirSync(workDir, { recursive: true, mode: 0o700 })
    const caPath = path.join(workDir, "ca.crt")
    const certPath = path.join(workDir, "cert.pem")
    fs.writeFileSync(caPath, material.ca, { mode: 0o600 })
    fs.writeFileSync(certPath, material.cert, { mode: 0o600 })
    // Keep the previous tunnel intact until a new gateway passes the probe.
    const oldDefaultDev =
      riseupActiveDev ||
      gateActiveDev ||
      (tor?.nsDev && tor.child?.exitCode === null ? tor.nsDev : null) ||
      IFACE
    await removeTorTunnel()
    await removeGateTunnel()
    let lastError = null
    const tryOne = async (gw, k, attempt) => {
      const dev = riseupDevName(k)
      const confPath = path.join(workDir, `riseup-${k}-${attempt}.conf`)
      const logPath = path.join(workDir, `riseup-${k}-${attempt}.log`)
      let child = null
      try {
        fs.writeFileSync(confPath, riseupOvpnConfig(gw, { caPath, certPath }), { mode: 0o600 })
        child = spawn(
          OPENVPN,
          ["--config", confPath, "--dev", dev, "--dev-type", "tun", "--route-nopull", "--cd", workDir, "--log", logPath, "--auth-nocache"],
          { stdio: "ignore", env: { PATH: SAFE_PATH, HOME: "/root", LANG: "C.UTF-8" } }
        )
        child.on("error", () => {})
        let log = ""
        let addr = null
        const deadline = Date.now() + 12000
        while (Date.now() < deadline) {
          await sleep(150)
          try {
            log = fs.readFileSync(logPath, "utf8")
          } catch {
            // log not written yet
          }
          const match = log.match(/net_addr_v4_add:\s+(\d+\.\d+\.\d+\.\d+\/\d+)\s+dev\s+\S+/)
          if (match && log.includes("Initialization Sequence Completed")) {
            addr = match[1]
            break
          }
          if (/AUTH_FAILED|process exiting|Exiting due to|Cannot ioctl|fatal/i.test(log) || child.exitCode !== null) break
        }
        if (!addr) throw new Error(`Riseup ${gw.location || gw.host}: tunnel did not come up`)
        // Move the tun device (born on the host network, like WARP) into the
        // guard namespace and make it the default route there.
        sh("ip", ["link", "set", "dev", dev, "netns", NS])
        sh("ip", ["netns", "exec", NS, "ip", "addr", "add", addr, "dev", dev])
        sh("ip", ["netns", "exec", NS, "ip", "link", "set", "dev", dev, "mtu", "1500", "up"])
        sh("ip", ["netns", "exec", NS, "ip", "-4", "route", "replace", "default", "dev", dev])
        const ip = await waitForTunnelReady(baselineHostIps, { dev, timeoutMs: 12000, probeEveryMs: 500 })
        let probeResult = { ok: true, skipped: true }
        if (burned.isBurned(ip)) probeResult = { ok: false, kind: "limit", error: "already answered the free limit today" }
        else if (probe && probe.model) probeResult = await runProbeInNs(probe)
        if (!probeResult.ok) {
          const outcome = probeResult.kind === "limit" ? "limit" : probeResult.kind === "region" ? "region" : "transient"
          if (outcome === "limit") {
            burned.markBurned(gw.host, gw.ip, ip)
            riseupBurned.add(gw.host)
          }
          const err = new Error(
            `Riseup ${gw.location || gw.host} ${ip}: ${probeResult.kind || "probe"} ${probeResult.error || ""}`.trim()
          )
          err.outcome = outcome
          err.probe = probeResult
          throw err
        }
        // The new gateway works: now retire the previous Riseup tunnel.
        const oldChildren = [...riseupChildren]
        riseupChildren.clear()
        await Promise.all(oldChildren.map((oldChild) => stopGateChild(oldChild)))
        for (const oldDev of riseupDevs) {
          if (oldDev === dev) continue
          sh("ip", ["netns", "exec", NS, "ip", "link", "del", "dev", oldDev], { allowFail: true })
          sh("ip", ["link", "del", "dev", oldDev], { allowFail: true })
        }
        riseupActiveDev = dev
        riseupActiveHost = gw.host
        riseupChildren.clear()
        riseupChildren.add(child)
        riseupDevs.clear()
        riseupDevs.add(dev)
        return {
          ip,
          server: { country: gw.location, countryCode: "", host: gw.host },
          via: "Riseup",
          probe: probeResult
        }
      } catch (err) {
        if (child) await stopGateChild(child)
        try {
          sh("ip", ["netns", "exec", NS, "ip", "link", "del", "dev", dev], { allowFail: true })
        } catch {
          // nothing
        }
        try {
          sh("ip", ["link", "del", "dev", dev], { allowFail: true })
        } catch {
          // nothing
        }
        if (oldDefaultDev && oldDefaultDev !== dev) {
          sh("ip", ["netns", "exec", NS, "ip", "-4", "route", "replace", "default", "dev", oldDefaultDev], { allowFail: true })
        }
        throw err
      }
    }
    try {
      for (let k = 0; k < candidates.length; k++) {
        const gw = candidates[k]
        const maxAttempts = 2
        let doneGateway = false
        for (let attempt = 1; attempt <= maxAttempts && !doneGateway; attempt++) {
          try {
            return await tryOne(gw, k, attempt)
          } catch (err) {
            lastError = err
            const outcome = err?.outcome || null
            if (outcome === "limit") {
              search.limited++
              doneGateway = true
            } else if (outcome === "region") {
              search.region++
              doneGateway = true
            } else if (attempt < maxAttempts) {
              // Transient error (timeout, tunnel or probe): retry with backoff.
              await sleep(700 * attempt)
            } else {
              search.transient++
              doneGateway = true
            }
          }
        }
      }
    } finally {
      try {
        fs.rmSync(workDir, { recursive: true, force: true })
      } catch {
        // nothing
      }
    }
    throw failWith(lastError)
  }

  let isolatedSeq = 0
  function isolatedTag() {
    const seq = isolatedSeq++ % 4096
    return `${(process.pid % 997).toString(36)}${seq.toString(36)}`
  }

  // Isolated VPN Gate probes used to fill the reserve pool in the background
  // and by pool-first rotation. Every server gets its own host tun device and
  // temporary network namespace; the active guard tunnel is never touched.
  async function probeGateIsolated(baselineHostIps, { probe = null, count = 20, excludeCountries = [] } = {}) {
    const search = { limited: 0, transient: 0, region: 0, unavailable: 0 }
    const startedAt = Date.now()
    if (!OPENVPN) {
      search.unavailable = 1
      return { entries: [], search }
    }
    log("pool-fill", `VPN Gate isolated probe start: requesting ${count} servers`)
    let servers = []
    const chooser = poolVpnGate()
    chooser.resetUsed()
    const wanted = Math.max(1, Number(count) || 20)
    try {
      servers = await chooser.nextBatch(wanted, excludeCountries, [], false)
    } catch (err) {
      if (/no VPN Gate server left/i.test(String(err?.message || err))) {
        // Cached list may be stale or small: fetch it again once before giving up.
        chooser.reload()
        try {
          servers = await chooser.nextBatch(wanted, excludeCountries, [], false)
        } catch (err2) {
          search.transient = 1
          log("pool-fill", `VPN Gate isolated probe: list failed after reload: ${err2?.message || err2}`)
          return { entries: [], search, error: err2?.message || String(err2) }
        }
      } else {
        search.transient = 1
        log("pool-fill", `VPN Gate isolated probe: list failed: ${err?.message || err}`)
        return { entries: [], search, error: err?.message || String(err) }
      }
    }
    servers = (servers || []).filter((server) => !burned.isBurned(server.ip))
    log(
      "pool-fill",
      `VPN Gate isolated probe: opening ${servers.length} tunnels (list ${chooser.listSize}, selected ${servers.length}/${wanted})`
    )
    if (servers.length === 0) {
      search.limited = Math.max(1, count)
      return { entries: [], search }
    }
    const tag = isolatedTag()
    const stamp = `${process.pid}-${Date.now()}-${tag}`
    const procs = []
    const entries = []
    const created = []
    try {
      for (let k = 0; k < servers.length; k++) {
        const server = servers[k]
        const dev = `q${tag}g${k}`.slice(0, 15)
        const confPath = path.join(WORK_BASE, `ipg-${stamp}-${k}.conf`)
        const logPath = path.join(WORK_BASE, `ipg-${stamp}-${k}.log`)
        try {
          fs.writeFileSync(confPath, sanitizeOvpnConfig(server.config), { mode: 0o600 })
          fs.rmSync(logPath, { force: true })
          created.push(dev)
          const child = spawn(
            OPENVPN,
            ["--config", confPath, "--dev", dev, "--dev-type", "tun", "--route-nopull", "--cd", WORK_BASE, "--log", logPath, "--auth-nocache"],
            { stdio: "ignore", env: { PATH: SAFE_PATH, HOME: "/root", LANG: "C.UTF-8" } }
          )
          child.on("error", () => {
            isolatedChildren.delete(child)
          })
          child.on("exit", () => {
            isolatedChildren.delete(child)
          })
          isolatedChildren.add(child)
          procs.push({ idx: k, server, dev, confPath, logPath, child, log: "", failed: false })
        } catch {
          search.transient++
        }
      }
      const ready = []
      const completed = new Set()
      const deadline = Date.now() + 14000
      while (Date.now() < deadline && !shuttingDown) {
        await sleep(150)
        for (const p of procs) {
          if (p.failed) continue
          try {
            p.log = fs.readFileSync(p.logPath, "utf8")
          } catch {
            // not written yet
          }
          if (!completed.has(p) && p.log.includes("Initialization Sequence Completed")) {
            completed.add(p)
            ready.push(p)
          }
          if (/AUTH_FAILED|process exiting|Exiting due to/i.test(p.log) || p.child.exitCode !== null) {
            p.failed = true
            p.outcomeCounted = true
            search.transient++
          }
        }
        if (procs.every((p) => p.failed || completed.has(p))) break
      }
      let cursor = 0
      const concurrency = computeTestConcurrency({ ...readHostLoad(), ready: ready.length })
      const testOne = async (p) => {
        const addr = [...p.log.matchAll(/ifconfig\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+)/g)].pop()
        if (!addr) {
          search.transient++
          return
        }
        const tmpNs = `x${tag}${p.idx}`.slice(0, 15)
        try {
          sh("ip", ["netns", "add", tmpNs], { allowFail: true })
          tempNamespaces.add(tmpNs)
          sh("ip", ["netns", "exec", tmpNs, "ip", "link", "set", "lo", "up"], { allowFail: true })
          sh("ip", ["link", "set", "dev", p.dev, "netns", tmpNs], { allowFail: true })
          sh("ip", ["netns", "exec", tmpNs, "ip", "addr", "add", addr[1], "peer", addr[2], "dev", p.dev], { allowFail: true })
          sh("ip", ["netns", "exec", tmpNs, "ip", "link", "set", "dev", p.dev, "mtu", "1500", "up"], { allowFail: true })
          sh("ip", ["netns", "exec", tmpNs, "ip", "-4", "route", "replace", "default", "dev", p.dev], { allowFail: true })
          const ip = await waitForTunnelReady(baselineHostIps, { dev: p.dev, timeoutMs: 12000, probeEveryMs: 500, ns: tmpNs })
          if (shuttingDown) return
          if (burned.isBurned(ip)) {
            search.limited++
            return
          }
          const probeResult = probe && probe.model ? await runProbeInNs(probe, tmpNs) : { ok: true, skipped: true }
          if (probeResult.ok) {
            entries.push({ ip, via: "VPN Gate", server: p.server })
          } else if (probeResult.kind === "limit") {
            search.limited++
            burned.markBurned(p.server.ip, ip)
          } else if (probeResult.kind === "region") {
            search.region++
          } else {
            search.transient++
          }
        } catch {
          search.transient++
        } finally {
          try {
            sh("ip", ["netns", "del", tmpNs], { allowFail: true })
          } catch {
            // nothing
          }
          tempNamespaces.delete(tmpNs)
          try {
            sh("ip", ["link", "del", "dev", p.dev], { allowFail: true })
          } catch {
            // nothing
          }
        }
      }
      const worker = async () => {
        while (cursor < ready.length && !shuttingDown) {
          const p = ready[cursor++]
          if (!p.failed) await testOne(p)
        }
      }
      await Promise.all(Array.from({ length: concurrency }, () => worker()))
    } finally {
      await Promise.all(procs.map((p) => stopGateChild(p.child).then(() => isolatedChildren.delete(p.child))))
      for (const dev of created) {
        sh("ip", ["link", "del", "dev", dev], { allowFail: true })
      }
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
    log(
      "pool-fill",
      `VPN Gate isolated probe done in ${Date.now() - startedAt}ms: ${entries.length} ok, ${search.limited} limit, ${search.transient} transient, ${search.region} region`
    )
    return { entries, search }
  }

  // Parallel isolated Tor exit probes: each circuit runs its own Tor process,
  // veth and temporary namespace. Used for pool filling and for the parallel
  // Tor rotation, without disturbing the active guard tunnel.
  async function probeTorCandidates(baselineHostIps, { probe = null, count = 0 } = {}) {
    const search = { limited: 0, transient: 0, region: 0, unavailable: 0 }
    if (!TOR || !NFT) {
      search.unavailable = 1
      return { winners: [], search }
    }
    const wanted = Math.max(1, Math.min(MAX_TOR_PARALLEL, Number(count) || computeTorParallelCount(readHostLoad())))
    const torStartedAt = Date.now()
    log("pool-fill", `Tor isolated probe start: ${wanted} circuits`)
    const tag = isolatedTag()
    let torUid = 0
    let torGid = 0
    try {
      const passwd = fs.readFileSync("/etc/passwd", "utf8").split("\n")
      for (const name of ["tor", "nobody", "daemon"]) {
        const row = passwd.find((line) => line.split(":")[0] === name)
        if (!row) continue
        const cols = row.split(":")
        if (Number(cols[2]) > 0) {
          torUid = Number(cols[2])
          torGid = Number(cols[3])
          break
        }
      }
    } catch {
      // keep root
    }
    const startOne = async (idx) => {
      const id = `t${tag}${idx}`.slice(0, 10)
      const tmpNs = id.slice(0, 15)
      const hostDev = `${id}h`.slice(0, 15)
      const nsDev = `${id}n`.slice(0, 15)
      const hostOct = 10 + ((process.pid + isolatedSeq * 7 + idx * 29) % 220)
      const hostIp = `10.${120 + (idx % 60)}.${hostOct}.1`
      const nsIp = `10.${120 + (idx % 60)}.${hostOct}.2`
      const portBase = 30000 + ((process.pid * 7 + isolatedSeq * 13 + idx * 37) % 2500) * 3
      const transPort = portBase
      const dnsPort = portBase + 1
      const ctlPort = portBase + 2
      const natName = `em_pt_${tag}_${idx}`.slice(0, 60)
      const filtName = `em_ptf_${tag}_${idx}`.slice(0, 60)
      const filt6Name = `em_pt6_${tag}_${idx}`.slice(0, 60)
      let dir = null
      let child = null
      let childExited = false
      try {
        dir = fs.mkdtempSync(path.join(TMP_BASE, "embercode-torp-"))
        fs.chmodSync(dir, 0o700)
        const dataDir = path.join(dir, "data")
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
        const cookiePath = path.join(dir, "control-cookie")
        const logPath = path.join(dir, "tor.log")
        const torrcPath = path.join(dir, "torrc")
        fs.writeFileSync(
          torrcPath,
          [
            `DataDirectory ${dataDir}`,
            "SocksPort 0",
            `TransPort ${hostIp}:${transPort}`,
            `DNSPort ${hostIp}:${dnsPort}`,
            `ControlPort ${hostIp}:${ctlPort}`,
            "CookieAuthentication 1",
            `CookieAuthFile ${cookiePath}`,
            `Log notice file ${logPath}`,
            "ClientOnly 1"
          ].join("\n") + "\n",
          { mode: 0o600 }
        )
        const nsRules = [
          "table ip emfilter {",
          "  chain out {",
          "    type filter hook output priority 0; policy drop;",
          "    oifname \"lo\" accept;",
          `    ip daddr ${hostIp} accept;`,
          `    oifname "${nsDev}" accept;`,
          "    ct state established,related accept;",
          "  }",
          "}",
          "table ip6 emfilter6 {",
          "  chain out {",
          "    type filter hook output priority 0; policy drop;",
          "    oifname \"lo\" accept;",
          "  }",
          "}"
        ].join("\n") + "\n"
        const hostRules = [
          `table ip ${natName} {`,
          "  chain prerouting {",
          "    type nat hook prerouting priority -100; policy accept;",
          `    iifname "${hostDev}" meta l4proto tcp dnat to ${hostIp}:${transPort};`,
          `    iifname "${hostDev}" udp dport 53 dnat to ${hostIp}:${dnsPort};`,
          "  }",
          "}",
          `table ip ${filtName} {`,
          "  chain forward {",
          "    type filter hook forward priority 0; policy accept;",
          `    iifname "${hostDev}" drop;`,
          "  }",
          "  chain input {",
          "    type filter hook input priority 0; policy accept;",
          `    iifname "${hostDev}" ip daddr ${hostIp} tcp dport ${transPort} accept;`,
          `    iifname "${hostDev}" ip daddr ${hostIp} udp dport ${dnsPort} accept;`,
          `    iifname "${hostDev}" drop;`,
          "  }",
          "}",
          `table ip6 ${filt6Name} {`,
          "  chain forward {",
          "    type filter hook forward priority 0; policy accept;",
          `    iifname "${hostDev}" drop;`,
          "  }",
          "  chain input {",
          "    type filter hook input priority 0; policy accept;",
          `    iifname "${hostDev}" drop;`,
          "  }",
          "}"
        ].join("\n") + "\n"
        const nsFile = path.join(dir, "ns.nft")
        const hostFile = path.join(dir, "host.nft")
        fs.writeFileSync(nsFile, nsRules, { mode: 0o600 })
        fs.writeFileSync(hostFile, hostRules, { mode: 0o600 })
        if (torUid > 0) {
          try {
            const walk = (d) => {
              fs.chownSync(d, torUid, torGid)
              for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
                const full = path.join(d, ent.name)
                if (ent.isDirectory()) walk(full)
                else fs.chownSync(full, torUid, torGid)
              }
            }
            walk(dir)
          } catch {
            // best effort
          }
        }
        sh("ip", ["netns", "add", tmpNs])
        tempNamespaces.add(tmpNs)
        sh("ip", ["link", "add", hostDev, "type", "veth", "peer", "name", nsDev])
        sh("ip", ["addr", "add", `${hostIp}/30`, "dev", hostDev])
        sh("ip", ["link", "set", hostDev, "up"])
        sh("ip", ["link", "set", nsDev, "netns", tmpNs])
        sh("ip", ["netns", "exec", tmpNs, "ip", "link", "set", "lo", "up"], { allowFail: true })
        sh("ip", ["netns", "exec", tmpNs, "ip", "addr", "add", `${nsIp}/30`, "dev", nsDev])
        sh("ip", ["netns", "exec", tmpNs, "ip", "link", "set", nsDev, "up"])
        sh("ip", ["netns", "exec", tmpNs, NFT, "-f", nsFile])
        sh("nft", ["-f", hostFile])
        sh("ip", ["netns", "exec", tmpNs, "ip", "route", "replace", "default", "via", hostIp, "dev", nsDev])
        const torEnv = { PATH: SAFE_PATH, HOME: torUid > 0 ? "/tmp" : "/root", LANG: "C.UTF-8" }
        child = torUid > 0
          ? spawn(BIN.setpriv, ["--reuid", String(torUid), "--regid", String(torGid), "--init-groups", TOR, "-f", torrcPath], {
              stdio: ["ignore", "ignore", "ignore"],
              env: torEnv
            })
          : spawn(TOR, ["-f", torrcPath], { stdio: ["ignore", "ignore", "ignore"], env: torEnv })
        isolatedChildren.add(child)
        child.on("error", () => {
          childExited = true
          isolatedChildren.delete(child)
        })
        child.on("exit", () => {
          childExited = true
          isolatedChildren.delete(child)
        })
        const bootDeadline = Date.now() + 90000
        let bootstrapped = false
        while (Date.now() < bootDeadline && !shuttingDown) {
          if (childExited || child.exitCode !== null) break
          try {
            if (fs.readFileSync(logPath, "utf8").includes("Bootstrapped 100%")) {
              bootstrapped = true
              break
            }
          } catch {
            // log not ready
          }
          await sleep(300)
        }
        if (!bootstrapped) {
          search.transient++
          return null
        }
        const egressDeadline = Date.now() + 45000
        let ip = null
        while (Date.now() < egressDeadline && !shuttingDown) {
          try {
            ip = await verifyTunnel(baselineHostIps, tmpNs)
            if (ip) break
          } catch {
            // circuit still building
          }
          await sleep(1200)
        }
        if (!ip) {
          search.transient++
          return null
        }
        if (burned.isBurned(ip)) {
          search.limited++
          return null
        }
        const probeResult = probe && probe.model ? await runProbeInNs(probe, tmpNs) : { ok: true, skipped: true }
        if (probeResult.ok) return { ip, via: "Tor", server: { country: "", countryCode: "" } }
        if (probeResult.kind === "limit") {
          search.limited++
          burned.markBurned(ip)
        } else if (probeResult.kind === "region") {
          search.region++
        } else {
          search.transient++
        }
        return null
      } catch {
        search.transient++
        return null
      } finally {
        if (child) {
          try {
            child.kill("SIGTERM")
          } catch {
            // gone
          }
          await Promise.race([new Promise((resolve) => child.once("exit", resolve)), sleep(1200)])
          if (child.exitCode === null) {
            try {
              child.kill("SIGKILL")
            } catch {
              // gone
            }
          }
        }
        for (const [kind, name] of [
          ["ip", natName],
          ["ip", filtName],
          ["ip6", filt6Name]
        ]) {
          try {
            sh("nft", ["delete", "table", kind, name], { allowFail: true })
          } catch {
            // nothing
          }
        }
        try {
          sh("ip", ["link", "del", "dev", hostDev], { allowFail: true })
        } catch {
          // nothing
        }
        for (const ns of [tmpNs, NS]) {
          try {
            sh("ip", ["netns", "exec", ns, "ip", "link", "del", "dev", nsDev], { allowFail: true })
          } catch {
            // nothing
          }
        }
        try {
          sh("ip", ["netns", "del", tmpNs], { allowFail: true })
        } catch {
          // nothing
        }
        tempNamespaces.delete(tmpNs)
        if (dir) {
          try {
            fs.rmSync(dir, { recursive: true, force: true })
          } catch {
            // nothing
          }
        }
      }
    }
    const results = await Promise.all(Array.from({ length: wanted }, (_, idx) => startOne(idx)))
    const winners = []
    const seen = new Set()
    for (const item of results) {
      if (!item || seen.has(item.ip)) continue
      seen.add(item.ip)
      winners.push(item)
    }
    log(
      "pool-fill",
      `Tor isolated probe done in ${Date.now() - torStartedAt}ms: ${winners.length}/${wanted} ok, ${search.limited} limit, ${search.transient} transient, ${search.region} region`
    )
    return { winners, search }
  }

  async function fillPool(baselineHostIps, { probe = null, maxGate = 20, maxTor = 0 } = {}) {
    const entries = []
    const load = readHostLoad()
    const requested = Number(maxGate) || computeGateBatchSize({ batch: 1, ...load })
    const gateCount = Math.max(1, Math.min(200, requested))
    const fillStartedAt = Date.now()
    log("pool-fill", `background fill start: up to ${gateCount} VPN Gate servers, max Tor ${Number(maxTor) || computeTorParallelCount(load)}, probe=${probe && probe.model ? probe.model : "skipped"}`)
    const tasks = []
    // Each background task is bounded: a stuck probe or tunnel can never keep
    // the pool fill (or guard cleanup) hanging forever.
    if (OPENVPN) {
      tasks.push(
        withTimeout(probeGateIsolated(baselineHostIps, { probe, count: gateCount }), 150000, "pool-fill VPN Gate", log).then((r) => r.entries)
      )
    }
    if (TOR && NFT) {
      tasks.push(
        withTimeout(
          probeTorCandidates(baselineHostIps, { probe, count: Number(maxTor) || computeTorParallelCount(load) }),
          210000,
          "pool-fill Tor",
          log
        ).then((r) => r.winners)
      )
    }
    const settled = await Promise.allSettled(tasks)
    const seen = new Set()
    for (const res of settled) {
      if (res.status !== "fulfilled" || !Array.isArray(res.value)) continue
      for (const entry of res.value) {
        if (!entry || seen.has(entry.ip)) continue
        seen.add(entry.ip)
        entries.push(entry)
      }
    }
    log("pool-fill", `background fill done in ${Date.now() - fillStartedAt}ms: ${entries.length} ok exits found`)
    return entries
  }

  async function freshTorTunnel(baselineHostIps, { probe, preferredIp = "", parallel = 0, collectExtras = true } = {}) {
    // Parallel Tor rotation: several isolated circuits are tested at the same
    // time; the first working exit stays active and the other ok exits are
    // returned as extras for the reserve pool.
    if (parallel > 1 && !preferredIp && probe && probe.model) {
      const cand = await probeTorCandidates(baselineHostIps, { probe, count: parallel })
      if (!cand.winners.length) {
        const err = new Error(
          `Tor exits tried: ${cand.search.limited} limited, ${cand.search.transient} failed with network errors` +
            (cand.search.region ? `, ${cand.search.region} refused the model in their country` : "")
        )
        err.search = { ...cand.search }
        err.outcome =
          cand.search.transient > 0 ? "transient" : cand.search.region > 0 ? "region" : cand.search.limited > 0 ? "limit" : "transient"
        throw err
      }
      let lastErr = null
      for (const winner of cand.winners) {
        try {
          const t = await ensureTorStarted(baselineHostIps, { preferredIp: winner.ip })
          let probeResult = { ok: true, skipped: true }
          if (burned.isBurned(t.currentIp)) probeResult = { ok: false, kind: "limit", error: "already answered the free limit today" }
          else probeResult = await runProbeInNs(probe)
          if (!probeResult.ok) {
            const outcome = probeResult.kind === "limit" ? "limit" : probeResult.kind === "region" ? "region" : "transient"
            if (probeResult.kind === "limit") burned.markBurned(t.currentIp)
            const err = new Error(`Tor exit ${t.currentIp}: ${probeResult.kind || "probe"} ${probeResult.error || ""}`.trim())
            err.probe = probeResult
            err.outcome = outcome
            throw err
          }
          const extras = collectExtras
            ? cand.winners.filter((item) => item.ip !== t.currentIp).map((item) => ({ ip: item.ip, via: item.via, server: item.server }))
            : []
          return { ip: t.currentIp, server: { country: "", countryCode: "" }, via: "Tor", probe: probeResult, extras }
        } catch (err) {
          lastErr = err
          await removeTorTunnel().catch(() => {})
        }
      }
      const err = lastErr || new Error("Tor did not give a working exit")
      err.search = {
        limited: cand.search.limited + (err.outcome === "limit" ? 1 : 0),
        transient: cand.search.transient + (err.outcome === "region" || err.outcome === "limit" ? 0 : 1),
        region: cand.search.region + (err.outcome === "region" ? 1 : 0),
        unavailable: 0
      }
      err.outcome = err.search.transient > 0 ? "transient" : err.search.region > 0 ? "region" : "limit"
      throw err
    }
    let t
    try {
      t = await ensureTorStarted(baselineHostIps, { preferredIp })
    } catch (err) {
      await removeTorTunnel()
      if (!err.search) {
        const unavailable = /needs tor|not installed/i.test(err?.message || "")
        err.search = unavailable
          ? { limited: 0, transient: 0, region: 0, unavailable: 1 }
          : { limited: 0, transient: 1, region: 0, unavailable: 0 }
        err.outcome = unavailable ? "unavailable" : "transient"
      }
      throw err
    }
    try {
      if (!torFirst) {
        const wait = Math.max(0, 11000 - (Date.now() - torNewnymAt))
        if (wait > 0) await sleep(wait)
        await torControl("SIGNAL NEWNYM")
        torNewnymAt = Date.now()
        const deadline = Date.now() + 50000
        let ip = null
        while (Date.now() < deadline) {
          await sleep(1500)
          try {
            ip = await torEgress(baselineHostIps)
          } catch {
            continue
          }
          if (ip && ip !== t.currentIp) break
          ip = null
        }
        if (!ip) throw new Error("Tor did not give a new exit IP")
        t.currentIp = ip
      }
      torFirst = false
      let probeResult = { ok: true, skipped: true }
      if (burned.isBurned(t.currentIp)) probeResult = { ok: false, kind: "limit", error: "already answered the free limit today" }
      else if (probe && probe.model) probeResult = await runProbeInNs(probe)
      if (!probeResult.ok) {
        const outcome = probeResult.kind === "limit" ? "limit" : probeResult.kind === "region" ? "region" : "transient"
        if (probeResult.kind === "limit") burned.markBurned(t.currentIp)
        const err = new Error(`Tor exit ${t.currentIp}: ${probeResult.kind || "probe"} ${probeResult.error || ""}`.trim())
        err.probe = probeResult
        err.outcome = outcome
        err.search = {
          limited: outcome === "limit" ? 1 : 0,
          transient: outcome === "transient" ? 1 : 0,
          region: outcome === "region" ? 1 : 0,
          unavailable: 0
        }
        throw err
      }
      return { ip: t.currentIp, server: { country: "", countryCode: "" }, via: "Tor", probe: probeResult, extras: [] }
    } catch (err) {
      // Any failure after startup (exit IP or probe) must not leave the Tor
      // interface, rules and route behind; removeTorTunnel also resets tor state.
      await removeTorTunnel()
      if (!err.search) {
        err.search = { limited: 0, transient: 1, region: 0, unavailable: 0 }
        err.outcome = "transient"
      }
      throw err
    }
  }

  return {
    cleanupNamespace,
    ensureLoopback,
    installTunnel,
    verifyTunnel,
    checkTunnel,
    waitForTunnelReady,
    freshTunnel,
    freshGateTunnel,
    freshTorTunnel,
    removeTorTunnel,
    freshRiseupTunnel,
    removeRiseupTunnel,
    fillPool,
    isBurned: (...values) => burned.isBurned(...values),
    markBurned: (...values) => burned.markBurned(...values)
  }
}
