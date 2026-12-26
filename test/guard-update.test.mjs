import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import net from "node:net"
import { spawn, spawnSync } from "node:child_process"
import {
  archiveUrls,
  downloadArchive,
  fetchLatestVersionOnHost,
  networkErrorReason,
  releaseReadyOnHost,
  runGuardUpdate,
  updateHelperFiles
} from "../lib/guard-update.mjs"

function gzipBytes(text = "ok") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-gz-"))
  try {
    const file = path.join(tmp, "a.txt")
    fs.writeFileSync(file, text)
    const out = path.join(tmp, "a.gz")
    const res = spawnSync("gzip", ["-c", file], { encoding: "buffer" })
    assert.equal(res.status, 0, res.stderr?.toString())
    fs.writeFileSync(out, res.stdout)
    return fs.readFileSync(out)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

function makeArchive(version, { helperContent = "helper-v2", guardContent = "guard-v2", installScript } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-archive-"))
  try {
    const dir = path.join(root, "embercode-main")
    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true })
    fs.mkdirSync(path.join(dir, "lib"), { recursive: true })
    fs.writeFileSync(path.join(dir, "VERSION"), `${version}\n`)
    fs.writeFileSync(
      path.join(dir, "scripts", "install-root-helper.sh"),
      '#!/usr/bin/env bash\nFILES="root-helper.mjs guard-update.mjs"\n'
    )
    fs.writeFileSync(path.join(dir, "lib", "root-helper.mjs"), helperContent)
    fs.writeFileSync(path.join(dir, "lib", "guard-update.mjs"), guardContent)
    fs.writeFileSync(
      path.join(dir, "scripts", "install.sh"),
      installScript ||
        '#!/usr/bin/env bash\nset -euo pipefail\nDEST="${EMBERCODE_INSTALL_DIR:?}"\nmkdir -p "$DEST/lib"\ncp "$(dirname "$0")/../VERSION" "$DEST/VERSION"\ncp "$(dirname "$0")/../lib/root-helper.mjs" "$DEST/lib/root-helper.mjs"\necho "Installed fixture $DEST"\n'
    )
    const tarPath = path.join(root, "main.tar.gz")
    const res = spawnSync("tar", ["-czf", tarPath, "-C", root, "embercode-main"], { encoding: "utf8" })
    assert.equal(res.status, 0, res.stderr)
    return fs.readFileSync(tarPath)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

function okBuffer(buffer) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-length": String(buffer.length) }),
    arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
  }
}

test("downloadArchive retries, falls back to codeload and reports clear DNS errors", async () => {
  const archive = makeArchive("0.5.36")
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    if (url.startsWith("https://github.com/")) {
      throw Object.assign(new Error("fetch failed"), { cause: { code: "EAI_AGAIN", message: "getaddrinfo EAI_AGAIN github.com" } })
    }
    return okBuffer(archive)
  }
  const got = await downloadArchive("0.5.36", { fetchImpl, retries: 2, delayMs: 1 })
  assert.deepEqual(got, archive)
  assert.ok(calls[0].startsWith("https://github.com/Tronko104/embercode/archive/"))
  assert.equal(calls.filter((u) => u.startsWith("https://github.com/")).length, 2)
  assert.ok(calls.at(-1).startsWith("https://codeload.github.com/Tronko104/embercode/"))

  await assert.rejects(
    () =>
      downloadArchive("0.9.9", {
        fetchImpl: async () => {
          throw Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND github.com" } })
        },
        delayMs: 1
      }),
    (err) => {
      assert.match(err.message, /could not download EmberCode v0\.9\.9 from GitHub: DNS lookup failed \(cannot resolve GitHub\)/)
      assert.match(err.message, /Check your internet connection, then run \/update again/)
      assert.match(err.message, /EmberCode was not changed/)
      return true
    }
  )

  await assert.rejects(
    () =>
      downloadArchive("0.5.36", {
        fetchImpl: async () => okBuffer(Buffer.from("<html>not an archive</html>")),
        retries: 1,
        delayMs: 1
      }),
    /invalid update archive/
  )
  assert.ok(archiveUrls("0.5.36")[1].includes("codeload.github.com"))
})

