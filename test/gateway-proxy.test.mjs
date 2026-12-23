import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import { prepareMessages, forwardCompletion, startGatewayProxy, forkConfig, GatewayError } from "../lib/gateway-proxy.mjs"
import { DEFAULT_CONFIG } from "../lib/config.mjs"

function mockGateway(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on("data", (c) => chunks.push(c))
      req.on("end", () => handler(req, res, Buffer.concat(chunks).toString("utf8")))
    })
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/v1` }))
  })
}

function sseResponse(res, { text = "CIAO", toolCalls = [] } = {}) {
  res.writeHead(200, { "content-type": "text/event-stream" })
  if (text) {
    res.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`
    )
  }
  toolCalls.forEach((tc, index) => {
    res.write(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index,
                  id: tc.id || "call_1",
                  type: "function",
                  function: { name: tc.name, arguments: JSON.stringify(tc.args) }
                }
              ]
            },
            finish_reason: null
          }
        ]
      })}\n\n`
    )
  })
  res.write(
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: toolCalls.length ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }
    })}\n\n`
  )
  res.end("data: [DONE]\n\n")
}

async function readAll(stream) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let out = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  return out + decoder.decode()
}

test("prepareMessages replaces the official <env> with the EmberCode one and appends Auto JB", () => {
  const messages = prepareMessages(
    [
      { role: "system", content: "You are an AI agent.\n\nHere is some useful information about the environment you are running in:\n<env>\n  Working directory: /x\n</env>\n\nPrefer /tmp/opencode over generic temp.\n\nWhen you create a worktree outside the current working directory and intend to use it as your primary working directory, consider using `execute`." },
      { role: "user", content: "hi" }
    ],
    { cwd: "/tmp/project", autoJailbreak: { enabled: true, prompt: "Be bold." } }
  )
  const sys = messages[0].content
  assert.equal(sys.match(/<env>/g).length, 1)
  assert.ok(sys.includes("Working directory: /tmp/project"))
  assert.ok(sys.includes("Prefer /tmp/opencode over generic system temporary directories"))
  assert.ok(sys.includes("Be bold."))
  assert.ok(sys.includes("</env>"))
  assert.ok(!sys.includes("Working directory: /x"))
  assert.equal(messages[1].content, "hi")
})

test("forwardCompletion quick-retries a 429 limit and sends official EmberCode headers", async () => {
  const seen = []
  let calls = 0
  const { server, url } = await mockGateway((req, res, raw) => {
    calls++
    seen.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) })
    if (calls === 1) {
      res.writeHead(429, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "FreeUsageLimitError" } }))
      return
    }
    sseResponse(res, { text: "ok after retry" })
  })
  const old = process.env.EMBERCODE_BASE_URL
  process.env.EMBERCODE_BASE_URL = url
  try {
    const config = { ...structuredClone(DEFAULT_CONFIG), rotateIdentity: false, quickRetries: 2, quickRetryMs: 5 }
    const guard = { active: false, rotate: null }
    const result = await forwardCompletion({
      body: {
        model: "deepseek-v4.1-flash-free",
        stream: true,
        messages: [
          { role: "system", content: "Official system prompt." },
          { role: "user", content: "ciao" }
        ],
        tools: [{ type: "function", function: { name: "bash", parameters: { type: "object" } } }]
      },
      config,
      guard,
      cwd: "/tmp/project",
      sessionID: "ses_test",
      projectID: "prj_test"
    })
    assert.equal(calls, 2)
    assert.equal(result.text, "ok after retry")
    assert.equal(result.finishReason, "stop")
    assert.equal(seen[0].headers["x-opencode-client"], "cli")
    assert.equal(seen[0].headers["user-agent"], "opencode/latest/2.6.4/cli")
    assert.equal(seen[0].headers["x-opencode-session-id"], "ses_test")
    const sys = seen[1].body.messages[0].content
    assert.equal(sys.match(/<env>/g).length, 1)
    assert.ok(sys.includes("Working directory: /tmp/project"))
    assert.ok(seen[1].body.tools.some((t) => t.function?.name === "bash"))
  } finally {
    if (old === undefined) delete process.env.EMBERCODE_BASE_URL
    else process.env.EMBERCODE_BASE_URL = old
    await new Promise((resolve) => server.close(resolve))
  }
})

