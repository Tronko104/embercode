import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { Agent, buildSystemPrompt } from "../lib/agent.mjs"
import { DEFAULT_CONFIG } from "../lib/config.mjs"

test("the system prompt is the official OpenCode prompt with no extra identity or language rule", () => {
  const prompt = buildSystemPrompt({ cwd: process.cwd() })
  assert.match(prompt, /^You are an AI agent running in OpenCode, a coding agent harness\./)
  assert.match(prompt, /# Harness/)
  assert.match(prompt, /# Communication/)
  const envAt = prompt.indexOf("<env>")
  assert.ok(envAt > 0)
  assert.match(prompt.slice(envAt), /<\/env>/)
  assert.doesNotMatch(prompt, /EmberCode/)
  assert.doesNotMatch(prompt, /always answer in English/i)
  assert.doesNotMatch(prompt, /terminal coding agent/i)
})

test("the auto JB prompt stays before the environment block", () => {
  const prompt = buildSystemPrompt({ cwd: process.cwd(), autoJailbreak: { enabled: true, prompt: "EXTRA RULE" } })
  assert.ok(prompt.indexOf("EXTRA RULE") < prompt.indexOf("<env>"))
})

function cloneConfig(overrides = {}) {
  return { ...structuredClone(DEFAULT_CONFIG), ...overrides }
}

function makeAgent(configOverrides = {}, callbacks = {}) {
  return new Agent({ config: cloneConfig(configOverrides), cwd: process.cwd(), callbacks })
}

test("bash is denied when no permission callback exists", async () => {
  const agent = makeAgent()
  assert.equal(await agent.askPermission("bash", { command: "rm -rf /" }), "reject")
})

test("bash is allowed only with autoApprove or explicit user approval", async () => {
  const auto = makeAgent({ autoApprove: true })
  assert.equal(await auto.askPermission("bash", { command: "ls" }), "allow")

  let asked = 0
  const interactive = makeAgent({}, { askPermission: async () => { asked++; return "allow" } })
  assert.equal(await interactive.askPermission("bash", { command: "ls" }), "allow")
  assert.equal(asked, 1)

  const always = makeAgent({}, { askPermission: async () => "always" })
  assert.equal(await always.askPermission("bash", { command: "ls" }), "allow")
  assert.equal(await always.askPermission("bash", { command: "ls" }), "allow")
})

test("non-bash tools do not ask for permission", async () => {
  const agent = makeAgent()
  assert.equal(await agent.askPermission("read_file", { path: "x" }), "allow")
})

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }))
  })
}

test("a 429 limit triggers rotation and retries the step", async () => {
  let calls = 0
  const { server, url } = await startServer((req, res) => {
    calls++
    if (calls === 1) {
      res.writeHead(429, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "FreeUsageLimitError" } }))
      return
    }
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end('data: {"choices":[{"delta":{"content":"done"}}]}\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  const oldBase = process.env.EMBERCODE_BASE_URL
  process.env.EMBERCODE_BASE_URL = `${url}/v1`
  try {
    let rotations = 0
    const agent = new Agent({
      config: cloneConfig({ quickRetries: 0 }),
      cwd: process.cwd(),
      rotateFn: async () => {
        rotations++
        return { ok: true, ip: "203.0.113.9" }
      },
      callbacks: {}
    })
    const result = await agent.requestStep()
    assert.equal(rotations, 1)
    assert.equal(result.text, "done")
    assert.equal(calls, 2)
  } finally {
    if (oldBase === undefined) delete process.env.EMBERCODE_BASE_URL
    else process.env.EMBERCODE_BASE_URL = oldBase
    server.close()
  }
})

test("a generic 403 does not rotate and is thrown", async () => {
  const { server, url } = await startServer((req, res) => {
    res.writeHead(403, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { message: "forbidden" } }))
  })
  const oldBase = process.env.EMBERCODE_BASE_URL
  process.env.EMBERCODE_BASE_URL = `${url}/v1`
  try {
    let rotations = 0
    const agent = new Agent({
      config: cloneConfig({ quickRetries: 0 }),
      cwd: process.cwd(),
      rotateFn: async () => {
        rotations++
        return { ok: true, ip: "203.0.113.9" }
      },
      callbacks: {}
    })
    await assert.rejects(() => agent.requestStep(), /forbidden/)
    assert.equal(rotations, 0)
  } finally {
    if (oldBase === undefined) delete process.env.EMBERCODE_BASE_URL
    else process.env.EMBERCODE_BASE_URL = oldBase
    server.close()
  }
})