test("update checks and release readiness use clear messages and host retries", async () => {
  let calls = 0
  const version = await fetchLatestVersionOnHost({
    fetchImpl: async () => {
      calls++
      if (calls === 1) return { ok: false, status: 503 }
      return { ok: true, status: 200, text: async () => "0.5.36\n" }
    },
    retries: 2,
    delayMs: 1
  })
  assert.equal(version, "0.5.36")
  assert.equal(calls, 2)

  await assert.rejects(
    () =>
      fetchLatestVersionOnHost({
        fetchImpl: async () => {
          throw Object.assign(new Error("fetch failed"), { cause: { code: "EAI_AGAIN" } })
        },
        retries: 1,
        delayMs: 1
      }),
    /could not check for EmberCode updates: DNS lookup failed \(cannot resolve GitHub\)\. Check your internet connection, then run \/update again\./
  )

  const headCalls = []
  assert.equal(
    await releaseReadyOnHost("0.5.36", {
      fetchImpl: async (url, opts) => {
        headCalls.push([url, opts.method])
        return { ok: true, status: 200 }
      },
      retries: 1,
      delayMs: 1
    }),
    true
  )
  assert.equal(headCalls.length, 3)
  assert.ok(headCalls.every(([, method]) => method === "HEAD"))
  assert.equal(
    await releaseReadyOnHost("0.5.36", {
      fetchImpl: async () => ({ ok: false, status: 404 }),
      retries: 1,
      delayMs: 1
    }),
    false
  )
  assert.equal(networkErrorReason({ status: 404, message: "GitHub returned HTTP 404" }), "GitHub returned HTTP 404")
})

