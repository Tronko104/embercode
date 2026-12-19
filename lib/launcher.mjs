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

const HELP = `embercode ${VERSION} - agente di programmazione da terminale, con guardia di rete

Uso:
  embercode [cartella]            apre l'agente interattivo (TUI) nella cartella
  embercode run "<prompt>"        esegue un compito e stampa il risultato
  embercode models                elenca i modelli gratuiti disponibili
  embercode doctor                controlla dipendenze, guardia e configurazione
  embercode hop                   cambia IP della guardia (ruota il tunnel WARP)
  embercode help                  questo aiuto
  embercode --version             versione

Ogni comando che parla con il modello gira dentro un network namespace isolato con
WARP: l'IP reale non esce e il tunnel sparisce quando esci.

Configurazione: ${configPath()}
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
    process.stderr.write("embercode: scarico wgcf (per il tunnel WARP)...\n")
    const api = await fetch("https://api.github.com/repos/ViRb3/wgcf/releases/latest", {
      headers: { accept: "application/vnd.github+json", "user-agent": "embercode" },
      signal: AbortSignal.timeout(30000)
    })
    if (!api.ok) throw new Error(`GitHub API HTTP ${api.status}`)
    const release = await api.json()
    const asset = (release.assets || []).find((a) => a.name.includes(`linux_${arch}`))
    if (!asset) throw new Error(`nessun binario linux_${arch} nella release di wgcf`)
    const res = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(120000), redirect: "follow" })
    if (!res.ok) throw new Error(`download wgcf HTTP ${res.status}`)
    const buffer = Buffer.from(await res.arrayBuffer())
    if (buffer.length < 100000) throw new Error("binario wgcf troppo piccolo, download sospetto")
    fs.mkdirSync(path.dirname(binPath), { recursive: true })
    fs.writeFileSync(binPath, buffer, { mode: 0o755 })
    fs.chmodSync(binPath, 0o755)
    process.stderr.write(`embercode: wgcf pronto (${buffer.length} byte)\n`)
    return binPath
  })()
}

function checkDeps({ autoFix = true } = {}) {
  const problems = []
  const missing = {}
  for (const cmd of ["ip", "wg", "sudo"]) {
    const found = which(cmd)
    if (!found) {
      problems.push(`manca il comando \`${cmd}\``)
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
      problems.push(`wgcf non disponibile: ${err?.message || err}`)
    }
  } else if (!wgcfOk) {
    problems.push("wgcf non trovato in bin/wgcf")
  }
  return { problems, missing, wgcfPath, wgcfOk }
}

// ensureWgcf è asincrona: per il doctor serve la versione sincrona via script separato.
function ensureWgcfSync() {
  const binPath = path.join(ROOT, "bin", "wgcf")
  if (fs.existsSync(binPath)) return binPath
  const arch = process.arch === "arm64" ? "arm64" : "amd64"
  const tmp = path.join(dataDir(), "wgcf-download")
  fs.mkdirSync(tmp, { recursive: true })
  const api = spawnSync("curl", ["-fsSL", "--max-time", "30", "https://api.github.com/repos/ViRb3/wgcf/releases/latest"], { encoding: "utf8" })
  if (api.status !== 0) throw new Error("GitHub API non raggiungibile")
  const release = JSON.parse(api.stdout)
  const asset = (release.assets || []).find((a) => a.name.includes(`linux_${arch}`))
  if (!asset) throw new Error(`nessun binario linux_${arch} nella release di wgcf`)
  const dest = path.join(tmp, "wgcf")
  const dl = spawnSync("curl", ["-fsSL", "--max-time", "120", "-o", dest, asset.browser_download_url], { encoding: "utf8" })
  if (dl.status !== 0) throw new Error("download wgcf fallito")
  fs.mkdirSync(path.dirname(binPath), { recursive: true })
  fs.copyFileSync(dest, binPath)
  fs.chmodSync(binPath, 0o755)
  fs.rmSync(tmp, { recursive: true, force: true })
  return binPath
}

