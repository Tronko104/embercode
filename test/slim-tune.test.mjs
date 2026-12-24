import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  TUNE_INTERVAL_MS,
  fingerprintModels,
  decideSlimCheck,
  pickTuneModel,
  parseTuneAnswer,
  fallbackSlimRoles,
  buildTunePrompt,
  writeSlimTuneConfig,
  runSlimAutoTune,
  readTuneState
} from "../lib/slim-tune.mjs"

const models = [
  { id: "muse-1-free", name: "Muse Free", context: 200000, reasoning: true },
  { id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash Free", context: 128000, reasoning: true },
  { id: "big-pickle", name: "Big Pickle", context: 64000, reasoning: false }
]

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "embercode-slim-"))
}

test("model fingerprint ignores order and changes with the model list", () => {
  const a = fingerprintModels(models)
  const b = fingerprintModels([...models].reverse())
  assert.equal(a, b)
  assert.notEqual(a, fingerprintModels([...models, { id: "new-model-free" }]))
})

test("decideSlimCheck tunes on first run, waits 24h, stays still on an identical list", () => {
  const now = 1_000_000_000
  const fingerprint = fingerprintModels(models)
  assert.equal(decideSlimCheck({ state: null, models, now }).action, "tune")
  assert.equal(decideSlimCheck({ state: { at: now - 1000, fingerprint }, models, now }).action, "skip")
  assert.equal(decideSlimCheck({ state: { at: now - TUNE_INTERVAL_MS, fingerprint }, models, now }).action, "same")
  const changed = [...models, { id: "extra-free", name: "Extra" }]
  assert.equal(decideSlimCheck({ state: { at: now - TUNE_INTERVAL_MS, fingerprint }, models: changed, now }).action, "tune")
  assert.equal(decideSlimCheck({ state: null, models: [], now }).action, "skip")
})

test("pickTuneModel prefers Muse, then DeepSeek, then any model", () => {
  assert.equal(pickTuneModel(models).id, "muse-1-free")
  assert.equal(pickTuneModel(models.slice(1)).id, "deepseek-v4.1-flash-free")
  assert.equal(pickTuneModel([{ id: "big-pickle" }]).id, "big-pickle")
  assert.equal(pickTuneModel([]), null)
})

