import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"

export const MAX_OUTPUT_CHARS = 30000

export const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Reads a text file. Returns the content with line numbers. Use offset and limit for large files.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path inside the working folder (relative, or absolute inside it)" },
          offset: { type: "integer", description: "First line to read (1-based)" },
          limit: { type: "integer", description: "Maximum number of lines to read" }
        },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Writes or overwrites a text file. Creates missing folders.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path" },
          content: { type: "string", description: "Full file content" }
        },
        required: ["path", "content"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Replaces an exact block of text in a file. old_string must appear exactly as in the file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path" },
          old_string: { type: "string", description: "Exact text to replace" },
          new_string: { type: "string", description: "New text" },
          replace_all: { type: "boolean", description: "Replace all occurrences" }
        },
        required: ["path", "old_string", "new_string"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "Lists the files and folders in a directory.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory, default: working folder" }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "grep",
      description: "Searches for a string or regular expression in the text files of a folder. Skips .git, node_modules and binary files.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Text or regex to search for" },
          path: { type: "string", description: "File or folder to search in" },
          ignore_case: { type: "boolean", description: "Ignore case" }
        },
        required: ["pattern"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "Runs a shell command in the working folder. Returns stdout, stderr and exit code.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Command to run with bash -lc" },
          timeout_sec: { type: "integer", description: "Timeout in seconds (default 120, max 600)" }
        },
        required: ["command"]
      }
    }
  }
]

function isInside(base, target) {
  const rel = path.relative(base, target)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

/**
 * Resolves a tool path and confines it to the working folder.
 * Rejects paths that leave the folder (absolute paths outside, `..`) and
 * paths that escape through a symlink, including symlinks in parent folders.
 */
export function resolvePath(cwd, inputPath) {
  let base
  try {
    base = fs.realpathSync(path.resolve(cwd))
  } catch {
    base = path.resolve(cwd)
  }
  if (!inputPath || inputPath === ".") return base
  let expanded = inputPath
  if (inputPath === "~") expanded = process.env.HOME || ""
  else if (inputPath.startsWith("~/")) expanded = path.join(process.env.HOME || "", inputPath.slice(2))
  const candidate = path.resolve(base, expanded)
  if (!isInside(base, candidate)) throw new Error(`path outside the working folder: ${inputPath}`)
  // Resolve symlinks: find the nearest existing ancestor of the target and
  // check where it really points, then re-attach the missing tail.
  let existing = candidate
  const suffix = []
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing)
    if (parent === existing) break
    suffix.unshift(path.basename(existing))
    existing = parent
  }
  let realExisting
  try {
    realExisting = fs.realpathSync(existing)
  } catch {
    realExisting = existing
  }
  const finalPath = suffix.length > 0 ? path.join(realExisting, ...suffix) : realExisting
  if (!isInside(base, finalPath)) throw new Error(`path escapes the working folder through a symlink: ${inputPath}`)
  return finalPath
}

function fail(message) {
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

export function toolBash(cwd, { command, timeout_sec }) {
  return new Promise((resolve) => {
    if (!command || !command.trim()) return resolve(fail("empty command"))
    const timeoutMs = Math.min(Math.max(Number(timeout_sec) || 120, 1), 600) * 1000
    const child = spawn("bash", ["-lc", command], { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    let killed = false
    const timer = setTimeout(() => {
      killed = true
      child.kill("SIGTERM")
      setTimeout(() => child.kill("SIGKILL"), 2000).unref()
    }, timeoutMs)
    child.stdout.on("data", (d) => {
      stdout += d.toString()
      if (stdout.length > MAX_OUTPUT_CHARS) stdout = stdout.slice(0, MAX_OUTPUT_CHARS) + "\n...[stdout truncated]"
    })
    child.stderr.on("data", (d) => {
      stderr += d.toString()
      if (stderr.length > MAX_OUTPUT_CHARS) stderr = stderr.slice(0, MAX_OUTPUT_CHARS) + "\n...[stderr truncated]"
    })
    child.on("error", (err) => {
      clearTimeout(timer)
      resolve(fail(`cannot start bash: ${err.message}`))
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      const parts = []
      if (stdout.trim()) parts.push(stdout.trimEnd())
      if (stderr.trim()) parts.push(`[stderr]\n${stderr.trimEnd()}`)
      parts.push(`[exit ${code}${killed ? ", timeout" : ""}]`)
      resolve({ ok: code === 0 && !killed, output: parts.join("\n") })
    })
  })
}

export async function executeTool(cwd, name, args) {
  switch (name) {
    case "read_file":
      return toolReadFile(cwd, args || {})
    case "write_file":
      return toolWriteFile(cwd, args || {})
    case "edit_file":
      return toolEditFile(cwd, args || {})
    case "list_dir":
      return toolListDir(cwd, args || {})
    case "grep":
      return toolGrep(cwd, args || {})
    case "bash":
      return await toolBash(cwd, args || {})
    default:
      return fail(`unknown tool: ${name}`)
  }
}

export function describeToolCall(name, args) {
  if (!args || typeof args !== "object") return name
  switch (name) {
    case "read_file":
      return `${args.path || ""}${args.offset ? `:${args.offset}` : ""}`
    case "write_file":
      return `${args.path || ""} (${(args.content || "").length} chars)`
    case "edit_file":
      return `${args.path || ""}`
    case "list_dir":
      return args.path || "."
    case "grep":
      return `${args.pattern || ""}${args.path ? ` in ${args.path}` : ""}`
    case "bash":
      return (args.command || "").split("\n")[0].slice(0, 80)
    default:
      return name
  }
}
