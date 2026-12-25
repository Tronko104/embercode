import { listModels, readModelsCache, opencodeBaseUrl, streamChatCompletion } from "./provider.mjs"
import { newSessionId, newProjectId } from "./agent.mjs"

export const SLIM_ROLES = ["orchestrator", "oracle", "explorer", "designer", "fixer", "observer"]

/** Preferred order for preset models: Muse Ember, then DeepSeek, then any available model. */
export const PRESET_MODEL_ORDER = ["muse-ember-1.1-free", "deepseek-v4.1-flash-free"]

export function normalizePresetModelId(value) {
  return String(value || "").trim().replace(/^opencode\//, "")
}

/** Orders models by preference: Muse Ember first, DeepSeek second, then any available model. */
export function rankPresetModels(models) {
  const list = (Array.isArray(models) ? models : []).filter(Boolean)
  const rank = (model) => {
    const id = normalizePresetModelId(model?.id).toLowerCase()
    const text = `${id} ${String(model?.name || "").toLowerCase()}`
    if (id === "muse-ember-1.1-free" || /muse\s*ember/.test(text)) return 0
    if (/deepseek/.test(id) || /deepseek/.test(text)) return 1
    return 2
  }
  return list
    .map((model, index) => ({ model, index, rank: rank(model), context: Number(model?.context) || 0 }))
    .sort((a, b) => a.rank - b.rank || b.context - a.context || a.index - b.index)
    .map((entry) => entry.model)
}

function decodeEntities(text) {
  return String(text || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&#x2F;/g, "/")
    .replace(/&nbsp;/g, " ")
}

export function stripHtml(html) {
  return decodeEntities(
    String(html || "")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\s+/g, " ")
    .trim()
}

export function parseDuckDuckGo(text, limit = 6) {
  const html = String(text || "")
  const results = []
  const linkRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  let match
  while ((match = linkRe.exec(html)) && results.length < limit) {
    let url = decodeEntities(match[1])
    const uddg = url.match(/[?&]uddg=([^&]+)/)
    if (uddg) {
      try {
        url = decodeURIComponent(uddg[1])
      } catch {}
    }
    if (url.startsWith("//")) url = `https:${url}`
    const after = html.slice(match.index + match[0].length, match.index + match[0].length + 1200)
    const snippetMatch = after.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/i)
    results.push({
      title: stripHtml(match[2]),
      url,
      snippet: stripHtml(snippetMatch ? snippetMatch[1] : "")
    })
  }
  return results
}

/** One web search via DuckDuckGo HTML (no API key). Never throws. */
export async function webSearch(query, { fetchImpl = fetch, limit = 5 } = {}) {
  const q = String(query || "").trim()
  if (!q) return []
  try {
    const res = await fetchImpl("https://html.duckduckgo.com/html/", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64) EmberCode"
      },
      body: `q=${encodeURIComponent(q)}`,
      signal: AbortSignal.timeout(12000)
    })
    if (!res.ok) return []
    return parseDuckDuckGo(await res.text(), limit)
  } catch {
    return []
  }
}

/** Searches trustworthy benchmark sources for the available models. Never throws. */
export async function gatherBenchmarkSearch({ models, fetchImpl = fetch, now = Date.now() } = {}) {
  const year = new Date(now).getUTCFullYear()
  const ids = (Array.isArray(models) ? models : []).map((m) => String(m?.name || m?.id || "")).filter(Boolean)
  const queries = [
    `best coding LLM benchmark ${year} Artificial Analysis LiveBench SWE-bench ranking`,
    `LLM context window comparison ${year} coding agents`
  ]
  const short = ids.slice(0, 4).join(" vs ")
  if (short) queries.push(`${short} benchmark context window comparison ${year}`)
  const seen = new Set()
  const results = []
  for (const query of queries) {
    for (const item of await webSearch(query, { fetchImpl })) {
      const key = item.url || item.title
      if (!key || seen.has(key)) continue
      seen.add(key)
      results.push({ ...item, query })
      if (results.length >= 12) break
    }
    if (results.length >= 12) break
  }
  return { queries, results }
}

