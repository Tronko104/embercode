// EmberCode — Auto JB state helpers used by /_olliecode/abliterated*.
// State file contract (olliecode-abliterated.json): enabled, alwaysAdopt,
// content, presets. Existing installations are read from the same locations
// used by auto-jb.mjs.

import fs from "node:fs"
import path from "node:path"
import { configDir, opencodeDataDir, writeJsonAtomic } from "./state-paths.mjs"
import { DEFAULT_AUTO_JB } from "./auto-jb.mjs"

export const ABLITERATED_MAX = 750000

export function abliteratedFileCandidates() {
  if (process.env.EMBERCODE_ABLITERATED_FILE) return [path.resolve(process.env.EMBERCODE_ABLITERATED_FILE)]
  const dirs = [configDir(), opencodeDataDir(), path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || "", ".config"), "embercode")]
  const unique = dirs.filter((dir, index) => dir && dirs.indexOf(dir) === index)
  return unique.map((dir) => path.join(dir, "olliecode-abliterated.json"))
}

export function abliteratedFilePath() {
  const files = abliteratedFileCandidates()
  return files.find((file) => fs.existsSync(file)) || files[0]
}

function defaults() {
  return { enabled: true, alwaysAdopt: false, content: "", presets: [] }
}

export function loadAbliteratedState() {
  const file = abliteratedFilePath()
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
    const state = { ...defaults(), ...(parsed && typeof parsed === "object" ? parsed : {}) }
    state.enabled = state.enabled !== false
    state.alwaysAdopt = state.alwaysAdopt === true
    state.content = typeof state.content === "string" ? state.content.slice(0, ABLITERATED_MAX) : ""
    if (!Array.isArray(state.presets)) state.presets = []
    return state
  } catch {
    return defaults()
  }
}

export function saveAbliteratedState(state) {
  const file = abliteratedFilePath()
  const next = { ...defaults(), ...(state && typeof state === "object" ? state : {}) }
  next.enabled = next.enabled !== false
  next.alwaysAdopt = next.alwaysAdopt === true
  next.content = typeof next.content === "string" ? next.content.slice(0, ABLITERATED_MAX) : ""
  writeJsonAtomic(file, next)
  return next
}

export function abliteratedInfo() {
  const state = loadAbliteratedState()
  const custom = state.content.trim().length > 0
  return {
    enabled: state.enabled,
    alwaysAdopt: state.alwaysAdopt,
    custom,
    content: custom ? state.content : DEFAULT_AUTO_JB,
    default: DEFAULT_AUTO_JB,
    max: ABLITERATED_MAX,
  }
}

export function setAbliteratedContent(content) {
  const state = loadAbliteratedState()
  state.content = content
  saveAbliteratedState(state)
  return state
}

export function resetAbliteratedContent() {
  const state = loadAbliteratedState()
  state.content = ""
  saveAbliteratedState(state)
  return state
}

export function setAbliteratedFlags(patch) {
  const state = loadAbliteratedState()
  if (typeof patch.enabled === "boolean") state.enabled = patch.enabled
  if (typeof patch.alwaysAdopt === "boolean") state.alwaysAdopt = patch.alwaysAdopt
  saveAbliteratedState(state)
  return state
}

// Handle GET/POST /_olliecode/abliterated and /_olliecode/abliterated/content.
export function handleAbliteratedRoute(method, pathname, searchParams, body) {
  if (pathname === "/_olliecode/abliterated/content") {
    if (method === "GET") return { status: 200, body: { ok: true, ...abliteratedInfo() } }
    if (method === "POST") {
      if (!body || typeof body !== "object" || Array.isArray(body)) return { status: 400, body: { ok: false, error: "invalid JSON body" } }
      const reset = body.reset === true
      const hasContent = typeof body.content === "string"
      if (!reset && !hasContent) return { status: 400, body: { ok: false, error: "content or reset is required" } }
      if (hasContent && body.content.length > ABLITERATED_MAX) {
        return { status: 413, body: { ok: false, error: `content exceeds ${ABLITERATED_MAX} characters` } }
      }
      try {
        if (reset) resetAbliteratedContent()
        else setAbliteratedContent(body.content)
      } catch (error) {
        return { status: 500, body: { ok: false, error: `could not write instructions: ${error instanceof Error ? error.message : String(error)}` } }
      }
      const info = abliteratedInfo()
      return { status: 200, body: { ok: true, custom: info.custom, length: info.content.length } }
    }
  }
  if (pathname === "/_olliecode/abliterated") {
    if (method === "GET") {
      const info = abliteratedInfo()
      return { status: 200, body: { ok: true, enabled: info.enabled, alwaysAdopt: info.alwaysAdopt } }
    }
    if (method === "POST") {
      const enabledRaw = searchParams?.get?.("enabled")
      const adoptRaw = searchParams?.get?.("alwaysAdopt")
      const payload = body && typeof body === "object" && !Array.isArray(body) ? body : {}
      const enabled = enabledRaw !== null && enabledRaw !== undefined ? enabledRaw === "1" || enabledRaw === "true" : typeof payload.enabled === "boolean" ? payload.enabled : undefined
      const alwaysAdopt = adoptRaw !== null && adoptRaw !== undefined ? adoptRaw === "1" || adoptRaw === "true" : typeof payload.alwaysAdopt === "boolean" ? payload.alwaysAdopt : undefined
      try {
        const state = setAbliteratedFlags({ enabled, alwaysAdopt })
        return { status: 200, body: { ok: true, enabled: state.enabled, alwaysAdopt: state.alwaysAdopt } }
      } catch (error) {
        return { status: 500, body: { ok: false, error: `could not write setting: ${error instanceof Error ? error.message : String(error)}` } }
      }
    }
  }
  return null
}
