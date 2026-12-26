// Host-side EmberCode updater for the root guard helper.
//
// The guarded CLI runs inside a network namespace whose WARP exit can break DNS
// (for example github.com returns EAI_AGAIN). The root helper keeps running on
// the host network, so it downloads, verifies and installs the EmberCode update
// there, updates its own root-owned modules from the same verified archive, and
// returns a clear result over the control socket. No sudo prompt is needed.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { spawnSync } from "node:child_process"
import { makeRootDir, resolveTrustedBin, SAFE_PATH } from "./guard-sec.mjs"

export const VERSION_URL = "https://raw.githubusercontent.com/Tronko104/embercode/main/VERSION"
export const UPDATE_REPO = "Tronko104/embercode"

export function isValidVersion(version) {
  return typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version)
}

export function archiveUrls(version) {
  return [
    `https://github.com/${UPDATE_REPO}/archive/refs/tags/v${version}.tar.gz`,
    `https://codeload.github.com/${UPDATE_REPO}/tar.gz/refs/tags/v${version}`
  ]
}

export function releaseUrls(version) {
  return [
    `https://github.com/${UPDATE_REPO}/releases/download/v${version}/embercode-linux-x64`,
    `https://github.com/${UPDATE_REPO}/releases/download/v${version}/embercode-linux-x64.sha256`,
    `https://github.com/${UPDATE_REPO}/archive/refs/tags/v${version}.tar.gz`
  ]
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function shortText(text, max = 220) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
}

/** Clear one-line cause for a failed download or version check. */
export function networkErrorReason(err) {
  const cause = err?.cause
  const code = String(err?.code || cause?.code || "").toUpperCase()
  const message = String(err?.message || err || "")
  const causeMessage = String(cause?.message || "")
  const all = `${code} ${message} ${causeMessage}`
  const http = /\bHTTP\s+(\d{3})\b/i.exec(message) || /\bHTTP\s+(\d{3})\b/i.exec(all)
  if (http) return `GitHub returned HTTP ${http[1]}`
  if (/ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED/i.test(all)) return "DNS lookup failed (cannot resolve GitHub)"
  if (/ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|TimeoutError|timed out|aborted/i.test(all)) return "the connection timed out"
  if (/ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ENETDOWN|Failed to connect/i.test(all)) {
    return "cannot connect to GitHub"
  }
  return shortText(message || causeMessage || "unknown network error")
}

async function fetchWithRetries(fetchImpl, url, options = {}) {
  const { method = "GET", retries = 3, timeoutMs = 30000, delayMs = 1000, onResponse } = options
  let lastError = null
  for (let attempt = 1; attempt <= retries; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetchImpl(url, {
        method,
        redirect: "follow",
        headers: { "user-agent": "embercode" },
        signal: controller.signal
      })
      clearTimeout(timer)
      if (!res || !res.ok) {
        const status = res?.status ?? "error"
        const error = new Error(`GitHub returned HTTP ${status}`)
        error.status = status
        // 4xx answers (other than 429) will not improve with a retry.
        if (typeof status === "number" && status >= 400 && status < 500 && status !== 429) throw error
        lastError = error
      } else {
        if (onResponse) return await onResponse(res)
        return res
      }
    } catch (err) {
      clearTimeout(timer)
      lastError = err
      const status = err?.status
      if (typeof status === "number" && status >= 400 && status < 500 && status !== 429) break
    }
    if (attempt < retries) await sleep(delayMs)
  }
  throw lastError || new Error("unknown network error")
}

export async function fetchLatestVersionOnHost({ fetchImpl = fetch, url = VERSION_URL, retries = 3, delayMs = 500, timeoutMs = 15000 } = {}) {
  try {
    const res = await fetchWithRetries(fetchImpl, url, { retries, delayMs, timeoutMs })
    const text = String(await res.text()).trim().replace(/^v/i, "")
    if (!isValidVersion(text)) throw new Error("the version file is not valid")
    return text
  } catch (err) {
    throw new Error(
      `could not check for EmberCode updates: ${networkErrorReason(err)}. Check your internet connection, then run /update again.`,
      { cause: err }
    )
  }
}

export async function releaseReadyOnHost(version, { fetchImpl = fetch, retries = 2, delayMs = 500, timeoutMs = 15000 } = {}) {
  if (!isValidVersion(version)) return false
  for (const url of releaseUrls(version)) {
    try {
      const res = await fetchWithRetries(fetchImpl, url, {
        method: "HEAD",
        retries,
        delayMs,
        timeoutMs
      })
      if (!res || !res.ok) return false
    } catch {
      return false
    }
  }
  return true
}

