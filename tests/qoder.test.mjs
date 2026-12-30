import test, { after, before } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ember-qoder-"))
const configDir = path.join(root, "config")
const dataDir = path.join(root, "data")
const cliLog = path.join(root, "cli.log")
fs.mkdirSync(configDir, { recursive: true })
fs.mkdirSync(dataDir, { recursive: true })

const fakeCli = path.join(root, "qodercli")
const fakeSource = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "status") {
  process.stdout.write("Account: demo@qoder.test\\nUsername: demo\\nEmail: demo@qoder.test\\n");
  process.exit(0);
}
if (args.includes("--input-format") && args.includes("stream-json")) {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    for (;;) {
      const idx = buf.indexOf("\\n");
      if (idx < 0) break;
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.type === "control_request" && msg.request_id === "u1") {
        process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "u1", response: {} } }) + "\\n");
      } else if (msg.type === "control_request" && msg.request_id === "u2") {
        process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "u2", response: { usage: { userQuota: { total: 100, used: 25, remaining: 75, unit: "credits" } } } } }) + "\\n");
        process.exit(0);
      }
    }
  });
  return;
}
try { fs.appendFileSync(process.env.QODER_FAKE_LOG, JSON.stringify(args) + "\\n"); } catch {}
process.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "think" } } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "from Qoder" } } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "Hello from Qoder", is_error: false }) + "\\n");
process.exit(0);
`
fs.writeFileSync(fakeCli, fakeSource, { mode: 0o755 })

Object.assign(process.env, {
  EMBERCODE_CONFIG_DIR: configDir,
  EMBERCODE_DATA_DIR: dataDir,
  XDG_CONFIG_HOME: path.join(root, "xdg-config"),
  XDG_DATA_HOME: path.join(root, "xdg-data"),
  QODER_CLI: fakeCli,
  QODER_FAKE_LOG: cliLog,
  EMBERCODE_QODER_PORT: "0",
  OLLIECODE_QODER_START_TIMEOUT_MS: "4000",
  OLLIECODE_QODER_IDLE_TIMEOUT_MS: "800",
})

const qoder = await import("../plugin/qoder.mjs")

let bridgeUrl = ""

before(async () => {
  qoder.resetQoderCaches()
})

after(async () => {
  try {
    await qoder.stopQoderBridge()
  } catch {}
  fs.rmSync(root, { recursive: true, force: true })
})

test("qoder status and usage follow the qodercli stream-json protocol", async () => {
  qoder.resetQoderCaches()
  const status = await qoder.qoderStatus(true)
  assert.equal(status.connected, true)
  assert.equal(status.account, "demo@qoder.test")

  const usage = await qoder.qoderUsage(true)
  assert.ok(usage, "usage must be parsed")
  assert.equal(usage.total, 100)
  assert.equal(usage.used, 25)
  assert.equal(usage.remaining, 75)
  assert.equal(usage.percentage, 25)
  assert.equal(usage.unit, "credits")
  assert.equal(usage.isQuotaExceeded, false)
})

test("qoder complete uses the original CLI arguments and parses streaming deltas", async () => {
  const events = []
  const result = await qoder.qoderComplete({
    model: "qwen4max",
    messages: [
      { role: "system", content: "System instructions" },
      { role: "user", content: "Say hello" },
    ],
    onEvent: (event) => events.push(event),
  })
  assert.equal(result.ok, true)
  assert.equal(result.text, "Hello from Qoder")
  assert.equal(result.reasoning, "think")
  assert.ok(events.some((event) => event.type === "text-delta" && event.delta === "Hello "))
  assert.ok(events.some((event) => event.type === "reasoning-delta" && event.delta === "think"))

  const logged = fs.readFileSync(cliLog, "utf8").trim().split("\n").map((line) => JSON.parse(line))
  const args = logged.at(-1)
  assert.equal(args[0], "-w")
  assert.ok(args.includes("--setting-sources"))
  assert.ok(args.includes("local"))
  assert.ok(args.includes("--output-format"))
  assert.ok(args.includes("stream-json"))
  assert.ok(args.includes("--include-partial-messages"))
  const modelIndex = args.indexOf("--model")
  assert.equal(args[modelIndex + 1], "Qwen4-Max")
  const permIndex = args.indexOf("--permission-mode")
  assert.equal(args[permIndex + 1], "bypass_permissions")
  assert.ok(args.includes("--no-session-persistence"))
  assert.ok(args.includes("--tools"))
  assert.equal(args[args.indexOf("--tools") + 1], "default")
  assert.ok(args.includes("-p"))
  const dashIndex = args.indexOf("--")
  assert.ok(dashIndex > 0)
  assert.ok(args[dashIndex + 1].endsWith("Say hello"))
  assert.equal(args[dashIndex + 1], "User:\nSay hello")
})

test("qoder OpenAI-compatible bridge serves health, models and chat completions (non-stream and SSE)", async () => {
  const started = await qoder.startQoderBridge({ port: 0 })
  bridgeUrl = started.url
  assert.ok(started.port > 0)

  const health = await (await fetch(`${bridgeUrl}/health`)).json()
  assert.equal(health.ok, true)
  assert.equal(health.service, "ember-qoder-bridge")
  assert.equal(health.cliAvailable, true)
  assert.equal(health.models, 18)

  const models = await (await fetch(`${bridgeUrl}/v1/models`)).json()
  assert.equal(models.object, "list")
  assert.equal(models.data.length, 18)
  assert.ok(models.data.some((model) => model.id === "qwen4max" && model.name === "Qwen4-Max"))
  assert.ok(models.data.some((model) => model.id === "glm54" && model.context_length === 128000))

  const completionRes = await fetch(`${bridgeUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "qwen4max", messages: [{ role: "user", content: "Hello" }] }),
  })
  assert.equal(completionRes.status, 200)
  const completion = await completionRes.json()
  assert.equal(completion.object, "chat.completion")
  assert.equal(completion.choices[0].message.role, "assistant")
  assert.equal(completion.choices[0].message.content, "Hello from Qoder")
  assert.equal(completion.choices[0].finish_reason, "stop")

  const streamRes = await fetch(`${bridgeUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "qmodel_latest", stream: true, messages: [{ role: "user", content: "Hello" }] }),
  })
  assert.equal(streamRes.status, 200)
  assert.match(streamRes.headers.get("content-type") || "", /text\/event-stream/)
  const sse = await streamRes.text()
  assert.match(sse, /Hello /)
  assert.match(sse, /from Qoder/)
  assert.match(sse, /data: \[DONE\]/)
  const payloads = sse
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)))
  const text = payloads
    .flatMap((entry) => entry.choices || [])
    .map((choice) => choice.delta?.content || "")
    .join("")
  assert.equal(text, "Hello from Qoder")
})

test("qoder status, usage and bridge report unavailable when the CLI is missing", async () => {
  const savedCli = process.env.QODER_CLI
  const savedPath = process.env.PATH
  const savedRoot = process.env.QODER_APP_ROOT
  delete process.env.QODER_CLI
  delete process.env.QODER_APP_ROOT
  process.env.PATH = path.join(root, "empty-path")
  fs.mkdirSync(process.env.PATH, { recursive: true })
  try {
    qoder.resetQoderCaches()
    const status = await qoder.qoderStatus(true)
    assert.equal(status.connected, false)
    assert.equal(status.account, null)
    assert.equal(await qoder.qoderUsage(true), null)

    const completion = await fetch(`${bridgeUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "Hello" }] }),
    })
    assert.equal(completion.status, 503)
    const errorBody = await completion.json()
    assert.equal(errorBody.error.type, "qoder_unavailable")

    const direct = await qoder.qoderComplete({ model: "auto", messages: [{ role: "user", content: "Hello" }] })
    assert.equal(direct.ok, false)
    assert.equal(direct.unavailable, true)
  } finally {
    process.env.QODER_CLI = savedCli
    process.env.PATH = savedPath
    if (savedRoot === undefined) delete process.env.QODER_APP_ROOT
    else process.env.QODER_APP_ROOT = savedRoot
    qoder.resetQoderCaches()
  }
})

