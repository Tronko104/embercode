// Shared gateway status file: the proxy writes it and the fork TUI footer reads
// it to show IP rotations, tunnel recovery and the current exit IP.
import fs from "node:fs"
import path from "node:path"
import { dataDir } from "./config.mjs"

export function statusFilePath() {
  if (process.env.EMBERCODE_STATUS_FILE) return process.env.EMBERCODE_STATUS_FILE
  return path.join(dataDir(), "logs", "gateway-status.json")
}

export function writeStatusFile(status, file = statusFilePath()) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const payload = {
      text: "",
      ip: "",
      via: "WARP",
      error: "",
      at: Date.now(),
      ...status
    }
    fs.writeFileSync(file, JSON.stringify(payload) + "\n", { mode: 0o600 })
  } catch {
    // status file is best effort: never break a request for it
  }
}