export async function downloadArchive(version, { fetchImpl = fetch, urls = archiveUrls(version), retries = 3, delayMs = 1000, timeoutMs = 60000, maxBytes = 64 * 1024 * 1024 } = {}) {
  if (!isValidVersion(version)) throw new Error(`invalid EmberCode version: ${version}`)
  let lastError = null
  for (const url of urls) {
    try {
      const buffer = await fetchWithRetries(fetchImpl, url, {
        retries,
        delayMs,
        timeoutMs,
        onResponse: async (res) => {
          const length = Number(res.headers?.get?.("content-length") || 0)
          if (length > maxBytes) throw new Error("the update archive is too large")
          const bytes = Buffer.from(await res.arrayBuffer())
          if (bytes.length === 0) throw new Error("GitHub returned an empty update archive")
          if (bytes.length > maxBytes) throw new Error("the update archive is too large")
          if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
            throw new Error("GitHub returned an invalid update archive")
          }
          return bytes
        }
      })
      return buffer
    } catch (err) {
      lastError = err
    }
  }
  throw new Error(
    `could not download EmberCode v${version} from GitHub: ${networkErrorReason(lastError)}. Check your internet connection, then run /update again. EmberCode was not changed.`,
    { cause: lastError }
  )
}

function runTool(bin, args, options = {}) {
  const res = spawnSync(bin, args, {
    encoding: "utf8",
    timeout: options.timeoutMs || 60000,
    maxBuffer: options.maxBuffer || 16 * 1024 * 1024,
    env: options.env
  })
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    error: res.error
  }
}

function validateArchiveEntries(tarBin, archive) {
  const listing = runTool(tarBin, ["-tzf", archive], { timeoutMs: 60000 })
  if (listing.status !== 0) {
    throw new Error("the downloaded update archive is not a valid tar.gz file")
  }
  const entries = listing.stdout.split("\n").filter(Boolean)
  if (entries.length === 0) throw new Error("the downloaded update archive is empty")
  for (const entry of entries) {
    if (!entry.startsWith("embercode-main/") || entry.includes("\0")) {
      throw new Error("the downloaded update archive has an unexpected layout")
    }
    const parts = entry.split("/")
    if (parts.some((part) => part === ".." || part === ".")) {
      throw new Error("the downloaded update archive has an unsafe path")
    }
  }
  const verbose = runTool(tarBin, ["-tvzf", archive], { timeoutMs: 60000 })
  if (verbose.status !== 0) throw new Error("the downloaded update archive is not readable")
  for (const line of verbose.stdout.split("\n")) {
    if (!line) continue
    // Reject links and device entries: the update only needs regular files and folders.
    if (/^[lhcbps]/.test(line)) throw new Error("the downloaded update archive contains an unsupported entry type")
  }
}

function chmodTreeForUser(root) {
  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    const stat = fs.lstatSync(current)
    if (stat.isSymbolicLink()) throw new Error("the update archive contains a symbolic link")
    if (stat.isDirectory()) {
      fs.chmodSync(current, 0o755)
      for (const name of fs.readdirSync(current)) stack.push(path.join(current, name))
    } else if (stat.isFile()) {
      fs.chmodSync(current, stat.mode & 0o111 ? 0o755 : 0o644)
    } else {
      throw new Error("the update archive contains an unsupported file type")
    }
  }
}

function helperFileList(sourceRoot) {
  const script = fs.readFileSync(path.join(sourceRoot, "scripts", "install-root-helper.sh"), "utf8")
  const match = /^FILES="([^"]+)"/m.exec(script)
  if (!match) return []
  return match[1].split(/\s+/).filter(Boolean)
}

