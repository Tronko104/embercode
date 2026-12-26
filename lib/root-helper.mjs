// EmberCode root helper.
// Runs as root (via sudo) to create the isolated network namespace and the
// WARP tunnel the right way: wg0 is born on the host network (so the tunnel's
// UDP socket has connectivity), configured there and then moved into the
// isolated namespace; the agent process runs in the namespace as a normal
// user. At the end the namespace is destroyed: nothing is left behind.
//
// This file is installed root-owned (see scripts/install-root-helper.sh) and
// must never run from a folder the user can write to.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { hostPublicIps } from "./warp.mjs"
import { createNetOps } from "./root-net.mjs"
import { createControlServer } from "./root-control.mjs"
import { createUpdateRunner } from "./guard-update.mjs"
import { createOAuthForwarder } from "./oauth-forward.mjs"
import { preferredExit } from "./last-egress.mjs"
import { createGuardLog, withTimeout } from "./guard-log.mjs"
import {
  SAFE_PATH,
  innerScriptArgs,
  isTrustedRegularFile,
  makeRootDir,
  passwdHome,
  resolveTrustedBin,
  safeTempBase,
  validatePrivateUserDir
} from "./guard-sec.mjs"

// Root-side subprocesses always resolve commands through the fixed system PATH.
process.env.PATH = SAFE_PATH

const ROOT = process.env.EMBERCODE_ROOT
const HOME = process.env.EMBERCODE_HOME || ""
const UID = Number(process.env.EMBERCODE_UID || 0)
const GID = Number(process.env.EMBERCODE_GID || 0)
const CWD = process.env.EMBERCODE_CWD || "/"
const USER = process.env.EMBERCODE_USER || ""
const TERM = process.env.EMBERCODE_TERM || process.env.TERM || "xterm-256color"
const XDG = process.env.EMBERCODE_XDG || ""
const DBUS = process.env.EMBERCODE_DBUS || ""
const LANG_VALUE = process.env.EMBERCODE_LANG || process.env.LANG || "C.UTF-8"
const TOKEN = process.env.EMBERCODE_CONTROL_TOKEN || ""
const IFACE = "emb" + crypto.randomBytes(4).toString("hex")
const HELPER_DIR = process.env.EMBERCODE_HELPER_DIR || "/usr/local/libexec/embercode"
const WGCF = process.env.EMBERCODE_WGCF || ""
const TMP_BASE = safeTempBase()
if (!TMP_BASE) fail("root-helper: no trusted temp folder for root-owned files")
const WORK_BASE = makeRootDir("embercode-guard-", 0o700, TMP_BASE)

if (typeof process.getuid === "function" && process.getuid() !== 0) {
  fail("root-helper must run as root")
}
if (!ROOT || !fs.existsSync(path.join(ROOT, "lib", "cli.mjs"))) {
  fail("root-helper: invalid EMBERCODE_ROOT")
}
if (!TOKEN) {
  fail("root-helper: missing control token")
}
if (!Number.isInteger(UID) || UID <= 0) {
  fail("root-helper: invalid EMBERCODE_UID")
}
if (!Number.isInteger(GID) || GID <= 0) {
  fail("root-helper: invalid EMBERCODE_GID")
}

// The user's data folder must already exist, belong to the user and be 0700.
// The helper never creates, chowns or writes inside an arbitrary path.
const userHome = passwdHome(UID)
if (!userHome) {
  fail(`root-helper: no passwd entry for uid ${UID}`)
}
const homeCheck = validatePrivateUserDir(HOME, UID)
if (!homeCheck.ok) {
  fail(`root-helper: unsafe EMBERCODE_HOME (${homeCheck.reason}); expected ${path.join(userHome, ".embercode")}`)
}

// Startup log in ~/.embercode/logs/gateway.log, plus stderr with EMBERCODE_DEBUG=1.
const guardLog = createGuardLog({ home: HOME, uid: UID, gid: GID, debug: process.env.EMBERCODE_DEBUG === "1" })
const log = (phase, message) => guardLog.log(phase, message)

