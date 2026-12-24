import test from "node:test"
import assert from "node:assert/strict"
import {
  SLIM_ROLES,
  buildPresetCliArgs,
  buildPresetPrompt,
  fallbackPresetRoles,
  gatherBenchmarkSearch,
  hasConfiguredPreset,
  parseDuckDuckGo,
  parsePresetAnswer,
  runPresetAi,
  stripHtml
} from "../lib/preset-ai.mjs"

const MODELS = [
  { id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash", context: 128000, reasoning: true, description: "coding" },
  { id: "big-pickle", name: "Big Pickle", context: 200000, reasoning: false },
  { id: "mimo-v2.6-flash-free", name: "MiMo", context: 64000, reasoning: false }
]

const DDG = `<div class="result">
<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fartificialanalysis.ai%2Fmodels">Artificial Analysis &amp; benchmarks</a>
<a class="result__snippet" href="#">SWE-bench &amp; coding ranking 2026</a>
</div>
<div class="result">
<a class="result__a" href="https://livebench.ai/">LiveBench</a>
<span class="result__snippet">Contamination-free LLM benchmark</span>
</div>`

test("parseDuckDuckGo extracts title, decoded url and snippet", () => {
  const results = parseDuckDuckGo(DDG)
  assert.equal(results.length, 2)
  assert.equal(results[0].title, "Artificial Analysis & benchmarks")
  assert.equal(results[0].url, "https://artificialanalysis.ai/models")
  assert.equal(results[0].snippet, "SWE-bench & coding ranking 2026")
  assert.equal(results[1].url, "https://livebench.ai/")
})

test("stripHtml removes tags and decodes entities", () => {
  assert.equal(stripHtml("<b>a</b> &amp; <i>b</i>"), "a & b")
})

test("gatherBenchmarkSearch searches benchmarks and keeps unique results", async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, body: init.body })
    return { ok: true, text: async () => DDG }
  }
  const search = await gatherBenchmarkSearch({ models: MODELS, fetchImpl: fakeFetch, now: Date.UTC(2026, 11, 24) })
  assert.ok(search.queries.length >= 3)
  assert.ok(search.queries[0].includes("benchmark"))
  assert.equal(search.results.length, 2)
  assert.equal(search.results[0].url, "https://artificialanalysis.ai/models")
  assert.ok(calls[0].body.includes("Artificial"))
})

test("web search failure returns an empty result set", async () => {
  const fakeFetch = async () => {
    throw new Error("offline")
  }
  const search = await gatherBenchmarkSearch({ models: MODELS, fetchImpl: fakeFetch })
  assert.deepEqual(search.results, [])
})

test("buildPresetPrompt includes catalog, context window and search results", () => {
  const prompt = buildPresetPrompt({
    models: MODELS,
    search: { results: [{ title: "Artificial Analysis", url: "https://artificialanalysis.ai", snippet: "ranking" }] },
    now: Date.UTC(2026, 11, 24)
  })
  for (const text of [
    "deepseek-v4.1-flash-free",
    "context: 128k tokens",
    "reasoning",
    "Artificial Analysis",
    "https://artificialanalysis.ai",
    "context window",
    "benchmark",
    "opencode/<id>"
  ]) {
    assert.ok(prompt.includes(text), `missing ${text}`)
  }
})

test("parsePresetAnswer keeps only available ids, variants and reasons", () => {
  const reply =
    'ecco:\n{"orchestrator":{"model":"opencode/deepseek-v4.1-flash-free","variant":"high","why":"miglior coding"},"oracle":{"model":"opencode/missing"},"explorer":{"model":"opencode/big-pickle"},"designer":{"model":"opencode/deepseek-v4.1-flash-free"},"fixer":{"model":"opencode/mimo-v2.6-flash-free","variant":"low"},"observer":{"model":"opencode/big-pickle"},"rationale":"DeepSeek per i compiti difficili","sources":["https://artificialanalysis.ai"]}'
  const parsed = parsePresetAnswer(reply, MODELS)
  assert.deepEqual(parsed.roles.orchestrator, { model: "opencode/deepseek-v4.1-flash-free", variant: "high" })
  assert.equal(parsed.roles.oracle, undefined)
  assert.equal(parsed.roles.fixer.variant, "low")
  assert.equal(parsed.reasons.orchestrator, "miglior coding")
  assert.equal(parsed.rationale, "DeepSeek per i compiti difficili")
  assert.deepEqual(parsed.sources, ["https://artificialanalysis.ai"])
})

test("parsePresetAnswer handles invalid output without throwing", () => {
  const parsed = parsePresetAnswer("non e json", MODELS)
  assert.deepEqual(parsed.roles, {})
  assert.equal(parsed.rationale, "")
})

test("fallbackPresetRoles covers every role with available models", () => {
  const roles = fallbackPresetRoles(MODELS)
  for (const role of SLIM_ROLES) {
    assert.ok(roles[role].model.startsWith("opencode/"), role)
  }
  assert.equal(roles.orchestrator.model, "opencode/big-pickle")
  assert.equal(roles.oracle.model, "opencode/deepseek-v4.1-flash-free")
})

