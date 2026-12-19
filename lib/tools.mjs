import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"

export const MAX_OUTPUT_CHARS = 30000

export const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Legge un file di testo. Restituisce il contenuto con i numeri di riga. Usa offset e limit per file grandi.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Percorso del file, relativo alla cartella di lavoro o assoluto" },
          offset: { type: "integer", description: "Prima riga da leggere (1-based)" },
          limit: { type: "integer", description: "Numero massimo di righe da leggere" }
        },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Scrive o sovrascrive un file di testo. Crea le cartelle mancanti.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Percorso del file" },
          content: { type: "string", description: "Contenuto completo del file" }
        },
        required: ["path", "content"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Sostituisce un blocco di testo esatto dentro un file. old_string deve comparire esattamente come nel file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Percorso del file" },
          old_string: { type: "string", description: "Testo esatto da sostituire" },
          new_string: { type: "string", description: "Nuovo testo" },
          replace_all: { type: "boolean", description: "Sostituisci tutte le occorrenze" }
        },
        required: ["path", "old_string", "new_string"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "Elenca i file e le cartelle di una directory.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory, default: cartella di lavoro" }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "grep",
      description: "Cerca una stringa o espressione regolare nei file di testo di una cartella. Salta .git, node_modules e file binari.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Testo o regex da cercare" },
          path: { type: "string", description: "File o cartella in cui cercare" },
          ignore_case: { type: "boolean", description: "Ignora maiuscole/minuscole" }
        },
        required: ["pattern"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "Esegue un comando nella shell nella cartella di lavoro. Restituisce stdout, stderr e codice di uscita.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Comando da eseguire con bash -lc" },
          timeout_sec: { type: "integer", description: "Timeout in secondi (default 120, max 600)" }
        },
        required: ["command"]
      }
    }
  }
]

export function resolvePath(cwd, inputPath) {
  if (!inputPath) return cwd
  const expanded = inputPath.startsWith("~/") ? path.join(process.env.HOME || "", inputPath.slice(2)) : inputPath
  return path.resolve(cwd, expanded)
}

function fail(message) {
  return { ok: false, output: message }
}

export function toolReadFile(cwd, { path: filePath, offset, limit }) {
  try {
    const abs = resolvePath(cwd, filePath)
    const stat = fs.statSync(abs)
    if (stat.isDirectory()) return fail(`${filePath} è una cartella, usa list_dir`)
    const content = fs.readFileSync(abs, "utf8")
    if (content.includes("\u0000")) return fail(`${filePath} sembra un file binario`)
    const lines = content.split("\n")
    const start = Math.max(1, Number(offset) || 1)
    const count = Number(limit) > 0 ? Number(limit) : 400
    const slice = lines.slice(start - 1, start - 1 + count)
    const numbered = slice.map((line, i) => `${String(start + i).padStart(5, " ")}\t${line}`).join("\n")
    const more = start - 1 + slice.length < lines.length ? `\n... (altre ${lines.length - (start - 1 + slice.length)} righe)` : ""
    return { ok: true, output: numbered + more }
  } catch (err) {
    return fail(`impossibile leggere ${filePath}: ${err?.message || err}`)
  }
}

export function toolWriteFile(cwd, { path: filePath, content }) {
  try {
    const abs = resolvePath(cwd, filePath)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content ?? "", "utf8")
    return { ok: true, output: `scritto ${filePath} (${Buffer.byteLength(content ?? "", "utf8")} byte)` }
  } catch (err) {
    return fail(`impossibile scrivere ${filePath}: ${err?.message || err}`)
  }
}

export function toolEditFile(cwd, { path: filePath, old_string, new_string, replace_all }) {
  try {
    const abs = resolvePath(cwd, filePath)
    const content = fs.readFileSync(abs, "utf8")
    if (!old_string) return fail("old_string è vuoto")
    if (!content.includes(old_string)) return fail(`testo non trovato in ${filePath}`)
    const count = content.split(old_string).length - 1
    const updated = replace_all ? content.split(old_string).join(new_string ?? "") : content.replace(old_string, new_string ?? "")
    fs.writeFileSync(abs, updated, "utf8")
    return { ok: true, output: `modificato ${filePath} (${replace_all ? count : 1} sostituzione/i)` }
  } catch (err) {
    return fail(`impossibile modificare ${filePath}: ${err?.message || err}`)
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
    const more = entries.length > 300 ? `\n... (${entries.length - 300} voci in più)` : ""
    return { ok: true, output: lines.join("\n") + more }
  } catch (err) {
    return fail(`impossibile elencare ${dirPath || "."}: ${err?.message || err}`)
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
      return fail(`espressione regolare non valida: ${err.message}`)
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
      // Cerca dentro un singolo file
      const rel = path.relative(cwd, abs) || path.basename(abs)
      const lines = fs.readFileSync(abs, "utf8").split("\n")
      for (let i = 0; i < lines.length && results.length < maxMatches; i++) {
        if (regex.test(lines[i])) results.push(`${rel}:${i + 1}: ${lines[i].slice(0, 300)}`)
      }
    } else {
      walk(abs, 0)
    }
    const suffix = results.length >= maxMatches ? `\n... (fermato a ${maxMatches} risultati)` : ""
    return { ok: true, output: (results.join("\n") || "nessun risultato") + suffix }
  } catch (err) {
    return fail(`ricerca fallita: ${err?.message || err}`)
  }
}

export function toolBash(cwd, { command, timeout_sec }) {
  return new Promise((resolve) => {
    if (!command || !command.trim()) return resolve(fail("comando vuoto"))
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
      if (stdout.length > MAX_OUTPUT_CHARS) stdout = stdout.slice(0, MAX_OUTPUT_CHARS) + "\n...[stdout troncato]"
    })
    child.stderr.on("data", (d) => {
      stderr += d.toString()
      if (stderr.length > MAX_OUTPUT_CHARS) stderr = stderr.slice(0, MAX_OUTPUT_CHARS) + "\n...[stderr troncato]"
    })
    child.on("error", (err) => {
      clearTimeout(timer)
      resolve(fail(`impossibile avviare bash: ${err.message}`))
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
      return fail(`strumento sconosciuto: ${name}`)
  }
}

export function describeToolCall(name, args) {
  if (!args || typeof args !== "object") return name
  switch (name) {
    case "read_file":
      return `${args.path || ""}${args.offset ? `:${args.offset}` : ""}`
    case "write_file":
      return `${args.path || ""} (${(args.content || "").length} car.)`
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
