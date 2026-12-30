import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function run(cmd, args, env, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs)
    child.stdout.on("data", (d) => (stdout += d))
    child.stderr.on("data", (d) => (stderr += d))
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

test("installer places runtime, configs, links and a working launcher; CLI login/status works", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ember-install-"))
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") }
  for (const key of [
    "EMBERCODE_HOME",
    "EMBERCODE_CONFIG_DIR",
    "EMBERCODE_SHARE_DIR",
    "EMBERCODE_BIN_DIR",
    "FREEPI_API_URL",
    "FREEPI_INFERENCE_URL",
    "OLLIECODE_BRIDGE_WIRE",
  ]) {
    delete env[key]
  }
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: [] }))
      return
    }
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not_found" }))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const mockBase = `http://127.0.0.1:${server.address().port}`
  try {
    const install = spawnSync("bash", [path.join(root, "scripts/install.sh")], { cwd: root, env, encoding: "utf8" })
    assert.equal(install.status, 0, install.stderr + install.stdout)

    const runtime = path.join(home, ".local", "share", "embercode")
    const config = path.join(home, ".config", "embercode")
    const launcher = path.join(home, ".local", "bin", "embercode")
    assert.equal(fs.existsSync(launcher), true)
    for (const rel of [
      "bin/embercode",
      "plugin/embercode-cli.mjs",
      "plugin/auth.mjs",
      "plugin/bridges.mjs",
      "plugin/dpop.mjs",
      "plugin/ads.mjs",
      "plugin/rewriter.mjs",
      "wire/wire.js",
      "desktop-plugins/embercode/init.js",
      "desktop-plugins/embercode/plugin.toml",
      "package.json",
    ]) {
      assert.equal(fs.existsSync(path.join(runtime, rel)), true, `missing runtime file ${rel}`)
    }
    assert.equal(fs.existsSync(path.join(config, "wire", "wire.ini")), true)
    assert.equal(fs.existsSync(path.join(config, "wire", "proxies.txt")), true)
    assert.equal(fs.existsSync(path.join(config, "olliecode-abliterated.json")), true)
    assert.equal(fs.existsSync(path.join(config, "olliecode-egress.json")), true)
    assert.equal(fs.existsSync(path.join(home, ".config", "opencode", "plugins", "embercode")), true)

    const wireIni = fs.readFileSync(path.join(config, "wire", "wire.ini"), "utf8")
    assert.match(wireIni, /prompt_variants=1/)
    assert.match(wireIni, /intercept_hosts=.*www\.codebuff\.com/)
    const installedPackage = JSON.parse(fs.readFileSync(path.join(runtime, "package.json"), "utf8"))
    assert.equal(installedPackage.type, "commonjs")
    assert.equal(installedPackage.version, "1.0.0")

    const help = await run(launcher, ["help"], env)
    assert.equal(help.code, 0)
    assert.match(help.stdout, /embercode login <provider>/)

    const status0 = await run(launcher, ["status", "--json"], env)
    assert.equal(status0.code, 0, status0.stderr)
    const statusJson = JSON.parse(status0.stdout)
    assert.equal(statusJson.providers.freepi.connected, false)
    assert.equal(statusJson.providers.freecode.connected, false)
    assert.equal(statusJson.providers.freebuff.connected, false)
    assert.deepEqual(statusJson.promptVariants, ["direct", "technical", "compact", "roleplay", "prefill"])

    const login = await run(
      launcher,
      ["login", "freepi", "--token", "sk-cli-test-token-1234", "--json"],
      { ...env, FREEPI_API_URL: mockBase, FREEPI_INFERENCE_URL: mockBase },
    )
    assert.equal(login.code, 0, login.stderr)
    const loginJson = JSON.parse(login.stdout)
    assert.equal(loginJson.ok, true)
    assert.equal(loginJson.provider, "freepi")
    assert.equal(loginJson.stackCount, 1)

    const accounts = await run(launcher, ["accounts", "--json"], env)
    assert.equal(accounts.code, 0, accounts.stderr)
    const accountsJson = JSON.parse(accounts.stdout)
    assert.equal(accountsJson.freepi.stackCount, 1)
    assert.equal(accountsJson.freepi.accounts[0].authType, "apikey")
    assert.equal(accountsJson.freepi.accounts[0].active, true)

    const remove = await run(launcher, ["logout", "freepi", "--json"], env)
    assert.equal(remove.code, 0, remove.stderr)
    const statusAfter = JSON.parse((await run(launcher, ["status", "--json"], env)).stdout)
    assert.equal(statusAfter.providers.freepi.connected, false)

    const cliSource = fs.readFileSync(path.join(runtime, "plugin", "embercode-cli.mjs"), "utf8")
    assert.match(cliSource, /rotate-account/)
    const pkg = fs.readFileSync(path.join(runtime, "desktop-plugins", "embercode", "plugin.toml"), "utf8")
    assert.match(pkg, /version = "1\.0\.0"/)
  } finally {
    server.close()
    server.closeAllConnections?.()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
