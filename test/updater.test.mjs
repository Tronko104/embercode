import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import { spawnSync } from "node:child_process"
import {
  parseVersion,
  isNewerVersion,
  fetchLatestVersion,
  checkForUpdate,
  helperFiles,
  helperNeedsUpdate,
  performUpdate,
  VERSION_URL,
  TARBALL_URL
} from "../lib/updater.mjs"

test("version comparison understands major, minor and patch", () => {
  assert.deepEqual(parseVersion("v0.4.3"), [0, 4, 3])
  assert.deepEqual(parseVersion("1.2"), [1, 2, 0])
  assert.equal(parseVersion("main"), null)
  assert.equal(isNewerVersion("0.4.3", "0.4.2"), true)
  assert.equal(isNewerVersion("0.4.2", "0.4.2"), false)
  assert.equal(isNewerVersion("0.4.1", "0.4.2"), false)
  assert.equal(isNewerVersion("0.10.0", "0.9.9"), true)
  assert.equal(isNewerVersion("bad", "0.4.2"), false)
})

test("the updater only points at EmberCode, never at OpenCode", () => {
  assert.equal(VERSION_URL, "https://raw.githubusercontent.com/Tronko104/embercode/main/VERSION")
  assert.equal(TARBALL_URL, "https://github.com/Tronko104/embercode/archive/refs/heads/main.tar.gz")
  assert.doesNotMatch(VERSION_URL + TARBALL_URL, /opencode/i)
})

test("checkForUpdate reports a newer version and stays silent on network errors", async () => {
  const ok = await checkForUpdate({
    currentVersion: "0.4.2",
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => "0.4.3\n" })
  })
  assert.deepEqual(ok, { available: true, latest: "0.4.3", error: null })

  const same = await checkForUpdate({
    currentVersion: "0.4.3",
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => "0.4.3" })
  })
  assert.equal(same.available, false)
  assert.equal(same.latest, "0.4.3")

  const down = await checkForUpdate({
    currentVersion: "0.4.3",
    fetchImpl: async () => {
      throw new Error("getaddrinfo ENOTFOUND")
    }
  })
  assert.equal(down.available, false)
  assert.equal(down.latest, null)
  assert.match(down.error, /network error/)

  await assert.rejects(
    () => fetchLatestVersion({ fetchImpl: async () => ({ ok: false, status: 404, text: async () => "" }) }),
    /HTTP 404/
  )
  await assert.rejects(
    () => fetchLatestVersion({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => "<html>" }) }),
    /invalid version/
  )
})

function makeSource(root, { version, helperContent = "helper-v2", installScript } = {}) {
  const dir = path.join(root, "embercode-main")
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true })
  fs.mkdirSync(path.join(dir, "lib"), { recursive: true })
  fs.writeFileSync(path.join(dir, "VERSION"), `${version}\n`)
  fs.writeFileSync(
    path.join(dir, "scripts", "install-root-helper.sh"),
    '#!/usr/bin/env bash\nFILES="root-helper.mjs root-net.mjs"\n'
  )
  fs.writeFileSync(path.join(dir, "lib", "root-helper.mjs"), helperContent)
  fs.writeFileSync(path.join(dir, "lib", "root-net.mjs"), "net")
  fs.writeFileSync(
    path.join(dir, "scripts", "install.sh"),
    installScript ||
      '#!/usr/bin/env bash\nset -euo pipefail\nDEST="${EMBERCODE_INSTALL_DIR:?}"\nmkdir -p "$DEST"\ncp "$(cd "$(dirname "$0")/.." && pwd)/VERSION" "$DEST/VERSION"\necho "Installed: $DEST"\n'
  )
  return dir
}

function tarSource(root, dir) {
  const tarPath = path.join(root, "main.tar.gz")
  const res = spawnSync("tar", ["-czf", tarPath, "-C", root, "embercode-main"], { encoding: "utf8" })
  assert.equal(res.status, 0, res.stderr)
  return fs.readFileSync(tarPath)
}

function startServer(routes) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const route = routes[req.url]
      if (!route) {
        res.writeHead(404)
        res.end("not found")
        return
      }
      route(res)
    })
    server.listen(0, "127.0.0.1", () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }))
  })
}