// All commands that run as root are resolved inside fixed system folders.
const BIN = {}
for (const name of ["ip", "wg", "mount", "setpriv", "unshare", "bash"]) {
  const found = resolveTrustedBin(name)
  if (!found) fail(`root-helper: missing or untrusted system binary: ${name}`)
  BIN[name] = found
}
// OpenVPN is optional: without it the VPN Gate fallback exit is not available
// and only WARP is used.
const OPENVPN = resolveTrustedBin("openvpn")
// Tor and nft are optional: without them the Tor exit is not available.
const TOR = resolveTrustedBin("tor")
const NFT = resolveTrustedBin("nft")
// nft is optional too: only commands that actually have it are allowed through sh().
if (NFT) BIN.nft = NFT
const NODE_BIN = resolveTrustedBin("node") || (isTrustedRegularFile(process.execPath) ? process.execPath : null)
if (!NODE_BIN) {
  fail("root-helper: no root-owned node binary found")
}
const EGRESS_CHECK = path.join(HELPER_DIR, "egress-check.mjs")
const PROBE_SCRIPT = path.join(ROOT, "lib", "quota-probe.mjs")
let BUN = process.env.EMBERCODE_BUN || path.join(ROOT, "vendor", "bun")
try {
  const st = fs.statSync(BUN)
  if (!st.isFile()) BUN = null
  else fs.accessSync(BUN, fs.constants.X_OK)
} catch {
  BUN = null
}
if (!isTrustedRegularFile(EGRESS_CHECK)) {
  fail(`root-helper: ${EGRESS_CHECK} is missing, not root-owned or writable by others`)
}
if (!WGCF) fail("root-helper: missing EMBERCODE_WGCF")

const cliArgs = process.argv.slice(2)
const NS = `embercode-${process.pid}-${crypto.randomBytes(3).toString("hex")}`
const socketDir = makeRootDir("embercode-ctl-", 0o711, TMP_BASE)
const socketPath = path.join(socketDir, `guard-${process.pid}.sock`)
let control = null
let uiReady = false

function fail(message, code = 10) {
  process.stderr.write(`embercode: ${message}\n`)
  try {
    log("fail", message)
  } catch {
    // logging must never mask the real error
  }
  process.exit(code)
}

function sh(cmd, args, { allowFail = false, input, env } = {}) {
  const bin = BIN[cmd]
  if (!bin) throw new Error(`untrusted command: ${cmd}`)
  // Root-side children (ip netns exec ...) resolve their commands through
  // this fixed PATH only, never the user's PATH.
  const safeEnv = { PATH: SAFE_PATH, HOME: "/root", LANG: LANG_VALUE, ...(env || {}) }
  // Short timeout: these are local ip/wg/nft commands. A stuck command must
  // not make the guard (or Ctrl+C) unresponsive.
  const res = spawnSync(bin, args, { encoding: "utf8", timeout: 10000, input, env: safeEnv })
  if (res.status !== 0 && !allowFail) {
    const detail = (res.stderr || res.stdout || res.error?.message || "").trim()
    throw new Error(`${cmd} ${args.join(" ")}: ${detail || `exit ${res.status}`}`)
  }
  return res
}

const BURNED_FILE = path.join(HOME, "burned-ips.json")
const netOps = createNetOps({ sh, BIN, NS, IFACE, UID, GID, NODE_BIN, EGRESS_CHECK, WGCF, WORK_BASE, TMP_BASE, OPENVPN, ROOT, USER_HOME: userHome, BUN, TOR, NFT, PROBE_SCRIPT, BURNED_FILE, log })
const { cleanupNamespace, ensureLoopback, freshTunnel, freshGateTunnel, freshTorTunnel, freshRiseupTunnel, checkTunnel } = netOps
const { fillPool } = netOps
const { isBurned, markBurned } = netOps
const LAST_EGRESS_FILE = path.join(HOME, "last-egress.json")
const EXIT_POOL_FILE = path.join(HOME, "exit-pool.json")
// OAuth callback listeners live on 127.0.0.1 inside the namespace; this
// forwards the same port on the host loopback into it while an auth runs.
const oauthForward = createOAuthForwarder({ BIN, NS, NODE_BIN, HELPER_DIR, UID, GID })
const updateRunner = createUpdateRunner({
  uid: UID,
  gid: GID,
  user: USER,
  userHome,
  helperDir: HELPER_DIR,
  tmpBase: TMP_BASE,
  setprivBin: BIN.setpriv,
  bashBin: BIN.bash,
  tarBin: resolveTrustedBin("tar")
})

