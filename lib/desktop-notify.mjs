// KDE desktop notifications through notify-send (libnotify). Failures are
// silent: a missing notification daemon must never break EmberCode.
import { spawn, spawnSync } from "node:child_process"

function notifyArgs({ summary, body = "", expireMs = 6000, appName = "EmberCode", urgency = "normal" }) {
  const args = ["-a", appName, "-u", urgency, "-t", String(Math.max(0, Number(expireMs) || 0)), String(summary || appName)]
  if (body) args.push(String(body))
  return args
}

export function sendDesktopNotification(options = {}) {
  try {
    const res = spawnSync("notify-send", notifyArgs(options), {
      stdio: "ignore",
      timeout: 4000,
      env: process.env
    })
    return res.status === 0
  } catch {
    return false
  }
}

export function sendDesktopNotificationAsync(options = {}) {
  try {
    const child = spawn("notify-send", notifyArgs(options), {
      stdio: "ignore",
      detached: false,
      env: process.env
    })
    child.on("error", () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}
