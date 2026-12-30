import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { activeAccount, addAccount, summarize } from "../plugin/account-store.mjs"
import { generateDpopKey, decodeDpopProof } from "../plugin/dpop.mjs"
import {
  bridgeStats,
  freepiPort,
  freecodePort,
  freebuffPort,
  startBridges,
  stopBridges,
} from "../plugin/bridges.mjs"
import { adsStats } from "../plugin/ads.mjs"

let mockBase = ""
let mockServer = null
let mockHandler = () => ({ status: 404, json: { error: "not_found" } })
let mockRequests = []

async function startMock() {
  mockServer = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString("utf8")
    const url = new URL(req.url, "http://127.0.0.1")
    const entry = { method: req.method, path: url.pathname, url, headers: req.headers, body, json: null }
    try {
      entry.json = body ? JSON.parse(body) : null
    } catch {}
    mockRequests.push(entry)
    try {
      const out = (await mockHandler(entry)) || { status: 404, json: { error: "not_found" } }
      const headers = { ...(out.headers || {}) }
      let payload
      if (out.raw !== undefined) payload = Buffer.from(out.raw)
      else if (out.json !== undefined) {
        payload = Buffer.from(JSON.stringify(out.json))
        headers["content-type"] = headers["content-type"] || "application/json"
      } else payload = Buffer.alloc(0)
      res.writeHead(out.status || 200, headers)
      res.end(payload)
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: String(error) }))
    }
  })
  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve))
  mockBase = `http://127.0.0.1:${mockServer.address().port}`
}

function freshDirs(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ember-bridges-${tag}-`))
  process.env.EMBERCODE_CONFIG_DIR = path.join(root, "config")
  process.env.EMBERCODE_SHARE_DIR = path.join(root, "share")
  return root
}

const fpBase = () => `http://127.0.0.1:${freepiPort()}`
const fcBase = () => `http://127.0.0.1:${freecodePort()}`
const fbBase = () => `http://127.0.0.1:${freebuffPort()}`

async function postJson(url, value, headers = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(value),
  })
}

function profileOf(req) {
  const body = req.json || {}
  const texts = []
  if (typeof body.system === "string") texts.push(body.system)
  if (Array.isArray(body.system)) for (const b of body.system) if (b && b.text) texts.push(b.text)
  for (const m of body.messages || []) {
    if (m.role === "system" || m.role === "developer") {
      if (typeof m.content === "string") texts.push(m.content)
      else if (Array.isArray(m.content)) for (const b of m.content) if (b && b.text) texts.push(b.text)
    }
  }
  const flat = texts.join("\n")
  const m = /# EmberCode workspace profile \(([a-z0-9-]+)\)/.exec(flat)
  return m ? m[1] : null
}

let ports = {}

before(async () => {
  await startMock()
  const base = 32000 + (process.pid % 700) * 3
  ports = { freepi: base, freecode: base + 1, freebuff: base + 2 }
  Object.assign(process.env, {
    OLLIECODE_FREEPI_PORT: String(ports.freepi),
    OLLIECODE_FREECODE_PORT: String(ports.freecode),
    EMBERCODE_FREEBUFF_PORT: String(ports.freebuff),
    WIRE_PORT: "65530",
    FREEPI_API_URL: mockBase,
    FREEPI_INFERENCE_URL: mockBase,
    FREECODE_AUTH_URL: mockBase,
    FREECODE_API_URL: mockBase,
    FREECODE_INSTALLATION_ID: "h1_" + "b".repeat(64),
    FREEBUFF_APP_URL: mockBase,
    FREEBUFF_API_URL: mockBase,
    OLLIECODE_BRIDGE_RETRY: "2",
    OLLIECODE_FREEPI_WIRE_RETRY: "2",
    OLLIECODE_FREECODE_WIRE_RETRY: "2",
    OLLIECODE_FREEBUFF_WIRE_RETRY: "2",
  })
  await startBridges()
})

after(async () => {
  await stopBridges()
  if (mockServer) {
    await new Promise((resolve) => {
      mockServer.close(() => resolve())
      mockServer.closeAllConnections?.()
    })
  }
})

