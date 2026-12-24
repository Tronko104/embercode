import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { dataDir } from "./config.mjs"
import { listModels, readModelsCache, opencodeBaseUrl, streamChatCompletion } from "./provider.mjs"
import { newSessionId, newProjectId } from "./agent.mjs"

export const TUNE_INTERVAL_MS = 24 * 60 * 60 * 1000
export const SLIM_ROLES = ["orchestrator", "oracle", "explorer", "designer", "fixer", "observer"]
export const EMBERCODE_SLIM_PRESET = "embercode-free"

/** Stable fingerprint of the available model ids (order does not matter). */
export function fingerprintModels(models) {
  const ids = (Array.isArray(models) ? models : [])
    .map((m) => String(m?.id || "").trim())
    .filter(Boolean)
    .sort()
  return crypto.createHash("sha256").update(ids.join("\n")).digest("hex")
}

export function tuneStatePath(dir = dataDir()) {
  return path.join(dir, "slim-auto-tune.json")
}

export function readTuneState(dir = dataDir()) {
  try {
    const state = JSON.parse(fs.readFileSync(tuneStatePath(dir), "utf8"))
    return state && typeof state === "object" ? state : null
  } catch {
    return null
  }
}

export function writeTuneState(state, dir = dataDir()) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(tuneStatePath(dir), JSON.stringify(state, null, 2) + "\n", { mode: 0o600 })
  } catch {
    // the next start simply checks again
  }
}

/**
 * Once every 24h: check if the available models changed since the last check.
 * Same list as before: nothing to do (never ask a model). New list or first
 * run: tune. Not yet 24h since the last check: wait.
 */
export function decideSlimCheck({ state, models, now = Date.now(), intervalMs = TUNE_INTERVAL_MS }) {
  if (!Array.isArray(models) || models.length === 0) return { action: "skip", reason: "no-models" }
  const fingerprint = fingerprintModels(models)
  const last = state && typeof state.at === "number" ? state.at : 0
  if (now - last < intervalMs) return { action: "skip", reason: "not-due", fingerprint }
  if (state && state.fingerprint === fingerprint) return { action: "same", fingerprint }
  return { action: "tune", fingerprint }
}

/** Muse (the only one there is), else DeepSeek, else any available model. */
export function pickTuneModel(models) {
  const list = Array.isArray(models) ? models : []
  const match = (re) => list.find((m) => re.test(String(m?.id || "")) || re.test(String(m?.name || "")))
  return match(/muse/i) || match(/deepseek/i) || list[0] || null
}

export function slimConfigDir(dir = dataDir(), opencodeConfigDir) {
  return opencodeConfigDir || path.join(dir, "tui", "config", "opencode")
}

export function slimConfigPath(dir = dataDir(), opencodeConfigDir) {
  const cfgDir = slimConfigDir(dir, opencodeConfigDir)
  const jsonc = path.join(cfgDir, "oh-my-opencode-slim.jsonc")
  const json = path.join(cfgDir, "oh-my-opencode-slim.json")
  if (fs.existsSync(jsonc) && !fs.existsSync(json)) return jsonc
  return json
}

/** JSON, with a light fallback for a .jsonc config (line comments, trailing commas). */
export function parseLooseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    const stripped = String(text || "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/,(\s*[}\]])/g, "$1")
    try {
      return JSON.parse(stripped)
    } catch {
      return null
    }
  }
}

export function readSlimConfig(dir = dataDir(), opencodeConfigDir) {
  try {
    const file = slimConfigPath(dir, opencodeConfigDir)
    if (!fs.existsSync(file)) return {}
    const parsed = parseLooseJson(fs.readFileSync(file, "utf8"))
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
  } catch {
    // unreadable config: treat as fresh
  }
  return {}
}

