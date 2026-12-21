import net from "node:net"
import { egressIp } from "./warp.mjs"

/**
 * Guard context on the CLI side (user process inside the isolated namespace).
 * Rotation is requested from the root helper over the control socket.
 */
export function guardFromEnv() {
  if (process.env.EMBERCODE_IN_GUARD !== "1") return { active: false }
  const sock = process.env.EMBERCODE_CONTROL_SOCK || ""
  const hostIps = (process.env.EMBERCODE_HOST_IPS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)

  const token = process.env.EMBERCODE_CONTROL_TOKEN || ""
  const requestControl = (payload) =>
    new Promise((resolve) => {
      if (!sock) return resolve({ ok: false, error: "control socket missing" })
      const conn = net.createConnection(sock)
      let buffer = ""
      const timer = setTimeout(() => {
        conn.destroy()
        resolve({ ok: false, error: "guard process timeout" })
      }, 90000)
      conn.on("connect", () => conn.write(JSON.stringify({ ...payload, token }) + "\n"))
      conn.on("data", (chunk) => {
        buffer += chunk.toString()
        if (buffer.includes("\n")) {
          clearTimeout(timer)
          conn.end()
          try {
            resolve(JSON.parse(buffer.split("\n")[0]))
          } catch {
            resolve({ ok: false, error: "unreadable guard response" })
          }
        }
      })
      conn.on("error", (err) => {
        clearTimeout(timer)
        resolve({ ok: false, error: `guard unreachable: ${err.message}` })
      })
    })

  let currentIp = process.env.EMBERCODE_EGRESS_IP || ""

  return {
    active: true,
    ip: currentIp,
    rotate: async () => {
      let lastIp = currentIp
      for (let attempt = 1; attempt <= 3; attempt++) {
        const res = await requestControl({ cmd: "rotate" })
        if (!res?.ok) return { ok: false, error: res?.error || "rotation refused" }
        // Independent check on the user side: the IP must be new and not the home IP.
        let ip
        try {
          ip = await egressIp()
        } catch (err) {
          return { ok: false, error: `egress check failed: ${err?.message || err}` }
        }
        if (hostIps.includes(ip)) return { ok: false, error: `home IP detected (${ip}), tunnel not active` }
        // WARP sometimes hands out the same address again: ask for another one.
        if (ip === lastIp) {
          lastIp = ip
          continue
        }
        currentIp = ip
        return { ok: true, ip }
      }
      return { ok: false, error: `IP unchanged (${lastIp}), rotation failed` }
    }
  }
}