test("a timed out hop rotates and retries instead of crashing", async () => {
  let calls = 0
  const { server, url } = await startServer((req, res) => {
    calls++
    if (calls === 1) {
      res.writeHead(429, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "FreeUsageLimitError" } }))
      return
    }
    if (calls === 2) {
      // Stall the first hop so the per-hop timeout fires.
      setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { "content-type": "text/event-stream" })
          res.end("data: [DONE]\n\n")
        }
      }, 8000)
      return
    }
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\ndata: [DONE]\n\n')
  })
  const oldBase = process.env.EMBERCODE_BASE_URL
  process.env.EMBERCODE_BASE_URL = `${url}/v1`
  try {
    let rotations = 0
    const notices = []
    const agent = new Agent({
      config: cloneConfig({ hopTimeoutMs: 4000, quickRetries: 0 }),
      cwd: process.cwd(),
      identity: null,
      rotateFn: async () => {
        rotations++
        return { ok: true, ip: "203.0.113.9" }
      },
      callbacks: { onNotice: (t) => notices.push(t) }
    })
    const result = await agent.requestStep()
    assert.equal(rotations, 2)
    assert.equal(calls, 3)
    assert.equal(result.text, "ok")
    assert.ok(notices.some((n) => /hop 1 timed out/.test(n)))
  } finally {
    if (oldBase === undefined) delete process.env.EMBERCODE_BASE_URL
    else process.env.EMBERCODE_BASE_URL = oldBase
    server.close()
  }
})

test("a burst 429 is retried quickly without paying for a new IP", async () => {
  let calls = 0
  const { server, url } = await startServer((req, res) => {
    calls++
    if (calls === 1) {
      res.writeHead(429, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "FreeUsageLimitError" } }))
      return
    }
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end('data: {"choices":[{"delta":{"content":"quick"}}]}\ndata: [DONE]\n\n')
  })
  const oldBase = process.env.EMBERCODE_BASE_URL
  process.env.EMBERCODE_BASE_URL = `${url}/v1`
  try {
    let rotations = 0
    const notices = []
    const started = Date.now()
    const agent = new Agent({
      config: cloneConfig({ quickRetries: 3, quickRetryMs: 100 }),
      cwd: process.cwd(),
      identity: null,
      rotateFn: async () => {
        rotations++
        return { ok: true, ip: "203.0.113.9" }
      },
      callbacks: { onNotice: (t) => notices.push(t) }
    })
    const result = await agent.requestStep()
    assert.equal(rotations, 0)
    assert.equal(calls, 2)
    assert.equal(result.text, "quick")
    assert.ok(Date.now() - started < 3000)
    assert.ok(notices.some((n) => /quick retry 1\/3/.test(n)))
  } finally {
    if (oldBase === undefined) delete process.env.EMBERCODE_BASE_URL
    else process.env.EMBERCODE_BASE_URL = oldBase
    server.close()
  }
})

test("after the quick retries the IP is rotated and the step goes on", async () => {
  let calls = 0
  const { server, url } = await startServer((req, res) => {
    calls++
    if (calls <= 3) {
      res.writeHead(429, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "FreeUsageLimitError" } }))
      return
    }
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end('data: {"choices":[{"delta":{"content":"after rotate"}}]}\ndata: [DONE]\n\n')
  })
  const oldBase = process.env.EMBERCODE_BASE_URL
  process.env.EMBERCODE_BASE_URL = `${url}/v1`
  try {
    let rotations = 0
    const agent = new Agent({
      config: cloneConfig({ quickRetries: 2, quickRetryMs: 50 }),
      cwd: process.cwd(),
      identity: null,
      rotateFn: async () => {
        rotations++
        return { ok: true, ip: "203.0.113.10" }
      },
      callbacks: {}
    })
    const result = await agent.requestStep()
    assert.equal(rotations, 1)
    assert.equal(calls, 4)
    assert.equal(result.text, "after rotate")
  } finally {
    if (oldBase === undefined) delete process.env.EMBERCODE_BASE_URL
    else process.env.EMBERCODE_BASE_URL = oldBase
    server.close()
  }
})