let baselineHostIps = []
let state = { ip: null, via: "WARP", server: null }
let child = null
let cleaned = false
let sigintCount = 0
let sigintTimer = null
let sigintResetTimer = null

async function doCleanup() {
  if (cleaned) return
  cleaned = true
  if (sigintTimer) {
    clearTimeout(sigintTimer)
    sigintTimer = null
  }
  try {
    child?.kill("SIGTERM")
  } catch {
    // nothing
  }
  try {
    oauthForward.closeAll()
  } catch {
    // nothing
  }
  try {
    control?.server?.close()
  } catch {
    // nothing
  }
  try {
    fs.rmSync(socketDir, { recursive: true, force: true })
  } catch {
    // nothing
  }
  try {
    fs.rmSync(WORK_BASE, { recursive: true, force: true })
  } catch {
    // nothing
  }
  await cleanupNamespace()
}

// On termination clean up synchronously: namespace, tunnel, socket and temp
// folders must not stay behind. Before the CLI/TUI is ready Ctrl+C aborts
// startup immediately. Once the TUI has reported ready it handles Ctrl+C itself
// (interrupt the current session), so the helper only exits when the CLI exits;
// three quick Ctrl+C presses still force the guard to stop.
process.on("SIGTERM", async () => {
  log("signal", "SIGTERM received; cleaning up")
  await doCleanup()
  process.exit(143)
})
process.on("SIGHUP", async () => {
  log("signal", "SIGHUP received; cleaning up")
  await doCleanup()
  process.exit(129)
})
process.on("SIGINT", async () => {
  const stop = async (reason) => {
    log("signal", reason)
    process.stderr.write(
      child ? "embercode: network guard interrupted, closing the tunnel.\n" : "embercode: network guard startup interrupted.\n"
    )
    try {
      child?.kill("SIGTERM")
    } catch {
      // already gone
    }
    await doCleanup()
    process.exit(130)
  }
  sigintCount++
  if (!child) {
    await stop(`SIGINT during guard startup (count ${sigintCount}): stopping now`)
    return
  }
  if (uiReady) {
    // The TUI owns Ctrl+C once it is ready (interrupt/clear/quit as usual).
    if (sigintCount >= 3) {
      await stop(`SIGINT pressed ${sigintCount} times quickly: forcing the guard to stop`)
      return
    }
    log("signal", `SIGINT received while the TUI is running (count ${sigintCount}): handled by the TUI`)
    if (sigintResetTimer) clearTimeout(sigintResetTimer)
    sigintResetTimer = setTimeout(() => {
      sigintCount = 0
    }, 5000)
    sigintResetTimer.unref?.()
    return
  }
  // CLI started but the TUI has not reported ready yet: give it 2 seconds to
  // exit, otherwise the startup is hung and Ctrl+C must still work.
  if (sigintCount >= 2) {
    await stop(`SIGINT pressed ${sigintCount} times before the TUI was ready: stopping now`)
    return
  }
  log("signal", "SIGINT received before the TUI was ready: waiting briefly for the CLI to exit")
  if (!sigintTimer) {
    sigintTimer = setTimeout(async () => {
      if (cleaned) return
      await stop("CLI did not exit after SIGINT during startup; terminating it and cleaning up")
    }, 2000)
  }
})

log(
  "startup",
  `root helper start pid=${process.pid} args=${cliArgs.join(" ") || "(tui)"} user=${USER} openvpn=${Boolean(OPENVPN)} tor=${Boolean(TOR && NFT)} bun=${Boolean(BUN)} probe=${Boolean(PROBE_SCRIPT && fs.existsSync(PROBE_SCRIPT))}`
)

