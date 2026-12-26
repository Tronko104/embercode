import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { appRoot, configPath, dataDir, loadConfig } from "./config.mjs"
import { HELPER_DIR, HELPER_FILES, ROOT, which, checkRootHelper, checkDeps } from "./launcher-env.mjs"

const VERSION = (() => {
  try {
    return fs.readFileSync(path.join(appRoot(), "VERSION"), "utf8").trim()
  } catch {
    return "0.0.0"
  }
})()

export function runDoctor() {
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
  if (which("openvpn")) ok("openvpn (VPN Gate, Riseup)", which("openvpn"))
  else warn("openvpn (VPN Gate, Riseup)", "not installed: only WARP and Tor are used (sudo pacman -S openvpn to enable the fallback)")
  if (which("nft")) ok("nft (Tor, optional)", which("nft"))
  else warn("nft (Tor, optional)", "not installed: Tor is disabled, WARP, VPN Gate and Riseup still work (sudo pacman -S nftables)")
  if (which("tor")) ok("tor (optional)", which("tor"))
  else warn("tor (optional)", "not installed: Tor is disabled, WARP, VPN Gate and Riseup still work (sudo pacman -S tor)")
  if (deps.wgcfOk) ok("wgcf", `${deps.wgcfPath} (sha256 verified)`)
  else bad("wgcf", "not available or checksum mismatch")
  const helper = checkRootHelper()
  if (helper.ok) {
    ok("root helper", HELPER_DIR)
    ok("root helper modules", `all ${HELPER_FILES.length} required modules present`)
  } else {
    bad("root helper", `run: sudo ${path.join(ROOT, "scripts", "install-root-helper.sh")}`)
    for (const problem of helper.problems) bad("root helper problem", problem)
  }
  if (which("sudo")) {
    const cached = spawnSync("sudo", ["-n", "true"], { encoding: "utf8" })
    ok("sudo", cached.status === 0 ? "credentials cached" : "will ask for the password on startup (needed for the tunnel)")
  }
  ok("guard network", "isolated network namespace + WARP, VPN Gate fallback (created with sudo, destroyed on exit)")
  ok("guard startup log", path.join(dataDir(), "logs", "gateway.log"))
  ok("guard debug mode", "EMBERCODE_DEBUG=1 embercode (timestamped phases on stderr); `embercode doctor --net` prints them too")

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
