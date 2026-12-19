// EmberCode root helper.
// Gira come root (via sudo) per creare il network namespace isolato e il tunnel
// WARP col metodo corretto: wg0 nasce nella rete di casa (cosi' il socket UDP
// del tunnel ha connettivita'), viene configurata li' e poi spostata nel
// namespace isolato; il processo dell'agente gira nel namespace come utente
// normale. Alla fine il namespace viene distrutto: nessun residuo.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import net from "node:net"
import crypto from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { buildWgSetConf, hostEgressInfo, parseWarpProfile, registerWarp, resolveEndpoint } from "./warp.mjs"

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
const IFACE = "emb" + crypto.randomBytes(4).toString("hex")
const WGCF = process.env.EMBERCODE_WGCF || path.join(ROOT || ".", "bin", "wgcf")
const WORK_BASE = path.join(process.env.EMBERCODE_HOME || "/tmp", "guard-warp")

if (!ROOT || !fs.existsSync(path.join(ROOT, "lib", "cli.mjs"))) {
  fail("root-helper: EMBERCODE_ROOT non valido")
}

const cliArgs = process.argv.slice(2)
const NS = `embercode-${process.pid}-${crypto.randomBytes(3).toString("hex")}`
const socketDir = XDG && fs.existsSync(XDG) ? XDG : os.tmpdir()
const socketPath = path.join(socketDir, `embercode-${UID}-${process.pid}.sock`)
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

function hostIps() {
  const info = hostEgressInfo()
  return [info.ipv4, info.ipv6].filter(Boolean)
}

function cleanupNamespace() {
  try {
    sh("ip", ["netns", "del", NS], { allowFail: true })
  } catch {
    // niente
  }
  try {
    sh("ip", ["link", "del", "dev", IFACE], { allowFail: true })
  } catch {
    // niente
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
    // niente
  }
  // Da qui il socket UDP del tunnel vive nella rete di casa (init namespace).
  sh("ip", ["link", "set", "dev", IFACE, "netns", NS])
  const addresses = profile.addresses.length ? profile.addresses : ["172.16.0.2/32"]
  for (const addr of addresses) sh("ip", ["netns", "exec", NS, "ip", "addr", "add", addr, "dev", IFACE])
  sh("ip", ["netns", "exec", NS, "ip", "link", "set", "dev", IFACE, "mtu", profile.interface.mtu || "1280", "up"])
  sh("ip", ["netns", "exec", NS, "ip", "-4", "route", "add", "default", "dev", IFACE], { allowFail: true })
  sh("ip", ["netns", "exec", NS, "ip", "-6", "route", "add", "default", "dev", IFACE], { allowFail: true })
}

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
    // sotto c'e' l'errore
  }
  if (res.status !== 0 || !parsed?.ip) {
    const detail = (res.stderr || res.stdout || "").trim().slice(0, 300)
    throw new Error(`verifica uscita fallita dentro il namespace: ${detail || "nessuna risposta"}`)
  }
  if (baselineHostIps.includes(parsed.ip)) {
    throw new Error(`l'IP d'uscita (${parsed.ip}) e' quello di casa: tunnel non attivo`)
  }
  return parsed.ip
}

async function freshTunnel(baselineHostIps, { attempts = 3 } = {}) {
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
        // niente
      }
      await new Promise((r) => setTimeout(r, 1000 * attempt))
    } finally {
      try {
        fs.rmSync(workDir, { recursive: true, force: true })
      } catch {
        // niente
      }
    }
  }
  throw lastError
}

function writeEgressCheck() {
  return path.join(ROOT, "lib", "egress-check.mjs")
}

function childEnv(egressIp) {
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
    EMBERCODE_CONTROL_SOCK: socketPath
  }
  if (XDG) env.XDG_RUNTIME_DIR = XDG
  return env
}

async function startControlServer({ baselineHostIps, state }) {
  try {
    fs.rmSync(socketPath, { force: true })
  } catch {
    // niente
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
            conn.write(JSON.stringify({ ok: false, error: "richiesta non valida" }) + "\n")
            return
          }
          try {
            if (request.cmd === "rotate") {
              const result = await freshTunnel(baselineHostIps, { attempts: 2 })
              state.ip = result.ip
              conn.write(JSON.stringify({ ok: true, ip: result.ip }) + "\n")
            } else {
              conn.write(JSON.stringify({ ok: false, error: "comando sconosciuto" }) + "\n")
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
  try {
    fs.chmodSync(socketPath, 0o666)
  } catch {
    // niente
  }
}

let baselineHostIps = []
let state = { ip: null }

try {
  baselineHostIps = hostIps()
  sh("ip", ["netns", "add", NS])
  const first = await freshTunnel(baselineHostIps, { attempts: 3 })
  state.ip = first.ip
  const egress = first.ip
  await startControlServer({ baselineHostIps, state })

  // Script interno: mount privato con DNS del tunnel, poi utente normale nella CLI.
  const inner = `
set -e
mount --make-rprivate / 2>/dev/null || true
mkdir -p ${JSON.stringify(HOME)}
RESOLV=${JSON.stringify(path.join(HOME, "guard-resolv.conf"))}
printf 'nameserver 1.1.1.1\\nnameserver 1.0.0.1\\n' > "$RESOLV"
mount --bind "$RESOLV" /etc/resolv.conf
exec setpriv --reuid ${UID} --regid ${GID} --init-groups ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(ROOT, "lib", "cli.mjs"))} "$@"
`
  const env = childEnv(egress)
  const child = spawn("ip", ["netns", "exec", NS, "unshare", "--mount", "bash", "-c", inner, "embercode-child", ...cliArgs], {
    stdio: "inherit",
    cwd: CWD,
    env
  })
  const exitCode = await new Promise((resolve) => {
    child.on("error", (err) => {
      process.stderr.write(`embercode: impossibile avviare la CLI nel namespace: ${err.message}\n`)
      resolve(1)
    })
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1)))
  })
  process.exitCode = exitCode
} catch (err) {
  process.stderr.write(`embercode: guardia di rete non riuscita, non avvio nulla.\n  ${err?.message || err}\n`)
  process.exitCode = 10
} finally {
  try {
    server?.close()
  } catch {
    // niente
  }
  try {
    fs.rmSync(socketPath, { force: true })
  } catch {
    // niente
  }
  cleanupNamespace()
}
void writeEgressCheck