try {
  // Record the real public IPs before any tunnel exists. This is the baseline
  // the check inside the namespace compares against.
  log("baseline", "checking the public IP of this machine before any tunnel")
  const baseline = await withTimeout(hostPublicIps(), 45000, "host IP baseline", log)
  baselineHostIps = [baseline.ipv4, baseline.ipv6, baseline.local?.ipv4, baseline.local?.ipv6].filter(Boolean)
  log("baseline", `IPv4=${baseline.ipv4 || "none"} IPv6=${baseline.ipv6 || "none"} local=${baseline.local?.ipv4 || "none"}`)
  if (!baseline.ipv4 && !baseline.ipv6) {
    throw new Error("cannot determine the public IP of this machine before starting the tunnel")
  }
  log("namespace", `creating isolated network namespace ${NS}`)
  sh("ip", ["netns", "add", NS])
  // Loopback is DOWN in a new network namespace. The fork TUI reaches our
  // gateway proxy on 127.0.0.1, so bring `lo` up before starting the CLI.
  ensureLoopback()
  log("namespace", "namespace created, loopback up")
  let first = null
  let firstError = null
  let warpAttempted = false
  // If the last session ended before its exit IP hit the free limit and the
  // daily UTC reset has not happened yet, try that same exit first.
  const preferred = preferredExit(LAST_EGRESS_FILE, Date.now())
  const usablePreferred = preferred && !isBurned(preferred.ip, preferred.server?.ip, preferred.server?.host) ? preferred : null
  if (usablePreferred) {
    log("preferred", `last working exit ${usablePreferred.ip} via ${usablePreferred.via}; trying it first`)
    try {
      if (usablePreferred.via === "VPN Gate" && OPENVPN && usablePreferred.server?.ip) {
        first = await withTimeout(
          freshGateTunnel(baselineHostIps, { batches: 1, parallel: 1, preferredServerIps: [usablePreferred.server.ip], onlyPreferred: true }),
          60000,
          "preferred VPN Gate exit",
          log
        )
        if (isBurned(first.ip)) throw new Error("preferred VPN Gate exit already answered the free limit today")
        state.via = "VPN Gate"
        state.server = first.server || null
      } else if (usablePreferred.via === "Riseup" && OPENVPN && usablePreferred.server?.host) {
        first = await withTimeout(
          freshRiseupTunnel(baselineHostIps, { preferHost: usablePreferred.server.host, onlyPreferred: true }),
          60000,
          "preferred Riseup exit",
          log
        )
        if (isBurned(first.ip)) throw new Error("preferred Riseup exit already answered the free limit today")
        state.via = "Riseup"
        state.server = first.server || null
      } else if (usablePreferred.via === "Tor" && TOR && NFT) {
        first = await withTimeout(freshTorTunnel(baselineHostIps, { preferredIp: usablePreferred.ip }), 60000, "preferred Tor exit", log)
        if (isBurned(first.ip)) throw new Error("preferred Tor exit already answered the free limit today")
        state.via = "Tor"
        state.server = first.server || null
      } else if (usablePreferred.via === "WARP") {
        warpAttempted = true
        first = await withTimeout(freshTunnel(baselineHostIps, { attempts: 3 }), 90000, "WARP", log)
        state.via = "WARP"
        state.server = null
      }
      if (first) log("preferred", `last working exit ready: ${first.ip}`)
    } catch (err) {
      log("preferred", `last working exit failed: ${err?.message || err}`)
      first = null
      firstError = err
    }
  } else {
    log("preferred", "no usable last exit for today; starting a fresh search")
  }
  // WARP first (fast). Then VPN Gate and Tor, and Riseup last: its 16 free
  // anonymous gateways are a reliable reserve, each with a fresh exit IP.
  if (!first && !warpAttempted) {
    try {
      first = await withTimeout(freshTunnel(baselineHostIps, { attempts: 3 }), 90000, "WARP", log)
      state.via = "WARP"
      state.server = null
    } catch (warpError) {
      firstError = warpError
      log("warp", `WARP did not come up: ${warpError?.message || warpError}`)
    }
  }
  if (!first && OPENVPN) {
    process.stderr.write("embercode: WARP did not come up, trying a VPN Gate server...\n")
    log("vpn-gate", "starting VPN Gate fallback search")
    try {
      first = await withTimeout(freshGateTunnel(baselineHostIps, { batches: 4, parallel: "auto" }), 180000, "VPN Gate startup", log)
      state.via = "VPN Gate"
      state.server = first.server || null
    } catch (err) {
      log("vpn-gate", `VPN Gate did not come up: ${err?.message || err}`)
      firstError = err
    }
  }
  if (!first && TOR && NFT) {
    process.stderr.write("embercode: VPN Gate did not come up, trying Tor...\n")
    log("tor", "starting Tor fallback search")
    try {
      first = await withTimeout(freshTorTunnel(baselineHostIps, {}), 150000, "Tor startup", log)
      state.via = "Tor"
      state.server = first.server || null
    } catch (err) {
      log("tor", `Tor did not come up: ${err?.message || err}`)
      firstError = err
    }
  }
  if (!first && OPENVPN) {
    process.stderr.write("embercode: Tor did not come up, trying Riseup...\n")
    log("riseup", "starting Riseup fallback search")
    try {
      first = await withTimeout(freshRiseupTunnel(baselineHostIps, {}), 150000, "Riseup startup", log)
      state.via = "Riseup"
      state.server = first.server || null
    } catch (err) {
      log("riseup", `Riseup did not come up: ${err?.message || err}`)
      firstError = err
    }
  }
  if (!first) throw firstError || new Error("no working exit found")
  state.ip = first.ip
  state.server = first.server || null
  const egress = first.ip
  log("startup", `active exit ready: via=${state.via} ip=${state.ip}`)
  control = await createControlServer({
    baselineHostIps,
    state,
    freshTunnel,
    freshGateTunnel,
    freshTorTunnel,
    freshRiseupTunnel,
    checkTunnel,
    markBurned,
    fillPool,
    exitPoolFile: EXIT_POOL_FILE,
    gateAvailable: Boolean(OPENVPN),
    torAvailable: Boolean(TOR && NFT),
    riseupAvailable: Boolean(OPENVPN),
    socketPath,
    token: TOKEN,
    uid: UID,
    gid: GID,
    user: USER,
    term: TERM,
    xdg: XDG,
    dbus: DBUS,
    lang: LANG_VALUE,
    root: ROOT,
    home: HOME,
    userHome,
    oauthForward,
    update: updateRunner.update,
    checkUpdate: updateRunner.check,
    checkReady: updateRunner.ready,
    log,
    onUiReady: () => {
      if (uiReady) return
      uiReady = true
      log("cli", "TUI reported ready")
    }
  })
  log("control", "control socket ready")

  // Inner script: private mount with the tunnel DNS, then normal user in the CLI.
  // Paths and ids are passed as arguments: no interpolation into shell code.
  // guard-resolv.conf lives in WORK_BASE (root-owned, 0700), not in the user's folder.
  const env = control.childEnv(egress, baselineHostIps)
  const args = innerScriptArgs({
    mount: BIN.mount,
    resolv: path.join(WORK_BASE, "guard-resolv.conf"),
    uid: UID,
    gid: GID,
    setpriv: BIN.setpriv,
    node: NODE_BIN,
    cli: path.join(ROOT, "lib", "cli.mjs"),
    cliArgs
  })
  log("cli", `starting CLI inside namespace ${NS}`)
  child = spawn(
    BIN.ip,
    ["netns", "exec", NS, BIN.unshare, "--mount", BIN.bash, "-c", args[0], ...args.slice(1)],
    {
      stdio: "inherit",
      cwd: CWD,
      env
    }
  )
  const exitCode = await new Promise((resolve) => {
    child.on("error", (err) => {
      log("cli", `cannot start the CLI in the namespace: ${err.message}`)
      process.stderr.write(`embercode: cannot start the CLI in the namespace: ${err.message}\n`)
      resolve(1)
    })
    child.on("exit", (code, signal) => {
      if (sigintTimer) {
        clearTimeout(sigintTimer)
        sigintTimer = null
      }
      const value = code ?? (signal ? 128 : 1)
      log("cli", `CLI exited code=${value} signal=${signal || "none"}`)
      resolve(value)
    })
  })
  process.exitCode = exitCode
} catch (err) {
  log("fail", `network guard failed: ${err?.message || err}`)
  process.stderr.write(`embercode: network guard failed, not starting anything.\n  ${err?.message || err}\n`)
  process.exitCode = 10
} finally {
  log("cleanup", "cleaning up namespace, tunnels and temp files")
  await doCleanup()
  log("cleanup", "cleanup done")
}
