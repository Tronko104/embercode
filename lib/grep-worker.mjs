// Runs toolGrep regex matching in a worker thread so a pathological regular
// expression cannot block the main event loop; the caller kills it on timeout.
import fs from "node:fs"
import path from "node:path"
import { parentPort, workerData } from "node:worker_threads"

const SKIP_DIRS = new Set([".git", "node_modules", ".cache", "dist", "build", ".next", "__pycache__", ".turbo"])
const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".zip", ".gz", ".tgz", ".tar", ".apk", ".so", ".o", ".a",
  ".woff", ".woff2", ".ico", ".mp4", ".mp3", ".bin", ".exe", ".class", ".jar"
])
const MAX_MATCHES = 200
const MAX_FILE_BYTES = 1_000_000

function fail(message) {
  return { ok: false, output: message }
}

function run({ cwd, abs, pattern, ignore_case }) {
  let regex
  try {
    regex = new RegExp(pattern, ignore_case ? "i" : "")
  } catch (err) {
    return fail(`invalid regular expression: ${err.message}`)
  }
  const results = []
  const visitFile = (file) => {
    if (results.length >= MAX_MATCHES) return
    if (BINARY_EXT.has(path.extname(file).toLowerCase())) return
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      return
    }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return
    let content
    try {
      content = fs.readFileSync(file, "utf8")
    } catch {
      return
    }
    if (content.includes("\u0000")) return
    const lines = content.split("\n")
    const rel = path.relative(cwd, file) || path.basename(file)
    for (let i = 0; i < lines.length && results.length < MAX_MATCHES; i++) {
      if (regex.test(lines[i])) results.push(`${rel}:${i + 1}: ${lines[i].slice(0, 300)}`)
    }
  }
  const walk = (dir, depth) => {
    if (results.length >= MAX_MATCHES || depth > 12) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (results.length >= MAX_MATCHES) return
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(full, depth + 1)
      } else if (entry.isFile()) {
        visitFile(full)
      }
    }
  }
  const stat = fs.statSync(abs)
  if (stat.isFile()) processFile(abs)
  else walk(abs, 0)

  function processFile(file) {
    if (BINARY_EXT.has(path.extname(file).toLowerCase())) return
    if (stat.size > MAX_FILE_BYTES) return
    let content
    try {
      content = fs.readFileSync(file, "utf8")
    } catch {
      return
    }
    if (content.includes("\u0000")) return
    const rel = path.relative(cwd, file) || path.basename(file)
    const lines = content.split("\n")
    for (let i = 0; i < lines.length && results.length < MAX_MATCHES; i++) {
      if (regex.test(lines[i])) results.push(`${rel}:${i + 1}: ${lines[i].slice(0, 300)}`)
    }
  }

  const suffix = results.length >= MAX_MATCHES ? `\n... (stopped at ${MAX_MATCHES} results)` : ""
  return { ok: true, output: (results.join("\n") || "no results") + suffix }
}

try {
  parentPort.postMessage(run(workerData))
} catch (err) {
  parentPort.postMessage(fail(`search failed: ${err?.message || err}`))
}
