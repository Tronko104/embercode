import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import os from "node:os"
import { dataDir, appRoot, configPath, loadConfig } from "./config.mjs"

const ROOT = appRoot()
const VERSION = (() => {
  try {
    return fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim()
  } catch {
    return "0.0.0"
  }
})()

const HELP = `embercode ${VERSION} - terminal coding agent with a network guard

Usage:
  embercode [folder]              open the interactive agent (TUI) in the folder
  embercode run "<prompt>"        run one task and print the result
  embercode models                list available free models
  embercode doctor                check dependencies, guard and configuration
  embercode hop                   change the guard IP (rotate the WARP tunnel)
  embercode help                  this help
  embercode --version             version

Every command that talks to the model runs inside an isolated network namespace with
WARP: the real IP never leaves and the tunnel disappears when you exit.

Configuration: ${configPath()}
`

function fail(message, code = 1) {
  process.stderr.write(`embercode: ${message}\n`)
  process.exit(code)
}

function which(cmd) {
  const res = spawnSync("bash", ["-c", `command -v ${JSON.stringify(cmd)}`], { encoding: "utf8" })
  const out = (res.stdout || "").trim().split("\n")[0]
  return res.status === 0 && out ? out : null
}

function ensureWgcf() {
  const binPath = path.join(ROOT, "bin", "wgcf")
  if (fs.existsSync(binPath)) return binPath
  const arch = process.arch === "arm64" ? "arm64" : "amd64"
  return (async () => {
    process.stderr.write("embercode: downloading wgcf (for the WARP tunnel)...\n")
    const api = await fetch("https://api.github.com/repos/ViRb3/wgcf/releases/latest", {
      headers: { accept: "application/vnd.github+json", "user-agent": "embercode" },
      signal: AbortSignal.timeout(30000)
    })
    if (!api.ok) throw new Error(`GitHub API HTTP ${api.status}`)
    const release = await api.json()
    const asset = (release.assets || []).find((a) => a.name.includes(`linux_${arch}`))
    if (!asset) throw new Error(`no linux_${arch} binary in the wgcf release`)
    const res = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(120000), redirect: "follow" })
    if (!res.ok) throw new Error(`download wgcf HTTP ${res.status}`)
    const buffer = Buffer.from(await res.arrayBuffer())
    if (buffer.length < 100000) throw new Error("wgcf binary too small, suspicious download")
    fs.mkdirSync(path.dirname(binPath), { recursive: true })
    fs.writeFileSync(binPath, buffer, { mode: 0o755 })
    fs.chmodSync(binPath, 0o755)
    process.stderr.write(`embercode: wgcf ready (${buffer.length} bytes)\n`)
    return binPath
  })()
}