export function buildPresetPrompt({ models, search, now = Date.now() } = {}) {
  const catalog = (Array.isArray(models) ? models : [])
    .map((m) => {
      const ctx = m.context ? `${Math.round(m.context / 1000)}k tokens` : "unknown"
      const bits = []
      if (m.reasoning) bits.push("reasoning")
      if (m.description) bits.push(String(m.description).replace(/\s+/g, " ").slice(0, 160))
      return `- ${m.id} | ${m.name || m.id} | context: ${ctx}${bits.length ? ` | ${bits.join(" | ")}` : ""}`
    })
    .join("\n")
  const sources = (search?.results || [])
    .map((r, i) => `[${i + 1}] ${r.title} (${r.url})\n${r.snippet}`)
    .join("\n")
  return [
    "You configure oh-my-opencode-slim presets inside EmberCode.",
    `Date: ${new Date(now).toISOString().slice(0, 10)}.`,
    "Free models available now (gateway catalog):",
    catalog,
    "",
    "Web search results on benchmarks and context window (public sources, may be partial):",
    sources || "(no search results available: use your knowledge and say so in the rationale)",
    "",
    "Evaluate models using trustworthy benchmarks (Artificial Analysis, LiveBench, LMArena, SWE-bench, Terminal-Bench), context window, reasoning and speed.",
    "When quality is similar, prefer Muse Ember first, then DeepSeek, then any other available model.",
    "Assign the oh-my-opencode-slim roles ONLY with model ids from the complete list above, in the form opencode/<id>.",
    "Roles: orchestrator (plans, large context, strong reasoning), oracle (hard analysis, maximum reasoning), explorer (codebase search, fast), designer (interface), fixer (small fixes, fast), observer (observes and summarizes, large context).",
    'Add "variant" only when useful (low, medium, high, xhigh, thinking).',
    "Reply ONLY with a valid JSON object in this shape:",
    '{"orchestrator":{"model":"opencode/<id>","variant":"high","why":"..."},"oracle":{...},"explorer":{...},"designer":{...},"fixer":{...},"observer":{...},"rationale":"short summary in English","sources":["https://..."]}',
    "each role must have model and why (one short sentence in English explaining why that model)."
  ].join("\n")
}

/** Extracts JSON from a model reply and keeps only available model ids. */
export function parsePresetAnswer(text, models) {
  const ids = new Set((Array.isArray(models) ? models : []).map((m) => String(m?.id || "")))
  const roles = {}
  const reasons = {}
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
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { roles, reasons, rationale: "", sources: [] }
  }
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
    if (value && typeof value === "object" && typeof value.why === "string") reasons[role] = value.why.slice(0, 240)
  }
  return {
    roles,
    reasons,
    rationale: typeof parsed.rationale === "string" ? parsed.rationale.slice(0, 800) : "",
    sources: Array.isArray(parsed.sources) ? parsed.sources.filter((s) => typeof s === "string").slice(0, 8) : []
  }
}

/** Always-valid assignment used for any role the model left out or got wrong. */
export function fallbackPresetRoles(models) {
  const ordered = rankPresetModels(models)
  if (ordered.length === 0) return {}
  const primary = ordered[0]
  const secondary = ordered[1] || primary
  const mk = (m) => ({ model: `opencode/${normalizePresetModelId(m.id)}` })
  return {
    orchestrator: mk(primary),
    oracle: mk(primary),
    explorer: mk(secondary),
    designer: mk(primary),
    fixer: mk(secondary),
    observer: mk(primary)
  }
}

/** True when the preset config has a usable active preset with at least one agent. */
export function hasConfiguredPreset(config) {
  if (!config || typeof config !== "object") return false
  const presets = config.presets
  if (!presets || typeof presets !== "object" || Array.isArray(presets)) return false
  const names = Object.keys(presets)
  if (names.length === 0) return false
  const active = typeof config.preset === "string" && config.preset ? config.preset : null
  if (!active) return false
  const chosen = presets[active]
  if (!chosen || typeof chosen !== "object" || Array.isArray(chosen)) return false
  if (chosen.agents && typeof chosen.agents === "object" && Object.keys(chosen.agents).length > 0) return true
  if (typeof chosen.extends === "string" && chosen.extends) return true
  return SLIM_ROLES.some((role) => chosen[role] && typeof chosen[role] === "object")
}

