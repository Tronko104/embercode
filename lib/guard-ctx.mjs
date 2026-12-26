import net from "node:net"
import { egressIp } from "./warp.mjs"

/**
 * Guard context on the CLI side (user process inside the isolated namespace).
 * Rotation is requested from the root helper over the control socket.
 */
export function guardFromEnv(options = {}) {
  if (process.env.EMBERCODE_IN_GUARD !== "1") return { active: false }
  const sock = process.env.EMBERCODE_CONTROL_SOCK || ""
  const hostIps = (process.env.EMBERCODE_HOST_IPS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)

  const token = process.env.EMBERCODE_CONTROL_TOKEN || ""
  const requestControl = (payload, { unref = false } = {}) =>
    new Promise((resolve) => {
      if (!sock) return resolve({ ok: false, error: "control socket missing" })
      const conn = net.createConnection(sock)
      let buffer = ""
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      }
      const timer = setTimeout(() => {
        conn.destroy()
        finish({ ok: false, error: "guard process timeout" })
      }, unref ? 120000 : 600000)
      // Fire-and-forget requests (background pool fill) must never keep the
      // process alive after the TUI/session exits.
      if (unref) {
        timer.unref?.()
        conn.unref?.()
      }
      conn.on("connect", () => conn.write(JSON.stringify({ ...payload, token }) + "\n"))
      conn.on("data", (chunk) => {
        buffer += chunk.toString()
        if (buffer.includes("\n")) {
          conn.end()
          try {
            finish(JSON.parse(buffer.split("\n")[0]))
          } catch {
            finish({ ok: false, error: "unreadable guard response" })
          }
        }
      })
      conn.on("error", (err) => {
        finish({ ok: false, error: `guard unreachable: ${err.message}` })
      })
      const onClosed = () => {
        if (buffer.includes("\n")) return
        finish({ ok: false, error: "guard closed connection" })
      }
      conn.on("end", onClosed)
      conn.on("close", onClosed)
    })

  let currentIp = process.env.EMBERCODE_EGRESS_IP || ""
  let currentVia = process.env.EMBERCODE_EGRESS_VIA || "WARP"
  let currentCountry = process.env.EMBERCODE_EGRESS_COUNTRY || ""
  let currentServer = null
  try {
    const parsed = JSON.parse(process.env.EMBERCODE_EGRESS_SERVER || "null")
    if (parsed && typeof parsed === "object") currentServer = parsed
  } catch {
    // no server metadata
  }
  const gateAvailable = process.env.EMBERCODE_GATE_AVAILABLE === "1"
  const gateAfter = Math.max(0, Number(options.gateAfter ?? process.env.EMBERCODE_GATE_AFTER ?? 2))
  let gateBroken = false
  // Countries whose exit the free model refused ("not available in your country"):
  // VPN Gate servers there are skipped on the next rotations.
  const blockedCountries = new Set()
  const normalizeCountry = (code) => String(code || "").trim().toUpperCase()

  const verifyIp = async (lastIp) => {
    let ip
    try {
      ip = await egressIp()
    } catch (err) {
      return { ok: false, error: `egress check failed: ${err?.message || err}` }
    }
    if (hostIps.includes(ip)) return { ok: false, error: `home IP detected (${ip}), tunnel not active` }
    if (lastIp && ip === lastIp) return { ok: false, sameIp: true, ip }
    return { ok: true, ip }
  }

  return {
    active: true,
    get server() {
      return currentServer
    },
    set server(value) {
      currentServer = value && typeof value === "object" ? value : null
    },
    get ip() {
      return currentIp
    },
    set ip(value) {
      currentIp = value || ""
    },
    get via() {
      return currentVia
    },
    set via(value) {
      currentVia = value || "WARP"
    },
    get country() {
      return currentCountry
    },
    set country(value) {
      currentCountry = value || ""
    },
    // Generic control socket request (for example pair-forward/pair-close,
    // or the fire-and-forget background pool fill).
    control: (payload, opts) => requestControl(payload, opts),
    rotate: async ({ attempt, mode: requestedMode, excludeCountries, probe, burnCurrent } = {}) => {
      if (Array.isArray(excludeCountries)) {
        for (const code of excludeCountries) {
          const normalized = normalizeCountry(code)
          if (normalized) blockedCountries.add(normalized)
        }
      }
      // EmberCode: quota search and exit modes. The root helper tries VPN Gate
      // candidates in parallel, then Tor with a fresh circuit, then a Riseup
      // gateway as the last reserve, and returns the first exit whose gateway
      // probe answers ok. Burned addresses are skipped. No TUI reopening
      // happens until a working exit is found.
      if (requestedMode === "auto" || requestedMode === "tor" || requestedMode === "riseup") {
        const lastIp = currentIp
        const res = await requestControl({
          cmd: "rotate",
          mode: requestedMode,
          probe,
          burnCurrent: Boolean(burnCurrent ?? options.burnCurrent),
          excludeCountries: [...blockedCountries],
        })
        if (!res?.ok) {
          return {
            ok: false,
            error: res?.error || "rotation refused",
            exhausted: Boolean(res?.exhausted),
            search: res?.search || null,
          }
        }
        // The helper only accepts an exit whose probe answered real content.
        // Never reopen the session with "continue" on an exit that answered limit.
        if (res.probe && res.probe.ok === false) {
          return {
            ok: false,
            error: `exit ${res.ip || "unknown"} failed the quota probe: ${res.probe.error || res.probe.kind || "probe failed"}`,
            exhausted: false,
            probe: res.probe,
          }
        }
        const verified = await verifyIp(lastIp)
        if (!verified.ok && /home IP detected/i.test(verified.error || "")) {
          return { ok: false, error: verified.error, exhausted: false }
        }
        if (verified.ok) {
          currentIp = verified.ip
        } else if (res.ip) {
          // An echo timeout is transient; the helper already verified the exit
          // and its quota probe inside the namespace, so trust its IP.
          currentIp = res.ip
        }
        currentVia = res.via || (requestedMode === "tor" ? "Tor" : requestedMode === "riseup" ? "Riseup" : "VPN Gate")
        currentCountry = res.country || ""
        currentServer = res.server || null
        return { ok: true, ip: currentIp, via: currentVia, country: currentCountry, server: currentServer, probe: res.probe || { ok: true } }
      }
      // First hops rotate WARP (fast). After gateAfter hops, or when the caller
      // explicitly asks for the gate, the slow but reliable VPN Gate exit takes
      // over. If WARP keeps handing back the same address, switch to VPN Gate
      // early instead of retrying the same IP.
      const wantsGate = requestedMode === "gate" || (!requestedMode && Number(attempt || 0) > gateAfter)
      let targetGate = gateAvailable && !gateBroken && wantsGate
      let lastIp = currentIp
      let lastError = null
      let warpTries = 0
      let gateTries = 0
      for (let loop = 1; loop <= 5; loop++) {
        const mode = targetGate ? "gate" : "warp"
        if (mode === "gate") gateTries++
        else warpTries++
        const gateParallel = process.env.EMBERCODE_GATE_PARALLEL === "all" ? 200 : Number(process.env.EMBERCODE_GATE_PARALLEL) || 20
        const res = await requestControl({ cmd: "rotate", mode, gateParallel, probe, excludeCountries: [...blockedCountries] })
        if (!res?.ok) {
          const error = res?.error || "rotation refused"
          lastError = error
          if (mode === "gate" && /not available|not installed/i.test(error)) {
            gateBroken = true
            targetGate = false
            continue
          }
          if (mode === "gate" && gateAvailable && !gateBroken && gateTries < 2) continue
          if (mode === "warp" && gateAvailable && !gateBroken && !targetGate && warpTries < 2) continue
          return { ok: false, error }
        }
        const verified = await verifyIp(lastIp)
        if (!verified.ok && !verified.sameIp) return { ok: false, error: verified.error }
        if (verified.ok) {
          currentIp = verified.ip
          currentVia = res.via || (mode === "gate" ? "VPN Gate" : "WARP")
          currentCountry = res.country || ""
          currentServer = res.server || null
          return { ok: true, ip: currentIp, via: currentVia, country: currentCountry, server: currentServer }
        }
        // Same IP again: try the other exit, then give up with a clear reason.
        lastError = `IP unchanged (${lastIp})`
        if (mode === "warp" && gateAvailable && !gateBroken && !targetGate) {
          targetGate = true
          continue
        }
        if (mode === "gate" && gateTries < 2) continue
        if (mode === "warp" && warpTries < 2) continue
        break
      }
      return {
        ok: false,
        error: `${lastError || "rotation failed"} after WARP${gateAvailable && !gateBroken ? " and VPN Gate" : ""} attempts`
      }
    },
    ensure: async () => {
      // Verify the tunnel and recreate it if needed; bounded by the helper.
      const res = await requestControl({ cmd: "check" })
      if (!res?.ok) return { ok: false, error: res?.error || "tunnel check failed" }
      const verified = await verifyIp("")
      if (!verified.ok) return { ok: false, error: verified.error }
      currentIp = verified.ip
      currentVia = res.via || currentVia || "WARP"
      currentCountry = res.country || currentCountry
      if (res.server !== undefined) currentServer = res.server
      return { ok: true, ip: currentIp, via: currentVia, country: currentCountry, server: currentServer }
    }
  }
}
