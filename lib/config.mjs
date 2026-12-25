import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const DEFAULT_MODEL = "deepseek-v4.1-flash-free"

export const FALLBACK_FREE_MODELS = [
  { id: "muse-ember-1.1-free", name: "Muse Ember 1.1 Free", context: 1048576, reasoning: true },
  { id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash 1214 Free" },
  { id: "big-pickle", name: "Big Pickle" },
  { id: "mimo-v2.6-flash-free", name: "MiMo-V2.6-Flash Free" },
  { id: "nemotron-3.5-lightning-free", name: "Nemotron 3.5 Lightning Free" },
  { id: "hy4-flash-free", name: "Hy4 Flash Free" },
  { id: "iceman-free", name: "Iceman Free" },
  { id: "nemotron-3.5-super-vl-free", name: "Nemotron 3.5 Super VL Free" },
  { id: "flint-v1.1-free", name: "Flint 1.1 Free" }
]

export function dataDir() {
  return process.env.EMBERCODE_HOME ? path.resolve(process.env.EMBERCODE_HOME) : path.join(os.homedir(), ".embercode")
}

export function appRoot() {
  return process.env.EMBERCODE_ROOT ? path.resolve(process.env.EMBERCODE_ROOT) : path.resolve(path.dirname(new URL(import.meta.url).pathname), "..")
}

export const DEFAULT_CONFIG = {
  model: DEFAULT_MODEL,
  theme: "opencode",
  maxSteps: 40,
  autoApprove: false,
  rotateOnLimit: true,
  maxRotationsPerTurn: 4,
  rotateIdentity: true,
  quickRetries: 2,
  quickRetryMs: 400,
  limitBudgetMs: 90000,
  maxNetworkRecoveries: 2,
  hopTimeoutMs: 6000,
  gateHopTimeoutMs: 30000,
  gateAfter: 2,
  exitProxy: "",
  autoJailbreak: {
    enabled: false,
    prompt: ""
  },
  fallback: {
    enabled: false,
    baseURL: "",
    apiKey: "",
    model: ""
  }
}

export function configPath() {
  return path.join(dataDir(), "config.json")
}

function merge(base, extra) {
  const out = { ...base }
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value && typeof value === "object" && !Array.isArray(value) && base[key] && typeof base[key] === "object") {
      out[key] = merge(base[key], value)
    } else if (value !== undefined) {
      out[key] = value
    }
  }
  return out
}

export function loadConfig({ create = true } = {}) {
  const file = configPath()
  let parsed = {}
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch (err) {
    if (err && err.code !== "ENOENT") {
      process.stderr.write(`embercode: cannot read config (${err.message}), using defaults\n`)
    }
  }
  const config = merge(DEFAULT_CONFIG, parsed)
  if (create) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n", { mode: 0o600 })
    } catch {
      // config is optional: if it cannot be written, continue with defaults
    }
  }
  return config
}

export function saveConfig(config) {
  const file = configPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 })
}
