import { spawn } from "node:child_process"
import { MAX_OUTPUT_CHARS, fail, toolReadFile, toolWriteFile, toolEditFile, toolListDir, toolGrep } from "./tools.mjs"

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
