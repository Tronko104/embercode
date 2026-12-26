import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import os from "node:os"
import { dataDir, appRoot, configPath } from "./config.mjs"
import { wgcfAssetName } from "./wgcf.mjs"
import { checkRootHelper, HELPER_DIR, which, trustedNode, ensureWgcf, fail } from "./launcher-env.mjs"
import { runDoctor } from "./launcher-doctor.mjs"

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
  embercode doctor [--net]        check dependencies, guard and configuration (--net: full tunnel + probe test)
  embercode pair [--remote]       pair a browser or the EmberCode Android app (inside the guard)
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
  // The helper itself is started with `sudo -n` (never prompts). Make sure the
  // cached credentials work in non-interactive mode before doing anything.
  const sudoNonInteractive = spawnSync("sudo", ["-n", "true"], { stdio: "ignore" })
  if (sudoNonInteractive.status !== 0)
    fail("sudo credentials are not cached for non-interactive use: run embercode from a terminal", 9)

  const data = dataDir()
  fs.mkdirSync(data, { recursive: true, mode: 0o700 })
  try {
    const dataStat = fs.lstatSync(data)
    if (dataStat.isDirectory() && !dataStat.isSymbolicLink() && dataStat.uid === process.getuid() && (dataStat.mode & 0o077) !== 0) {
      fs.chmodSync(data, 0o700)
    }
  } catch {
    // the root helper validates the folder again
  }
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
    `EMBERCODE_XDG=${process.env.XDG_RUNTIME_DIR || ""}`,
    `EMBERCODE_DBUS=${process.env.DBUS_SESSION_BUS_ADDRESS || ""}`,
    `EMBERCODE_LANG=${process.env.LANG || "C.UTF-8"}`,
    `EMBERCODE_WGCF=${wgcfPath}`,
    `EMBERCODE_CONTROL_TOKEN=${token}`
  ]
  const helper = path.join(HELPER_DIR, "root-helper.mjs")
  // `doctor --net` always shows the startup phases on stderr; EMBERCODE_DEBUG=1
  // enables the same timestamped phase lines for a normal `embercode` start.
  const debug = process.env.EMBERCODE_DEBUG === "1" || rootArgs.includes("--guard-self-test") ? "1" : ""
  envPairs.push(`EMBERCODE_DEBUG=${debug}`)
  // Ctrl+C is a terminal signal for the whole foreground process group. The
  // launcher must stay alive until the helper has cleaned up the namespace;
  // the helper aborts startup on Ctrl+C and the TUI (once ready) handles it.
  const ignoreSigint = () => {}
  process.on("SIGINT", ignoreSigint)
  const child = spawn("sudo", ["-n", "env", ...envPairs, nodePath, helper, ...rootArgs], { stdio: "inherit" })
  const res = await new Promise((resolve) => {
    child.on("error", (error) => resolve({ error }))
    child.on("exit", (status, signal) => resolve({ status, signal }))
  })
  process.removeListener("SIGINT", ignoreSigint)
  if (res.error) fail(`sudo/guard failed to start: ${res.error.message}`, 11)
  if (res.signal === "SIGINT" || res.status === 130) process.exit(130)
  if (res.signal === "SIGTERM" || res.status === 143) process.exit(143)
  if (res.signal) process.kill(process.pid, res.signal)
  if (res.status === 10) {
    process.stderr.write("embercode: network guard did not start (exit code 10). See the message above.\n")
  }
  process.exit(res.status ?? 1)
}

async function runNetTest() {
  process.stdout.write(
    "Full network guard test: startup phases are printed below (full log in ~/.embercode/logs/gateway.log).\n"
  )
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
  // `pair`, `pair --remote`, `pair --yes`, `pair --url ...`: same arguments to the fork.
  if (argv[0] === "pair") return await runGuarded(argv)
  return await runGuarded(argv)
}

await main()