export function buildTunePrompt({ models, current, now = Date.now() }) {
  const catalog = (models || [])
    .map((m) => {
      const ctx = m.context ? `${Math.round(m.context / 1000)}k token` : "sconosciuto"
      const bits = []
      if (m.reasoning) bits.push("reasoning")
      if (m.description) bits.push(String(m.description).replace(/\s+/g, " ").slice(0, 160))
      return `- id: ${m.id} | nome: ${m.name || m.id} | contesto: ${ctx}${bits.length ? ` | ${bits.join(" | ")}` : ""}`
    })
    .join("\n")
  return [
    "Sei il configuratore di oh-my-opencode-slim dentro EmberCode.",
    `Data: ${new Date(now).toISOString().slice(0, 10)}.`,
    "Questi sono i modelli gratuiti disponibili in EmberCode adesso, secondo il catalogo del gateway OpenCode:",
    catalog,
    "Cerca online, se hai uno strumento di ricerca, quanto sono potenti questi modelli oggi; altrimenti usa quello che sai di loro. Poi assegna i ruoli di oh-my-opencode-slim ai modelli disponibili.",
    "Ruoli: orchestrator (pianifica, contesto ampio, ragiona bene), oracle (analisi difficile, massimo ragionamento), explorer (ricerca nei file, veloce), designer (interfaccia), fixer (correzioni brevi, veloce), observer (osserva e sintetizza, contesto ampio).",
    "Regole: usa SOLO model id presenti nell'elenco qui sopra; scrivi il modello come \"opencode/<id>\"; aggiungi \"variant\" solo se serve (\"low\", \"medium\", \"high\", \"xhigh\", \"thinking\").",
    "Preset attuale usato da EmberCode:",
    JSON.stringify(current?.presets?.[EMBERCODE_SLIM_PRESET] || null),
    'Rispondi SOLO con un oggetto JSON: {"orchestrator":{"model":"opencode/<id>"}, "oracle":{...}, "explorer":{...}, "designer":{...}, "fixer":{...}, "observer":{...}}'
  ].join("\n")
}

