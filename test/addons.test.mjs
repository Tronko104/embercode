import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  NOTIFY_EVENTS,
  OMO_PACKAGE,
  OMO_VERSION,
  SUPERPOWERS_COMMIT,
  SUPERPOWERS_SKILLS,
  defaultNotifyConfig,
  defaultSlimConfig,
  parseJsonc,
  prepareEmberCodeAddons
} from "../lib/addons.mjs"
import { embercodeIdentityPrompt } from "../lib/identity-prompt.mjs"

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-addons-test-"))
  const app = path.join(root, "app")
  const data = path.join(root, "home", ".embercode")
  const cwd = path.join(root, "project")
  fs.mkdirSync(path.join(app, "docs"), { recursive: true })
  fs.copyFileSync(path.join(process.cwd(), "docs", "EMBERCODE-IDENTITY.md"), path.join(app, "docs", "EMBERCODE-IDENTITY.md"))
  fs.writeFileSync(path.join(app, "docs", "embercode-icon.svg"), "<svg/>")
  const skills = path.join(app, "vendor", "superpowers", "skills")
  for (const name of ["brainstorming", "test-driven-development"]) {
    fs.mkdirSync(path.join(skills, name), { recursive: true })
    fs.writeFileSync(path.join(skills, name, "SKILL.md"), `---\nname: ${name}\n---\n`)
  }
  fs.mkdirSync(cwd, { recursive: true })
  return { root, app, data, cwd }
}

test("prepareEmberCodeAddons registers Slim, generates presets and installs Superpowers without touching user skills", () => {
  const { root, app, data, cwd } = fixture()
  const opencodeConfigDir = path.join(data, "tui", "config", "opencode")
  // Pre-existing user data: own opencode config (JSONC), own Slim config, own skill with a colliding name.
  fs.mkdirSync(opencodeConfigDir, { recursive: true })
  const opencodePath = path.join(opencodeConfigDir, "opencode.jsonc")
  fs.writeFileSync(opencodePath, '{\n  // user config\n  "theme": "custom",\n  "plugins": ["my-plugin"],\n}\n')
  const slimPath = path.join(opencodeConfigDir, "oh-my-opencode-slim.jsonc")
  fs.writeFileSync(slimPath, '{ "preset": "my-own", "presets": { "my-own": {} } }\n')
  const userSkill = path.join(opencodeConfigDir, "skills", "brainstorming")
  fs.mkdirSync(userSkill, { recursive: true })
  fs.writeFileSync(path.join(userSkill, "SKILL.md"), "USER SKILL")

  const result = prepareEmberCodeAddons({
    root: app,
    dataDirPath: data,
    cwd,
    opencodeConfigDir
  })

  // Slim plugin is appended to the user's config without removing their settings.
  const opencode = parseJsonc(fs.readFileSync(opencodePath, "utf8"))
  assert.equal(opencode.theme, "custom")
  assert.deepEqual(opencode.plugins, ["my-plugin", OMO_PACKAGE])
  assert.equal(result.slimPlugin.changed, true)
  // Existing Slim config is never overwritten.
  assert.equal(result.slimConfig.created, false)
  assert.equal(fs.readFileSync(slimPath, "utf8"), '{ "preset": "my-own", "presets": { "my-own": {} } }\n')
  // Superpowers copied only non-colliding skills; the user's brainstorming skill is untouched.
  assert.equal(fs.readFileSync(path.join(userSkill, "SKILL.md"), "utf8"), "USER SKILL")
  assert.deepEqual(result.superpowers.skipped, ["brainstorming"])
  assert.deepEqual(result.superpowers.installed, ["test-driven-development"])
  assert.ok(fs.existsSync(path.join(opencodeConfigDir, "skills", "superpowers", "test-driven-development", "SKILL.md")))
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(opencodeConfigDir, "skills", "superpowers", ".embercode-superpowers.json"), "utf8")).commit,
    SUPERPOWERS_COMMIT
  )
  // Identity path + native notification defaults exist.
  assert.equal(result.instructions[0], path.join(app, "docs", "EMBERCODE-IDENTITY.md"))
  const notify = JSON.parse(fs.readFileSync(path.join(data, "notify.json"), "utf8"))
  assert.equal(notify.enabled, true)
  assert.equal(notify.suppressWhenFocused, true)
  for (const key of NOTIFY_EVENTS) {
    assert.ok(notify.events[key], `missing event ${key}`)
  }
  assert.deepEqual(Object.keys(notify.channels).sort(), [
    "bell",
    "command",
    "commandArgs",
    "commandPath",
    "notification",
    "sound",
    "soundVolume"
  ])
  fs.rmSync(root, { recursive: true, force: true })
})

