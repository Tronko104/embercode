import fs from "node:fs"
import path from "node:path"
import { OPENCODE_GATEWAY_TOOLS } from "./opencode-tools.mjs"

export const OPENCODE_GATEWAY_UA = "opencode/latest/2.6.4/cli"
export const OPENCODE_GATEWAY_CLIENT = "cli"

function isGitRepo(cwd) {
  try {
    let dir = path.resolve(cwd)
    while (true) {
      if (fs.existsSync(path.join(dir, ".git"))) return true
      const up = path.dirname(dir)
      if (up === dir) return false
      dir = up
    }
  } catch {
    return false
  }
}

/**
 * Official OpenCode environment block. The free gateway only answers requests whose
 * system prompt ends with this block (and that carry the official tool definitions).
 */
export function opencodeEnvTail(cwd) {
  const dir = cwd || process.cwd()
  const git = isGitRepo(dir) ? "yes" : "no"
  return [
    "<env>",
    `  Working directory: ${dir}`,
    `  Workspace root folder: ${dir}`,
    `  Is directory a git repo: ${git}`,
    "  Platform: linux",
    "</env>",
    "",
    "Prefer /tmp/opencode over generic system temporary directories such as /tmp; it is pre-created and approved for external access.",
    "When you create a worktree outside the current working directory and intend to use it as your primary working directory, consider using `execute` to call `tools.opencode.session.move` and make the worktree the session's working directory."
  ].join("\n")
}

export function withOpencodeEnvelope(messages, { cwd } = {}) {
  const tail = opencodeEnvTail(cwd)
  const list = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : []
  const sys = list.find((m) => m?.role === "system")
  if (sys) sys.content = `${sys.content || ""}\n\n${tail}`
  else list.unshift({ role: "system", content: tail })
  return list
}

export function withOfficialTools(tools) {
  const list = Array.isArray(tools) ? [...tools] : []
  const names = new Set(list.map((t) => t?.function?.name))
  for (const tool of OPENCODE_GATEWAY_TOOLS) {
    if (!names.has(tool.function.name)) list.push(tool)
  }
  return list
}