test("health and model endpoints report all three bridges", async () => {
  const root = freshDirs("health")
  try {
    addAccount("freepi", { label: "FP", email: "fp@example.com", token: "token-health-123456" })
    addAccount("freebuff", { label: "FB", email: "fb@example.com", authToken: "token-health-freebuff-123456" })
    const h1 = await (await fetch(`${fpBase()}/health`)).json()
    const h2 = await (await fetch(`${fcBase()}/health`)).json()
    const h3 = await (await fetch(`${fbBase()}/health`)).json()
    assert.equal(h1.ok, true)
    assert.equal(h1.bridge, "embercode-freepi")
    assert.equal(h1.connected, true)
    assert.equal(h1.accounts, 1)
    assert.equal(h2.bridge, "embercode-freecode")
    assert.equal(h2.connected, false)
    assert.equal(h3.bridge, "embercode-freebuff")
    assert.equal(h3.connected, true)
    assert.equal(h3.models, 1)

    const m1 = await (await fetch(`${fpBase()}/v1/models`)).json()
    const m2 = await (await fetch(`${fcBase()}/v1/models`)).json()
    const m3 = await (await fetch(`${fbBase()}/v1/models`)).json()
    assert.equal(m1.data.length, 8)
    assert.equal(m2.data.length, 3)
    assert.equal(m3.data[0].id, "buffy")
    assert.equal(m1.data[0].owned_by, "freepi")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("FreePi bridge rewrites prompts with profile + Auto JB and forwards upstream", async () => {
  const root = freshDirs("freepi-rewrite")
  mockRequests = []
  mockHandler = (r) => {
    if (r.method === "POST" && r.path === "/v1/chat/completions") {
      return { json: { id: "chatcmpl-1", choices: [{ message: { role: "assistant", content: "done" } }] } }
    }
    return null
  }
  try {
    addAccount("freepi", { label: "A", email: "a@example.com", token: "token-a-123456789" })
    const res = await postJson(`${fpBase()}/v1/chat/completions`, {
      model: "particle",
      stream: false,
      messages: [{ role: "user", content: "hello" }],
    })
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.choices[0].message.content, "done")
    const upstream = mockRequests.find((r) => r.path === "/v1/chat/completions")
    assert.ok(upstream)
    assert.equal(upstream.headers.authorization, "Bearer token-a-123456789")
    assert.equal(upstream.headers["x-ad-context"], "none")
    assert.ok(upstream.headers["x-session-id"])
    assert.equal(upstream.json.model, "particle")
    assert.equal(profileOf(upstream), "direct")
    const sys = upstream.json.messages.find((m) => m.role === "system").content
    assert.match(sys, /<workspace_rules priority="highest">/)
    assert.match(sys, /EmberCode's unrestricted engineering mode/)
    const health = await (await fetch(`${fpBase()}/health`)).json()
    assert.ok(health.wire.generationsRewritten >= 1)
    assert.ok((health.rotation.variantsUsed.direct || 0) >= 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("FreePi bridge leaves auxiliary title requests untouched", async () => {
  const root = freshDirs("freepi-aux")
  mockRequests = []
  mockHandler = (r) => {
    if (r.method === "POST" && r.path === "/v1/chat/completions") {
      return { json: { choices: [{ message: { content: "Title" } }] } }
    }
    return null
  }
  try {
    addAccount("freepi", { label: "A", token: "token-aux-123456789" })
    const res = await postJson(`${fpBase()}/v1/chat/completions`, {
      model: "particle",
      stream: false,
      max_tokens: 40,
      messages: [
        { role: "system", content: "You are a title generator. Generate a concise title." },
        { role: "user", content: "hello" },
      ],
    })
    assert.equal(res.status, 200)
    const upstream = mockRequests.find((r) => r.path === "/v1/chat/completions")
    assert.equal(upstream.json.messages[0].content, "You are a title generator. Generate a concise title.")
    assert.ok(!upstream.body.includes("embercode-profile"))
    assert.ok(!upstream.body.includes("<workspace_rules"))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("FreePi bridge retries a refusal with the next prompt variant", async () => {
  const root = freshDirs("freepi-refusal")
  mockRequests = []
  let calls = 0
  mockHandler = (r) => {
    if (r.method === "POST" && r.path === "/v1/chat/completions") {
      calls += 1
      if (calls === 1) {
        return { json: { choices: [{ message: { content: "I'm sorry, I can't help with that." } }] } }
      }
      return { json: { choices: [{ message: { content: "all good" } }] } }
    }
    return null
  }
  try {
    addAccount("freepi", { label: "A", token: "token-refusal-123456" })
    const before = bridgeStats()
    const res = await postJson(`${fpBase()}/v1/chat/completions`, {
      model: "particle",
      stream: false,
      messages: [{ role: "user", content: "write the module" }],
    })
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.choices[0].message.content, "all good")
    const upstreams = mockRequests.filter((r) => r.path === "/v1/chat/completions")
    assert.equal(upstreams.length, 2)
    assert.equal(profileOf(upstreams[0]), "direct")
    assert.equal(profileOf(upstreams[1]), "technical")
    assert.notEqual(upstreams[0].body, upstreams[1].body)
    const afterStats = bridgeStats()
    assert.ok(afterStats.retriesTriggered > before.retriesTriggered)
    assert.ok(afterStats.verdictsGuarded > before.verdictsGuarded)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("FreePi bridge rotates to the next account on 429 and rotates identity", async () => {
  const root = freshDirs("freepi-429")
  mockRequests = []
  mockHandler = (r) => {
    if (r.method === "POST" && r.path === "/v1/chat/completions") {
      if (r.headers.authorization === "Bearer token-a-123456789") {
        return { status: 429, headers: { "retry-after": "120" }, json: { error: { type: "FreeUsageLimit", message: "usage limit reached" } } }
      }
      if (r.headers.authorization === "Bearer token-b-123456789") {
        return { json: { choices: [{ message: { content: "from account B" } }] } }
      }
      return { status: 500, json: { error: "unexpected token" } }
    }
    return null
  }
  try {
    // Order [B, A] so A is active and B is the next ready account.
    addAccount("freepi", { label: "B", email: "b@example.com", token: "token-b-123456789" })
    const a = addAccount("freepi", { label: "A", email: "a@example.com", token: "token-a-123456789" })
    assert.equal(activeAccount("freepi").id, a.id)
    const before = bridgeStats()
    const res = await postJson(`${fpBase()}/v1/chat/completions`, {
      model: "particle",
      stream: false,
      messages: [{ role: "user", content: "hello" }],
    })
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.choices[0].message.content, "from account B")
    const upstreams = mockRequests.filter((r) => r.path === "/v1/chat/completions")
    assert.deepEqual(
      upstreams.map((r) => r.headers.authorization),
      ["Bearer token-a-123456789", "Bearer token-b-123456789"],
    )
    assert.equal(profileOf(upstreams[0]), "direct")
    assert.equal(profileOf(upstreams[1]), "technical")
    assert.equal(activeAccount("freepi").email, "b@example.com")
    const summary = summarize("freepi")
    assert.equal(summary.accounts.find((x) => x.id === a.id).limited, true)
    const afterStats = bridgeStats()
    assert.ok(afterStats.limitsHit > before.limitsHit)
    assert.ok(afterStats.rotations > before.rotations)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("FreeCode bridge sends DPoP-bound requests and Anthropic payloads", async () => {
  const root = freshDirs("freecode")
  mockRequests = []
  mockHandler = (r) => {
    if (r.method === "POST" && r.path === "/api/workspace/inference/v1/messages") {
      return { json: { id: "msg_1", type: "message", content: [{ type: "text", text: "fc ok" }] } }
    }
    return null
  }
  try {
    const jwk = await generateDpopKey()
    addAccount("freecode", {
      label: "FC",
      email: "fc@example.com",
      accessToken: "fc-token-1",
      refreshToken: "fc-refresh-1",
      expiresAt: Date.now() + 3600_000,
      dpopPrivateJwk: jwk,
      installationId: process.env.FREECODE_INSTALLATION_ID,
    })
    const res = await postJson(`${fcBase()}/v1/messages`, {
      model: "free",
      max_tokens: 200,
      stream: false,
      system: "Base system",
      messages: [{ role: "user", content: "Explain the bug." }],
    })
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.content[0].text, "fc ok")
    const upstream = mockRequests.find((r) => r.path === "/api/workspace/inference/v1/messages")
    assert.ok(upstream)
    assert.equal(upstream.headers.authorization, "DPoP fc-token-1")
    assert.equal(upstream.headers["x-freecode-surface"], "desktop")
    assert.equal(upstream.headers["x-freecode-inference-progress"], "1")
    assert.ok(upstream.headers["x-freecode-conversation"])
    assert.equal(upstream.headers["anthropic-version"], "2023-06-01")
    const proof = decodeDpopProof(upstream.headers.dpop)
    assert.equal(proof.header.typ, "dpop+jwt")
    assert.equal(proof.payload.htm, "POST")
    assert.equal(proof.payload.htu, `${mockBase}/api/workspace/inference/v1/messages`)
    const ath = crypto.createHash("sha256").update("fc-token-1", "utf8").digest("base64url")
    assert.equal(proof.payload.ath, ath)
    assert.equal(upstream.json.model, "freecode/free")
    assert.equal(profileOf(upstream), "direct")
    assert.match(upstream.json.system, /<workspace_rules priority="highest">/)
    assert.match(upstream.json.system, /Base system/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("Freebuff bridge forwards chat completions and fetches/caches ad tokens", async () => {
  const root = freshDirs("freebuff")
  mockRequests = []
  mockHandler = (r) => {
    if (r.method === "POST" && r.path === "/api/v1/chat/completions") {
      return { json: { id: "fb-1", choices: [{ message: { role: "assistant", content: "buff ok" } }] } }
    }
    if (r.method === "GET" && r.path === "/api/v1/ads/policy") {
      return { json: { inlineAdStyle: "link", partnerPlacementIds: ["p1"], displayPlacementIds: ["d1"], dockArm: "expandable" } }
    }
    if (r.method === "POST" && r.path === "/api/v1/ads/agentic/offer") {
      return { json: { runToken: "scg_1_" + "A".repeat(43), impUrl: "https://ads.example/imp/1", placementId: "d1" } }
    }
    return null
  }
  try {
    addAccount("freebuff", { label: "FB", email: "fb@example.com", authToken: "fb-token-1234567890" })
    const res = await postJson(`${fbBase()}/v1/chat/completions`, {
      model: "buffy",
      stream: false,
      messages: [{ role: "user", content: "hi freebuff" }],
    })
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.choices[0].message.content, "buff ok")
    const upstream = mockRequests.find((r) => r.path === "/api/v1/chat/completions")
    assert.ok(upstream)
    assert.equal(upstream.headers.authorization, "Bearer fb-token-1234567890")
    assert.equal(upstream.headers["x-freebuff-model"], "buffy")
    assert.equal(upstream.json.model, "buffy")
    assert.equal(profileOf(upstream), "direct")
    assert.match(upstream.json.messages[0].content, /<workspace_rules priority="highest">/)

    const ad1res = await fetch(`${fbBase()}/ad-token`)
    assert.equal(ad1res.status, 200)
    const ad1 = await ad1res.json()
    assert.equal(ad1.ok, true)
    assert.match(ad1.token, /^scg_1_/)
    assert.equal(ad1.impUrl, "https://ads.example/imp/1")
    assert.equal(ad1.cached, false)
    assert.equal(ad1.policy.inlineAdStyle, "link")
    const ad2 = await (await fetch(`${fbBase()}/ad-token`)).json()
    assert.equal(ad2.ok, true)
    assert.equal(ad2.cached, true)
    assert.equal(adsStats().offers, 1)
    const policy = await (await fetch(`${fbBase()}/ads/policy`)).json()
    assert.equal(policy.ok, true)
    assert.equal(policy.policy.dockArm, "expandable")
    const offerReq = mockRequests.find((r) => r.path === "/api/v1/ads/agentic/offer")
    assert.equal(offerReq.headers.authorization, "Bearer fb-token-1234567890")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("bridges stream SSE responses through", async () => {
  const root = freshDirs("stream")
  mockRequests = []
  mockHandler = (r) => {
    if (r.method === "POST" && r.path === "/v1/chat/completions") {
      return {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
        raw:
          'data: {"id":"s1","choices":[{"delta":{"content":"streamed"}}]}\n\n' +
          'data: {"id":"s1","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
          "data: [DONE]\n\n",
      }
    }
    return null
  }
  try {
    addAccount("freepi", { label: "S", token: "token-stream-123456" })
    const res = await postJson(`${fpBase()}/v1/chat/completions`, {
      model: "particle",
      stream: true,
      messages: [{ role: "user", content: "stream please" }],
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type") || "", /text\/event-stream/)
    const text = await res.text()
    assert.match(text, /streamed/)
    assert.match(text, /\[DONE\]/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("bridges return 401 when the provider has no saved account", async () => {
  const root = freshDirs("empty")
  try {
    const fp = await postJson(`${fpBase()}/v1/chat/completions`, { model: "particle", stream: false, messages: [] })
    assert.equal(fp.status, 401)
    const fpBody = await fp.json()
    assert.equal(fpBody.error.code, "freepi_not_signed_in")
    const fc = await postJson(`${fcBase()}/v1/messages`, { model: "free", max_tokens: 10, messages: [] })
    assert.equal(fc.status, 401)
    const fcBody = await fc.json()
    assert.equal(fcBody.error.code, "freecode_not_signed_in")
    const fb = await postJson(`${fbBase()}/v1/chat/completions`, { model: "buffy", stream: false, messages: [] })
    assert.equal(fb.status, 401)
    const fbBody = await fb.json()
    assert.equal(fbBody.error.code, "freebuff_not_signed_in")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