test("qoder login start, status, cancel and logout run through qodercli", async () => {
  const loginRoot = path.join(root, "login-cli")
  const marker = path.join(root, "qoder-session-marker")
  const loginCli = path.join(loginRoot, "qodercli")
  fs.mkdirSync(loginRoot, { recursive: true })
  const script = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const marker = process.env.QODER_FAKE_SESSION;
if (args[0] === "status") {
  if (fs.existsSync(marker)) {
    process.stdout.write("Account: login@qoder.test\\nUsername: login\\nEmail: login@qoder.test\\n");
  } else {
    process.stdout.write("Not logged in\\n");
  }
  process.exit(0);
}
if (args[0] === "login") {
  process.stdout.write("Open this URL in your browser to sign in: https://qoder.com/login?session=test123\\n");
  const timer = setInterval(() => {
    if (fs.existsSync(marker)) { clearInterval(timer); process.exit(0); }
  }, 50);
  setTimeout(() => { clearInterval(timer); process.exit(0); }, 6000);
  return;
}
if (args[0] === "logout") {
  try { fs.unlinkSync(marker); } catch {}
  process.stdout.write("Logged out\\n");
  process.exit(0);
}
process.exit(1);
`
  fs.writeFileSync(loginCli, script, { mode: 0o755 })
  const savedCli = process.env.QODER_CLI
  const savedMarker = process.env.QODER_FAKE_SESSION
  process.env.QODER_CLI = loginCli
  process.env.QODER_FAKE_SESSION = marker
  try {
    qoder.resetQoderCaches()
    const start = await qoder.qoderLoginStart()
    assert.equal(start.ok, true)
    assert.equal(start.status, "waiting")
    assert.equal(start.connected, false)
    assert.equal(start.cliAvailable, true)
    await new Promise((resolve) => setTimeout(resolve, 300))
    const waiting = await qoder.qoderLoginStatus()
    assert.equal(waiting.status, "waiting")
    assert.equal(waiting.authUrl, "https://qoder.com/login?session=test123")
    assert.equal(waiting.connected, false)

    assert.equal(qoder.qoderLoginCancel(), true)
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal((await qoder.qoderLoginStatus()).status, "idle")

    const start2 = await qoder.qoderLoginStart()
    assert.equal(start2.status, "waiting")
    await new Promise((resolve) => setTimeout(resolve, 150))
    fs.writeFileSync(marker, "approved")
    const connected = await qoder.qoderLoginStatus()
    assert.equal(connected.status, "connected")
    assert.equal(connected.connected, true)
    assert.equal(connected.account, "login@qoder.test")

    const logout = await qoder.qoderLogout()
    assert.equal(logout.ok, true)
    assert.equal(logout.connected, false)
    assert.equal(fs.existsSync(marker), false)
    assert.equal((await qoder.qoderStatus(true)).connected, false)
  } finally {
    qoder.qoderLoginCancel()
    try { fs.rmSync(loginRoot, { recursive: true, force: true }) } catch {}
    try { fs.rmSync(marker, { force: true }) } catch {}
    if (savedCli === undefined) delete process.env.QODER_CLI
    else process.env.QODER_CLI = savedCli
    if (savedMarker === undefined) delete process.env.QODER_FAKE_SESSION
    else process.env.QODER_FAKE_SESSION = savedMarker
    qoder.resetQoderCaches()
  }
})

test("qoder login reports a missing CLI and uses the auth URL override", async () => {
  const savedCli = process.env.QODER_CLI
  const savedPath = process.env.PATH
  const savedRoot = process.env.QODER_APP_ROOT
  const savedAuthUrl = process.env.QODER_AUTH_URL
  delete process.env.QODER_CLI
  delete process.env.QODER_APP_ROOT
  process.env.QODER_AUTH_URL = "https://auth.example.test/qoder"
  process.env.PATH = path.join(root, "empty-login-path")
  fs.mkdirSync(process.env.PATH, { recursive: true })
  try {
    qoder.resetQoderCaches()
    const start = await qoder.qoderLoginStart()
    assert.equal(start.ok, true)
    assert.equal(start.cliAvailable, false)
    assert.equal(start.authUrl, "https://auth.example.test/qoder")
    assert.match(start.message, /qodercli was not found/)
    assert.equal((await qoder.qoderLoginStatus()).status, "idle")
  } finally {
    if (savedCli === undefined) delete process.env.QODER_CLI
    else process.env.QODER_CLI = savedCli
    if (savedRoot === undefined) delete process.env.QODER_APP_ROOT
    else process.env.QODER_APP_ROOT = savedRoot
    if (savedAuthUrl === undefined) delete process.env.QODER_AUTH_URL
    else process.env.QODER_AUTH_URL = savedAuthUrl
    process.env.PATH = savedPath
    qoder.resetQoderCaches()
  }
})