function validateHelperDir(helperDir, ownerUid) {
  if (!helperDir || !path.isAbsolute(helperDir)) throw new Error("invalid root helper folder")
  const base = path.basename(helperDir)
  if (base !== "embercode") throw new Error("invalid root helper folder: the path must end with embercode")
  if (["/", "/usr", "/usr/local", "/bin", "/etc", "/home", "/root", "/var", "/opt", "/tmp"].includes(helperDir)) {
    throw new Error("invalid root helper folder")
  }
  try {
    const stat = fs.lstatSync(helperDir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("invalid root helper folder: not a real folder")
    if (stat.uid !== ownerUid) throw new Error("invalid root helper folder: unexpected owner")
    if ((stat.mode & 0o022) !== 0) throw new Error("invalid root helper folder: writable by group or others")
  } catch (err) {
    if (err?.code !== "ENOENT") throw err
  }
}

/**
 * Copies the root-owned helper modules from a root-owned, root-extracted
 * source tree into the installed helper folder. Files are replaced atomically;
 * stale modules are removed so the folder matches FILES.
 */
export function updateHelperFiles(sourceRoot, helperDir, { ownerUid = typeof process.getuid === "function" ? process.getuid() : 0 } = {}) {
  validateHelperDir(helperDir, ownerUid)
  const files = helperFileList(sourceRoot)
  if (files.length === 0) throw new Error("the update archive has no root helper file list")
  const valid = /^[A-Za-z0-9._-]+\.mjs$/
  for (const name of files) {
    if (!valid.test(name)) throw new Error(`invalid root helper file name in archive: ${name}`)
  }
  const contents = new Map()
  for (const name of files) {
    const src = path.join(sourceRoot, "lib", name)
    let stat
    try {
      stat = fs.lstatSync(src)
    } catch {
      throw new Error(`the update archive is missing root helper module ${name}`)
    }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`unsafe root helper source file: ${name}`)
    if (stat.size > 8 * 1024 * 1024) throw new Error(`root helper source file is too large: ${name}`)
    contents.set(name, fs.readFileSync(src))
  }
  fs.mkdirSync(helperDir, { recursive: true, mode: 0o755 })
  fs.chmodSync(helperDir, 0o755)
  const changed = []
  for (const [name, buffer] of contents) {
    const target = path.join(helperDir, name)
    let current = null
    try {
      if (fs.lstatSync(target).isFile()) current = fs.readFileSync(target)
    } catch {
      current = null
    }
    if (current && crypto.createHash("sha256").update(current).digest("hex") === crypto.createHash("sha256").update(buffer).digest("hex")) {
      continue
    }
    const tmp = path.join(helperDir, `.${name}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`)
    try {
      fs.writeFileSync(tmp, buffer, { mode: 0o644, flag: "wx" })
      if (ownerUid === 0 && typeof process.getuid === "function" && process.getuid() === 0) fs.chownSync(tmp, 0, 0)
      fs.chmodSync(tmp, 0o644)
      fs.renameSync(tmp, target)
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true })
      } catch {
        // best effort cleanup
      }
      throw err
    }
    changed.push(name)
  }
  for (const name of fs.readdirSync(helperDir)) {
    if (!name.endsWith(".mjs")) continue
    if (files.includes(name)) continue
    try {
      fs.rmSync(path.join(helperDir, name), { force: true })
    } catch {
      // best effort cleanup
    }
  }
  let version = ""
  try {
    version = fs.readFileSync(path.join(sourceRoot, "VERSION"), "utf8").trim()
  } catch {
    version = ""
  }
  if (version) {
    const marker = path.join(helperDir, ".version")
    let current = null
    try {
      current = fs.readFileSync(marker, "utf8").trim()
    } catch {
      current = null
    }
    if (current !== version) {
      const tmp = path.join(helperDir, `.version.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`)
      try {
        fs.writeFileSync(tmp, `${version}\n`, { mode: 0o644, flag: "wx" })
        if (ownerUid === 0 && typeof process.getuid === "function" && process.getuid() === 0) fs.chownSync(tmp, 0, 0)
        fs.chmodSync(tmp, 0o644)
        fs.renameSync(tmp, marker)
      } catch (err) {
        try {
          fs.rmSync(tmp, { force: true })
        } catch {
          // best effort cleanup
        }
        throw err
      }
      changed.push(".version")
    }
  }
  if (ownerUid === 0 && typeof process.getuid === "function" && process.getuid() === 0) {
    try {
      fs.chownSync(helperDir, 0, 0)
    } catch {
      // folder ownership is checked by the launcher
    }
  }
  return { files, changed, updated: changed.length > 0 }
}

function summarizeInstallFailure(result) {
  const raw = `${result?.stderr || ""}\n${result?.stdout || ""}`
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^curl: \(\d+\)/.test(line) && !/^gzip:/.test(line) && !/^tar:/.test(line))
  const last = lines.slice(-3).join(" | ")
  if (result?.error?.message) return shortText(result.error.message)
  if (result?.signal) return `the installer was stopped by signal ${result.signal}`
  if (last) return shortText(last, 300)
  if (result?.status !== undefined) return `the installer exited with code ${result.status}`
  return "the installer stopped without an error message"
}

/**
 * Runs the complete update on the host network: download, archive checks,
 * extraction in a root-owned folder, user install as the normal user, and
 * atomic update of the root helper modules.
 */