/** Asks the picked model for the preset proposal and returns its text. */
export async function askPresetModel({ model, models, search, now = Date.now() }) {
  const prompt = buildPresetPrompt({ models, search, now })
  const modelId = normalizePresetModelId(typeof model === "string" ? model : model?.id)
  let text = ""
  for await (const event of streamChatCompletion({
    baseURL: opencodeBaseUrl(),
    model: modelId,
    messages: [{ role: "user", content: prompt }],
    sessionID: newSessionId(),
    projectID: newProjectId(),
    timeoutMs: 120000
  })) {
    if (event.type === "text") text += event.text
  }
  return text
}

/**
 * Full AI proposal: web search on benchmarks, then the selected model proposes
 * the role assignment. Never throws; if the requested model is missing or fails,
 * it silently tries the next available model in preference order
 * (Muse Ember -> DeepSeek -> any available) and falls back to a deterministic
 * assignment only when every model fails.
 */
export async function runPresetAi({
  model,
  models,
  fetchImpl = fetch,
  ask = askPresetModel,
  now = () => Date.now()
} = {}) {
  let list = Array.isArray(models) && models.length > 0 ? models : null
  if (!list) {
    try {
      list = (await listModels()).models
    } catch {
      list = readModelsCache() || []
    }
  }
  if (!list || list.length === 0) return { ok: false, error: "no models available" }
  const requestedId = normalizePresetModelId(model)
  const ranked = rankPresetModels(list)
  const requested = requestedId ? list.find((m) => normalizePresetModelId(m?.id) === requestedId) : null
  const candidates = requested ? [requested, ...ranked.filter((m) => m !== requested)] : ranked
  if (candidates.length === 0) return { ok: false, error: "no models available" }
  const at = now()
  const search = await gatherBenchmarkSearch({ models: list, fetchImpl, now: at })
  let parsed = { roles: {}, reasons: {}, rationale: "", sources: [] }
  let error = null
  let chosen = null
  for (const candidate of candidates) {
    try {
      const answer = await ask({ model: candidate, models: list, search, now: at })
      const next = parsePresetAnswer(answer, list)
      if (Object.keys(next.roles).length === 0) {
        error = error || "invalid AI reply"
        continue
      }
      parsed = next
      chosen = candidate
      error = null
      break
    } catch (err) {
      error = err?.message || String(err)
    }
  }
  if (!chosen) chosen = candidates[0]
  const fallback = fallbackPresetRoles(list)
  const roles = {}
  for (const role of SLIM_ROLES) {
    const entry = parsed.roles[role] || fallback[role]
    if (entry) roles[role] = entry
  }
  const usedFallback = SLIM_ROLES.filter((role) => !parsed.roles[role])
  return {
    ok: Object.keys(roles).length === SLIM_ROLES.length,
    model: normalizePresetModelId(chosen.id),
    models: ranked.map((m) => ({
      id: normalizePresetModelId(m.id),
      name: m.name || m.id,
      context: m.context || 0,
      reasoning: Boolean(m.reasoning),
      description: m.description || ""
    })),
    roles,
    reasons: parsed.reasons,
    rationale: parsed.rationale,
    sources: parsed.sources,
    search: {
      queries: search.queries,
      results: search.results.map((r) => ({ title: r.title, url: r.url }))
    },
    usedFallback,
    error
  }
}

/** Complete available model list for preset menus, in preference order. Never throws. */
export async function listPresetModels({ models, fetchImpl } = {}) {
  let list = Array.isArray(models) && models.length > 0 ? models : null
  if (!list) {
    try {
      list = (await listModels({ fetchImpl })).models
    } catch {
      list = readModelsCache() || []
    }
  }
  const source = Array.isArray(list) ? list : []
  const ranked = rankPresetModels(source).map((m) => ({
    id: normalizePresetModelId(m.id),
    name: m.name || m.id,
    context: m.context || 0,
    reasoning: Boolean(m.reasoning),
    description: m.description || ""
  }))
  return { ok: ranked.length > 0, models: ranked, error: ranked.length > 0 ? null : "no models available" }
}

export function buildPresetCliArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--model") out.model = argv[++i]
  }
  return out
}