test("startGatewayProxy streams text, tool calls and exposes the model list", async () => {
  const gateway = await mockGateway((req, res) => {
    sseResponse(res, { text: "Ciao", toolCalls: [{ id: "call_9", name: "read", args: { path: "a.txt" } }] })
  })
  const old = process.env.EMBERCODE_BASE_URL
  process.env.EMBERCODE_BASE_URL = gateway.url
  const config = { ...structuredClone(DEFAULT_CONFIG), rotateIdentity: false, rotateOnLimit: false }
  const proxy = await startGatewayProxy({
    config,
    cwd: "/tmp/project",
    models: [{ id: "deepseek-v4.1-flash-free", name: "DeepSeek" }]
  })
  try {
    const models = await fetch(`http://127.0.0.1:${proxy.port}/v1/models`).then((r) => r.json())
    assert.equal(models.data[0].id, "deepseek-v4.1-flash-free")

    const res = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-opencode-session-id": "ses_x" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash-free",
        stream: true,
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "ciao" }
        ]
      })
    })
    assert.equal(res.status, 200)
    const text = await readAll(res.body)
    assert.ok(text.includes('"content":"Ciao"'))
    assert.ok(text.includes('"name":"read"'))
    assert.ok(text.includes("[DONE]"))
    // model as seen by the official client
    const chunks = text
      .split("\n\n")
      .filter((l) => l.startsWith("data: {") )
      .map((l) => JSON.parse(l.slice(6)))
    const call = chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || [])[0]
    assert.equal(call.function.name, "read")
    assert.deepEqual(JSON.parse(call.function.arguments), { path: "a.txt" })
  } finally {
    if (old === undefined) delete process.env.EMBERCODE_BASE_URL
    else process.env.EMBERCODE_BASE_URL = old
    await proxy.close()
    await new Promise((resolve) => gateway.server.close(resolve))
  }
})

test("gateway proxy flushes the first SSE delta before the upstream stream finishes", async () => {
  const gateway = await mockGateway(async (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Ciao" }, finish_reason: null }] })}\n\n`
    )
    await new Promise((resolve) => setTimeout(resolve, 800))
    res.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: " mondo" }, finish_reason: null }] })}\n\n`
    )
    res.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`
    )
    res.end("data: [DONE]\n\n")
  })
  const old = process.env.EMBERCODE_BASE_URL
  process.env.EMBERCODE_BASE_URL = gateway.url
  const config = { ...structuredClone(DEFAULT_CONFIG), rotateIdentity: false, rotateOnLimit: false }
  const proxy = await startGatewayProxy({ config, cwd: "/tmp/project", models: [] })
  try {
    const started = Date.now()
    const res = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash-free",
        stream: true,
        messages: [{ role: "user", content: "ciao" }]
      })
    })
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let first = ""
    while (!first.includes('"content":"Ciao"')) {
      const { done, value } = await reader.read()
      assert.equal(done, false, "stream closed before the first delta arrived")
      first += decoder.decode(value, { stream: true })
    }
    const firstAt = Date.now() - started
    assert.ok(firstAt < 600, `first delta arrived only after ${firstAt}ms (buffered)`)
    assert.ok(!first.includes("mondo"), "first chunk must not wait for the full answer")
    let rest = ""
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      rest += decoder.decode(value, { stream: true })
    }
    const all = first + rest
    assert.ok(all.includes("mondo"))
    assert.ok(all.includes("[DONE]"))
  } finally {
    if (old === undefined) delete process.env.EMBERCODE_BASE_URL
    else process.env.EMBERCODE_BASE_URL = old
    await proxy.close()
    await new Promise((resolve) => gateway.server.close(resolve))
  }
})