test("runGuardUpdate downloads on the host, installs as the user and updates the root helper atomically", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-gu-update-"))
  try {
    const home = path.join(work, "home")
    const helperDir = path.join(home, ".local", "libexec", "embercode")
    fs.mkdirSync(helperDir, { recursive: true })
    fs.writeFileSync(path.join(helperDir, "root-helper.mjs"), "old-helper")
    fs.writeFileSync(path.join(helperDir, "guard-update.mjs"), "old-guard")
    fs.writeFileSync(path.join(helperDir, "stale.mjs"), "stale")
    const archive = makeArchive("0.5.36")
    const uid = typeof process.getuid === "function" ? process.getuid() : 0
    const gid = typeof process.getgid === "function" ? process.getgid() : 0
    const result = await runGuardUpdate({
      version: "0.5.36",
      uid,
      gid,
      user: "tester",
      userHome: home,
      helperDir,
      tmpBase: work,
      fetchImpl: async () => okBuffer(archive),
      retries: 1,
      delayMs: 1
    })
    assert.equal(result.version, "0.5.36")
    assert.equal(result.helperUpdated, true)
    assert.ok(result.helperFiles.includes("root-helper.mjs"))
    assert.ok(result.helperFiles.includes("guard-update.mjs"))
    assert.equal(fs.readFileSync(path.join(home, ".local/share/embercode/VERSION"), "utf8").trim(), "0.5.36")
    assert.equal(fs.readFileSync(path.join(helperDir, "root-helper.mjs"), "utf8"), "helper-v2")
    assert.equal(fs.readFileSync(path.join(helperDir, "guard-update.mjs"), "utf8"), "guard-v2")
    assert.equal(fs.existsSync(path.join(helperDir, "stale.mjs")), false)
    assert.equal(fs.readFileSync(path.join(helperDir, ".version"), "utf8").trim(), "0.5.36")
    assert.ok(result.helperFiles.includes(".version"))
    assert.equal(fs.readdirSync(work).filter((name) => name.startsWith("embercode-update-")).length, 0)

    // A missing network leaves the old version and the root helper untouched.
    fs.writeFileSync(path.join(home, ".local/share/embercode/VERSION"), "0.5.35\n")
    fs.writeFileSync(path.join(helperDir, "root-helper.mjs"), "keep-old")
    await assert.rejects(
      () =>
        runGuardUpdate({
          version: "0.5.37",
          uid,
          gid,
          user: "tester",
          userHome: home,
          helperDir,
          tmpBase: work,
          fetchImpl: async () => {
            throw Object.assign(new Error("fetch failed"), { cause: { code: "EAI_AGAIN" } })
          },
          retries: 1,
          delayMs: 1
        }),
      /could not download EmberCode v0\.5\.37 from GitHub: DNS lookup failed/
    )
    assert.equal(fs.readFileSync(path.join(home, ".local/share/embercode/VERSION"), "utf8").trim(), "0.5.35")
    assert.equal(fs.readFileSync(path.join(helperDir, "root-helper.mjs"), "utf8"), "keep-old")
    assert.equal(fs.readdirSync(work).filter((name) => name.startsWith("embercode-update-")).length, 0)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test("updateHelperFiles refuses unsafe helper folders and file lists", () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-helper-safe-"))
  try {
    const src = path.join(work, "src")
    fs.mkdirSync(path.join(src, "scripts"), { recursive: true })
    fs.mkdirSync(path.join(src, "lib"), { recursive: true })
    fs.writeFileSync(path.join(src, "scripts", "install-root-helper.sh"), 'FILES="ok.mjs ../evil.mjs"\n')
    fs.writeFileSync(path.join(src, "lib", "ok.mjs"), "ok")
    assert.throws(() => updateHelperFiles(src, path.join(work, "not-embercode")), /invalid root helper folder/)
    const helperDir = path.join(work, "helper", "embercode")
    assert.throws(() => updateHelperFiles(src, helperDir), /invalid root helper file name/)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

function runUpdateHost(socketPath, token, args, respond) {
  return new Promise((resolve) => {
    let request = null
    const server = net.createServer((conn) => {
      let buffer = ""
      conn.on("data", (chunk) => {
        buffer += chunk.toString()
        if (!buffer.includes("\n")) return
        request = JSON.parse(buffer.split("\n")[0])
        const payload = respond(request)
        conn.write(JSON.stringify(payload) + "\n")
        conn.end()
      })
    })
    server.listen(socketPath, () => {
      const env = { ...process.env, EMBERCODE_CONTROL_SOCK: socketPath, EMBERCODE_CONTROL_TOKEN: token }
      const child = spawn(process.execPath, ["lib/update-host.mjs", ...args], { env })
      let stdout = ""
      let stderr = ""
      child.stdout.on("data", (c) => (stdout += c))
      child.stderr.on("data", (c) => (stderr += c))
      child.on("close", (status) => {
        server.close(() => resolve({ status, stdout, stderr, request }))
      })
    })
  })
}

test("update-host sends version check, readiness and apply requests over the guard socket", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-update-host-"))
  try {
    const seen = []
    const respond = (request) => {
      seen.push(request)
      if (request.cmd === "update-check") return { ok: true, latest: "0.5.36" }
      if (request.cmd === "update-ready") return { ok: true, ready: true }
      if (request.cmd === "update") return { ok: true, version: request.version, helperUpdated: true }
      return { ok: false, error: "unknown command" }
    }
    const sock = path.join(work, "guard.sock")
    let out = await runUpdateHost(sock, "tok", ["latest"], respond)
    assert.equal(out.status, 0, out.stderr)
    assert.equal(out.stdout.trim(), "0.5.36")
    assert.equal(out.request.cmd, "update-check")
    out = await runUpdateHost(sock, "tok", ["ready", "0.5.36"], respond)
    assert.equal(out.status, 0, out.stderr)
    assert.equal(out.stdout.trim(), "true")
    assert.equal(out.request.version, "0.5.36")
    out = await runUpdateHost(sock, "tok", ["apply", "0.5.36"], respond)
    assert.equal(out.status, 0, out.stderr)
    assert.match(out.stdout, /EmberCode v0\.5\.36 installed\. Restart embercode to use it\./)
    assert.equal(out.request.cmd, "update")
    assert.equal(out.request.version, "0.5.36")
    assert.deepEqual(seen.map((r) => r.cmd), ["update-check", "update-ready", "update"])
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test("update-host returns exit 3 when the host helper is unavailable and exit 1 with clear errors", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-update-host-"))
  try {
    const sock = path.join(work, "guard.sock")
    let out = await runUpdateHost(sock, "tok", ["apply", "0.5.36"], () => ({ ok: false, error: "unknown command" }))
    assert.equal(out.status, 3)
    assert.equal(out.stderr, "")

    out = await runUpdateHost(sock, "tok", ["apply", "0.5.36"], () => ({
      ok: false,
      error: "could not download EmberCode v0.5.36 from GitHub: DNS lookup failed (cannot resolve GitHub). EmberCode was not changed."
    }))
    assert.equal(out.status, 1)
    assert.match(out.stderr, /update failed: could not download EmberCode v0\.5\.36 from GitHub: DNS lookup failed/)
    assert.match(out.stderr, /EmberCode was not changed/)

    const env = { ...process.env }
    delete env.EMBERCODE_CONTROL_SOCK
    delete env.EMBERCODE_CONTROL_TOKEN
    const res = spawnSync(process.execPath, ["lib/update-host.mjs", "apply", "0.5.36"], { env, encoding: "utf8" })
    assert.equal(res.status, 3)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})
