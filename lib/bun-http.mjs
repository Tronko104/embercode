import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { appRoot } from "./config.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HELPER = path.join(HERE, "bun-http-helper.mjs")

export function bunBinaryPath() {
  const candidates = [
    process.env.EMBERCODE_BUN,
    path.join(appRoot(), "vendor", "bun"),
    path.join(HERE, "..", "vendor", "bun"),
    path.join(os.homedir(), ".local", "share", "embercode", "vendor", "bun"),
    path.join(os.homedir(), ".bun", "bin", "bun"),
    "/usr/bin/bun",
    "/usr/local/bin/bun"
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate)
      if (!stat.isFile()) continue
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {
      // keep looking
    }
  }
  return null
}

/**
 * Minimal fetch() replacement that sends the request through a Bun subprocess.
 * Returns an object with ok, status, headers.get(), body (async iterable), text(), json().
 */
export async function bunFetch(url, { method = "GET", headers, body, signal } = {}) {
  const bun = bunBinaryPath()
  if (!bun) {
    const err = new Error("bun runtime not found: reinstall EmberCode (the installer bundles bun) or set EMBERCODE_BUN")
    err.code = "BUN_MISSING"
    throw err
  }
  const child = spawn(bun, [HELPER], { stdio: ["pipe", "pipe", "pipe"], env: process.env })
  let stderr = ""
  let settled = false
  let childError = null
  const cleanup = () => {
    if (settled) return
    settled = true
    if (signal) signal.removeEventListener?.("abort", onAbort)
    try {
      if (child.exitCode === null && !child.killed) child.kill("SIGKILL")
    } catch {
      // already gone
    }
  }
  function onAbort() {
    try {
      child.kill("SIGKILL")
    } catch {
      // ignore
    }
  }
  child.on("error", (err) => {
    childError = err
    cleanup()
  })
  child.stderr.on("data", (d) => {
    if (stderr.length < 4000) stderr += d.toString()
  })
  child.stdin.on("error", () => {})
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  const proxy = process.env.EMBERCODE_EXIT_PROXY || undefined
  child.stdin.end(JSON.stringify({ url, method, headers: headers || {}, body, proxy }))

  const iterator = child.stdout[Symbol.asyncIterator]()
  let leftover = Buffer.alloc(0)
  let headLine = null
  try {
    while (headLine === null) {
      const { value, done } = await iterator.next()
      if (done) break
      leftover = Buffer.concat([leftover, Buffer.from(value)])
      const nl = leftover.indexOf(10)
      if (nl >= 0) {
        headLine = leftover.slice(0, nl).toString("utf8")
        leftover = leftover.slice(nl + 1)
      }
    }
  } catch (err) {
    cleanup()
    const reason = childError?.message || err?.message || "read failed"
    throw new Error(`bun transport failed: ${reason}`)
  }
  if (headLine === null) {
    cleanup()
    const reason =
      childError?.message ||
      (signal?.aborted ? "aborted" : stderr.trim().slice(0, 300) || "no response from bun transport")
    throw new Error(`bun transport failed: ${reason}`)
  }
  let meta
  try {
    meta = JSON.parse(headLine)
  } catch (err) {
    cleanup()
    throw new Error(`bun transport failed: invalid response header (${err?.message || err})`)
  }
  const headerMap = new Map((meta.headers || []).map(([k, v]) => [String(k).toLowerCase(), v]))
  const bodyGenerator = async function* () {
    try {
      const first = leftover
      leftover = Buffer.alloc(0)
      if (first.length > 0) yield first
      while (true) {
        const { value, done } = await iterator.next()
        if (done) break
        yield value
      }
    } finally {
      cleanup()
    }
  }
  const res = {
    ok: meta.status >= 200 && meta.status < 300,
    status: meta.status,
    headers: {
      get(name) {
        const value = headerMap.get(String(name).toLowerCase())
        return value === undefined ? null : value
      }
    },
    body: bodyGenerator(),
    async text() {
      const decoder = new TextDecoder()
      let out = ""
      for await (const chunk of bodyGenerator()) out += decoder.decode(chunk, { stream: true })
      out += decoder.decode()
      return out
    },
    async json() {
      return JSON.parse(await res.text())
    }
  }
  return res
}
