import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { Worker } from "node:worker_threads"

import { TOOL_DEFINITIONS } from "./tool-defs.mjs"
import { resolvePath } from "./paths.mjs"

export { TOOL_DEFINITIONS } from "./tool-defs.mjs"
export { resolvePath } from "./paths.mjs"

export const MAX_OUTPUT_CHARS = 30000

export function fail(message) {
  return { ok: false, output: message }
}

function assertRegularFile(abs, filePath) {
  const stat = fs.lstatSync(abs)
  if (stat.isSymbolicLink()) throw new Error(`${filePath} is a symlink, not a regular file`)
  if (!stat.isFile()) throw new Error(`${filePath} is not a regular file`)
  return stat
}

function atomicWriteFile(abs, data) {
  const dir = path.dirname(abs)
  const base = path.basename(abs)
  let existingMode = null
  try {
    const stat = assertRegularFile(abs, base)
    existingMode = stat.mode & 0o777
  } catch (err) {
    if (err?.code !== "ENOENT") throw err
  }
  const tmp = path.join(dir, `.${base}.embercode-${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`)
  let fd
  try {
    fd = fs.openSync(tmp, "wx", existingMode ?? 0o666)
    fs.writeFileSync(fd, data, "utf8")
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    if (existingMode !== null) fs.chmodSync(tmp, existingMode)
    fs.renameSync(tmp, abs)
  } catch (err) {
    try {
      if (fd !== undefined) fs.closeSync(fd)
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(tmp)
    } catch {
      // temp file may not exist
    }
    throw err
  }
}

export function toolReadFile(cwd, { path: filePath, offset, limit }) {
  try {
    const abs = resolvePath(cwd, filePath)
    let stat
    try {
      stat = fs.lstatSync(abs)
    } catch (err) {
      if (err?.code === "ENOENT") return fail(`cannot read ${filePath}: file not found`)
      throw err
    }
    if (stat.isDirectory()) return fail(`${filePath} is a folder, use list_dir`)
    if (!stat.isFile()) return fail(`${filePath} is not a regular file`)
    const content = fs.readFileSync(abs, "utf8")
    if (content.includes("\u0000")) return fail(`${filePath} looks like a binary file`)
    const lines = content.split("\n")
    const start = Math.max(1, Number(offset) || 1)
    const count = Number(limit) > 0 ? Number(limit) : 400
    const slice = lines.slice(start - 1, start - 1 + count)
    const numbered = slice.map((line, i) => `${String(start + i).padStart(5, " ")}\t${line}`).join("\n")
    const more = start - 1 + slice.length < lines.length ? `\n... (${lines.length - (start - 1 + slice.length)} more lines)` : ""
    return { ok: true, output: numbered + more }
  } catch (err) {
    return fail(`cannot read ${filePath}: ${err?.message || err}`)
  }
}

export function toolWriteFile(cwd, { path: filePath, content }) {
  try {
    const abs = resolvePath(cwd, filePath)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    atomicWriteFile(abs, content ?? "")
    return { ok: true, output: `wrote ${filePath} (${Buffer.byteLength(content ?? "", "utf8")} bytes)` }
  } catch (err) {
    return fail(`cannot write ${filePath}: ${err?.message || err}`)
  }
}

export function toolEditFile(cwd, { path: filePath, old_string, new_string, replace_all }) {
  try {
    const abs = resolvePath(cwd, filePath)
    try {
      assertRegularFile(abs, filePath)
    } catch (err) {
      if (err?.code === "ENOENT") return fail(`cannot edit ${filePath}: file not found`)
      throw err
    }
    const content = fs.readFileSync(abs, "utf8")
    if (!old_string) return fail("old_string is empty")
    if (!content.includes(old_string)) return fail(`text not found in ${filePath}`)
    const count = content.split(old_string).length - 1
    if (count > 1 && !replace_all) {
      return fail(`${old_string} matches ${count} times in ${filePath}; use replace_all or a longer unique string`)
    }
    const updated = replace_all ? content.split(old_string).join(new_string ?? "") : content.replace(old_string, new_string ?? "")
    atomicWriteFile(abs, updated)
    return { ok: true, output: `edited ${filePath} (${replace_all ? count : 1} replacement(s))` }
  } catch (err) {
    return fail(`cannot edit ${filePath}: ${err?.message || err}`)
  }
}

export function toolListDir(cwd, { path: dirPath } = {}) {
  try {
    const abs = resolvePath(cwd, dirPath || ".")
    const entries = fs.readdirSync(abs, { withFileTypes: true })
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    const lines = entries.slice(0, 300).map((e) => {
      if (e.isDirectory()) return `${e.name}/`
      if (e.isSymbolicLink()) return `${e.name}@`
      return e.name
    })
    const more = entries.length > 300 ? `\n... (${entries.length - 300} more entries)` : ""
    return { ok: true, output: lines.join("\n") + more }
  } catch (err) {
    return fail(`cannot list ${dirPath || "."}: ${err?.message || err}`)
  }
}

const GREP_WORKER = new URL("./grep-worker.mjs", import.meta.url)
const GREP_TIMEOUT_MS = 2000

export async function toolGrep(cwd, { pattern, path: searchPath, ignore_case }) {
  let abs
  try {
    abs = resolvePath(cwd, searchPath || ".")
  } catch (err) {
    return fail(`search failed: ${err?.message || err}`)
  }
  return await new Promise((resolve) => {
    let settled = false
    const worker = new Worker(GREP_WORKER, { workerData: { cwd, abs, pattern, ignore_case } })
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      worker.terminate().catch(() => {})
      finish(fail("regex too slow: search stopped after 2 seconds"))
    }, GREP_TIMEOUT_MS)
    worker.on("message", (msg) => finish(msg))
    worker.on("error", (err) => finish(fail(`search failed: ${err?.message || err}`)))
    worker.on("exit", (code) => {
      if (!settled) finish(fail(`search failed: worker exited with code ${code}`))
    })
  })
}
export { toolBash, executeTool, describeToolCall, canonicalToolName } from "./tool-run.mjs"
