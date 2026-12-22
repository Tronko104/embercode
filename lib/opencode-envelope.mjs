import fs from "node:fs"
import path from "node:path"
import { OPENCODE_GATEWAY_TOOLS } from "./opencode-tools.mjs"

export const OPENCODE_GATEWAY_UA = "opencode/latest/2.6.4/cli"
export const OPENCODE_GATEWAY_CLIENT = "cli"

function findGitRoot(cwd) {
  try {
    let dir = path.resolve(cwd)
    while (true) {
      if (fs.existsSync(path.join(dir, ".git"))) return dir
      const up = path.dirname(dir)
      if (up === dir) return null
      dir = up
    }
  } catch {
    return null
  }
}

function isGitRepo(cwd) {
  return findGitRoot(cwd) !== null
}

/**
 * Official OpenCode environment block (packages/core/src/instructions/builtins.ts,
 * v2 / 2.6.x). The free gateway only answers requests whose system prompt carries
 * this block (and that carry the official tool definitions).
 */
export function opencodeEnvTail(cwd, { date = new Date() } = {}) {
  const dir = path.resolve(cwd || process.cwd())
  const root = findGitRoot(dir) || dir
  const git = isGitRepo(dir) ? "yes" : "no"
  return [
    `Today's date: ${date.toDateString()}`,
    "",
    "Here is some useful information about the environment you are running in:",
    "<env>",
    `  Working directory: ${dir}`,
    `  Workspace root folder: ${root}`,
    `  Is directory a git repo: ${git}`,
    `  Platform: ${process.platform}`,
    "  Prefer /tmp/opencode over generic system temporary directories such as /tmp; it is pre-created and approved for external access.",
    "</env>",
    "",
    "When you create a worktree outside the current working directory and intend to use it as your primary working directory, consider using `execute` to call `tools.opencode.session.move` and make the worktree the session's working directory."
  ].join("\n")
}

export function withOpencodeEnvelope(messages, { cwd } = {}) {
  const tail = opencodeEnvTail(cwd)
  const list = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : []
  const sys = list.find((m) => m?.role === "system")
  if (sys) {
    if (typeof sys.content === "string" && sys.content.includes("<env>")) return list
    sys.content = `${sys.content || ""}\n\n${tail}`
  } else {
    list.unshift({ role: "system", content: tail })
  }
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