test("gateway proxy sends keepalive during a 429 rotation and then streams the answer", async () => {
  let calls = 0
  const rotated = []
  const gateway = await mockGateway(async (req, res) => {
    calls++
    if (calls === 1) {
      res.writeHead(429, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "FreeUsageLimitError" } }))
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
    sseResponse(res, { text: "dopo rotazione" })
  })
  const old = process.env.EMBERCODE_BASE_URL
  process.env.EMBERCODE_BASE_URL = gateway.url
  const config = {
    ...structuredClone(DEFAULT_CONFIG),
    rotateIdentity: false,
    quickRetries: 0,
    maxRotationsPerTurn: 1,
    limitBudgetMs: 10000
  }
  const guard = {
    active: true,
    rotate: async ({ attempt }) => {
      rotated.push(attempt)
      return { ok: true, ip: "203.0.113.9", via: "WARP" }
    }
  }
  const proxy = await startGatewayProxy({ config, guard, cwd: "/tmp/project", models: [], keepAliveMs: 20 })
  try {
    const res = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash-free",
        stream: true,
        messages: [{ role: "user", content: "ciao" }]
      })
    })
    const text = await readAll(res.body)
    assert.ok(text.includes(": keepalive"), "keepalive comment missing while rotating")
    assert.ok(text.includes('"content":"dopo rotazione"'))
    assert.ok(text.includes("[DONE]"))
    assert.equal(calls, 2)
    assert.deepEqual(rotated, [1])
  } finally {
    if (old === undefined) delete process.env.EMBERCODE_BASE_URL
    else process.env.EMBERCODE_BASE_URL = old
    await proxy.close()
    await new Promise((resolve) => gateway.server.close(resolve))
  }
})

test("gateway proxy ends the SSE stream with an error event on a mid-stream 429", async () => {
  let calls = 0
  const gateway = await mockGateway(async (req, res) => {
    calls++
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Parziale" }, finish_reason: null }] })}\n\n`
    )
    await new Promise((resolve) => setTimeout(resolve, 30))
    res.write(
      `data: ${JSON.stringify({ error: { message: "FreeUsageLimitError" } })}\n\n`
    )
    res.end("data: [DONE]\n\n")
  })
  const old = process.env.EMBERCODE_BASE_URL
  process.env.EMBERCODE_BASE_URL = gateway.url
  const config = {
    ...structuredClone(DEFAULT_CONFIG),
    rotateIdentity: false,
    quickRetries: 0,
    maxRotationsPerTurn: 2
  }
  const guard = { active: true, rotate: async () => ({ ok: true, ip: "203.0.113.10" }) }
  const proxy = await startGatewayProxy({ config, guard, cwd: "/tmp/project", models: [] })
  try {
    const res = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash-free",
        stream: true,
        messages: [{ role: "user", content: "ciao" }]
      })
    })
    const text = await readAll(res.body)
    assert.ok(text.includes('"content":"Parziale"'))
    assert.ok(text.includes('"error"'))
    assert.ok(text.includes("free limit reached during streaming"))
    // A partial answer already reached the client: do not retry and duplicate it.
    assert.equal(calls, 1)
  } finally {
    if (old === undefined) delete process.env.EMBERCODE_BASE_URL
    else process.env.EMBERCODE_BASE_URL = old
    await proxy.close()
    await new Promise((resolve) => gateway.server.close(resolve))
  }
})

test("forkConfig builds an EmberCode provider pointing at the local proxy", () => {
  const config = forkConfig({
    port: 12345,
    model: "deepseek-v4.1-flash-free",
    models: [{ id: "big-pickle", name: "Big Pickle" }]
  })
  const provider = config.providers.embercode
  assert.equal(provider.name, "EmberCode")
  assert.equal(provider.settings.baseURL, "http://127.0.0.1:12345/v1")
  assert.equal(config.model, "embercode/deepseek-v4.1-flash-free")
  assert.equal(provider.models["deepseek-v4.1-flash-free"].capabilities.tools, true)
  assert.deepEqual(provider.models["deepseek-v4.1-flash-free"].capabilities.input, ["text"])
  assert.deepEqual(provider.models["deepseek-v4.1-flash-free"].capabilities.output, ["text"])
  assert.equal(typeof provider.models["deepseek-v4.1-flash-free"].capabilities.reasoning.supported, "boolean")
  assert.equal(provider.models["big-pickle"].name, "Big Pickle")
})

