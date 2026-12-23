import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"

const ROOT = process.cwd()

function makeRepo(tmp) {
  const repo = path.join(tmp, "repo")
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true })
  fs.cpSync(path.join(ROOT, "scripts"), path.join(repo, "scripts"), { recursive: true })
  for (const name of ["lib", "docs", "bin"]) fs.symlinkSync(path.join(ROOT, name), path.join(repo, name))
  for (const name of ["VERSION", "package.json", "README.md", "LICENSE"]) {
    fs.symlinkSync(path.join(ROOT, name), path.join(repo, name))
  }
  fs.mkdirSync(path.join(repo, "fork"), { recursive: true })
  fs.symlinkSync(path.join(ROOT, "fork", "patches"), path.join(repo, "fork", "patches"))
  fs.copyFileSync(path.join(ROOT, "fork", "SHA256SUMS"), path.join(repo, "fork", "SHA256SUMS"))
  return repo
}

function runScript(script, env, args = []) {
  return spawnSync("bash", [script, ...args], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 20000 })
}

test("install.sh rejects dangerous EMBERCODE_INSTALL_DIR values before deleting anything", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-safety-"))
  const home = path.join(tmp, "home")
  fs.mkdirSync(home, { recursive: true })
  const repo = makeRepo(tmp)
  const marker = path.join(home, "keep.txt")
  fs.writeFileSync(marker, "keep")
  // Make the repo live inside an "embercode" folder to test the ancestor rule.
  const nested = path.join(home, "embercode", "repo")
  fs.mkdirSync(path.dirname(nested), { recursive: true })
  fs.renameSync(repo, nested)
  const script = path.join(nested, "scripts", "install.sh")
  const bad = [
    "",
    "/",
    "/usr",
    "/bin",
    "/etc",
    "/home",
    "/root",
    "/var",
    "/opt",
    path.join(home, "not-embercode"),
    path.join(home, ".local", "share", "embercode", "..", "..", ".."),
    home,
    // ancestor of the repo folder
    path.join(tmp, "embercode"),
    // valid name but outside $HOME
    path.join(tmp, "outside", "embercode")
  ]
  bad.push(path.join(home, "embercode"))
  for (const dest of bad) {
    const res = runScript(script, {
      HOME: home,
      EMBERCODE_INSTALL_DIR: dest,
      EMBERCODE_BIN_DIR: path.join(tmp, "bin")
    })
    assert.notEqual(res.status, 0, `must reject DEST=${JSON.stringify(dest)}`)
    assert.match(res.stderr + res.stdout, /refusing EMBERCODE_INSTALL_DIR/, `clear error for ${JSON.stringify(dest)}`)
    assert.equal(fs.readFileSync(marker, "utf8"), "keep")
  }
  fs.rmSync(tmp, { recursive: true, force: true })
})

test("install.sh does not trust a stale vendor/bun and rejects a bad download hash", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-bun-safety-"))
  const home = path.join(tmp, "home")
  const dest = path.join(home, ".local", "share", "embercode")
  fs.mkdirSync(path.join(dest, "vendor"), { recursive: true })
  const fakeBun = path.join(dest, "vendor", "bun")
  fs.writeFileSync(fakeBun, "#!/bin/sh\necho 1.4.4\n")
  fs.chmodSync(fakeBun, 0o755)
  const repo = makeRepo(tmp)
  const fakeFork = path.join(tmp, "fake-embercode")
  fs.writeFileSync(fakeFork, "#!/bin/sh\nexit 0\n")
  fs.chmodSync(fakeFork, 0o755)
  // Fake curl writes garbage so the pinned SHA-256 check must fail.
  const fakeBin = path.join(tmp, "fakebin")
  fs.mkdirSync(fakeBin)
  const fakeCurl = path.join(fakeBin, "curl")
  fs.writeFileSync(fakeCurl, '#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; *) shift;; esac; done\nprintf garbage > "$out"\nexit 0\n')
  fs.chmodSync(fakeCurl, 0o755)
  const res = runScript(path.join(repo, "scripts", "install.sh"), {
    HOME: home,
    EMBERCODE_INSTALL_DIR: dest,
    EMBERCODE_BIN_DIR: path.join(tmp, "bin"),
    EMBERCODE_FORK_BIN: fakeFork,
    PATH: `${fakeBin}:${process.env.PATH}`
  })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr + res.stdout, /SHA-256 di bun non valido|download di bun fallito/)
  assert.equal(fs.existsSync(fakeBun), false, "stale unverified bun must be removed")
  fs.rmSync(tmp, { recursive: true, force: true })
})

test("uninstall.sh --purge removes only EmberCode files and keeps foreign files", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-uninstall-"))
  const home = path.join(tmp, "home")
  const data = path.join(home, ".embercode")
  const dest = path.join(home, ".local", "share", "embercode")
  const bin = path.join(home, ".local", "bin")
  fs.mkdirSync(path.join(data, "logs"), { recursive: true })
  fs.mkdirSync(path.join(data, "tui", "data"), { recursive: true })
  fs.mkdirSync(path.join(data, "wgcf-download-123"), { recursive: true })
  fs.mkdirSync(dest, { recursive: true })
  fs.mkdirSync(bin, { recursive: true })
  for (const name of ["config.json", "config.json.bak", "last-egress.json", "fingerprint.json", "models-cache.json", "keep-me.db"]) {
    fs.writeFileSync(path.join(data, name), "x")
  }
  fs.writeFileSync(path.join(data, "logs", "gateway.log"), "x")
  fs.writeFileSync(path.join(data, "tui", "data", "state.json"), "x")
  fs.writeFileSync(path.join(data, "wgcf-download-123", "wgcf"), "x")
  fs.writeFileSync(path.join(bin, "embercode"), "x")
  const res = runScript(
    path.join(ROOT, "scripts", "uninstall.sh"),
    {
      HOME: home,
      EMBERCODE_HOME: data,
      EMBERCODE_INSTALL_DIR: dest,
      EMBERCODE_BIN_DIR: bin
    },
    ["--purge"]
  )
  assert.equal(res.status, 0, res.stderr)
  for (const gone of [
    "config.json",
    "config.json.bak",
    "last-egress.json",
    "fingerprint.json",
    "models-cache.json",
    "logs",
    "tui",
    "wgcf-download-123"
  ]) {
    assert.equal(fs.existsSync(path.join(data, gone)), false, `${gone} removed`)
  }
  assert.equal(fs.readFileSync(path.join(data, "keep-me.db"), "utf8"), "x")
  assert.equal(fs.existsSync(data), true, "folder kept while foreign files remain")
  assert.equal(fs.existsSync(dest), false)
  assert.equal(fs.existsSync(path.join(bin, "embercode")), false)

  // When only EmberCode files exist, the folder is removed.
  fs.rmSync(path.join(data, "keep-me.db"))
  const res2 = runScript(
    path.join(ROOT, "scripts", "uninstall.sh"),
    {
      HOME: home,
      EMBERCODE_HOME: data,
      EMBERCODE_INSTALL_DIR: dest,
      EMBERCODE_BIN_DIR: bin
    },
    ["--purge"]
  )
  assert.equal(res2.status, 0, res2.stderr)
  assert.equal(fs.existsSync(data), false)
  fs.rmSync(tmp, { recursive: true, force: true })
})
