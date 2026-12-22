import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import { prepareMessages, forwardCompletion, startGatewayProxy, forkConfig } from "../lib/gateway-proxy.mjs"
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
  assert.ok(patch.includes("archive/refs/heads/main.tar.gz"))
  assert.ok(patch.includes("per installare EmberCode"))
  assert.ok(patch.includes("install-root-helper.sh"))
  assert.ok(patch.includes("Update EmberCode"))
})