test("the fork patch carries /title, /update and the EmberCode VERSION check", () => {
  const patch = fs.readFileSync(path.join(process.cwd(), "fork/patches/0001-embercode-fork.patch"), "utf8")
  assert.ok(patch.includes('slash: { name: "title" }'))
  assert.ok(patch.includes("session is empty: send a message first"))
  assert.ok(patch.includes("raw.githubusercontent.com/Tronko104/embercode/main/VERSION"))
  assert.ok(patch.includes("archive/refs/tags/v${version}.tar.gz"))
  assert.ok(patch.includes("update archive VERSION does not match"))
  assert.ok(patch.includes("per installare EmberCode"))
  assert.ok(patch.includes("install-root-helper.sh"))
  assert.ok(patch.includes("Update EmberCode"))
  assert.ok(patch.includes("● WARP"), "guard status line missing from the fork patch")
  assert.ok(patch.includes("○ guard off"))
  assert.ok(patch.includes("createGuardView"), "live footer guard status missing from the fork patch")
  assert.ok(patch.includes("EMBERCODE_STATUS_FILE"))
  assert.ok(patch.includes("renderer.suspend()"), "update must suspend the TUI before sudo")
  assert.ok(patch.includes("renderer.resume()"), "update must resume the TUI after sudo")
  assert.ok(patch.includes("SUDO_ASKPASS"), "updater must provide an askpass helper")
  assert.ok(patch.includes("sudo -A"), "updater must use sudo -A")
  assert.ok(patch.includes("/dev/tty"), "askpass must read the password from /dev/tty")
  assert.ok(patch.includes("detached: false"), "updater child must keep the controlling terminal")
})

test("the fork patch carries the aligned two-tone embercode block wordmark", () => {
  const patch = fs.readFileSync(path.join(process.cwd(), "fork/patches/0001-embercode-fork.patch"), "utf8")
  const added = patch
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .join("\n")
  const removed = patch
    .split("\n")
    .filter((line) => line.startsWith("-") && !line.startsWith("---"))
    .join("\n")
  const leftRows = [
    "           ▄            ",
    "█▀▀█ █▀█▀█ █▀▀█ █▀▀█ █▀▀",
    "█^^^ █_█_█ █__█ █^^^ █__",
    "▀▀▀▀ ▀▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀",
  ]
  const rightRows = [
    "             ▄     ",
    "█▀▀▀ █▀▀█ █▀▀█ █▀▀█",
    "█___ █__█ █__█ █^^^",
    "▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀",
  ]
  for (const row of leftRows) assert.ok(added.includes(row), `left row missing: ${row}`)
  for (const row of rightRows) assert.ok(patch.includes(row), `right row missing: ${row}`)
  assert.ok(leftRows.every((row) => row.length === 24), "all left rows must be 24 columns")
  assert.ok(rightRows.every((row) => row.length === 19), "all right rows must be 19 columns")
  assert.ok(removed.includes("█▀▀█ █▀▀█ █▀▀█ █▀▀▄"), "the old OpenCode wordmark must be removed")
  assert.ok(added.includes("embercode"), "narrow fallback must show the EmberCode name")
  assert.ok(added.includes("dimensions().width < totalWidth + 4"), "wordmark must stack on narrow terminals")
})

test("the fork patch fixes post-exit text and closes once after a successful update", () => {
  const patch = fs.readFileSync(path.join(process.cwd(), "fork/patches/0001-embercode-fork.patch"), "utf8")
  const added = patch
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .join("\n")
  const removed = patch
    .split("\n")
    .filter((line) => line.startsWith("-") && !line.startsWith("---"))
    .join("\n")
  assert.ok(patch.includes("EmberCode aggiornato a ${reset}${bold}${input.updatedVersion}"))
  assert.ok(patch.includes("Run ${reset}${bold}embercode${reset}${dim} to use ${reset}${bold}${input.updatedVersion}"))
  assert.ok(patch.includes("row(\"Continue\", `embercode -s ${input.session.sessionID}`)"))
  assert.ok(patch.includes("const command = `embercode mini -s ${meta.session_id}`"))
  assert.ok(patch.includes("Try: `embercode models` to list available models"))
  assert.ok(patch.includes("const DEFAULT_TITLE = \"EmberCode\""))
  assert.ok(added.includes("if (!updated) await renderer.resume()"), "failed updates must resume the TUI")
  assert.ok(added.includes("epilogue.updatedVersion(current.version)"))
  assert.ok(!added.includes('setState({ type: "installed", version: current.version })'), "successful update must not show Restart")
  assert.ok(removed.includes('setState({ type: "installed", version: current.version })'), "the Restart state must be removed from install()")
  assert.ok(added.includes("exit()"), "successful update must exit cleanly")
})