async function runGuarded(rootArgs) {
  if (process.env.EMBERCODE_NO_GUARD === "1") {
    process.stderr.write("embercode: ATTENZIONE, guardia di rete saltata (EMBERCODE_NO_GUARD=1). Solo per sviluppo.\n")
    const { cliMain } = await import("./cli.mjs")
    await cliMain(rootArgs, { guard: { active: false } })
    return
  }
  const missing = ["ip", "wg", "sudo"].filter((cmd) => !which(cmd))
  if (missing.length > 0) {
    const hint = missing.includes("sudo") ? "sudo" : "iproute2 wireguard-tools"
    fail(
      `non posso alzare la guardia di rete: manca ${missing.join(", ")}. ` +
        `Installa con: sudo pacman -S util-linux ${hint}`,
      8
    )
  }

  let wgcfPath
  try {
    wgcfPath = await ensureWgcf()
  } catch (err) {
    fail(`non riesco a preparare wgcf: ${err?.message || err}`, 8)
  }

  // Serve root per creare il network namespace e l'interfaccia WireGuard.
  process.stderr.write("embercode: guardia di rete: serve sudo per creare il tunnel isolato...\n")
  const sudoCheck = spawnSync("sudo", ["-v"], { stdio: "inherit" })
  if (sudoCheck.status !== 0) fail("sudo non autorizzato: la guardia di rete non parte, quindi non avvio nulla", 9)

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
  if (!fs.existsSync(helper)) fail(`helper della guardia mancante: ${helper}`, 8)
  const res = spawnSync("sudo", ["-n", "env", ...envPairs, process.execPath, helper, ...rootArgs], { stdio: "inherit" })
  if (res.error) fail(`sudo/guardia non partita: ${res.error.message}`, 11)
  if (res.signal) process.kill(process.pid, res.signal)
  process.exit(res.status ?? 1)
}

function runDoctor() {
  const lines = []
  const ok = (label, value) => lines.push(`  ok   ${label.padEnd(26)} ${value}`)
  const warn = (label, value) => lines.push(`  warn ${label.padEnd(26)} ${value}`)
  const bad = (label, value) => lines.push(`  FAIL ${label.padEnd(26)} ${value}`)

  lines.push(`EmberCode doctor (${VERSION})`)
  lines.push(`  sistema: ${process.platform} ${process.arch}, node ${process.version}`)
  const nodeMajor = Number(process.versions.node.split(".")[0])
  if (nodeMajor >= 20) ok("node >= 20", process.version)
  else bad("node >= 20", `trovato ${process.version}`)

  const deps = checkDeps({ autoFix: true })
  for (const cmd of ["ip", "wg", "sudo"]) {
    const found = which(cmd)
    if (found) ok(cmd, found)
    else bad(cmd, "assente (sudo pacman -S iproute2 wireguard-tools sudo)")
  }
  if (deps.wgcfOk) ok("wgcf", deps.wgcfPath)
  else bad("wgcf", "non disponibile")
  if (which("sudo")) {
    const cached = spawnSync("sudo", ["-n", "true"], { encoding: "utf8" })
    ok("sudo", cached.status === 0 ? "credenziali in cache" : "chiedera la password all'avvio (serve per il tunnel)")
  }
  ok("rete della guardia", "network namespace isolato + WARP (creati con sudo, distrutti all'uscita)")

  const config = loadConfig({ create: false })
  if (fs.existsSync(configPath())) ok("config", configPath())
  else warn("config", "assente, verra creato al primo avvio")
  ok("modello", config.model || "(default)")
  ok("rotazione su limite", config.rotateOnLimit === false ? "disattivata" : `attiva (max ${config.maxRotationsPerTurn}/turno)`)
  ok("fallback", config.fallback?.enabled ? `${config.fallback.baseURL} (${config.fallback.model})` : "disattivato")
  ok("auto JB", config.autoJailbreak?.enabled ? "attivo" : "spento")

  lines.push("")
  const fatal = lines.some((l) => l.includes("FAIL"))
  lines.push(fatal ? "Esito: ci sono problemi da sistemare (vedi FAIL)." : "Esito: tutto pronto. Prova `embercode doctor --net` per un test completo del tunnel.")
  process.stdout.write(lines.join("\n") + "\n")
  process.exit(fatal ? 1 : 0)
}

async function runNetTest() {
  process.stdout.write("Test completo della guardia di rete...\n")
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
    if (parts.length === 0) fail('uso: embercode run "<prompt>"', 1)
    return await runGuarded(["run", ...parts])
  }
  if (argv[0] === "hop") return await runGuarded(["hop"])
  return await runGuarded(argv)
}

await main()