test("performUpdate downloads the tarball, runs install.sh, checks the version and skips the root helper when unchanged", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-upd-test-"))
  try {
    const srcRoot = path.join(work, "src")
    fs.mkdirSync(srcRoot)
    makeSource(srcRoot, { version: "0.4.3" })
    const archive = tarSource(srcRoot, srcRoot)
    const { server, base } = await startServer({
      "/main.tar.gz": (res) => {
        res.writeHead(200, { "content-type": "application/gzip" })
        res.end(archive)
      }
    })
    try {
      const installDir = path.join(work, "install")
      const helperDir = path.join(work, "helper")
      fs.mkdirSync(installDir)
      fs.writeFileSync(path.join(installDir, "VERSION"), "0.4.2\n")
      fs.mkdirSync(helperDir)
      fs.writeFileSync(path.join(helperDir, "root-helper.mjs"), "helper-v2")
      fs.writeFileSync(path.join(helperDir, "root-net.mjs"), "net")
      fs.writeFileSync(path.join(helperDir, ".version"), "0.4.3\n")

      const calls = []
      const run = (cmd, args, opts) => {
        calls.push([cmd, ...args])
        if (cmd === "sudo") return { status: 0 }
        return spawnSync(cmd, args, opts)
      }
      const result = await performUpdate({
        currentVersion: "0.4.2",
        fetchImpl: fetch,
        run,
        env: { ...process.env, EMBERCODE_INSTALL_DIR: installDir },
        installDir,
        helperDir,
        tarballUrl: `${base}/main.tar.gz`,
        tmpRoot: work
      })
      assert.equal(result.ok, true)
      assert.equal(result.version, "0.4.3")
      assert.equal(result.previous, "0.4.2")
      assert.equal(result.helperUpdated, false)
      assert.equal(result.helperWarning, null)
      assert.equal(fs.readFileSync(path.join(installDir, "VERSION"), "utf8").trim(), "0.4.3")
      assert.equal(calls.some((c) => c[0] === "sudo"), false, "root helper must not be reinstalled when unchanged")
      assert.ok(calls.some((c) => c[0] === "bash" && c[1].endsWith("scripts/install.sh")))
      // temp folder is cleaned up
      assert.equal(fs.readdirSync(work).filter((n) => n.startsWith("embercode-update-")).length, 0)
    } finally {
      server.close()
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test("performUpdate reinstalls the root helper only when helper files changed", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-upd-test-"))
  try {
    const srcRoot = path.join(work, "src")
    fs.mkdirSync(srcRoot)
    makeSource(srcRoot, { version: "0.4.3", helperContent: "helper-v3" })
    const archive = tarSource(srcRoot, srcRoot)
    const { server, base } = await startServer({
      "/main.tar.gz": (res) => {
        res.writeHead(200)
        res.end(archive)
      }
    })
    try {
      const installDir = path.join(work, "install")
      const helperDir = path.join(work, "helper")
      fs.mkdirSync(installDir)
      fs.mkdirSync(helperDir)
      fs.writeFileSync(path.join(helperDir, "root-helper.mjs"), "helper-v2")
      fs.writeFileSync(path.join(helperDir, "root-net.mjs"), "net")
      assert.equal(helperNeedsUpdate(path.join(srcRoot, "embercode-main"), helperDir), true)
      assert.equal(helperNeedsUpdate(path.join(srcRoot, "embercode-main"), path.join(work, "missing")), true)

      const calls = []
      const run = (cmd, args, opts) => {
        calls.push([cmd, ...args])
        if (cmd === "sudo") return { status: 0 }
        return spawnSync(cmd, args, opts)
      }
      const result = await performUpdate({
        currentVersion: "0.4.2",
        fetchImpl: fetch,
        run,
        env: { ...process.env },
        installDir,
        helperDir,
        tarballUrl: `${base}/main.tar.gz`,
        tmpRoot: work
      })
      assert.equal(result.helperUpdated, true)
      const sudo = calls.find((c) => c[0] === "sudo")
      assert.ok(sudo, "sudo install-root-helper must run")
      assert.ok(sudo[2].endsWith("scripts/install-root-helper.sh"))
    } finally {
      server.close()
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test("performUpdate fails cleanly without network or on a bad tarball and changes nothing", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-upd-test-"))
  try {
    const installDir = path.join(work, "install")
    fs.mkdirSync(installDir)
    fs.writeFileSync(path.join(installDir, "VERSION"), "0.4.2\n")
    const run = () => {
      throw new Error("must not run install when the download fails")
    }
    await assert.rejects(
      () =>
        performUpdate({
          currentVersion: "0.4.2",
          fetchImpl: async () => {
            throw new Error("getaddrinfo ENOTFOUND github.com")
          },
          run,
          installDir,
          tmpRoot: work
        }),
      /download failed \(no network\?\)/
    )
    assert.equal(fs.readFileSync(path.join(installDir, "VERSION"), "utf8").trim(), "0.4.2")

    await assert.rejects(
      () =>
        performUpdate({
          currentVersion: "0.4.2",
          fetchImpl: async () => ({ ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) }),
          run,
          installDir,
          tmpRoot: work
        }),
      /download failed: HTTP 503/
    )

    const tarRun = (cmd, args, opts) => (cmd === "sudo" ? { status: 0 } : spawnSync(cmd, args, opts))
    await assert.rejects(
      () =>
        performUpdate({
          currentVersion: "0.4.2",
          fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }),
          run: tarRun,
          installDir,
          tmpRoot: work
        }),
      /extract failed/
    )
    assert.equal(fs.readFileSync(path.join(installDir, "VERSION"), "utf8").trim(), "0.4.2")
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test("performUpdate reports a version mismatch after install", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-upd-test-"))
  try {
    const srcRoot = path.join(work, "src")
    fs.mkdirSync(srcRoot)
    makeSource(srcRoot, {
      version: "0.4.3",
      installScript: '#!/usr/bin/env bash\nexit 0\n'
    })
    const archive = tarSource(srcRoot, srcRoot)
    const { server, base } = await startServer({
      "/main.tar.gz": (res) => {
        res.writeHead(200)
        res.end(archive)
      }
    })
    try {
      const installDir = path.join(work, "install")
      fs.mkdirSync(installDir)
      fs.writeFileSync(path.join(installDir, "VERSION"), "0.4.2\n")
      const run = (cmd, args, opts) => (cmd === "sudo" ? { status: 0 } : spawnSync(cmd, args, opts))
      await assert.rejects(
        () =>
          performUpdate({
            currentVersion: "0.4.2",
            fetchImpl: fetch,
            run,
            installDir,
            helperDir: path.join(work, "helper"),
            tarballUrl: `${base}/main.tar.gz`,
            tmpRoot: work
          }),
        /installed version check failed: expected v0\.4\.3, found v0\.4\.2/
      )
    } finally {
      server.close()
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test("helperFiles reads the FILES list from scripts/install-root-helper.sh", () => {
  const files = helperFiles(path.resolve("."))
  assert.ok(files.includes("root-helper.mjs"))
  assert.ok(files.includes("root-net.mjs"))
  assert.ok(files.includes("guard-sec.mjs"))
  assert.ok(files.includes("quota-search.mjs"))
  assert.deepEqual(helperFiles("/nonexistent-folder"), [])
})

test("helperNeedsUpdate also reacts to a version marker, missing module or stale module", () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-upd-marker-"))
  try {
    const srcRoot = path.join(work, "src")
    fs.mkdirSync(srcRoot)
    const src = makeSource(srcRoot, { version: "0.5.39" })
    const helperDir = path.join(work, "helper")
    fs.mkdirSync(helperDir)
    fs.writeFileSync(path.join(helperDir, "root-helper.mjs"), "helper-v2")
    fs.writeFileSync(path.join(helperDir, "root-net.mjs"), "net")
    // Old helper without the version marker: must be refreshed.
    assert.equal(helperNeedsUpdate(src, helperDir), true)
    fs.writeFileSync(path.join(helperDir, ".version"), "0.5.39\n")
    assert.equal(helperNeedsUpdate(src, helperDir), false)
    // A new version with identical modules still forces a helper refresh.
    fs.writeFileSync(path.join(src, "VERSION"), "0.5.40\n")
    assert.equal(helperNeedsUpdate(src, helperDir), true)
    fs.writeFileSync(path.join(src, "VERSION"), "0.5.39\n")
    // A stale module left by an old version forces a helper refresh.
    fs.writeFileSync(path.join(helperDir, "stale.mjs"), "old")
    assert.equal(helperNeedsUpdate(src, helperDir), true)
    fs.rmSync(path.join(helperDir, "stale.mjs"))
    // A required module missing from the helper forces a helper refresh.
    fs.rmSync(path.join(helperDir, "root-net.mjs"))
    assert.equal(helperNeedsUpdate(src, helperDir), true)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})
