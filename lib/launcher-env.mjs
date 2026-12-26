import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { dataDir, appRoot } from "./config.mjs"
import { sha256Buffer, verifyWgcfFile, wgcfAssetName, wgcfDownloadUrl } from "./wgcf.mjs"

export const ROOT = appRoot()
export const HELPER_DIR = "/usr/local/libexec/embercode"
export const HELPER_FILES = ["root-helper.mjs", "root-net.mjs", "root-control.mjs", "guard-update.mjs", "oauth-forward.mjs", "oauth-relay.mjs", "guard-sec.mjs", "guard-log.mjs", "warp.mjs", "vpngate.mjs", "riseup.mjs", "burned-cache.mjs", "last-egress.mjs", "quota-search.mjs", "load-budget.mjs", "exit-pool.mjs", "egress-check.mjs", "wgcf.mjs"]

export function fail(message, code = 1) {
  process.stderr.write(`embercode: ${message}\n`)
  process.exit(code)
}

export function which(cmd) {
  const res = spawnSync("bash", ["-c", `command -v ${JSON.stringify(cmd)}`], { encoding: "utf8" })
  const out = (res.stdout || "").trim().split("\n")[0]
  return res.status === 0 && out ? out : null
}

export function isTrustedFile(file) {
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile()) return false
    if (stat.uid !== 0) return false
    if ((stat.mode & 0o022) !== 0) return false
    return true
  } catch {
    return false
  }
}

/** Checks that the root helper installation is root-owned and not user-writable. */
export function checkRootHelper(dir = HELPER_DIR) {
  const problems = []
  let dirStat = null
  try {
    dirStat = fs.lstatSync(dir)
  } catch {
    problems.push(`${dir} does not exist`)
    return { ok: false, problems, dir }
  }
  if (!dirStat.isDirectory()) problems.push(`${dir} is not a directory`)
  else {
    if (dirStat.uid !== 0) problems.push(`${dir} is not owned by root`)
    if ((dirStat.mode & 0o022) !== 0) problems.push(`${dir} is writable by group or others`)
  }
  for (const name of HELPER_FILES) {
    const file = path.join(dir, name)
    if (!isTrustedFile(file)) {
      let exists = false
      try {
        fs.lstatSync(file)
        exists = true
      } catch {
        exists = false
      }
      problems.push(exists ? `${file} is not root-owned or is writable by group or others` : `${file} is missing`)
    }
  }
  return { ok: problems.length === 0, problems, dir }
}

/** Node binary used to run the root helper: only a root-owned, non-writable binary. */
export function trustedNode() {
  for (const candidate of [process.execPath, "/usr/bin/node", "/usr/local/bin/node"]) {
    if (candidate && isTrustedFile(candidate)) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK)
        return candidate
      } catch {
        // not executable
      }
    }
  }
  return null
}

export function wgcfPathOnDisk() {
  return path.join(ROOT, "bin", "wgcf")
}

export async function ensureWgcf() {
  const binPath = wgcfPathOnDisk()
  if (fs.existsSync(binPath)) {
    try {
      verifyWgcfFile(binPath)
      return binPath
    } catch (err) {
      process.stderr.write(`embercode: existing wgcf failed verification (${err.message}), downloading it again\n`)
    }
  }
  const archName = wgcfAssetName()
  const url = wgcfDownloadUrl()
  process.stderr.write(`embercode: downloading wgcf ${archName} (verified with pinned SHA-256)...\n`)
  const res = await fetch(url, { signal: AbortSignal.timeout(120000), redirect: "follow" })
  if (!res.ok) throw new Error(`download wgcf HTTP ${res.status}`)
  const buffer = Buffer.from(await res.arrayBuffer())
  const actual = sha256Buffer(buffer)
  const tmp = `${binPath}.download-${process.pid}`
  fs.mkdirSync(path.dirname(binPath), { recursive: true })
  fs.writeFileSync(tmp, buffer, { mode: 0o755 })
  try {
    verifyWgcfFile(tmp)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
  fs.chmodSync(tmp, 0o755)
  fs.renameSync(tmp, binPath)
  process.stderr.write(`embercode: wgcf ready (${buffer.length} bytes, sha256 ${actual})\n`)
  return binPath
}

// ensureWgcf is async: doctor needs the synchronous version.
export function ensureWgcfSync() {
  const binPath = wgcfPathOnDisk()
  if (fs.existsSync(binPath)) {
    try {
      verifyWgcfFile(binPath)
      return binPath
    } catch {
      // Corrupted or outdated binary: remove it and download a verified copy.
      try {
        fs.rmSync(binPath, { force: true })
      } catch {
        // the copy below overwrites a writable file anyway
      }
    }
  }
  const tmpDir = path.join(dataDir(), `wgcf-download-${process.pid}`)
  fs.mkdirSync(tmpDir, { recursive: true })
  const tmpFile = path.join(tmpDir, "wgcf")
  try {
    const dl = spawnSync("curl", ["-fsSL", "--max-time", "120", "-o", tmpFile, wgcfDownloadUrl()], { encoding: "utf8" })
    if (dl.status !== 0) throw new Error("wgcf download failed")
    const actual = verifyWgcfFile(tmpFile)
    fs.mkdirSync(path.dirname(binPath), { recursive: true })
    fs.copyFileSync(tmpFile, binPath)
    fs.chmodSync(binPath, 0o755)
    void actual
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  return binPath
}

export function checkDeps({ autoFix = true } = {}) {
  const problems = []
  const missing = {}
  for (const cmd of ["ip", "wg", "sudo"]) {
    const found = which(cmd)
    if (!found) {
      problems.push(`missing command \`${cmd}\``)
      missing[cmd] = true
    } else missing[cmd] = found
  }
  let wgcfPath = wgcfPathOnDisk()
  let wgcfOk = fs.existsSync(wgcfPath)
  if (wgcfOk) {
    try {
      verifyWgcfFile(wgcfPath)
    } catch (err) {
      wgcfOk = false
      problems.push(`wgcf verification failed: ${err.message}`)
    }
  }
  if (!wgcfOk && autoFix) {
    try {
      wgcfPath = ensureWgcfSync()
      wgcfOk = true
    } catch (err) {
      problems.push(`wgcf not available: ${err?.message || err}`)
    }
  } else if (!wgcfOk) {
    problems.push("wgcf not found in bin/wgcf")
  }
  return { problems, missing, wgcfPath, wgcfOk }
}
