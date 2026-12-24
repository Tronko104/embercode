import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { patchSlimTuiChunk, OMO_TUI_CHUNK_FILE, OMO_TUI_CHUNK_SHA256, OMO_PATCH_MARKER } from "./omo-patch.mjs"
import { appRoot, dataDir } from "./config.mjs"
import { identityPath } from "./identity-prompt.mjs"

export const OMO_VERSION = "3.0.10"
export const OMO_PACKAGE = "oh-my-opencode-slim"
export const OMO_TARBALL_URL = `https://registry.npmjs.org/${OMO_PACKAGE}/-/${OMO_PACKAGE}-${OMO_VERSION}.tgz`
export const OMO_TARBALL_SHA256 = "940fb996051adb5e406c52e6dd670eb95d0cc053cdb949380d3943bb131cd9c8"
export { OMO_TUI_CHUNK_FILE, OMO_TUI_CHUNK_SHA256, OMO_PATCH_MARKER }
export const SUPERPOWERS_REPO = "https://github.com/obra/superpowers"
export const SUPERPOWERS_COMMIT = "522986dabe61efd8bee711a6ffe30df679cf6195"
export const SUPERPOWERS_URL = `https://github.com/obra/superpowers/archive/${SUPERPOWERS_COMMIT}.tar.gz`
export const SUPERPOWERS_SHA256 = "b45c9fc95dcee3f1bbad6b102cacc344e75e019aad38ed1452913193a9ce2cd7"
export const SUPERPOWERS_SKILLS = [
  "brainstorming",
  "diagnosing-superpowers",
  "dispatching-parallel-agents",
  "executing-plans",
  "finishing-a-development-branch",
  "receiving-code-review",
  "requesting-code-review",
  "subagent-driven-development",
  "systematic-debugging",
  "test-driven-development",
  "using-git-worktrees",
  "using-superpowers",
  "verification-before-completion",
  "writing-plans",
  "writing-skills"
]

const OMO_SCHEMA_URL = "https://unpkg.com/oh-my-opencode-slim@latest/oh-my-opencode-slim.schema.json"
/** Generated Slim preset layout: no bundled presets, no active preset by default. */
export function defaultSlimConfig() {
  return { $schema: OMO_SCHEMA_URL, presets: {} }
}

/** Presets that EmberCode no longer ships and removes from an existing config. */
export const REMOVED_SLIM_PRESETS = ["openai", "opencode-go"]

/**
 * Remove the presets EmberCode dropped (openai, opencode-go) and leave the
 * default preset unset ("none"). Every other preset and setting is kept.
 * Returns { changed, path } and rewrites the file only when something changed.
 */
export function migrateSlimConfig(opencodeConfigDir) {
  const jsonPath = path.join(opencodeConfigDir, "oh-my-opencode-slim.json")
  const jsoncPath = path.join(opencodeConfigDir, "oh-my-opencode-slim.jsonc")
  const file = fs.existsSync(jsonPath) ? jsonPath : fs.existsSync(jsoncPath) ? jsoncPath : null
  if (!file) return { changed: false, path: jsonPath }
  let current
  try {
    current = parseJsonc(fs.readFileSync(file, "utf8"))
  } catch {
    return { changed: false, path: file, error: "could not parse existing slim config" }
  }
  if (!current || typeof current !== "object" || Array.isArray(current)) return { changed: false, path: file }
  let changed = false
  if (Object.prototype.hasOwnProperty.call(current, "preset")) {
    delete current.preset
    changed = true
  }
  if (current.presets && typeof current.presets === "object" && !Array.isArray(current.presets)) {
    for (const name of REMOVED_SLIM_PRESETS) {
      if (Object.prototype.hasOwnProperty.call(current.presets, name)) {
        delete current.presets[name]
        changed = true
      }
    }
  }
  if (changed) {
    try {
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + "\n", { mode: 0o600 })
      fs.renameSync(tmp, file)
    } catch {
      return { changed: false, path: file, error: "could not write slim config" }
    }
  }
  return { changed, path: file }
}

