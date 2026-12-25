import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import crypto from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { SUPERPOWERS_COMMIT } from "../lib/addons.mjs"

const ROOT = process.cwd()
const FAKE_BIN = "#!/bin/sh\necho embercode-fork-fake-v0.5.2\n"
const GOOD_SHA = crypto.createHash("sha256").update(FAKE_BIN).digest("hex")

function serve(map) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const body = map[req.url]
      if (!body) {
        res.writeHead(404)
        res.end("not found")
        return
      }
      res.writeHead(200, { "content-type": "application/octet-stream" })
      res.end(body)
    })
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` })
    })
  })
}

async function runInstall(base, extraEnv = {}, pinSha = GOOD_SHA, prepare = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-install-test-"))
  const home = path.join(root, "home")
  const dest = path.join(home, ".local", "share", "embercode")
  const bin = path.join(root, "bin")
  const repo = path.join(root, "repo")
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })
  fs.cpSync(path.join(ROOT, "scripts"), path.join(repo, "scripts"), { recursive: true })
  for (const name of ["lib", "docs", "bin"]) fs.symlinkSync(path.join(ROOT, name), path.join(repo, name))
  for (const name of ["VERSION", "package.json", "README.md", "LICENSE"]) fs.symlinkSync(path.join(ROOT, name), path.join(repo, name))
  fs.mkdirSync(path.join(repo, "fork"), { recursive: true })
  fs.symlinkSync(path.join(ROOT, "fork", "patches"), path.join(repo, "fork", "patches"))
  fs.writeFileSync(path.join(repo, "fork", "SHA256SUMS"), `${pinSha}  embercode-linux-x64\n`)
  fs.mkdirSync(path.join(dest, "vendor"), { recursive: true })
  fs.mkdirSync(path.join(dest, "fork", "src"), { recursive: true })
  fs.mkdirSync(path.join(dest, "fork", "node_modules", "pkg"), { recursive: true })
  fs.writeFileSync(path.join(dest, "fork", "src", "leftover.txt"), "old build")
  fs.writeFileSync(path.join(dest, "fork", "node_modules", "pkg", "leftover.txt"), "old build")
  const fakeBun = path.join(dest, "vendor", "bun")
  fs.writeFileSync(fakeBun, "#!/bin/sh\necho 0\n")
  fs.chmodSync(fakeBun, 0o755)
  if (prepare) prepare({ dest, home, bin })
  const res = await new Promise((resolve) => {
    const child = spawn("bash", [path.join(repo, "scripts", "install.sh")], {
      cwd: repo,
      env: {
        ...process.env,
        HOME: home,
        EMBERCODE_INSTALL_DIR: dest,
        EMBERCODE_BIN_DIR: bin,
        EMBERCODE_FORK_URL: `${base}/embercode-linux-x64`,
        EMBERCODE_BUILD_FORK: "0",
        EMBERCODE_SKIP_BUN: "1",
        EMBERCODE_SKIP_ADDONS: "1",
        ...extraEnv
      }
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (c) => (stdout += c))
    child.stderr.on("data", (c) => (stderr += c))
    child.on("close", (status) => resolve({ status, stdout, stderr }))
  })
  return { res, root, dest, bin }
}

test("install.sh downloads, verifies and installs the release fork binary and cleans old build residues", async () => {
  const { server, base } = await serve({
    "/embercode-linux-x64": FAKE_BIN,
    "/embercode-linux-x64.sha256": `${GOOD_SHA}  embercode-linux-x64\n`
  })
  try {
    const { res, root, dest } = await runInstall(base)
    assert.equal(res.status, 0, res.stderr || res.stdout)
    const installed = path.join(dest, "fork", "bin", "embercode")
    assert.equal(fs.readFileSync(installed, "utf8"), FAKE_BIN)
    assert.ok(fs.statSync(installed).mode & 0o111)
    assert.equal(fs.existsSync(path.join(dest, "fork", "src")), false)
    assert.equal(fs.existsSync(path.join(dest, "fork", "node_modules")), false)
    assert.match(res.stdout, /verified and ready to install/)
    fs.rmSync(root, { recursive: true, force: true })
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test("install.sh rejects a fork binary with a wrong SHA-256 and does not compile locally", async () => {
  const { server, base } = await serve({
    "/embercode-linux-x64": FAKE_BIN,
    "/embercode-linux-x64.sha256": `${"0".repeat(64)}  embercode-linux-x64\n`
  })
  try {
    const { res, root, dest } = await runInstall(base, {}, "0".repeat(64))
    assert.notEqual(res.status, 0)
    assert.equal(fs.existsSync(path.join(dest, "fork", "bin", "embercode")), false)
    assert.match(res.stderr + res.stdout, /TUI SHA-256 mismatch/)
    assert.equal(/build-fork|scarico\/compilo/.test(res.stderr + res.stdout), false)
    fs.rmSync(root, { recursive: true, force: true })
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test("install.sh fails clearly when the release asset is missing, unless the build fallback is explicit", async () => {
  const { server, base } = await serve({})
  try {
    const { res, root, dest } = await runInstall(base)
    assert.notEqual(res.status, 0)
    assert.equal(fs.existsSync(path.join(dest, "fork", "bin", "embercode")), false)
    assert.match(res.stderr + res.stdout, /could not download the EmberCode v[0-9.]+ TUI binary/)
    assert.match(res.stderr + res.stdout, /EMBERCODE_BUILD_FORK=1/)
    fs.rmSync(root, { recursive: true, force: true })
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test("install.sh keeps the previous installation intact when the new download fails", async () => {
  const { server, base } = await serve({})
  try {
    let oldDest = ""
    const { res, root, dest } = await runInstall(base, {}, GOOD_SHA, ({ dest }) => {
      oldDest = dest
      fs.mkdirSync(path.join(dest, "lib"), { recursive: true })
      fs.mkdirSync(path.join(dest, "fork", "bin"), { recursive: true })
      fs.writeFileSync(path.join(dest, "VERSION"), "0.5.34\n")
      fs.writeFileSync(path.join(dest, "lib", "old.mjs"), "old library")
      fs.writeFileSync(path.join(dest, "fork", "bin", "embercode"), "old binary")
    })
    assert.notEqual(res.status, 0)
    assert.match(res.stderr + res.stdout, /could not download the EmberCode v[0-9.]+ TUI binary/)
    assert.match(res.stderr + res.stdout, /EmberCode was not changed/)
    assert.equal(fs.readFileSync(path.join(dest, "VERSION"), "utf8").trim(), "0.5.34")
    assert.equal(fs.readFileSync(path.join(dest, "lib", "old.mjs"), "utf8"), "old library")
    assert.equal(fs.readFileSync(path.join(dest, "fork", "bin", "embercode"), "utf8"), "old binary")
    assert.equal(fs.readdirSync(oldDest).filter((name) => name.startsWith(".stage") || name.startsWith(".backup")).length, 0)
    fs.rmSync(root, { recursive: true, force: true })
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test("install.sh vendors pinned oh-my-opencode-slim and Superpowers sources", async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-addons-fixture-"))
  const omoDir = path.join(fixture, "omo")
  fs.mkdirSync(path.join(omoDir, "package"), { recursive: true })
  fs.writeFileSync(path.join(omoDir, "package", "package.json"), JSON.stringify({ name: "oh-my-opencode-slim", version: "3.0.10" }))
  fs.writeFileSync(path.join(omoDir, "package", "marker.txt"), "omo-vendor")
  const omoTgz = path.join(fixture, "omo.tgz")
  let r = spawnSync("tar", ["-czf", omoTgz, "-C", omoDir, "package"])
  assert.equal(r.status, 0)
  const spRoot = path.join(fixture, `superpowers-${SUPERPOWERS_COMMIT}`)
  fs.mkdirSync(path.join(spRoot, "skills", "brainstorming"), { recursive: true })
  fs.writeFileSync(path.join(spRoot, "skills", "brainstorming", "SKILL.md"), "---\nname: brainstorming\n---\n")
  fs.writeFileSync(path.join(spRoot, "LICENSE"), "MIT")
  const spTgz = path.join(fixture, "sp.tar.gz")
  r = spawnSync("tar", ["-czf", spTgz, "-C", fixture, `superpowers-${SUPERPOWERS_COMMIT}`])
  assert.equal(r.status, 0)
  const omo = fs.readFileSync(omoTgz)
  const sp = fs.readFileSync(spTgz)
  const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex")
  const { server, base } = await serve({
    "/embercode-linux-x64": FAKE_BIN,
    "/embercode-linux-x64.sha256": `${GOOD_SHA}  embercode-linux-x64\n`,
    "/omo.tgz": omo,
    "/sp.tar.gz": sp
  })
  try {
    const { res, root, dest } = await runInstall(base, {
      EMBERCODE_SKIP_ADDONS: "0",
      EMBERCODE_OMO_URL: `${base}/omo.tgz`,
      EMBERCODE_OMO_SHA256: sha(omo),
      EMBERCODE_SUPERPOWERS_URL: `${base}/sp.tar.gz`,
      EMBERCODE_SUPERPOWERS_SHA256: sha(sp)
    })
    assert.equal(res.status, 0, res.stderr || res.stdout)
    assert.equal(fs.readFileSync(path.join(dest, "vendor", "oh-my-opencode-slim", "marker.txt"), "utf8"), "omo-vendor")
    assert.equal(fs.readFileSync(path.join(dest, "vendor", "superpowers", "COMMIT"), "utf8").trim(), SUPERPOWERS_COMMIT)
    assert.ok(fs.existsSync(path.join(dest, "vendor", "superpowers", "skills", "brainstorming", "SKILL.md")))
    assert.match(res.stdout, /oh-my-opencode-slim 3\.0\.10 preinstalled/)
    assert.match(res.stdout, /Superpowers .* preinstalled/)
    fs.rmSync(root, { recursive: true, force: true })
  } finally {
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(fixture, { recursive: true, force: true })
  }
})

test("the fork patch updater uses the release install path and supports the helper path override", () => {
  const patch = fs.readFileSync(path.join(ROOT, "fork/patches/0001-embercode-fork.patch"), "utf8")
  assert.ok(patch.includes("EMBERCODE_HELPER_DIR:-/usr/local/libexec/embercode"))
  assert.ok(patch.includes("scripts/install.sh"))
  assert.ok(patch.includes("10 minutes"))
  assert.ok(patch.includes("SUDO_ASKPASS"))
  assert.ok(patch.includes("sudo -A"))
  assert.ok(patch.includes("renderer.suspend()"))
  assert.ok(patch.includes("renderer.resume()"))
  assert.ok(patch.includes("detached: false"))
  const workflow = fs.readFileSync(path.join(ROOT, ".github/workflows/release-fork.yml"), "utf8")
  assert.ok(workflow.includes("embercode-linux-x64"))
  assert.ok(workflow.includes("gh release upload"))
  assert.ok(workflow.includes("sha256sum"))
})