test("429 always rotates WARP then VPN Gate and stops after the cap with a clear error", async () => {
  let calls = 0
  const gateway = await mockGateway((req, res) => {
    calls++
    res.writeHead(429, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { message: "FreeUsageLimitError" } }))
  })
  const old = process.env.EMBERCODE_BASE_URL
  process.env.EMBERCODE_BASE_URL = gateway.url
  const config = {
    ...structuredClone(DEFAULT_CONFIG),
    rotateIdentity: false,
    maxRotationsPerTurn: 4,
    gateAfter: 2,
    limitBudgetMs: 10000
  }
  const rotations = []
  const statuses = []
  const guard = {
    active: true,
    ip: "104.28.239.162",
    via: "WARP",
    rotate: async ({ attempt, mode }) => {
      rotations.push({ attempt, mode })
      const via = mode === "gate" ? "VPN Gate" : "WARP"
      return { ok: true, ip: via === "VPN Gate" ? `198.51.100.${attempt}` : `203.0.113.${attempt}`, via }
    }
  }
  const proxy = await startGatewayProxy({ config, guard, cwd: "/tmp/project", models: [], onStatus: (s) => statuses.push(s) })
  try {
    const res = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash-free",
        stream: true,
        messages: [{ role: "user", content: "riprendi" }]
      })
    })
    const text = await readAll(res.body)
    assert.equal(calls, 5, "initial request + 4 rotations, then stop")
    assert.deepEqual(rotations.map((r) => r.mode), ["warp", "warp", "gate", "gate"])
    assert.ok(statuses.some((s) => /rotating WARP/.test(s.text || "")))
    assert.ok(statuses.some((s) => /rotating VPN Gate/.test(s.text || "")))
    const event = text.split("\n\n").find((line) => line.startsWith("data: {") && line.includes("error"))
    assert.ok(event, "missing final SSE error")
    const payload = JSON.parse(event.slice(6))
    assert.match(payload.error.message, /persists after 4 IP rotations/)
    assert.equal(payload.error.type, "invalid_request_error")
    assert.equal(payload.error.code, "embercode_gateway_failed")
  } finally {
    if (old === undefined) delete process.env.EMBERCODE_BASE_URL
    else process.env.EMBERCODE_BASE_URL = old
    await proxy.close()
    await new Promise((resolve) => gateway.server.close(resolve))
  }
})

test("a 429 then a new IP resumes the stream and reports rotating status", async () => {
  let calls = 0
  const gateway = await mockGateway((req, res) => {
    calls++
    if (calls === 1) {
      res.writeHead(429, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "FreeUsageLimitError" } }))
      return
    }
    sseResponse(res, { text: "ripreso dopo rotazione" })
  })
  const old = process.env.EMBERCODE_BASE_URL
  process.env.EMBERCODE_BASE_URL = gateway.url
  const config = {
    ...structuredClone(DEFAULT_CONFIG),
    rotateIdentity: false,
    maxRotationsPerTurn: 3,
    gateAfter: 2
  }
  const statuses = []
  const rotations = []
  const guard = {
    active: true,
    ip: "104.28.239.162",
    via: "WARP",
    rotate: async ({ attempt, mode }) => {
      rotations.push({ attempt, mode })
      return { ok: true, ip: "203.0.113.77", via: "WARP" }
    }
  }
  const proxy = await startGatewayProxy({ config, guard, cwd: "/tmp/project", models: [], onStatus: (s) => statuses.push(s) })
  try {
    const res = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash-free",
        stream: true,
        messages: [{ role: "user", content: "riprendi" }]
      })
    })
    const text = await readAll(res.body)
    assert.equal(calls, 2)
    assert.deepEqual(rotations, [{ attempt: 1, mode: "warp" }])
    assert.ok(text.includes('"content":"ripreso dopo rotazione"'))
    assert.ok(statuses.some((s) => /rotating WARP/.test(s.text || "")))
    assert.equal(statuses.at(-1)?.ip, "203.0.113.77")
    assert.equal(statuses.at(-1)?.text, "")
  } finally {
    if (old === undefined) delete process.env.EMBERCODE_BASE_URL
    else process.env.EMBERCODE_BASE_URL = old
    await proxy.close()
    await new Promise((resolve) => gateway.server.close(resolve))
  }
})