export const NOTIFY_EVENTS = [
  "permission",
  "complete",
  "error",
  "question",
  "subagent_complete",
  "user_cancelled",
  "plan_exit",
  "session_started",
  "user_message"
]

export function defaultNotifyConfig() {
  const event = (overrides = {}) => ({ sound: true, notification: true, bell: false, command: false, ...overrides })
  return {
    enabled: true,
    suppressWhenFocused: true,
    debounceMs: 500,
    minDuration: 0,
    timeout: 6000,
    showProjectName: true,
    showIcon: true,
    channels: {
      sound: true,
      notification: true,
      bell: false,
      command: false,
      soundVolume: 0.6,
      commandPath: "",
      commandArgs: ["{event}", "{title}", "{message}", "{sessionID}", "{project}"]
    },
    events: {
      permission: event(),
      complete: event(),
      error: event(),
      question: event(),
      subagent_complete: event({ sound: true }),
      user_cancelled: event(),
      plan_exit: event(),
      session_started: event({ sound: true }),
      user_message: event({ sound: true })
    }
  }
}

/** Remove // and block comments and trailing commas so JSONC user files can be merged. */
export function parseJsonc(text) {
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++
      out += "\n"
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i++
      continue
    }
    out += ch
  }
  out = out.replace(/,\s*}/g, "}")
  out = out.replace(/,\s*\]/g, "]")
  return JSON.parse(out)
}

function hasSlimPlugin(text) {
  return new RegExp(`["'](?:${OMO_PACKAGE})(?:@[^"']*)?["']`).test(text) || text.includes(`"${OMO_PACKAGE}"`)
}


function findSlimTuiChunks(dir, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") {
        const pkgChunks = path.join(full, OMO_PACKAGE, "dist", "chunks")
        let files = []
        try {
          files = fs.readdirSync(pkgChunks).filter((name) => /^tui-impl-.*\.js$/.test(name))
        } catch {
          files = []
        }
        for (const name of files) out.push(path.join(pkgChunks, name))
        continue
      }
      if (entry.name === "dist" || entry.name === ".git" || entry.name === "src") continue
      findSlimTuiChunks(full, out)
    }
  }
  return out
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
}

/**
 * EmberCode's preset manager additions (AI creation, benchmark search,
 * import/export, unavailable models) live in a patched copy of the Slim TUI
 * chunk. OpenCode loads the Slim plugin from its npm cache: patch that cached
 * copy in place, only when it is the pinned 3.0.10 file. Never throws.
 */
export function patchCachedSlimTui({ dataDirPath = dataDir(), root = appRoot() } = {}) {
  const cacheRoot = path.join(dataDirPath, "tui", "cache", "opencode", "npm")
  const vendorFile = path.join(root, "vendor", "oh-my-opencode-slim", "dist", "chunks", OMO_TUI_CHUNK_FILE)
  let patched = 0
  let skipped = 0
  for (const file of findSlimTuiChunks(cacheRoot)) {
    try {
      if (path.basename(file) !== OMO_TUI_CHUNK_FILE) {
        skipped++
        continue
      }
      const current = fs.readFileSync(file, "utf8")
      // Already patched by an older EmberCode: rebuild from the vendored 3.0.10
      // original so UI text and fixes are refreshed on every start.
      let base = current
      if (current.includes(OMO_PATCH_MARKER)) {
        try {
          const original = fs.readFileSync(vendorFile, "utf8")
          if (crypto.createHash("sha256").update(original).digest("hex") === OMO_TUI_CHUNK_SHA256) base = original
        } catch {
          // no vendor copy: keep the already patched cache file
        }
        if (base === current) continue
      }
      const hash = crypto.createHash("sha256").update(base).digest("hex")
      if (hash !== OMO_TUI_CHUNK_SHA256) {
        skipped++
        continue
      }
      const next = patchSlimTuiChunk(base)
      if (!next) {
        skipped++
        continue
      }
      if (next === current) continue
      const tmp = `${file}.embercode.tmp`
      fs.writeFileSync(tmp, next)
      fs.renameSync(tmp, file)
      patched++
    } catch {
      skipped++
    }
  }
  return { patched, skipped }
}

