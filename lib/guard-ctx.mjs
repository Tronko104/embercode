import net from "node:net"
import { egressIp } from "./warp.mjs"

/**
 * Contesto guardia lato CLI (processo utente dentro il namespace isolato).
 * La rotazione viene chiesta al root helper via socket di controllo.
 */
export function guardFromEnv() {
  if (process.env.EMBERCODE_IN_GUARD !== "1") return { active: false }
  const sock = process.env.EMBERCODE_CONTROL_SOCK || ""
  const hostIps = (process.env.EMBERCODE_HOST_IPS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)

  const requestControl = (payload) =>
    new Promise((resolve) => {
      if (!sock) return resolve({ ok: false, error: "socket di controllo assente" })
      const conn = net.createConnection(sock)
      let buffer = ""
      const timer = setTimeout(() => {
        conn.destroy()
        resolve({ ok: false, error: "timeout dal processo di guardia" })
      }, 90000)
      conn.on("connect", () => conn.write(JSON.stringify(payload) + "\n"))
      conn.on("data", (chunk) => {
        buffer += chunk.toString()
        if (buffer.includes("\n")) {
          clearTimeout(timer)
          conn.end()
          try {
            resolve(JSON.parse(buffer.split("\n")[0]))
          } catch {
            resolve({ ok: false, error: "risposta della guardia illeggibile" })
          }
        }
      })
      conn.on("error", (err) => {
        clearTimeout(timer)
        resolve({ ok: false, error: `guardia non raggiungibile: ${err.message}` })
      })
    })

  let currentIp = process.env.EMBERCODE_EGRESS_IP || ""

  return {
    active: true,
    ip: currentIp,
    rotate: async () => {
      const res = await requestControl({ cmd: "rotate" })
      if (!res?.ok) return { ok: false, error: res?.error || "rotazione rifiutata" }
      // Verifica indipendente dal processo utente: l'IP deve essere nuovo e non di casa.
      let ip
      try {
        ip = await egressIp()
      } catch (err) {
        return { ok: false, error: `verifica uscita fallita: ${err?.message || err}` }
      }
      if (hostIps.includes(ip)) return { ok: false, error: `IP di casa rilevato (${ip}), tunnel non attivo` }
      if (ip === currentIp) return { ok: false, error: `IP invariato (${ip}), rotazione non riuscita` }
      currentIp = ip
      return { ok: true, ip }
    }
  }
}