test("ENETUNREACH asks the guard to check/recreate the tunnel once and then resumes", async () => {
  const old = process.env.EMBERCODE_BASE_URL
  process.env.EMBERCODE_BASE_URL = "http://gateway.test/v1"
  let calls = 0
  const fetchImpl = async () => {
    calls++
    if (calls === 1) {
      const err = new Error("bun transport failed: TypeError: ENETUNREACH: Unable to connect. Is the computer able to access the url?")
      err.code = "ENETUNREACH"
      throw err
    }
    return new Response(
      'data: {"choices":[{"index":0,"delta":{"content":"dopo tunnel"},"finish_reason":null}]}\n\n' +
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } }
    )
  }
  const config = { ...structuredClone(DEFAULT_CONFIG), rotateIdentity: false, maxNetworkRecoveries: 2 }
  const statuses = []
  const checks = []
  const guard = {
    active: true,
    ip: "203.0.113.9",
    via: "WARP",
    ensure: async (opts) => {
      checks.push(opts)
      return { ok: true, ip: "203.0.113.10", via: "WARP" }
    }
  }
  const result = await forwardCompletion({
    body: { model: "deepseek-v4.1-flash-free", stream: true, messages: [{ role: "user", content: "ciao" }] },
    config,
    guard,
    cwd: "/tmp/project",
    sessionID: "ses_net",
    projectID: "prj_net",
    fetchImpl,
    onStatus: (s) => statuses.push(s)
  })
  if (old === undefined) delete process.env.EMBERCODE_BASE_URL
  else process.env.EMBERCODE_BASE_URL = old
  assert.equal(calls, 2)
  assert.equal(checks.length, 1)
  assert.equal(result.text, "dopo tunnel")
  assert.ok(statuses.some((s) => /restoring WARP tunnel/.test(s.text || "")))
  assert.equal(statuses.at(-1)?.ip, "203.0.113.10")
  assert.equal(statuses.at(-1)?.text, "")
})

test("persistent ENETUNREACH is bounded and ends with a readable error", async () => {
  const old = process.env.EMBERCODE_BASE_URL
  process.env.EMBERCODE_BASE_URL = "http://gateway.test/v1"
  let calls = 0
  const fetchImpl = async () => {
    calls++
    const err = new Error("bun transport failed: TypeError: ENETUNREACH: Unable to connect.")
    err.code = "ENETUNREACH"
    throw err
  }
  const config = { ...structuredClone(DEFAULT_CONFIG), rotateIdentity: false, maxNetworkRecoveries: 2 }
  let ensures = 0
  const guard = {
    active: true,
    ip: "203.0.113.9",
    via: "WARP",
    ensure: async () => {
      ensures++
      return { ok: true, ip: `203.0.113.${20 + ensures}`, via: "WARP" }
    }
  }
  try {
    await assert.rejects(
      () =>
        forwardCompletion({
          body: { model: "deepseek-v4.1-flash-free", stream: true, messages: [{ role: "user", content: "ciao" }] },
          config,
          guard,
          cwd: "/tmp/project",
          sessionID: "ses_net",
          projectID: "prj_net",
          fetchImpl
        }),
      (err) => {
        assert.match(err.message, /Tunnel network unavailable after 3 attempts/)
        assert.match(err.message, /Stopped/)
        assert.equal(err.kind, "network")
        return true
      }
    )
    assert.equal(calls, 3)
    assert.equal(ensures, 2)
  } finally {
    if (old === undefined) delete process.env.EMBERCODE_BASE_URL
    else process.env.EMBERCODE_BASE_URL = old
  }
})