/** Keeps only roles that point to an available model id. */
export function parseTuneAnswer(text, models) {
  const ids = new Set((Array.isArray(models) ? models : []).map((m) => String(m?.id || "")))
  const roles = {}
  const raw = String(text || "")
  const start = raw.indexOf("{")
  const end = raw.lastIndexOf("}")
  let parsed = null
  if (start >= 0 && end > start) {
    try {
      parsed = JSON.parse(raw.slice(start, end + 1))
    } catch {
      parsed = null
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return roles
  for (const role of SLIM_ROLES) {
    const value = parsed[role]
    const model = typeof value === "string" ? value : value?.model
    if (typeof model !== "string") continue
    const id = model.trim().replace(/^opencode\//, "")
    if (!ids.has(id)) continue
    const variant =
      value && typeof value === "object" && typeof value.variant === "string" && /^[a-z0-9-]{1,20}$/i.test(value.variant)
        ? value.variant
        : null
    roles[role] = variant ? { model: `opencode/${id}`, variant } : { model: `opencode/${id}` }
  }
  return roles
}

/** Always-valid assignment used for any role the model left out or got wrong. */
export function fallbackSlimRoles(models) {
  const list = [...(Array.isArray(models) ? models : [])].sort((a, b) => (b?.context || 0) - (a?.context || 0))
  const strongest = list[0]
  if (!strongest) return {}
  const reasoning = list.find((m) => m?.reasoning) || strongest
  const fast = list[list.length - 1]
  const mk = (m) => ({ model: `opencode/${m.id}` })
  return {
    orchestrator: mk(strongest),
    oracle: mk(reasoning),
    explorer: mk(fast),
    designer: mk(reasoning),
    fixer: mk(fast),
    observer: mk(strongest)
  }
}

export function applySlimPreset(config, roles) {
  const next = config && typeof config === "object" && !Array.isArray(config) ? structuredClone(config) : {}
  if (!next.presets || typeof next.presets !== "object" || Array.isArray(next.presets)) next.presets = {}
  next.presets[EMBERCODE_SLIM_PRESET] = roles
  next.preset = EMBERCODE_SLIM_PRESET
  return next
}

/** Writes the tuned preset keeping the old config as .bak. Returns { ok, path } or { ok:false, error }. */
export function writeSlimTuneConfig({ dir = dataDir(), opencodeConfigDir, roles }) {
  const target = slimConfigPath(dir, opencodeConfigDir)
  let current = {}
  try {
    if (fs.existsSync(target)) {
      current = parseLooseJson(fs.readFileSync(target, "utf8"))
      if (current === null) return { ok: false, error: "existing slim config is not readable" }
    }
  } catch {
    return { ok: false, error: "existing slim config is not readable" }
  }
  if (typeof current !== "object" || Array.isArray(current))
    return { ok: false, error: "existing slim config is not an object" }
  for (const role of SLIM_ROLES) {
    const entry = roles?.[role]
    if (!entry || typeof entry.model !== "string" || !entry.model.startsWith("opencode/")) {
      return { ok: false, error: `missing role ${role}` }
    }
  }
  const next = applySlimPreset(current, roles)
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
    if (fs.existsSync(target)) fs.copyFileSync(target, `${target}.bak`)
    const tmp = `${target}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 })
    fs.renameSync(tmp, target)
    return { ok: true, path: target }
  } catch (err) {
    return { ok: false, error: err?.message || String(err) }
  }
}

/** Asks the picked model for the role assignment and returns its text. */
export async function askTuneModel({ model, models, current, now = Date.now() }) {
  const prompt = buildTunePrompt({ models, current, now })
  let text = ""
  for await (const event of streamChatCompletion({
    baseURL: opencodeBaseUrl(),
    model: model.id,
    messages: [{ role: "user", content: prompt }],
    sessionID: newSessionId(),
    projectID: newProjectId(),
    timeoutMs: 90000
  })) {
    if (event.type === "text") text += event.text
  }
  return text
}

/**
 * Background job called at EmberCode start. Never throws.
 * Same model list as the last check: no model is asked, only the daily
 * timestamp is moved. Changed list (or first run): asks the picked model and
 * rewrites the oh-my-opencode-slim preset with a backup of the old file.
 */
export async function runSlimAutoTune({
  dir = dataDir(),
  opencodeConfigDir,
  models,
  fetchModels = async () => (await listModels()).models,
  ask = askTuneModel,
  now = () => Date.now()
} = {}) {
  try {
    const at = now()
    const state = readTuneState(dir)
    if (state && typeof state.at === "number" && at - state.at < TUNE_INTERVAL_MS) {
      return { action: "skip", reason: "not-due" }
    }
    let list = models
    if (!Array.isArray(list) || list.length === 0) {
      try {
        list = await fetchModels()
      } catch {
        list = readModelsCache() || []
      }
    }
    const decision = decideSlimCheck({ state, models: list, now: at })
    if (decision.action === "skip") return decision
    if (decision.action === "same") {
      writeTuneState({ ...state, at, lastCheckAt: at }, dir)
      return { action: "same" }
    }
    const picked = pickTuneModel(list)
    if (!picked) return { action: "skip", reason: "no-models" }
    let roles = {}
    let error = null
    try {
      const current = readSlimConfig(dir, opencodeConfigDir)
      const answer = await ask({ model: picked, models: list, current, now: at })
      roles = parseTuneAnswer(answer, list)
    } catch (err) {
      error = err?.message || String(err)
    }
    const fallback = fallbackSlimRoles(list)
    const complete = {}
    for (const role of SLIM_ROLES) {
      const entry = roles[role] || fallback[role]
      if (entry) complete[role] = entry
    }
    if (Object.keys(complete).length < SLIM_ROLES.length) {
      writeTuneState({ ...(state || {}), at, lastError: "no usable role assignment" }, dir)
      return { action: "tune-failed", error: "no usable role assignment" }
    }
    const written = writeSlimTuneConfig({ dir, opencodeConfigDir, roles: complete })
    if (!written.ok) {
      writeTuneState({ ...(state || {}), at, lastError: written.error }, dir)
      return { action: "tune-failed", error: written.error }
    }
    writeTuneState(
      {
        at,
        fingerprint: decision.fingerprint,
        models: list.map((m) => String(m.id)),
        tunedAt: at,
        tunedWith: picked.id,
        askedModel: !error,
        lastError: error ? String(error).slice(0, 200) : undefined,
        configPath: written.path
      },
      dir
    )
    return { action: "tuned", model: picked.id, roles: complete, path: written.path, askedModel: !error }
  } catch (err) {
    return { action: "tune-failed", error: err?.message || String(err) }
  }
}