function checkDeps({ autoFix = true } = {}) {
  const problems = []
  const missing = {}
  for (const cmd of ["ip", "wg", "sudo"]) {
    const found = which(cmd)
    if (!found) {
      problems.push(`missing command \`${cmd}\``)
      missing[cmd] = true
    } else missing[cmd] = found
  }
  let wgcfPath = path.join(ROOT, "bin", "wgcf")
  let wgcfOk = fs.existsSync(wgcfPath)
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

// ensureWgcf is async: doctor needs the synchronous version.
function ensureWgcfSync() {
  const binPath = path.join(ROOT, "bin", "wgcf")
  if (fs.existsSync(binPath)) return binPath
  const arch = process.arch === "arm64" ? "arm64" : "amd64"
  const tmp = path.join(dataDir(), "wgcf-download")
  fs.mkdirSync(tmp, { recursive: true })
  const api = spawnSync("curl", ["-fsSL", "--max-time", "30", "https://api.github.com/repos/ViRb3/wgcf/releases/latest"], { encoding: "utf8" })
  if (api.status !== 0) throw new Error("GitHub API unreachable")
  const release = JSON.parse(api.stdout)
  const asset = (release.assets || []).find((a) => a.name.includes(`linux_${arch}`))
  if (!asset) throw new Error(`no linux_${arch} binary in the wgcf release`)
  const dest = path.join(tmp, "wgcf")
  const dl = spawnSync("curl", ["-fsSL", "--max-time", "120", "-o", dest, asset.browser_download_url], { encoding: "utf8" })
  if (dl.status !== 0) throw new Error("wgcf download failed")
  fs.mkdirSync(path.dirname(binPath), { recursive: true })
  fs.copyFileSync(dest, binPath)
  fs.chmodSync(binPath, 0o755)
  fs.rmSync(tmp, { recursive: true, force: true })
  return binPath
}

async function runGuarded(rootArgs) {
  if (process.env.EMBERCODE_NO_GUARD === "1") {
    process.stderr.write("embercode: WARNING, network guard skipped (EMBERCODE_NO_GUARD=1). Development only.\n")
    const { cliMain } = await import("./cli.mjs")
    await cliMain(rootArgs, { guard: { active: false } })
    return
  }
  const missing = ["ip", "wg", "sudo"].filter((cmd) => !which(cmd))
  if (missing.length > 0) {
    const hint = missing.includes("sudo") ? "sudo" : "iproute2 wireguard-tools"
    fail(
      `cannot start the network guard: missing ${missing.join(", ")}. ` +
        `Install with: sudo pacman -S util-linux ${hint}`,
      8
    )
  }

  let wgcfPath
  try {
    wgcfPath = await ensureWgcf()
  } catch (err) {
    fail(`cannot prepare wgcf: ${err?.message || err}`, 8)
  }

  // Root is needed to create the network namespace and the WireGuard interface.
  process.stderr.write("embercode: network guard: sudo is needed to create the isolated tunnel...\n")
  const sudoCheck = spawnSync("sudo", ["-v"], { stdio: "inherit" })
  if (sudoCheck.status !== 0) fail("sudo not authorized: the network guard cannot start, so nothing is started", 9)

  const data = dataDir()
  fs.mkdirSync(data, { recursive: true })
  const envPairs = [
    `EMBERCODE_ROOT=${ROOT}`,
    `EMBERCODE_HOME=${data}`,
    `EMBERCODE_UID=${typeof process.getuid === "function" ? process.getuid() : 0}`,
    `EMBERCODE_GID=${typeof process.getgid === "function" ? process.getgid() : 0}`,
    `EMBERCODE_USER=${os.userInfo().username || ""}`,
    `EMBERCODE_USER_HOME=${os.homedir()}`,
    `EMBERCODE_CWD=${process.cwd()}`,
    `EMBERCODE_TERM=${process.env.TERM || "xterm-256color"}`,
    `EMBERCODE_USER_PATH=${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
    `EMBERCODE_XDG=${process.env.XDG_RUNTIME_DIR || ""}`,
    `EMBERCODE_LANG=${process.env.LANG || "C.UTF-8"}`,
    `EMBERCODE_WGCF=${wgcfPath}`
  ]
  const helper = path.join(ROOT, "lib", "root-helper.mjs")
  if (!fs.existsSync(helper)) fail(`guard helper missing: ${helper}`, 8)
  const res = spawnSync("sudo", ["-n", "env", ...envPairs, process.execPath, helper, ...rootArgs], { stdio: "inherit" })
  if (res.error) fail(`sudo/guard failed to start: ${res.error.message}`, 11)
  if (res.signal) process.kill(process.pid, res.signal)
  process.exit(res.status ?? 1)
}

function runDoctor() {
  const lines = []
  const ok = (label, value) => lines.push(`  ok   ${label.padEnd(26)} ${value}`)
  const warn = (label, value) => lines.push(`  warn ${label.padEnd(26)} ${value}`)
  const bad = (label, value) => lines.push(`  FAIL ${label.padEnd(26)} ${value}`)

  lines.push(`EmberCode doctor (${VERSION})`)
  lines.push(`  system: ${process.platform} ${process.arch}, node ${process.version}`)
  const nodeMajor = Number(process.versions.node.split(".")[0])
  if (nodeMajor >= 20) ok("node >= 20", process.version)
  else bad("node >= 20", `found ${process.version}`)

  const deps = checkDeps({ autoFix: true })
  for (const cmd of ["ip", "wg", "sudo"]) {
    const found = which(cmd)
    if (found) ok(cmd, found)
    else bad(cmd, "missing (sudo pacman -S iproute2 wireguard-tools sudo)")
  }
  if (deps.wgcfOk) ok("wgcf", deps.wgcfPath)
  else bad("wgcf", "not available")
  if (which("sudo")) {
    const cached = spawnSync("sudo", ["-n", "true"], { encoding: "utf8" })
    ok("sudo", cached.status === 0 ? "credentials cached" : "will ask for the password on startup (needed for the tunnel)")
  }
  ok("guard network", "isolated network namespace + WARP (created with sudo, destroyed on exit)")

  const config = loadConfig({ create: false })
  if (fs.existsSync(configPath())) ok("config", configPath())
  else warn("config", "missing, will be created on first run")
  ok("model", config.model || "(default)")
  ok("rotation on limit", config.rotateOnLimit === false ? "disabled" : `enabled (max ${config.maxRotationsPerTurn}/turn)`)
  ok("fallback", config.fallback?.enabled ? `${config.fallback.baseURL} (${config.fallback.model})` : "disabled")
  ok("auto JB", config.autoJailbreak?.enabled ? "enabled" : "disabled")

  lines.push("")
  const fatal = lines.some((l) => l.includes("FAIL"))
  lines.push(fatal ? "Result: there are problems to fix (see FAIL)." : "Result: all ready. Try `embercode doctor --net` for a full tunnel test.")
  process.stdout.write(lines.join("\n") + "\n")
  process.exit(fatal ? 1 : 0)
}

async function runNetTest() {
  process.stdout.write("Full network guard test...\n")
  await runGuarded(["--guard-self-test"])
}

async function main() {
  const argv = process.argv.slice(2)
  if (argv.includes("--version") || argv.includes("-V")) {
    process.stdout.write(`embercode ${VERSION}\n`)
    return
  }
  if (argv[0] === "help" || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(HELP)
    return
  }
  if (argv[0] === "doctor") {
    if (argv.includes("--net")) return await runNetTest()
    return runDoctor()
  }
  if (argv[0] === "models") return await runGuarded(["models"])
  if (argv[0] === "run") {
    const parts = argv.slice(1)
    if (parts.length === 0) fail('usage: embercode run "<prompt>"', 1)
    return await runGuarded(["run", ...parts])
  }
  if (argv[0] === "hop") return await runGuarded(["hop"])
  return await runGuarded(argv)
}

await main()
