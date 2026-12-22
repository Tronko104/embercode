import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  opencodeEnvTail,
  withOpencodeEnvelope,
  withOfficialTools,
  OPENCODE_GATEWAY_UA,
  OPENCODE_GATEWAY_CLIENT
} from "../lib/opencode-envelope.mjs"
import { OPENCODE_GATEWAY_TOOLS } from "../lib/opencode-tools.mjs"
import { canonicalToolName } from "../lib/tools.mjs"
import { executeTool } from "../lib/tool-run.mjs"
import { bunBinaryPath, bunFetch } from "../lib/bun-http.mjs"

test("opencodeEnvTail is the official environment block", () => {
  const date = new Date("2026-12-22T10:00:00Z")
  const tail = opencodeEnvTail("/tmp/somewhere", { date })
  assert.match(tail, /^Today's date: [A-Z][a-z]{2} [A-Z][a-z]{2} \d{2} \d{4}\n/)
  assert.match(tail, /\nHere is some useful information about the environment you are running in:\n<env>\n/)
  assert.match(tail, /<env>\n {2}Working directory: \/tmp\/somewhere\n/)
  assert.match(tail, /\n {2}Workspace root folder: \/tmp\/somewhere\n/)
  assert.match(tail, /\n {2}Is directory a git repo: (yes|no)\n/)
  assert.match(tail, new RegExp(`\\n {2}Platform: ${process.platform}\\n`))
  assert.match(tail, /\n {2}Prefer \/tmp\/opencode over generic system temporary directories such as \/tmp; it is pre-created and approved for external access\.\n<\/env>/)
})

test("withOpencodeEnvelope appends the block to the system prompt without mutating input", () => {
  const original = [{ role: "system", content: "You are an AI agent running in OpenCode." }, { role: "user", content: "hi" }]
  const messages = withOpencodeEnvelope(original, { cwd: "/tmp/proj" })
  assert.equal(original[0].content, "You are an AI agent running in OpenCode.")
  assert.match(messages[0].content, /^You are an AI agent running in OpenCode\.\n\nToday's date: /)
  assert.match(messages[0].content, /<env>\n {2}Working directory: \/tmp\/proj\n/)
  assert.equal(messages[1].content, "hi")

  const added = withOpencodeEnvelope([{ role: "user", content: "hi" }], { cwd: "/tmp/proj" })
  assert.equal(added[0].role, "system")
  assert.match(added[0].content, /^Today's date: /)
})

test("withOpencodeEnvelope does not duplicate the environment block", () => {
  const once = withOpencodeEnvelope([{ role: "system", content: "base" }], { cwd: "/tmp/proj" })
  const twice = withOpencodeEnvelope(once, { cwd: "/tmp/proj" })
  assert.equal(twice[0].content, once[0].content)
})

test("withOfficialTools adds the official tool definitions once", () => {
  const ours = [{ type: "function", function: { name: "read_file", description: "r", parameters: {} } }]
  const merged = withOfficialTools(ours)
  const names = merged.map((t) => t.function.name)
  for (const tool of OPENCODE_GATEWAY_TOOLS) assert.ok(names.includes(tool.function.name))
  assert.equal(names.filter((n) => n === "read_file").length, 1)
  assert.deepEqual(withOfficialTools(merged).map((t) => t.function.name), names)
  assert.equal(merged.length, ours.length + OPENCODE_GATEWAY_TOOLS.length)
  assert.equal(OPENCODE_GATEWAY_UA, "opencode/latest/2.6.4/cli")
  assert.equal(OPENCODE_GATEWAY_CLIENT, "cli")
})

test("official tool aliases map to the EmberCode tools", async () => {
  assert.equal(canonicalToolName("read"), "read_file")
  assert.equal(canonicalToolName("write"), "write_file")
  assert.equal(canonicalToolName("edit"), "edit_file")
  assert.equal(canonicalToolName("shell"), "bash")
  assert.equal(canonicalToolName("bash"), "bash")

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embercode-alias-"))
  try {
    const written = await executeTool(dir, "write", { path: "a.txt", content: "hello world" })
    assert.equal(written.ok, true)
    const edited = await executeTool(dir, "edit", { path: "a.txt", oldString: "world", newString: "there" })
    assert.equal(edited.ok, true)
    assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "hello there")
    const read = await executeTool(dir, "read", { path: "a.txt" })
    assert.equal(read.ok, true)
    assert.match(read.output, /hello there/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("bunBinaryPath honours EMBERCODE_BUN and bunFetch fails clearly when missing", async () => {
  const old = process.env.EMBERCODE_BUN
  try {
    process.env.EMBERCODE_BUN = "/nonexistent/bun"
    assert.equal(bunBinaryPath() === "/nonexistent/bun", false)
    const fake = path.join(os.tmpdir(), `embercode-bun-${Date.now()}`)
    fs.writeFileSync(fake, "#!/bin/sh\nexit 0\n")
    fs.chmodSync(fake, 0o755)
    try {
      process.env.EMBERCODE_BUN = fake
      assert.equal(bunBinaryPath(), fake)
    } finally {
      fs.rmSync(fake, { force: true })
    }
  } finally {
    if (old === undefined) delete process.env.EMBERCODE_BUN
    else process.env.EMBERCODE_BUN = old
  }
  ico: {
    // bunFetch returns an error object when no bun is installed anywhere.
    const bun = bunBinaryPath()
    if (bun) break ico
    await assert.rejects(() => bunFetch("https://example.invalid/"), /bun runtime not found/)
  }
})
