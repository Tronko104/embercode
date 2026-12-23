import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import crypto from "node:crypto"
import { spawn } from "node:child_process"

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

async function runInstall(base, extraEnv = {}, pinSha = GOOD_SHA) {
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
    assert.match(res.stdout, /verificata e installata/)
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
    assert.match(res.stderr + res.stdout, /SHA-256 della TUI non valido/)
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
    assert.match(res.stderr + res.stdout, /Download del binario TUI/)
    assert.match(res.stderr + res.stdout, /EMBERCODE_BUILD_FORK=1/)
    fs.rmSync(root, { recursive: true, force: true })
  } finally {
    await new Promise((r) => server.close(r))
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
