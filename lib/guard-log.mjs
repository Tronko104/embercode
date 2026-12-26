// Timestamped startup log for the network guard, written to
// ~/.embercode/logs/gateway.log (the same file the CLI watches). The root
// helper runs as root, so the file is created/chowned to the user and opened
// without following symlinks. With EMBERCODE_DEBUG=1 every line is also
// echoed to stderr, so `embercode doctor --net` shows each phase live.
import fs from "node:fs"
import path from "node:path"

export function guardLogPath(home) {
  if (!home) return ""
  return path.join(home, "logs", "gateway.log")
}

export function createGuardLog({ home = "", uid = null, gid = null, debug = false, stderr = null } = {}) {
  const file = guardLogPath(home)
  let dirReady = false
  const ensureDir = () => {
    if (dirReady || !file) return dirReady
    try {
      const dir = path.dirname(file)
      let stat = null
      try {
        stat = fs.lstatSync(dir)
      } catch {
        stat = null
      }
      if (!stat) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
        if (typeof uid === "number") {
          try {
            fs.chownSync(dir, uid, gid ?? uid)
          } catch {
            // not fatal for logging
          }
        }
      } else if (!stat.isDirectory() || stat.isSymbolicLink()) {
        return false
      }
      dirReady = true
    } catch {
      dirReady = false
    }
    return dirReady
  }
  const appendFile = (line) => {
    if (!file || !ensureDir()) return false
    try {
      let stat = null
      try {
        stat = fs.lstatSync(file)
      } catch {
        stat = null
      }
      if (stat && (!stat.isFile() || stat.isSymbolicLink())) return false
      let flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT
      if (fs.constants.O_NOFOLLOW) flags |= fs.constants.O_NOFOLLOW
      const fd = fs.openSync(file, flags, 0o600)
      try {
        fs.writeSync(fd, line + "\n")
        if (!stat && typeof uid === "number") {
          try {
            fs.fchownSync(fd, uid, gid ?? uid)
          } catch {
            // keep logging even without chown
          }
          try {
            fs.fchmodSync(fd, 0o600)
          } catch {
            // keep logging even without chmod
          }
        }
      } finally {
        fs.closeSync(fd)
      }
      return true
    } catch {
      return false
    }
  }
  const writeErr = stderr || ((text) => process.stderr.write(text))
  return {
    file,
    debug: Boolean(debug),
    log(phase, message) {
      const line = `${new Date().toISOString()} [guard] ${String(phase || "guard")}: ${message}`
      const wrote = appendFile(line)
      if (debug) {
        try {
          writeErr(line + "\n")
        } catch {
          // ignore
        }
      }
      return wrote
    }
  }
}

/** Rejects with a clear timeout error if `promise` does not settle in `ms`. */
export function withTimeout(promise, ms, label = "operation", log = null) {
  if (!(Number(ms) > 0)) return Promise.resolve(promise)
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      const err = new Error(`${label} timed out after ${ms}ms`)
      err.timeout = true
      try {
        log?.("timeout", `${label} timed out after ${ms}ms`)
      } catch {
        // ignore
      }
      reject(err)
    }, ms)
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}