export async function runGuardUpdate(options) {
  const {
    version,
    uid,
    gid,
    user,
    userHome,
    helperDir,
    tmpBase,
    fetchImpl = fetch,
    run = spawnSync,
    setprivBin,
    bashBin,
    tarBin,
    retries = 3,
    delayMs = 1000,
    timeoutMs = 60000,
    installTimeoutMs = 15 * 60 * 1000
  } = options || {}
  if (!isValidVersion(version)) throw new Error(`invalid EmberCode version: ${version}`)
  if (!userHome || !path.isAbsolute(userHome)) throw new Error("invalid user home folder")
  if (!helperDir) throw new Error("missing root helper folder")
  const tar = tarBin || resolveTrustedBin("tar")
  if (!tar) throw new Error("tar is required to update EmberCode")
  const bash = bashBin || resolveTrustedBin("bash")
  if (!bash) throw new Error("bash is required to update EmberCode")
  if (uid !== 0 && !setprivBin) {
    // Direct tests run as the current user; production passes setpriv.
    if (typeof process.getuid === "function" && uid !== process.getuid()) throw new Error("setpriv is required to install EmberCode as the user")
  }
  const ownerUid = typeof process.getuid === "function" ? process.getuid() : 0
  const workDir = makeRootDir("embercode-update-", 0o700, tmpBase, ownerUid)
  try {
    const archive = await downloadArchive(version, { fetchImpl, retries, delayMs, timeoutMs })
    const archivePath = path.join(workDir, "main.tar.gz")
    fs.writeFileSync(archivePath, archive, { mode: 0o600, flag: "wx" })
    validateArchiveEntries(tar, archivePath)
    const extractDir = path.join(workDir, "src")
    fs.mkdirSync(extractDir, { mode: 0o700 })
    const extract = runTool(tar, ["-xzf", archivePath, "-C", extractDir, "--strip-components=1", "--no-same-owner", "--no-same-permissions"], {
      timeoutMs: 120000
    })
    if (extract.status !== 0) {
      throw new Error(
        `could not unpack the EmberCode v${version} update archive: ${shortText(extract.stderr || extract.stdout || extract.error?.message || "tar error")}. EmberCode was not changed.`
      )
    }
    let archiveVersion = ""
    try {
      archiveVersion = fs.readFileSync(path.join(extractDir, "VERSION"), "utf8").trim()
    } catch {
      throw new Error("the update archive does not contain a VERSION file. EmberCode was not changed.")
    }
    if (archiveVersion !== version) {
      throw new Error(`the update archive VERSION does not match v${version}. EmberCode was not changed.`)
    }
    const installScript = path.join(extractDir, "scripts", "install.sh")
    if (!fs.existsSync(installScript)) throw new Error("the update archive does not contain scripts/install.sh. EmberCode was not changed.")

    fs.chmodSync(workDir, 0o755)
    chmodTreeForUser(extractDir)

    const dest = path.join(userHome, ".local", "share", "embercode")
    const env = {
      PATH: SAFE_PATH,
      HOME: userHome,
      USER: user || "user",
      LOGNAME: user || "user",
      LANG: "C.UTF-8",
      EMBERCODE_INSTALL_DIR: dest,
      EMBERCODE_BIN_DIR: path.join(userHome, ".local", "bin")
    }
    const installArgs = [installScript]
    let command = bash
    let args = installArgs
    if (setprivBin) {
      command = setprivBin
      args = ["--reuid", String(uid), "--regid", String(gid), "--init-groups", bash, installScript]
    }
    const result = run(command, args, {
      cwd: extractDir,
      env,
      encoding: "utf8",
      timeout: installTimeoutMs,
      maxBuffer: 8 * 1024 * 1024
    })
    if (!result || result.status !== 0) {
      throw new Error(
        `EmberCode v${version} install failed: ${summarizeInstallFailure(result)}. EmberCode was not changed or is still on the previous version. Run /update again.`
      )
    }
    let installedVersion = ""
    try {
      installedVersion = fs.readFileSync(path.join(dest, "VERSION"), "utf8").trim()
    } catch {
      installedVersion = ""
    }
    if (installedVersion !== version) {
      throw new Error(
        `installed version check failed: expected v${version}, found ${installedVersion ? `v${installedVersion}` : "no VERSION in " + dest}. Run /update again.`
      )
    }
    const helper = updateHelperFiles(extractDir, helperDir, { ownerUid: options.helperOwnerUid ?? ownerUid })
    return { version: installedVersion, helperUpdated: helper.updated, helperFiles: helper.changed }
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true })
    } catch {
      // best effort cleanup
    }
  }
}

export function createUpdateRunner(config) {
  let running = false
  return {
    async update(version) {
      if (running) throw new Error("an EmberCode update is already running")
      running = true
      try {
        return await runGuardUpdate({ ...config, version })
      } finally {
        running = false
      }
    },
    check: () =>
      fetchLatestVersionOnHost({
        fetchImpl: config.fetchImpl,
        retries: config.retries,
        delayMs: config.delayMs,
        timeoutMs: config.timeoutMs
      }),
    ready: (version) =>
      releaseReadyOnHost(version, {
        fetchImpl: config.fetchImpl,
        retries: config.retries,
        delayMs: config.delayMs,
        timeoutMs: config.timeoutMs
      })
  }
}