test("prepareEmberCodeAddons creates a fresh Slim config with both upstream presets and preserves notify edits", () => {
  const { root, app, data, cwd } = fixture()
  const opencodeConfigDir = path.join(data, "tui", "config", "opencode")
  const first = prepareEmberCodeAddons({ root: app, dataDirPath: data, cwd, opencodeConfigDir })
  assert.equal(first.slimPlugin.created, true)
  assert.equal(first.slimConfig.created, true)
  const opencode = JSON.parse(fs.readFileSync(path.join(opencodeConfigDir, "opencode.json"), "utf8"))
  assert.deepEqual(opencode.plugins, [OMO_PACKAGE])
  const slim = JSON.parse(fs.readFileSync(path.join(opencodeConfigDir, "oh-my-opencode-slim.json"), "utf8"))
  assert.equal(slim.preset, "openai")
  assert.ok(slim.presets.openai.orchestrator.model)
  assert.ok(slim.presets["opencode-go"].orchestrator.model)
  assert.ok(slim.$schema.includes("oh-my-opencode-slim.schema.json"))
  assert.deepEqual(defaultSlimConfig().presets.openai, slim.presets.openai)

  // User edits to notify.json survive the next startup/update.
  const notifyPath = path.join(data, "notify.json")
  const edited = { ...defaultNotifyConfig(), debounceMs: 1234, events: { ...defaultNotifyConfig().events, complete: { sound: false, notification: true, bell: true, command: false } } }
  fs.writeFileSync(notifyPath, JSON.stringify(edited))
  prepareEmberCodeAddons({ root: app, dataDirPath: data, cwd, opencodeConfigDir })
  assert.equal(JSON.parse(fs.readFileSync(notifyPath, "utf8")).debounceMs, 1234)
  fs.rmSync(root, { recursive: true, force: true })
})

test("the EmberCode identity prompt carries the required identity and differences", () => {
  const prompt = embercodeIdentityPrompt()
  for (const text of [
    "EmberCode",
    "https://github.com/Tronko104/embercode",
    "OpenCode CLI v2.6.4",
    "WARP",
    "VPN Gate",
    "Tor",
    "Riseup",
    "automatic",
    "burned-IP cache",
    "embercode pair",
    "pair --remote",
    "/auth/connect/<code>",
    "/update",
    "desktop notifications",
    "EmberCode wordmark",
    "Android app"
  ]) {
    assert.ok(prompt.includes(text), `identity missing ${text}`)
  }
  assert.ok(fs.existsSync("AGENTS.md"))
  const agents = fs.readFileSync("AGENTS.md", "utf8")
  assert.match(agents, /EmberCode/)
  assert.match(agents, /Tronko104\/embercode/)
  assert.match(agents, /docs\/EMBERCODE-IDENTITY\.md/)
})

test("Slim 3.0.10 and all 15 Superpowers skills leave existing user config untouched", () => {
  assert.equal(OMO_VERSION, "3.0.10")
  assert.equal(SUPERPOWERS_SKILLS.length, 15)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-addons-compat-"))
  const app = path.join(root, "app")
  const data = path.join(root, "home", ".embercode")
  const cwd = path.join(root, "project")
  fs.mkdirSync(path.join(app, "docs"), { recursive: true })
  fs.copyFileSync(path.join(process.cwd(), "docs", "EMBERCODE-IDENTITY.md"), path.join(app, "docs", "EMBERCODE-IDENTITY.md"))
  fs.writeFileSync(path.join(app, "docs", "embercode-icon.svg"), "<svg/>")
  for (const name of SUPERPOWERS_SKILLS) {
    const dir = path.join(app, "vendor", "superpowers", "skills", name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\n---\n`)
  }
  fs.mkdirSync(cwd, { recursive: true })
  const opencodeConfigDir = path.join(data, "tui", "config", "opencode")
  fs.mkdirSync(opencodeConfigDir, { recursive: true })
  const opencodePath = path.join(opencodeConfigDir, "opencode.jsonc")
  const slimPath = path.join(opencodeConfigDir, "oh-my-opencode-slim.jsonc")
  fs.writeFileSync(opencodePath, '{\n  // keep me\n  "theme": "custom",\n  "plugins": ["my-plugin"],\n}\n')
  fs.writeFileSync(slimPath, '{ "preset": "my-own", "presets": { "my-own": {} } }\n')
  const userSkill = path.join(opencodeConfigDir, "skills", "brainstorming")
  fs.mkdirSync(userSkill, { recursive: true })
  fs.writeFileSync(path.join(userSkill, "SKILL.md"), "USER SKILL")

  const result = prepareEmberCodeAddons({ root: app, dataDirPath: data, cwd, opencodeConfigDir })
  const opencode = parseJsonc(fs.readFileSync(opencodePath, "utf8"))
  assert.equal(opencode.theme, "custom")
  assert.deepEqual(opencode.plugins, ["my-plugin", OMO_PACKAGE])
  assert.equal(fs.readFileSync(slimPath, "utf8"), '{ "preset": "my-own", "presets": { "my-own": {} } }\n')
  assert.equal(fs.readFileSync(path.join(userSkill, "SKILL.md"), "utf8"), "USER SKILL")
  assert.deepEqual(result.superpowers.skipped, ["brainstorming"])
  assert.equal(result.superpowers.installed.length, 14)
  for (const name of SUPERPOWERS_SKILLS) {
    const managed = path.join(opencodeConfigDir, "skills", "superpowers", name, "SKILL.md")
    if (name === "brainstorming") assert.equal(fs.existsSync(managed), false)
    else assert.ok(fs.existsSync(managed), `missing managed skill ${name}`)
  }
  fs.rmSync(root, { recursive: true, force: true })
})

test("parseJsonc handles comments and trailing commas", () => {
  assert.deepEqual(parseJsonc('{\n // c\n "a": 1,\n "b": [1, 2,],\n}'), { a: 1, b: [1, 2] })
})