/**
 * Register oh-my-opencode-slim without losing an existing opencode.json/jsonc.
 * If no OpenCode config exists in EmberCode's config directory, creates one.
 */
export function ensureSlimPluginConfig(opencodeConfigDir) {
  fs.mkdirSync(opencodeConfigDir, { recursive: true, mode: 0o700 })
  const jsonPath = path.join(opencodeConfigDir, "opencode.json")
  const jsoncPath = path.join(opencodeConfigDir, "opencode.jsonc")
  const existing = fs.existsSync(jsoncPath) ? jsoncPath : fs.existsSync(jsonPath) ? jsonPath : null
  if (!existing) {
    fs.writeFileSync(jsonPath, JSON.stringify({ plugins: [OMO_PACKAGE] }, null, 2) + "\n", { mode: 0o600 })
    return { path: jsonPath, created: true, changed: true }
  }
  const raw = fs.readFileSync(existing, "utf8")
  if (hasSlimPlugin(raw)) return { path: existing, created: false, changed: false }
  try {
    const config = parseJsonc(raw)
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("not an object")
    for (const key of ["plugins", "plugin"]) {
      if (Array.isArray(config[key])) {
        if (!config[key].some((v) => typeof v === "string" && v.startsWith(OMO_PACKAGE))) config[key].push(OMO_PACKAGE)
      }
    }
    if (!Array.isArray(config.plugins)) config.plugins = [OMO_PACKAGE]
    fs.writeFileSync(existing, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 })
    return { path: existing, created: false, changed: true }
  } catch {
    // Keep a non-JSONC config untouched; the fork can still load the plugin from the env registration.
    return { path: existing, created: false, changed: false, error: "could not parse existing opencode config" }
  }
}

/** Generate the Slim preset file only when the user has none; migrate an existing one. */
export function ensureSlimConfig(opencodeConfigDir) {
  const jsonPath = path.join(opencodeConfigDir, "oh-my-opencode-slim.json")
  const jsoncPath = path.join(opencodeConfigDir, "oh-my-opencode-slim.jsonc")
  if (fs.existsSync(jsonPath) || fs.existsSync(jsoncPath)) {
    const path_ = fs.existsSync(jsoncPath) ? jsoncPath : jsonPath
    const migration = migrateSlimConfig(opencodeConfigDir)
    return { path: path_, created: false, migrated: Boolean(migration.changed), error: migration.error }
  }
  fs.mkdirSync(opencodeConfigDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(jsonPath, JSON.stringify(defaultSlimConfig(), null, 2) + "\n", { mode: 0o600 })
  return { path: jsonPath, created: true, migrated: false }
}

function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }
}

function conflictNames(opencodeConfigDir, cwd) {
  const names = new Set()
  const skillRoot = path.join(opencodeConfigDir, "skills")
  for (const name of listDirs(skillRoot)) if (name !== "superpowers") names.add(name)
  for (const base of [path.join(cwd || process.cwd(), ".opencode", "skills"), path.join(cwd || process.cwd(), ".claude", "skills")]) {
    for (const name of listDirs(base)) names.add(name)
  }
  return names
}

/**
 * Copy Superpowers skills from the vendored upstream tree into EmberCode's
 * isolated config skills folder. Never overwrites skills with colliding names.
 */
