import fs from "node:fs"
import path from "node:path"

import { TOOL_DEFINITIONS } from "./tool-defs.mjs"
import { resolvePath } from "./paths.mjs"

export { TOOL_DEFINITIONS } from "./tool-defs.mjs"
export { resolvePath } from "./paths.mjs"

export const MAX_OUTPUT_CHARS = 30000

export function fail(message) {
  return { ok: false, output: message }
}

export function toolReadFile(cwd, { path: filePath, offset, limit }) {
  try {
    const abs = resolvePath(cwd, filePath)
    const stat = fs.statSync(abs)
    if (stat.isDirectory()) return fail(`${filePath} is a folder, use list_dir`)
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
    fs.writeFileSync(abs, content ?? "", "utf8")
    return { ok: true, output: `wrote ${filePath} (${Buffer.byteLength(content ?? "", "utf8")} bytes)` }
  } catch (err) {
    return fail(`cannot write ${filePath}: ${err?.message || err}`)
  }
}

export function toolEditFile(cwd, { path: filePath, old_string, new_string, replace_all }) {
  try {
    const abs = resolvePath(cwd, filePath)
    const content = fs.readFileSync(abs, "utf8")
    if (!old_string) return fail("old_string is empty")
    if (!content.includes(old_string)) return fail(`text not found in ${filePath}`)
    const count = content.split(old_string).length - 1
    const updated = replace_all ? content.split(old_string).join(new_string ?? "") : content.replace(old_string, new_string ?? "")
    fs.writeFileSync(abs, updated, "utf8")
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

const SKIP_DIRS = new Set([".git", "node_modules", ".cache", "dist", "build", ".next", "__pycache__", ".turbo"])
const BINARY_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".zip", ".gz", ".tgz", ".tar", ".apk", ".so", ".o", ".a", ".woff", ".woff2", ".ico", ".mp4", ".mp3", ".bin", ".exe", ".class", ".jar"])

export function toolGrep(cwd, { pattern, path: searchPath, ignore_case }) {
  try {
    const abs = resolvePath(cwd, searchPath || ".")
    let regex
    try {
      regex = new RegExp(pattern, ignore_case ? "i" : "")
    } catch (err) {
      return fail(`invalid regular expression: ${err.message}`)
    }
    const results = []
    let scanned = 0
    const maxMatches = 200
    const maxFileBytes = 1_000_000

    const visitFile = (file) => {
      if (results.length >= maxMatches) return
      if (BINARY_EXT.has(path.extname(file).toLowerCase())) return
      let stat
      try {
        stat = fs.statSync(file)
      } catch {
        return
      }
      if (!stat.isFile() || stat.size > maxFileBytes) return
      let content
      try {
        content = fs.readFileSync(file, "utf8")
      } catch {
        return
      }
      if (content.includes("\u0000")) return
      scanned++
      const lines = content.split("\n")
      for (let i = 0; i < lines.length && results.length < maxMatches; i++) {
        if (regex.test(lines[i])) {
          const rel = path.relative(cwd, file) || path.basename(file)
          results.push(`${rel}:${i + 1}: ${lines[i].slice(0, 300)}`)
        }
      }
    }

    const walk = (dir, depth) => {
      if (results.length >= maxMatches || depth > 12) return
      let entries
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (results.length >= maxMatches) return
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue
          walk(full, depth + 1)
        } else if (entry.isFile()) {
          visitFile(full)
        }
      }
    }

    const stat = fs.statSync(abs)
    if (stat.isFile()) {
      // Search inside a single file
      const rel = path.relative(cwd, abs) || path.basename(abs)
      const lines = fs.readFileSync(abs, "utf8").split("\n")
      for (let i = 0; i < lines.length && results.length < maxMatches; i++) {
        if (regex.test(lines[i])) results.push(`${rel}:${i + 1}: ${lines[i].slice(0, 300)}`)
      }
    } else {
      walk(abs, 0)
    }
    const suffix = results.length >= maxMatches ? `\n... (stopped at ${maxMatches} results)` : ""
    return { ok: true, output: (results.join("\n") || "no results") + suffix }
  } catch (err) {
    return fail(`search failed: ${err?.message || err}`)
  }
}
export { toolBash, executeTool, describeToolCall, canonicalToolName } from "./tool-run.mjs"
