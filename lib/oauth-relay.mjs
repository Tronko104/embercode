// EmberCode: tiny stdio <-> TCP relay run inside the guard namespace as the
// normal user. stdin bytes go to 127.0.0.1:<port> inside the namespace and the
// answer comes back on stdout. Used by lib/oauth-forward.mjs once per browser
// connection to an OAuth callback listener.
import net from "node:net"

const port = Number(process.argv[2])
if (!Number.isInteger(port) || port <= 0 || port > 65535) process.exit(2)

let done = false
const finish = (code) => {
  if (done) return
  done = true
  process.exit(code)
}
// Never linger if the host side disappears.
const timer = setTimeout(() => finish(0), 60000)
if (typeof timer.unref === "function") timer.unref()

const upstream = net.createConnection({ host: "127.0.0.1", port })
upstream.on("connect", () => {
  process.stdin.pipe(upstream)
  upstream.pipe(process.stdout)
})
process.stdin.on("error", () => finish(0))
process.stdin.on("end", () => {
  try {
    upstream.end()
  } catch {
    finish(0)
  }
})
process.stdout.on("error", () => finish(0))
process.stdout.on("finish", () => finish(0))
upstream.on("error", () => finish(0))
upstream.on("close", () => {
  // Let piped stdout flush; "finish" exits right after. A safety net follows.
  setTimeout(() => finish(0), 200)
  try {
    process.stdout.end()
  } catch {
    finish(0)
  }
})
