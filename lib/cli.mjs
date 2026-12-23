import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"
import { loadConfig, saveConfig, appRoot, dataDir, DEFAULT_MODEL, FALLBACK_FREE_MODELS } from "./config.mjs"
import { listModels, OPENCODE_BASE_URL, readModelsCache } from "./provider.mjs"
import { Agent, newProjectId, newSessionId } from "./agent.mjs"
import { Tui } from "./tui.mjs"
import { checkWarpReachable, egressInfo, egressLeaks } from "./warp.mjs"
import { guardFromEnv } from "./guard-ctx.mjs"
import { startGatewayProxy, forkConfig } from "./gateway-proxy.mjs"
import { writeStatusFile } from "./status.mjs"

function version() {
  try {
    return fs.readFileSync(path.join(appRoot(), "VERSION"), "utf8").trim()
  } catch {
    return "0.0.0"
  }
}

function out(line = "") {
  process.stdout.write(line + "\n")
}

async function selfTest(guard) {
  const baseline = (process.env.EMBERCODE_HOST_IPS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  let info
  try {
    info = await egressInfo()
  } catch (err) {
    out(`FAIL egress IP: ${err?.message || err}`)
    process.exit(1)
  }
  if (!info.ipv4 && !info.ipv6) {
    out("FAIL egress IP: no echo service answered")
    process.exit(1)
  }
  const leaks = egressLeaks(info, baseline)
  const leak = leaks.length > 0
  out(`Egress IP inside the guard: IPv4 ${info.ipv4 || "none"}, IPv6 ${info.ipv6 || "none"}`)
  out(`Home IP baseline (before tunnel): ${baseline.join(", ") || "unknown"}`)
  out(`IP leak: ${leak ? `YES (FAIL): ${leaks.join(", ")}` : "no"}`)
  let reach = { ok: false, status: 0 }
  try {
    reach = await checkWarpReachable()
  } catch (err) {
    out(`OpenCode gateway: unreachable (${err?.message || err})`)
  }
  if (reach.status) out(`Gateway OpenCode: HTTP ${reach.status}`)
  const ok = !leak && Boolean(info.ipv4) && reach.ok
  out(ok ? "Guard OK: traffic exits through the tunnel and the gateway answers." : "FAIL: guard is not reliable.")
  process.exit(ok ? 0 : 1)
}

async function cmdModels(config) {
  const { models, source } = await listModels()
  out(`Available free models (${source}):`)
  for (const m of models) {
    const ctx = m.context ? `${Math.round(m.context / 1000)}k` : "?"
    out(` ${m.id.padEnd(32)} ${ctx.padStart(6)}  ${m.name || ""}`)
  }
  out("")
  out(`Current model: ${config.model}. Change it with /model <id> in the TUI or with "model" in ~/.embercode/config.json`)
}
