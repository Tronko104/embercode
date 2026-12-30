// EmberCode — shared filesystem locations for the clean-room oobliterated port.
// These mirror the paths used by the reference sidecar so existing data and
// backups stay compatible.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export function configDir() {
  return process.env.EMBERCODE_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "embercode")
}

export function opencodeDataDir() {
  if (process.env.EMBERCODE_DATA_DIR) return path.resolve(process.env.EMBERCODE_DATA_DIR)
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "opencode")
}

export function sessionBackupsDir() {
  return process.env.EMBERCODE_SESSION_BACKUPS || path.join(opencodeDataDir(), "session-backups")
}

export function sessionBackupMarkerDir() {
  // Original quick-reset/auto-resume markers live beside the backup directory.
  return path.dirname(sessionBackupsDir())
}

export function licenseFile() {
  return process.env.EMBERCODE_LICENSE_FILE || path.join(opencodeDataDir(), "license.json")
}

export function fingerprintFile() {
  return process.env.EMBERCODE_FINGERPRINT_FILE || path.join(opencodeDataDir(), "olliecode-fingerprint.json")
}

export function downloadsDir() {
  return process.env.EMBERCODE_DOWNLOADS_DIR || path.join(os.homedir(), "Downloads")
}

export function wireDataDir() {
  if (process.env.WIRE_DATA_DIR) return path.resolve(process.env.WIRE_DATA_DIR)
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "embercode", "wire")
}

export function wireBaseUrl() {
  const port = process.env.WIRE_PORT || "8128"
  return `http://127.0.0.1:${port}`
}

export function writeJsonAtomic(file, value, { mode } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), mode ? { encoding: "utf8", mode } : "utf8")
  fs.renameSync(tmp, file)
}