export function syncSuperpowers({ root = appRoot(), opencodeConfigDir, cwd = process.cwd() } = {}) {
  const source = path.join(root, "vendor", "superpowers", "skills")
  if (!fs.existsSync(source)) return { installed: [], skipped: [], reason: "vendor missing" }
  const sourceSkills = listDirs(source).filter((name) => fs.existsSync(path.join(source, name, "SKILL.md")))
  const conflicts = conflictNames(opencodeConfigDir, cwd)
  const targetRoot = path.join(opencodeConfigDir, "skills", "superpowers")
  const markerPath = path.join(targetRoot, ".embercode-superpowers.json")
  let previous = []
  try {
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"))
    if (Array.isArray(marker.skills)) previous = marker.skills
  } catch {
    // no previous managed marker
  }
  fs.mkdirSync(targetRoot, { recursive: true, mode: 0o700 })
  const installed = []
  const skipped = []
  for (const name of sourceSkills) {
    if (conflicts.has(name)) {
      skipped.push(name)
      continue
    }
    const dest = path.join(targetRoot, name)
    fs.rmSync(dest, { recursive: true, force: true })
    fs.cpSync(path.join(source, name), dest, { recursive: true })
    installed.push(name)
  }
  for (const name of previous) {
    if (!sourceSkills.includes(name) && !conflicts.has(name)) {
      fs.rmSync(path.join(targetRoot, name), { recursive: true, force: true })
    }
  }
  fs.writeFileSync(markerPath, JSON.stringify({ commit: SUPERPOWERS_COMMIT, skills: installed }, null, 2) + "\n", {
    mode: 0o600
  })
  return { installed, skipped, target: targetRoot, commit: SUPERPOWERS_COMMIT }
}

export function notifyPaths(dataDirPath = dataDir()) {
  return {
    configPath: path.join(dataDirPath, "notify.json"),
    statePath: path.join(dataDirPath, "notify-state.json"),
    iconPath: path.join(appRoot(), "docs", "embercode-icon.svg")
  }
}

/** Create the native notification config once; never overwrite user edits. */
export function ensureNotifyConfig(dataDirPath = dataDir()) {
  const paths = notifyPaths(dataDirPath)
  fs.mkdirSync(dataDirPath, { recursive: true, mode: 0o700 })
  let created = false
  if (!fs.existsSync(paths.configPath)) {
    fs.writeFileSync(paths.configPath, JSON.stringify(defaultNotifyConfig(), null, 2) + "\n", { mode: 0o600 })
    created = true
  }
  return { ...paths, created }
}

/**
 * Prepare everything EmberCode needs before the fork TUI starts: Slim plugin
 * registration and preset config, Superpowers skills, identity instructions
 * path and native notification config.
 */
export function prepareEmberCodeAddons({
  root = appRoot(),
  dataDirPath = dataDir(),
  cwd = process.cwd(),
  opencodeConfigDir = path.join(dataDirPath, "tui", "config", "opencode")
} = {}) {
  fs.mkdirSync(opencodeConfigDir, { recursive: true, mode: 0o700 })
  let slimPlugin
  let slimConfig
  let superpowers
  let notify
  let slimPatch
  try {
    slimPatch = patchCachedSlimTui({ dataDirPath })
  } catch (err) {
    slimPatch = { patched: 0, skipped: 0, error: err?.message || String(err) }
  }
  try {
    slimPlugin = ensureSlimPluginConfig(opencodeConfigDir)
  } catch (err) {
    slimPlugin = { error: err?.message || String(err) }
  }
  try {
    slimConfig = ensureSlimConfig(opencodeConfigDir)
  } catch (err) {
    slimConfig = { error: err?.message || String(err) }
  }
  try {
    superpowers = syncSuperpowers({ root, opencodeConfigDir, cwd })
  } catch (err) {
    superpowers = { error: err?.message || String(err), installed: [], skipped: [] }
  }
  try {
    notify = ensureNotifyConfig(dataDirPath)
  } catch (err) {
    notify = { error: err?.message || String(err), ...notifyPaths(dataDirPath) }
  }
  return {
    opencodeConfigDir,
    instructions: [identityPath(root)],
    slimPlugin,
    slimConfig,
    slimPatch,
    superpowers,
    notify
  }
}
