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
    const mark = m.id === config.model ? "*" : " "
    const ctx = m.context ? `${Math.round(m.context / 1000)}k` : "?"
    out(` ${mark} ${m.id.padEnd(32)} ${ctx.padStart(6)}  ${m.name || ""}`)
  }
  out("")
  out(`Current model: ${config.model}. Change it with /model <id> in the TUI or with "model" in ~/.embercode/config.json`)
}

async function cmdHop(guard) {
  if (!guard.active || !guard.rotate) {
    process.stderr.write("embercode: rotation is not available without an active guard\n")
    process.exit(1)
  }
  out("Rotating the WARP tunnel...")
  const res = await guard.rotate({ attempt: 1 })
  if (res?.ok) out(`New IP: ${res.ip}`)
  else {
    process.stderr.write(`embercode: rotation failed: ${res?.error || "unknown reason"}\n`)
    process.exit(1)
  }
}

async function cmdRun(prompt, { config, guard, cwd }) {
  const agent = new Agent({
    config,
    cwd,
    rotateFn: guard.active && guard.rotate ? (opts) => guard.rotate(opts) : null,
    callbacks: {
      onText: (text) => process.stdout.write(text),
      onReasoning: () => {},
      onToolCall: (name, args, desc) => process.stdout.write(`\n[${name}] ${desc}\n`),
      onToolResult: (name, ok, output) => {
        const first = String(output || "").split("\n").slice(0, 4).join("\n")
        process.stdout.write(`${ok ? "ok" : "error"}: ${first}\n`)
      },
      onNotice: (text) => process.stderr.write(`embercode: ${text}\n`),
      // Non-interactive mode: shell commands run only when autoApprove is on.
      askPermission: async ({ description }) => {
        if (config.autoApprove) return "allow"
        process.stderr.write(`embercode: bash denied in run mode: ${description} (set autoApprove in config to allow)\n`)
        return "reject"
      }
    }
  })
  if (!guard.active) process.stderr.write("embercode: network guard is not active\n")
  await agent.runTurn(prompt)
  process.stdout.write("\n")
}

async function readStdin() {
  if (process.stdin.isTTY) return ""
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString("utf8")
}

export async function cliMain(args, ctx = {}) {
  const config = loadConfig()
  const guard = ctx.guard || guardFromEnv({ gateAfter: config.gateAfter })
  const cwd = process.cwd()
  const command = args[0]

  if (command === "--guard-self-test") return selfTest(guard)

  if (command === "models") return cmdModels(config)
  if (command === "hop") return cmdHop(guard)

  if (command === "run") {
    let prompt = args.slice(1).join(" ").trim()
    if (!prompt) prompt = (await readStdin()).trim()
    if (!prompt) {
      process.stderr.write('embercode: usage: embercode run "<prompt>"\n')
      process.exit(1)
    }
    return cmdRun(prompt, { config, guard, cwd })
  }

  let startDir = cwd
  const rest = args.filter((a) => a !== "")
  if (rest.length > 0) {
    const candidate = path.resolve(cwd, rest[0])
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) startDir = candidate
    else {
      process.stderr.write(`embercode: folder not found: ${rest[0]}\n`)
      process.exit(1)
    }
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write("embercode: the interactive TUI needs a terminal. Use: embercode run \"<prompt>\"\n")
    process.exit(1)
  }

  return await runForkTui({ config, guard, cwd: startDir })
}

/** Start the official OpenCode TUI fork inside the guard, with our gateway proxy in front. */
async function runForkTui({ config, guard, cwd }) {
  const binary = process.env.EMBERCODE_FORK_BIN || path.join(appRoot(), "fork", "bin", "embercode")
  if (!fs.existsSync(binary)) {
    process.stderr.write(
      `embercode: the TUI binary is missing (${binary}).\n` +
        `Reinstall EmberCode: bash ${path.join(appRoot(), "scripts", "install.sh")}\n`
    )
    process.exit(1)
  }
  const models = readModelsCache() || FALLBACK_FREE_MODELS
  const base = path.join(dataDir(), "tui")
  const logDir = path.join(dataDir(), "logs")
  try {
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 })
  } catch {
    // not critical
  }
  const logPath = path.join(logDir, "gateway.log")
  const notify = (line) => {
    try {
      fs.appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`)
    } catch {
      // not critical
    }
  }
  let proxy
  try {
    proxy = await startGatewayProxy({ config, guard, cwd, models, notify })
  } catch (err) {
    process.stderr.write(`embercode: cannot start the local gateway proxy: ${err?.message || err}\n`)
    process.exit(1)
  }
  // The fork binary gets the proxy URL through OPENCODE_CONFIG_CONTENT. It
  // always points at 127.0.0.1 inside this same network namespace.
  const configContent = forkConfig({ port: proxy.port, model: config.model, models })
  const proxyURL = configContent.providers.embercode.settings.baseURL
  if (!proxyURL.startsWith("http://127.0.0.1:")) {
    process.stderr.write(`embercode: invalid local gateway URL: ${proxyURL}\n`)
    await proxy.close()
    process.exit(1)
  }
  const env = {
    ...process.env,
    EMBERCODE_IN_GUARD: process.env.EMBERCODE_IN_GUARD || "",
    XDG_DATA_HOME: path.join(base, "data"),
    XDG_STATE_HOME: path.join(base, "state"),
    XDG_CACHE_HOME: path.join(base, "cache"),
    XDG_CONFIG_HOME: path.join(base, "config"),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(configContent),
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "0"
  }
  try {
    fs.mkdirSync(env.XDG_DATA_HOME, { recursive: true, mode: 0o700 })
    fs.mkdirSync(env.XDG_STATE_HOME, { recursive: true, mode: 0o700 })
    fs.mkdirSync(env.XDG_CACHE_HOME, { recursive: true, mode: 0o700 })
    fs.mkdirSync(env.XDG_CONFIG_HOME, { recursive: true, mode: 0o700 })
  } catch {
    // official binary will create them
  }
  const child = spawn(binary, [cwd, "--standalone"], { stdio: "inherit", cwd, env })
  // Ctrl+C reaches the whole process group (including the TUI) from the
  // terminal. The CLI must not exit on Ctrl+C (it would close the proxy while
  // the TUI is still running) and must not forward a second SIGINT to the TUI.
  process.on("SIGINT", () => {})
  process.on("SIGTERM", () => {
    try {
      child.kill("SIGTERM")
    } catch {
      // gone
    }
  })
  const code = await new Promise((resolve) => {
    child.on("error", (err) => {
      process.stderr.write(`embercode: cannot start the TUI: ${err.message}\n`)
      resolve(1)
    })
    child.on("exit", (status, signal) => resolve(status ?? (signal ? 128 : 1)))
  })
  await proxy.close()
  process.exit(code)
}

export { DEFAULT_MODEL, OPENCODE_BASE_URL, saveConfig }

// Run only when started directly (the root helper executes this file inside the
// namespace); importing it from the launcher must not start the CLI.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await cliMain(process.argv.slice(2))
}
