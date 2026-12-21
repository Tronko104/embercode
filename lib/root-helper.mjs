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
import net from "node:net"
import crypto from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { buildWgSetConf, egressLeaks, hostPublicIps, registerWarp, resolveEndpoint } from "./warp.mjs"
import { verifyWgcfFile } from "./wgcf.mjs"

const ROOT = process.env.EMBERCODE_ROOT
const HOME = process.env.EMBERCODE_HOME || path.join(process.env.HOME || "/root", ".embercode")
const UID = Number(process.env.EMBERCODE_UID || 0)
const GID = Number(process.env.EMBERCODE_GID || 0)
const CWD = process.env.EMBERCODE_CWD || "/"
const USER = process.env.EMBERCODE_USER || ""
const TERM = process.env.EMBERCODE_TERM || process.env.TERM || "xterm-256color"
const USER_PATH = process.env.EMBERCODE_USER_PATH || "/usr/local/bin:/usr/bin:/bin"
const XDG = process.env.EMBERCODE_XDG || ""
const LANG_VALUE = process.env.EMBERCODE_LANG || process.env.LANG || "C.UTF-8"
const TOKEN = process.env.EMBERCODE_CONTROL_TOKEN || ""
const IFACE = "emb" + crypto.randomBytes(4).toString("hex")
const WGCF = process.env.EMBERCODE_WGCF || path.join(ROOT || ".", "bin", "wgcf")
const WORK_BASE = path.join(process.env.EMBERCODE_HOME || "/tmp", "guard-warp")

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

const cliArgs = process.argv.slice(2)
const NS = `embercode-${process.pid}-${crypto.randomBytes(3).toString("hex")}`
// The control socket lives in the user's private data folder (~/.embercode),
// owned by the user and mode 0700. The socket itself is chowned to the user
// and mode 0600, so other local users cannot reach or spoof it.
const socketDir = HOME
const socketPath = path.join(socketDir, `guard-${process.pid}.sock`)
let server = null
let rotateChain = Promise.resolve()

function fail(message, code = 1) {
  process.stderr.write(`embercode: ${message}\n`)
  process.exit(code)
}

function sh(cmd, args, { allowFail = false, input, env } = {}) {
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 60000, input, env })
  if (res.status !== 0 && !allowFail) {
    const detail = (res.stderr || res.stdout || res.error?.message || "").trim()
    throw new Error(`${cmd} ${args.join(" ")}: ${detail || `exit ${res.status}`}`)
  }
  return res
}

function cleanupNamespace() {
  try {
    sh("ip", ["netns", "del", NS], { allowFail: true })
  } catch {
    // nothing
  }
  try {
    sh("ip", ["link", "del", "dev", IFACE], { allowFail: true })
  } catch {
    // nothing
  }
}

function deleteTunnelInNamespace() {
  sh("ip", ["netns", "exec", NS, "ip", "link", "del", "dev", IFACE], { allowFail: true })
}

function installTunnel(profile, endpoint) {
  fs.mkdirSync(WORK_BASE, { recursive: true })
  const confPath = path.join(WORK_BASE, `setconf-${process.pid}.conf`)
  fs.writeFileSync(confPath, buildWgSetConf(profile, { endpointOverride: endpoint }), { mode: 0o600 })
  deleteTunnelInNamespace()
  sh("ip", ["link", "del", "dev", IFACE], { allowFail: true })
  sh("ip", ["link", "add", "dev", IFACE, "type", "wireguard"])
  sh("wg", ["setconf", IFACE, confPath])
  try {
    fs.rmSync(confPath, { force: true })
  } catch {
    // nothing
  }
  // From here the tunnel's UDP socket lives on the host network (init namespace).
  sh("ip", ["link", "set", "dev", IFACE, "netns", NS])
  const addresses = profile.addresses.length ? profile.addresses : ["172.16.0.2/32"]
  for (const addr of addresses) sh("ip", ["netns", "exec", NS, "ip", "addr", "add", addr, "dev", IFACE])
  sh("ip", ["netns", "exec", NS, "ip", "link", "set", "dev", IFACE, "mtu", profile.interface.mtu || "1280", "up"])
  sh("ip", ["netns", "exec", NS, "ip", "-4", "route", "add", "default", "dev", IFACE], { allowFail: true })
  sh("ip", ["netns", "exec", NS, "ip", "-6", "route", "add", "default", "dev", IFACE], { allowFail: true })
}

/**
 * Runs the egress check inside the namespace as the user and compares both
 * IPv4 and IPv6 with the real public IPs recorded on the host before the
 * tunnel existed.
 */
function verifyTunnel(baselineHostIps) {
  const res = sh("ip", [
    "netns",
    "exec",
    NS,
    "setpriv",
    "--reuid",
    String(UID),
    "--regid",
    String(GID),
    "--init-groups",
    process.execPath,
    path.join(ROOT, "lib", "egress-check.mjs")
  ], { allowFail: true })
  const out = (res.stdout || "").trim()
  let parsed = null
  try {
    parsed = JSON.parse(out)
  } catch {
    // the error is below
  }
  if (res.status !== 0 || !parsed || (!parsed.ipv4 && !parsed.ipv6)) {
    const detail = (res.stderr || res.stdout || "").trim().slice(0, 300)
    throw new Error(`egress check failed inside the namespace: ${detail || "no response"}`)
  }
  if (!parsed.ipv4) {
    throw new Error("no IPv4 egress inside the tunnel")
  }
  const leaks = egressLeaks(parsed, baselineHostIps)
  if (leaks.length > 0) {
    throw new Error(`egress IP ${leaks.join(", ")} matches the home IP: tunnel not active`)
  }
  return parsed.ipv4
}