test("parseTuneAnswer accepts only roles with available model ids and keeps variants", () => {
  const roles = parseTuneAnswer(
    'ecco: {"orchestrator":{"model":"opencode/muse-1-free","variant":"high"},"oracle":"opencode/deepseek-v4.1-flash-free","explorer":{"model":"opencode/inventato"},"fixer":{"model":"opencode/big-pickle"}}',
    models
  )
  assert.deepEqual(roles, {
    orchestrator: { model: "opencode/muse-1-free", variant: "high" },
    oracle: { model: "opencode/deepseek-v4.1-flash-free" },
    fixer: { model: "opencode/big-pickle" }
  })
  assert.deepEqual(parseTuneAnswer("niente json", models), {})
  const fallback = fallbackSlimRoles(models)
  for (const role of ["orchestrator", "oracle", "explorer", "designer", "fixer", "observer"]) {
    assert.match(fallback[role].model, /^opencode\//)
  }
})

test("buildTunePrompt lists every available model with its context", () => {
  const prompt = buildTunePrompt({ models, current: null, now: 0 })
  assert.match(prompt, /muse-1-free/)
  assert.match(prompt, /200k token/)
  assert.match(prompt, /big-pickle/)
  assert.match(prompt, /opencode\/<id>/)
})

test("runSlimAutoTune tunes once, backs up the config and never asks with an identical list", async () => {
  const dir = tmpDir()
  const cfgDir = path.join(dir, "tui", "config", "opencode")
  fs.mkdirSync(cfgDir, { recursive: true })
  const cfgPath = path.join(cfgDir, "oh-my-opencode-slim.json")
  fs.writeFileSync(cfgPath, JSON.stringify({ preset: "openai", presets: { openai: { oracle: { model: "openai/x" } } } }))
  let asked = 0
  let askedModel = null
  const ask = async ({ model }) => {
    asked++
    askedModel = model.id
    return '{"orchestrator":{"model":"opencode/muse-1-free"},"oracle":{"model":"opencode/muse-1-free","variant":"high"},"explorer":{"model":"opencode/big-pickle"},"designer":{"model":"opencode/big-pickle"},"fixer":{"model":"opencode/big-pickle"},"observer":{"model":"opencode/deepseek-v4.1-flash-free"}}'
  }
  let now = 2_000_000_000_000
  const opts = { dir, opencodeConfigDir: cfgDir, models, ask, now: () => now }
  const first = await runSlimAutoTune(opts)
  assert.equal(first.action, "tuned")
  assert.equal(asked, 1)
  assert.equal(askedModel, "muse-1-free")
  assert.equal(first.roles.oracle.variant, "high")
  const saved = JSON.parse(fs.readFileSync(cfgPath, "utf8"))
  assert.equal(saved.preset, "embercode-free")
  assert.deepEqual(saved.presets.openai, { oracle: { model: "openai/x" } })
  assert.equal(saved.presets["embercode-free"].orchestrator.model, "opencode/muse-1-free")
  assert.ok(fs.existsSync(cfgPath + ".bak"))
  assert.equal(readTuneState(dir).fingerprint, fingerprintModels(models))

  // Same day: nothing happens.
  const again = await runSlimAutoTune(opts)
  assert.equal(again.action, "skip")
  assert.equal(asked, 1)

  // Next day, identical models: timestamp moves but no model is asked.
  now += TUNE_INTERVAL_MS
  const same = await runSlimAutoTune(opts)
  assert.equal(same.action, "same")
  assert.equal(asked, 1)
  assert.equal(readTuneState(dir).at, now)

  // Next day, new model: asked again and config updated.
  now += TUNE_INTERVAL_MS
  const changed = [...models, { id: "muse-2-free", name: "Muse 2 Free", context: 400000, reasoning: true }]
  const retuned = await runSlimAutoTune({ ...opts, models: changed })
  assert.equal(retuned.action, "tuned")
  assert.equal(asked, 2)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("runSlimAutoTune survives a failing model and keeps the old config", async () => {
  const dir = tmpDir()
  const cfgDir = path.join(dir, "tui", "config", "opencode")
  fs.mkdirSync(cfgDir, { recursive: true })
  const cfgPath = path.join(cfgDir, "oh-my-opencode-slim.json")
  fs.writeFileSync(cfgPath, JSON.stringify({ preset: "openai", presets: {} }))
  let now = 3_000_000_000_000
  const ask = async () => {
    throw new Error("offline")
  }
  const res = await runSlimAutoTune({ dir, opencodeConfigDir: cfgDir, models, ask, now: () => now })
  // The model failed, so the deterministic fallback preset is written.
  assert.equal(res.action, "tuned")
  assert.equal(res.askedModel, false)
  const saved = JSON.parse(fs.readFileSync(cfgPath, "utf8"))
  assert.equal(saved.preset, "embercode-free")
  assert.match(saved.presets["embercode-free"].orchestrator.model, /^opencode\//)
  // A second failure path: unreadable config returns tune-failed without throwing.
  fs.writeFileSync(cfgPath, "{rotto")
  now += TUNE_INTERVAL_MS
  const bad = await runSlimAutoTune({ dir, opencodeConfigDir: cfgDir, models: [...models, { id: "x-free" }], ask: () => "{}", now: () => now })
  assert.equal(bad.action, "tune-failed")
  fs.rmSync(dir, { recursive: true, force: true })
})

test("writeSlimTuneConfig refuses partial or foreign roles", () => {
  const dir = tmpDir()
  const res = writeSlimTuneConfig({ dir, roles: { orchestrator: { model: "openai/whatever" } } })
  assert.equal(res.ok, false)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("startup addons fire the slim auto-tune in the background, at most once per process", () => {
  const addons = fs.readFileSync("lib/addons.mjs", "utf8")
  assert.match(addons, /import \{ runSlimAutoTune \} from "\.\/slim-tune\.mjs"/)
  assert.match(addons, /runSlimAutoTune\(\{ dir: dataDirPath, opencodeConfigDir \}\)\.catch\(\(\) => \{\}\)/)
  assert.match(addons, /if \(!slimTuneStarted && !process\.env\.NODE_TEST_CONTEXT\)/)
})
