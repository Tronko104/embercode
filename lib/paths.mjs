import fs from "node:fs"
import path from "node:path"

function isInside(base, target) {
  const rel = path.relative(base, target)
  if (rel === "") return true
  if (path.isAbsolute(rel)) return false
  return rel !== ".." && !rel.startsWith(".." + path.sep)
}

/**
 * Resolves a tool path and confines it to the working folder.
 * Rejects paths that leave the folder (absolute paths outside, `..`) and
 * paths that escape through a symlink, including dangling symlinks, symlink
 * chains and symlinks in parent folders.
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
  const rel = path.relative(base, candidate)
  let remaining = rel === "" ? [] : rel.split(path.sep)
  let current = base
  let hops = 0
  while (remaining.length > 0) {
    const part = remaining.shift()
    if (!part || part === ".") continue
    if (part === "..") throw new Error(`path outside the working folder: ${inputPath}`)
    const next = path.join(current, part)
    let stat = null
    try {
      stat = fs.lstatSync(next)
    } catch {
      // not there yet: keep walking inside the folder
    }
    if (stat && stat.isSymbolicLink()) {
      if (++hops > 40) throw new Error(`too many symlinks in ${inputPath}`)
      const link = fs.readlinkSync(next)
      const target = path.resolve(current, link)
      if (!isInside(base, target)) throw new Error(`path escapes the working folder through a symlink: ${inputPath}`)
      const targetRel = path.relative(base, target)
      remaining = [...(targetRel === "" ? [] : targetRel.split(path.sep)), ...remaining]
      current = base
      continue
    }
    current = next
  }
  if (!isInside(base, current)) throw new Error(`path escapes the working folder through a symlink: ${inputPath}`)
  return current
}
