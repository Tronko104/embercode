import { spawn } from "node:child_process"
import { MAX_OUTPUT_CHARS, fail, toolReadFile, toolWriteFile, toolEditFile, toolListDir, toolGrep } from "./tools.mjs"

export function toolBash(cwd, { command, timeout_sec }) {
  return new Promise((resolve) => {
    if (!command || !command.trim()) return resolve(fail("empty command"))
    const timeoutMs = Math.min(Math.max(Number(timeout_sec) || 120, 1), 600) * 1000
    const child = spawn("bash", ["-lc", command], { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"], detached: true })
    let stdout = ""
    let stderr = ""
    let killed = false
    let killTimer = null
    const killGroup = (signal) => {
      // detached makes bash the leader of its own process group: killing the
      // negative pid also kills all children that keep stdout/stderr open.
      if (process.platform !== "win32" && child.pid) {
        try {
          process.kill(-child.pid, signal)
          return
        } catch (err) {
          if (err?.code !== "ESRCH") {
            try {
              child.kill(signal)
            } catch {
              // already gone
            }
            return
          }
        }
      }
      try {
        child.kill(signal)
      } catch {
        // already gone
      }
    }
    const timer = setTimeout(() => {
      killed = true
      killGroup("SIGTERM")
      killTimer = setTimeout(() => killGroup("SIGKILL"), 2000)
      killTimer.unref?.()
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
      if (killTimer) clearTimeout(killTimer)
      resolve(fail(`cannot start bash: ${err.message}`))
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      const parts = []
      if (stdout.trim()) parts.push(stdout.trimEnd())
      if (stderr.trim()) parts.push(`[stderr]\n${stderr.trimEnd()}`)
      parts.push(`[exit ${code}${killed ? ", timeout" : ""}]`)
      resolve({ ok: code === 0 && !killed, output: parts.join("\n") })
    })
  })
}

// Official OpenCode tool names accepted as aliases of the EmberCode tools.
const TOOL_ALIASES = { read: "read_file", write: "write_file", edit: "edit_file", shell: "bash" }

export function canonicalToolName(name) {
  return TOOL_ALIASES[name] || name
}

function normalizeArgs(name, args) {
  const a = args && typeof args === "object" ? args : {}
  if (name === "read") return { path: a.path, offset: a.offset, limit: a.limit }
  if (name === "write") return { path: a.path ?? a.filePath, content: a.content }
  if (name === "edit") {
    return {
      path: a.path,
      old_string: a.oldString ?? a.old_string,
      new_string: a.newString ?? a.new_string,
      replace_all: a.replaceAll ?? a.replace_all
    }
  }
  if (name === "shell") {
    const timeoutSec = a.timeout ? Math.min(600, Math.max(1, Math.round(Number(a.timeout) / 1000))) : undefined
    return { command: a.command, timeout_sec: timeoutSec }
  }
  return a
}

export async function executeTool(cwd, name, args) {
  const tool = canonicalToolName(name)
  const input = normalizeArgs(name, args)
  switch (tool) {
    case "read_file":
      return toolReadFile(cwd, input)
    case "write_file":
      return toolWriteFile(cwd, input)
    case "edit_file":
      return toolEditFile(cwd, input)
    case "list_dir":
      return toolListDir(cwd, input)
    case "grep":
      return toolGrep(cwd, input)
    case "bash":
      return await toolBash(cwd, input)
    default:
      return fail(`unknown tool: ${name}`)
  }
}

export function describeToolCall(name, args) {
  if (!args || typeof args !== "object") return name
  switch (canonicalToolName(name)) {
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