async function freshTunnel(baselineHostIps, { attempts = 3 } = {}) {
  // The binary comes from a user-writable folder: verify its pinned SHA-256
  // before it runs as root.
  verifyWgcfFile(WGCF)
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const workDir = path.join(WORK_BASE, `attempt-${Date.now()}-${attempt}`)
    fs.mkdirSync(workDir, { recursive: true })
    try {
      const profile = await registerWarp({ wgcfPath: WGCF, workDir })
      const endpoint = await resolveEndpoint()
      installTunnel(profile, endpoint)
      const ip = verifyTunnel(baselineHostIps)
      return { ip, endpoint, profile }
    } catch (err) {
      lastError = err
      try {
        deleteTunnelInNamespace()
      } catch {
        // nothing
      }
      await new Promise((r) => setTimeout(r, 1000 * attempt))
    } finally {
      try {
        fs.rmSync(workDir, { recursive: true, force: true })
      } catch {
        // nothing
      }
    }
  }
  throw lastError
}

function childEnv(egressIp, baselineHostIps) {
  const env = {
    PATH: USER_PATH,
    HOME: process.env.EMBERCODE_USER_HOME || "/home/" + USER,
    USER: USER || "user",
    LOGNAME: USER || "user",
    SHELL: "/bin/bash",
    TERM,
    LANG: LANG_VALUE,
    EMBERCODE_ROOT: ROOT,
    EMBERCODE_HOME: HOME,
    EMBERCODE_IN_GUARD: "1",
    EMBERCODE_EGRESS_IP: egressIp,
    EMBERCODE_HOST_IPS: baselineHostIps.join(","),
    EMBERCODE_CONTROL_SOCK: socketPath,
    EMBERCODE_CONTROL_TOKEN: TOKEN
  }
  if (XDG) env.XDG_RUNTIME_DIR = XDG
  return env
}

async function startControlServer({ baselineHostIps, state }) {
  fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 })
  try {
    fs.chownSync(socketDir, UID, GID)
    fs.chmodSync(socketDir, 0o700)
  } catch {
    // the folder may already be owned by the user
  }
  try {
    fs.rmSync(socketPath, { force: true })
  } catch {
    // nothing
  }
  server = net.createServer((conn) => {
    let buffer = ""
    conn.on("data", (chunk) => {
      buffer += chunk.toString()
      let idx
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        rotateChain = rotateChain.then(async () => {
          let request = null
          try {
            request = JSON.parse(line)
          } catch {
            conn.write(JSON.stringify({ ok: false, error: "invalid request" }) + "\n")
            return
          }
          const supplied = Buffer.from(String(request?.token || ""), "utf8")
          const expected = Buffer.from(TOKEN, "utf8")
          if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
            conn.write(JSON.stringify({ ok: false, error: "authentication failed" }) + "\n")
            return
          }
          try {
            if (request.cmd === "rotate") {
              const result = await freshTunnel(baselineHostIps, { attempts: 2 })
              state.ip = result.ip
              conn.write(JSON.stringify({ ok: true, ip: result.ip }) + "\n")
            } else {
              conn.write(JSON.stringify({ ok: false, error: "unknown command" }) + "\n")
            }
          } catch (err) {
            conn.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + "\n")
          }
        })
      }
    })
    conn.on("error", () => {})
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, () => resolve())
  })
  fs.chownSync(socketPath, UID, GID)
  fs.chmodSync(socketPath, 0o600)
}

let baselineHostIps = []
let state = { ip: null }

try {
  // Record the real public IPs before any tunnel exists. This is the baseline
  // the check inside the namespace compares against.
  const baseline = await hostPublicIps()
  baselineHostIps = [baseline.ipv4, baseline.ipv6, baseline.local?.ipv4, baseline.local?.ipv6].filter(Boolean)
  if (!baseline.ipv4 && !baseline.ipv6) {
    throw new Error("cannot determine the public IP of this machine before starting the tunnel")
  }
  sh("ip", ["netns", "add", NS])
  const first = await freshTunnel(baselineHostIps, { attempts: 3 })
  state.ip = first.ip
  const egress = first.ip
  await startControlServer({ baselineHostIps, state })

  // Inner script: private mount with the tunnel DNS, then normal user in the CLI.
  const inner = `
set -e
mount --make-rprivate / 2>/dev/null || true
mkdir -p ${JSON.stringify(HOME)}
RESOLV=${JSON.stringify(path.join(HOME, "guard-resolv.conf"))}
printf 'nameserver 1.1.1.1\\nnameserver 1.0.0.1\\n' > "$RESOLV"
mount --bind "$RESOLV" /etc/resolv.conf
exec setpriv --reuid ${UID} --regid ${GID} --init-groups ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(ROOT, "lib", "cli.mjs"))} "$@"
`
  const env = childEnv(egress, baselineHostIps)
  const child = spawn("ip", ["netns", "exec", NS, "unshare", "--mount", "bash", "-c", inner, "embercode-child", ...cliArgs], {
    stdio: "inherit",
    cwd: CWD,
    env
  })
  const exitCode = await new Promise((resolve) => {
    child.on("error", (err) => {
      process.stderr.write(`embercode: cannot start the CLI in the namespace: ${err.message}\n`)
      resolve(1)
    })
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1)))
  })
  process.exitCode = exitCode
} catch (err) {
  process.stderr.write(`embercode: network guard failed, not starting anything.\n  ${err?.message || err}\n`)
  process.exitCode = 10
} finally {
  try {
    server?.close()
  } catch {
    // nothing
  }
  try {
    fs.rmSync(socketPath, { force: true })
  } catch {
    // nothing
  }
  cleanupNamespace()
}
