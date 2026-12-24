// EmberCode: host -> guard loopback forwarding for OAuth callback servers.
// The TUI (and its server) run inside the guard's isolated network namespace.
// An OAuth callback listener bound on 127.0.0.1 there cannot be reached from
// the browser on the host. When the fork's OAuth flow asks through the control
// socket, this module listens on the same port on the host loopback and pipes
// every connection to 127.0.0.1:<port> inside the namespace, for the lifetime
// of the OAuth attempt (max 15 minutes).
import net from "node:net"
import path from "node:path"
import { spawn } from "node:child_process"
import { SAFE_PATH } from "./guard-sec.mjs"

export const OAUTH_FORWARD_MAX = 8
export const OAUTH_FORWARD_TTL_MS = 15 * 60 * 1000
const MIN_PORT = 1024

export function createOAuthForwarder(ctx) {
  const { BIN, NS, NODE_BIN, HELPER_DIR, UID, GID, ttlMs: defaultTtlMs = OAUTH_FORWARD_TTL_MS, max = OAUTH_FORWARD_MAX } = ctx
  const relayScript = path.join(HELPER_DIR, "oauth-relay.mjs")
  const forwards = new Map()

  function listenOn(host, port, onConnection) {
    return new Promise((resolve, reject) => {
      const server = net.createServer(onConnection)
      server.on("error", () => {})
      const onError = (err) => {
        server.off("listening", onListening)
        try {
          server.close()
        } catch {
          // nothing
        }
        reject(err)
      }
      const onListening = () => {
        server.off("error", onError)
        resolve(server)
      }
      server.once("error", onError)
      server.once("listening", onListening)
      server.listen({ host, port, exclusive: true })
    })
  }

  function closeOne(port) {
    const entry = forwards.get(port)
    if (!entry) return false
    forwards.delete(port)
    clearTimeout(entry.timer)
    for (const server of entry.servers) {
      try {
        server.close()
      } catch {
        // nothing
      }
    }
    for (const relay of entry.relays) {
      try {
        relay.kill("SIGKILL")
      } catch {
        // already gone
      }
    }
    for (const socket of entry.sockets) {
      try {
        socket.destroy()
      } catch {
        // already gone
      }
    }
    return true
  }

  function closeAll() {
    for (const port of [...forwards.keys()]) closeOne(port)
  }

  async function open(rawPort, options = {}) {
    const port = Number(rawPort)
    if (!Number.isInteger(port) || port < MIN_PORT || port > 65535) {
      throw new Error("invalid OAuth callback port")
    }
    if (forwards.has(port)) return { port }
    if (forwards.size >= max) throw new Error("too many active OAuth callback ports")
    // OAuth forwards expire after 15 minutes. A pairing forward stays open
    // until the guard closes (ttlMs: 0) or until its explicit close request.
    const ttlMs = options.ttlMs === undefined ? defaultTtlMs : options.ttlMs
    if (!BIN?.ip || !BIN?.setpriv || !NODE_BIN || !NS) throw new Error("OAuth forwarding is not available")
    const entry = { servers: [], relays: new Set(), sockets: new Set(), timer: null }
    const onConnection = (socket) => {
      entry.sockets.add(socket)
      socket.on("close", () => entry.sockets.delete(socket))
      socket.on("error", () => {
        entry.sockets.delete(socket)
        socket.destroy()
      })
      let relay
      try {
        relay = spawn(
          BIN.ip,
          [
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
            relayScript,
            String(port)
          ],
          { stdio: ["pipe", "pipe", "ignore"], env: { PATH: SAFE_PATH, LANG: "C.UTF-8", HOME: "/tmp" } }
        )
      } catch {
        socket.destroy()
        return
      }
      entry.relays.add(relay)
      const dropRelay = () => {
        entry.relays.delete(relay)
        try {
          relay.kill("SIGKILL")
        } catch {
          // already gone
        }
      }
      relay.on("error", () => {
        dropRelay()
        socket.destroy()
      })
      relay.on("exit", () => {
        entry.relays.delete(relay)
        try {
          socket.end()
        } catch {
          // already gone
        }
      })
      relay.stdin.on("error", () => {})
      relay.stdout.on("error", () => {})
      socket.pipe(relay.stdin)
      relay.stdout.pipe(socket)
      socket.on("close", dropRelay)
    }
    try {
      entry.servers.push(await listenOn("127.0.0.1", port, onConnection))
    } catch (err) {
      if (err?.code === "EADDRINUSE") throw new Error(`host port ${port} is already in use`)
      throw new Error(`cannot forward OAuth callback port ${port} on the host: ${err?.message || err}`)
    }
    try {
      // Browsers may resolve "localhost" to IPv6 loopback; accept that too when available.
      entry.servers.push(await listenOn("::1", port, onConnection))
    } catch {
      // IPv6 loopback unavailable: 127.0.0.1 is enough
    }
    if (Number.isFinite(ttlMs) && ttlMs > 0) {
      entry.timer = setTimeout(() => closeOne(port), ttlMs)
      if (typeof entry.timer.unref === "function") entry.timer.unref()
    }
    forwards.set(port, entry)
    return { port }
  }

  return {
    open,
    close: (rawPort) => closeOne(Number(rawPort)),
    closeAll,
    get size() {
      return forwards.size
    }
  }
}
