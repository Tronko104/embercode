import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { spawnSync } from "node:child_process"
import os from "node:os"
import { dataDir, appRoot, configPath, loadConfig } from "./config.mjs"
import { sha256Buffer, verifyWgcfFile, wgcfAssetName, wgcfDownloadUrl } from "./wgcf.mjs"

const ROOT = appRoot()
const HELPER_DIR = "/usr/local/libexec/embercode"
const HELPER_FILES = ["root-helper.mjs", "warp.mjs", "egress-check.mjs", "wgcf.mjs"]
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

The privileged helper is installed root-owned in ${HELPER_DIR}
(one time: sudo ./scripts/install-root-helper.sh). On first run wgcf is downloaded
from GitHub in version ${wgcfAssetName()} and verified with its pinned SHA-256.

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

function isTrustedFile(file) {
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
    if (!isTrustedFile(file)) problems.push(`${file} is missing, not root-owned or writable by others`)
  }
  return { ok: problems.length === 0, problems, dir }
}

/** Node binary used to run the root helper: only a root-owned, non-writable binary. */
function trustedNode() {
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

function wgcfPathOnDisk() {
  return path.join(ROOT, "bin", "wgcf")
}

async function ensureWgcf() {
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
function ensureWgcfSync() {
  const binPath = wgcfPathOnDisk()
  if (fs.existsSync(binPath)) {
    verifyWgcfFile(binPath)
    return binPath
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

  const helperCheck = checkRootHelper()
  if (!helperCheck.ok) {
    fail(
      `the root helper is not installed safely: ${helperCheck.problems.join("; ")}.\n` +
        `Run once: sudo ${path.join(ROOT, "scripts", "install-root-helper.sh")}`,
      8
    )
  }
  const nodePath = trustedNode()
  if (!nodePath) fail("no root-owned node binary found to run the guard helper", 8)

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
  fs.mkdirSync(data, { recursive: true, mode: 0o700 })
  const token = crypto.randomBytes(32).toString("hex")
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
    `EMBERCODE_WGCF=${wgcfPath}`,
    `EMBERCODE_CONTROL_TOKEN=${token}`
  ]
  const helper = path.join(HELPER_DIR, "root-helper.mjs")
  const res = spawnSync("sudo", ["-n", "env", ...envPairs, nodePath, helper, ...rootArgs], { stdio: "inherit" })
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
  if (deps.wgcfOk) ok("wgcf", `${deps.wgcfPath} (sha256 verified)`)
  else bad("wgcf", "not available or checksum mismatch")
  const helper = checkRootHelper()
  if (helper.ok) ok("root helper", HELPER_DIR)
  else bad("root helper", `run: sudo ${path.join(ROOT, "scripts", "install-root-helper.sh")}`)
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
  ok("auto approve bash", config.autoApprove ? "ENABLED (bash runs without asking)" : "disabled (asks in TUI, denies in `run`)")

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
