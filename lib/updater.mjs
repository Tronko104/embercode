// EmberCode self-update helpers (/update and the startup version check).
// This module only ever touches EmberCode: it reads the EmberCode VERSION from
// GitHub, downloads the EmberCode main tarball and runs EmberCode's installer.
// It never downloads or installs OpenCode.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { spawnSync } from "node:child_process"

export const VERSION_URL = "https://raw.githubusercontent.com/Tronko104/embercode/main/VERSION"
export const TARBALL_URL = "https://github.com/Tronko104/embercode/archive/refs/heads/main.tar.gz"
export const DEFAULT_HELPER_DIR = "/usr/local/libexec/embercode"

export function parseVersion(version) {
  const clean = String(version ?? "").trim().replace(/^v/i, "")
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(clean)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3] || 0)]
}

export function isNewerVersion(candidate, current) {
  const a = parseVersion(candidate)
  const b = parseVersion(current)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true
    if (a[i] < b[i]) return false
  }
  return false
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms)
  return undefined
}

export async function fetchLatestVersion({ fetchImpl = fetch, url = VERSION_URL, timeoutMs = 8000 } = {}) {
  let res
  try {
    res = await fetchImpl(url, { signal: timeoutSignal(timeoutMs), cache: "no-store" })
  } catch (err) {
    throw new Error(`network error: ${err?.message || err}`)
  }
  if (!res || !res.ok) throw new Error(`version check failed: HTTP ${res?.status ?? "error"}`)
  const text = String(await res.text()).trim().replace(/^v/i, "")
  if (!/^\d+(\.\d+){1,2}$/.test(text)) throw new Error("version check failed: invalid version")
  return text
}

export async function checkForUpdate({ currentVersion, ...options } = {}) {
  try {
    const latest = await fetchLatestVersion(options)
    return { available: isNewerVersion(latest, currentVersion), latest, error: null }
  } catch (err) {
    return { available: false, latest: null, error: err?.message || String(err) }
  }
}

// Reads the helper file list from scripts/install-root-helper.sh so /update
// knows exactly which root-owned modules have to be reinstalled.
export function helperFiles(sourceRoot) {
  try {
    const script = fs.readFileSync(path.join(sourceRoot, "scripts", "install-root-helper.sh"), "utf8")
    const match = /^FILES="([^"]+)"/m.exec(script)
    if (!match) return []
    return match[1].split(/\s+/).filter(Boolean)
  } catch {
    return []
  }
}

function sha256File(file) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
  } catch {
    return null
  }
}

// True when the root helper is missing, its installed version marker differs,
// a required module is missing or differs, or a stale module is left behind.
export function helperNeedsUpdate(sourceRoot, helperDir = DEFAULT_HELPER_DIR) {
  const files = helperFiles(sourceRoot)
  if (files.length === 0) return false
  try {
    if (!fs.statSync(helperDir).isDirectory()) return true
  } catch {
    return true
  }
  let expectedVersion = ""
  try {
    expectedVersion = fs.readFileSync(path.join(sourceRoot, "VERSION"), "utf8").trim()
  } catch {
    expectedVersion = ""
  }
  if (expectedVersion) {
    const installedVersion = (() => {
      try {
        return fs.readFileSync(path.join(helperDir, ".version"), "utf8").trim()
      } catch {
        return ""
      }
    })()
    if (installedVersion !== expectedVersion) return true
  }
  for (const name of files) {
    const next = sha256File(path.join(sourceRoot, "lib", name))
    if (!next) continue
    const installed = sha256File(path.join(helperDir, name))
    if (installed !== next) return true
  }
  for (const name of fs.readdirSync(helperDir)) {
    if (name.endsWith(".mjs") && !files.includes(name)) return true
  }
  return false
}

function defaultRun(cmd, args, options) {
  return spawnSync(cmd, args, options)
}

export async function performUpdate({
  currentVersion,
  fetchImpl = fetch,
  run = defaultRun,
  env = process.env,
  installDir,
  helperDir = DEFAULT_HELPER_DIR,
  tarballUrl = TARBALL_URL,
  tmpRoot = os.tmpdir(),
  log = () => {}
} = {}) {
  const dest = installDir || env.EMBERCODE_INSTALL_DIR || path.join(env.HOME || os.homedir(), ".local/share/embercode")
  let tmp = null
  try {
    log("downloading EmberCode main tarball...")
    let res
    try {
      res = await fetchImpl(tarballUrl, { signal: timeoutSignal(60000) })
    } catch (err) {
      throw new Error(`download failed (no network?): ${err?.message || err}`)
    }
    if (!res || !res.ok) throw new Error(`download failed: HTTP ${res?.status ?? "error"}`)
    let buffer
    try {
      buffer = Buffer.from(await res.arrayBuffer())
    } catch (err) {
      throw new Error(`download failed: ${err?.message || err}`)
    }
    if (buffer.length === 0) throw new Error("download failed: empty archive")

    tmp = fs.mkdtempSync(path.join(tmpRoot, "embercode-update-"))
    const archive = path.join(tmp, "main.tar.gz")
    fs.writeFileSync(archive, buffer)
    const extractDir = path.join(tmp, "src")
    fs.mkdirSync(extractDir)
    const tar = run("tar", ["-xzf", archive, "-C", extractDir], { encoding: "utf8" })
    if (!tar || tar.status !== 0) {
      throw new Error(`extract failed: ${String(tar?.stderr || tar?.error?.message || "tar error").trim()}`)
    }
    const rootName = fs
      .readdirSync(extractDir)
      .find((name) => fs.existsSync(path.join(extractDir, name, "scripts", "install.sh")))
    if (!rootName) throw new Error("extract failed: install script not found in the archive")
    const sourceRoot = path.join(extractDir, rootName)
    let expectedVersion
    try {
      expectedVersion = fs.readFileSync(path.join(sourceRoot, "VERSION"), "utf8").trim()
    } catch {
      throw new Error("extract failed: VERSION not found in the archive")
    }

    log(`installing EmberCode v${expectedVersion}...`)
    const install = run("bash", [path.join(sourceRoot, "scripts", "install.sh")], {
      env: { ...env, EMBERCODE_INSTALL_DIR: dest },
      stdio: "inherit"
    })
    if (!install || install.status !== 0) {
      throw new Error(`install failed${install?.status !== undefined ? ` (exit ${install.status})` : ""}`)
    }

    let helperUpdated = false
    let helperWarning = null
    if (helperNeedsUpdate(sourceRoot, helperDir)) {
      log("updating the EmberCode root helper...")
      const helper = run("sudo", ["bash", path.join(sourceRoot, "scripts", "install-root-helper.sh")], { stdio: "inherit" })
      if (!helper || helper.status !== 0) {
        helperWarning =
          "EmberCode files updated, but the root helper was not updated: run sudo ~/.local/share/embercode/scripts/install-root-helper.sh"
      } else {
        helperUpdated = true
      }
    }

    let installedVersion = ""
    try {
      installedVersion = fs.readFileSync(path.join(dest, "VERSION"), "utf8").trim()
    } catch {
      installedVersion = ""
    }
    if (installedVersion !== expectedVersion) {
      throw new Error(
        `installed version check failed: expected v${expectedVersion}, found ${installedVersion ? `v${installedVersion}` : "no VERSION in " + dest}`
      )
    }
    return {
      ok: true,
      version: installedVersion,
      previous: currentVersion || null,
      helperUpdated,
      helperWarning
    }
  } finally {
    if (tmp) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        // best effort cleanup
      }
    }
  }
}
