// User-side client for the guard helper's host-network EmberCode update.
//
// Runs as the normal user (inside the guard namespace). It only talks to the
// root helper over the existing control socket, so it does not depend on the
// WARP DNS. Exit codes:
//   0  success
//   1  real failure (the error message is already printed)
//   3  host update is not available here (no guard, old helper); caller may
//      use the direct network path instead
import net from "node:net"

const args = process.argv.slice(2)
const mode = args[0] || ""
const version = args[1] || ""
const sock = process.env.EMBERCODE_CONTROL_SOCK || ""
const token = process.env.EMBERCODE_CONTROL_TOKEN || ""

function unsupported() {
  process.exit(3)
}

function fail(message) {
  process.stderr.write(`embercode: update failed: ${message}\n`)
  process.exit(1)
}

if (!sock || !token) unsupported()
if ((mode === "apply" || mode === "ready") && !/^\d+\.\d+\.\d+$/.test(version)) fail(`invalid version: ${version}`)
if (!["latest", "ready", "apply"].includes(mode)) unsupported()

const cmd = mode === "latest" ? "update-check" : mode === "ready" ? "update-ready" : "update"
const timeoutMs = mode === "apply" ? 20 * 60 * 1000 : 30000
const payload = { cmd, token }
if (mode === "apply" || mode === "ready") payload.version = version

let settled = false
let buffer = ""
const conn = net.createConnection(sock)

const finish = (code, out, err) => {
  if (settled) return
  settled = true
  clearTimeout(timer)
  try {
    conn.destroy()
  } catch {
    // already closed
  }
  if (out) process.stdout.write(out)
  if (err) process.stderr.write(err)
  process.exit(code)
}

const timer = setTimeout(() => {
  if (mode === "apply") {
    finish(1, "", "embercode: update failed: the network guard did not answer in time. EmberCode was not changed. Run /update again.\n")
  } else {
    unsupported()
  }
}, timeoutMs)

conn.on("connect", () => {
  try {
    conn.write(JSON.stringify(payload) + "\n")
  } catch {
    unsupported()
  }
})

conn.on("data", (chunk) => {
  buffer += chunk.toString()
  const index = buffer.indexOf("\n")
  if (index < 0) {
    if (buffer.length > 65536) unsupported()
    return
  }
  const line = buffer.slice(0, index).trim()
  buffer = buffer.slice(index + 1)
  let res = null
  try {
    res = JSON.parse(line)
  } catch {
    if (mode === "apply") finish(1, "", "embercode: update failed: the network guard sent an unreadable reply. EmberCode was not changed. Run /update again.\n")
    else unsupported()
    return
  }
  if (!res || res.ok !== true) {
    const error = String(res?.error || "unknown error")
    if (/unknown command|not available|already running/i.test(error)) {
      if (mode === "apply" && /already running/i.test(error)) finish(1, "", `embercode: update failed: ${error}. Wait for the current update to finish, then run /update again.\n`)
      else unsupported()
    } else if (mode === "apply") {
      finish(1, "", `embercode: update failed: ${error}\n`)
    } else if (mode === "latest") {
      const message = /^could not check for EmberCode updates:/i.test(error)
        ? `embercode: ${error}\n`
        : `embercode: could not check for EmberCode updates: ${error}\n`
      finish(1, "", message)
    } else {
      // release readiness errors just mean "not ready"
      finish(0, "false\n")
    }
    return
  }
  if (mode === "latest") {
    const latest = String(res.latest || "")
    if (!/^\d+\.\d+\.\d+$/.test(latest)) finish(1, "", "embercode: could not check for EmberCode updates: invalid version reply from the network guard.\n")
    else finish(0, `${latest}\n`)
    return
  }
  if (mode === "ready") {
    finish(0, `${res.ready === true ? "true" : "false"}\n`)
    return
  }
  const installed = String(res.version || version)
  finish(0, `embercode: EmberCode v${installed} installed. Restart embercode to use it.\n`)
})

conn.on("error", () => unsupported())
conn.on("close", () => {
  if (!settled) unsupported()
})