test("hasConfiguredPreset requires an active preset with agents", () => {
  assert.equal(hasConfiguredPreset(null), false)
  assert.equal(hasConfiguredPreset({ presets: {} }), false)
  assert.equal(hasConfiguredPreset({ presets: { a: { orchestrator: { model: "opencode/x" } } } }), false)
  assert.equal(hasConfiguredPreset({ preset: "a", presets: { a: {} } }), false)
  assert.equal(hasConfiguredPreset({ preset: "a", presets: { a: { orchestrator: { model: "opencode/x" } } } }), true)
  assert.equal(hasConfiguredPreset({ preset: "a", presets: { a: { agents: { fixer: { model: "opencode/x" } } } } }), true)
  assert.equal(hasConfiguredPreset({ preset: "a", presets: { a: { extends: "base" } } }), true)
  assert.equal(hasConfiguredPreset({ preset: "missing", presets: { a: { orchestrator: { model: "opencode/x" } } } }), false)
})

test("runPresetAi searches benchmarks, asks the chosen model and completes missing roles", async () => {
  const seen = []
  const result = await runPresetAi({
    model: "opencode/deepseek-v4.1-flash-free",
    models: MODELS,
    now: () => Date.UTC(2026, 11, 24),
    fetchImpl: async () => ({ ok: true, text: async () => DDG }),
    ask: async (input) => {
      seen.push(input)
      assert.equal(input.model.id, "deepseek-v4.1-flash-free")
      assert.ok(input.search.results.length > 0)
      return JSON.stringify({
        orchestrator: { model: "opencode/deepseek-v4.1-flash-free", variant: "high", why: "forte" },
        oracle: { model: "opencode/deepseek-v4.1-flash-free", why: "difficile" },
        explorer: "opencode/mimo-v2.6-flash-free",
        designer: { model: "opencode/deepseek-v4.1-flash-free" },
        fixer: { model: "opencode/mimo-v2.6-flash-free" },
        observer: { model: "opencode/big-pickle" },
        rationale: "scelto per contesto e benchmark",
        sources: ["https://artificialanalysis.ai"]
      })
    }
  })
  assert.equal(seen.length, 1)
  assert.equal(result.ok, true)
  assert.equal(result.model, "deepseek-v4.1-flash-free")
  assert.deepEqual(Object.keys(result.roles).sort(), [...SLIM_ROLES].sort())
  assert.equal(result.roles.orchestrator.variant, "high")
  assert.equal(result.reasons.orchestrator, "forte")
  assert.equal(result.rationale, "scelto per contesto e benchmark")
  assert.deepEqual(result.usedFallback, [])
  assert.ok(result.search.results.length > 0)
})

test("runPresetAi falls back to a deterministic assignment when the model fails", async () => {
  const result = await runPresetAi({
    model: "opencode/big-pickle",
    models: MODELS,
    fetchImpl: async () => {
      throw new Error("offline")
    },
    ask: async () => {
      throw new Error("model down")
    }
  })
  assert.equal(result.ok, true)
  assert.equal(result.error, "model down")
  assert.equal(result.usedFallback.length, SLIM_ROLES.length)
  assert.equal(result.roles.orchestrator.model, "opencode/big-pickle")
})

test("runPresetAi rejects an unknown model", async () => {
  const result = await runPresetAi({ model: "opencode/nope", models: MODELS, fetchImpl: async () => ({ ok: false, text: async () => "" }) })
  assert.equal(result.ok, false)
  assert.match(result.error, /not available/)
})

test("buildPresetCliArgs reads --model", () => {
  assert.deepEqual(buildPresetCliArgs(["--model", "opencode/big-pickle"]), { model: "opencode/big-pickle" })
  assert.deepEqual(buildPresetCliArgs([]), {})
})

test("preset AI UI is English, has no emoji and runs the helper with node", async () => {
  const fs = await import("node:fs")
  const omo = fs.readFileSync("lib/omo-patch.mjs", "utf8")
  const ai = fs.readFileSync("lib/preset-ai.mjs", "utf8")
  assert.ok(omo.includes('cp.execFile(process.env.EMBERCODE_NODE || \\"node\\"'))
  assert.ok(!omo.includes("process.execPath"))
  for (const bad of ["🤖", "✏️", "Rigenera", "Modelli non", "Crea preset", "Nessun modello", "Importazione fallita", "Esportazione fallita"]) {
    assert.ok(!omo.includes(bad), `unexpected ${bad}`)
  }
  for (const bad of ["contesto:", "italiano", "Sei il configuratore", "Valuta i modelli", "Rispondi SOLO"]) {
    assert.ok(!ai.includes(bad), `unexpected ${bad}`)
  }
  assert.ok(ai.includes("context: ${ctx}"))
  assert.ok(ai.includes("Reply ONLY with a valid JSON object"))
})
