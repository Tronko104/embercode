import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { decodeDpopProof, isDpopJwk } from "../plugin/dpop.mjs"
import { activeAccount, summarize } from "../plugin/account-store.mjs"
import {
  authCancel,
  authPoll,
  authStart,
  authSubmitToken,
  fetchFreecodeModels,
  fetchFreecodeUsage,
  refreshFreecodeAccount,
} from "../plugin/auth.mjs"

// Small mock HTTP server with a programmable handler.
async function startMock(handler) {
  const requests = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString("utf8")
    const url = new URL(req.url, "http://127.0.0.1")
    const entry = { method: req.method, path: url.pathname, url, headers: req.headers, body, json: null }
    try {
      entry.json = body ? JSON.parse(body) : null
    } catch {}
    requests.push(entry)
    try {
      const out = (await handler(entry, requests)) || { status: 404, json: { error: "not_found" } }
      const status = out.status || 200
      const headers = { ...(out.headers || {}) }
      let payload
      if (out.raw !== undefined) {
        payload = Buffer.from(out.raw)
      } else if (out.json !== undefined) {
        payload = Buffer.from(JSON.stringify(out.json))
        headers["content-type"] = headers["content-type"] || "application/json"
      } else {
        payload = Buffer.alloc(0)
      }
      res.writeHead(status, headers)
      res.end(payload)
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: String(error) }))
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      }),
  }
}

function freshDirs(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ember-auth-${tag}-`))
  process.env.EMBERCODE_CONFIG_DIR = path.join(root, "config")
  process.env.EMBERCODE_SHARE_DIR = path.join(root, "share")
  return root
}

function setAllEndpoints(base) {
  process.env.FREEPI_API_URL = base
  process.env.FREEPI_INFERENCE_URL = base
  process.env.FREECODE_AUTH_URL = base
  process.env.FREECODE_API_URL = base
  process.env.FREECODE_INSTALLATION_ID = "h1_" + "a".repeat(64)
  process.env.FREEBUFF_APP_URL = base
  process.env.FREEBUFF_API_URL = base
}

test("FreePi connect flow: start, waiting, token commit and usage", async () => {
  const root = freshDirs("freepi")
  let polls = 0
  const mock = await startMock((r) => {
    if (r.method === "POST" && r.path === "/auth/connect/start") {
      assert.equal(r.json.consent_version, "4")
      assert.equal(r.headers["x-freepi-signin-exp"], "1")
      return {
        json: {
          session_id: "sess-1",
          poll_secret: "poll-1",
          connect_url: "https://freepi.ai/connect?session=sess-1",
          confirm_code: "ABCD-1234",
          expires_in: 600,
          interval: 1,
        },
      }
    }
    if (r.method === "POST" && r.path === "/auth/connect/poll") {
      assert.equal(r.json.session_id, "sess-1")
      assert.equal(r.json.poll_secret, "poll-1")
      polls += 1
      if (polls === 1) return { json: { opened: false } }
      return { json: { token: "free-pi-token-1234567890" } }
    }
    if (r.method === "GET" && r.path === "/me") {
      assert.equal(r.headers.authorization, "Bearer free-pi-token-1234567890")
      return {
        json: {
          email: "fp@example.com",
          handle: "fpuser",
          user_id: "u-fp",
          remaining_credits_today: 4,
          allowance_credits: 5,
        },
      }
    }
    return null
  })
  setAllEndpoints(mock.base)
  try {
    const start = await authStart("freepi")
    assert.equal(start.ok, true)
    assert.equal(start.status, "waiting")
    assert.equal(start.mode, "connect")
    assert.equal(start.userCode, "ABCD-1234")
    assert.equal(start.loginUrl, "https://freepi.ai/connect?session=sess-1")

    const waiting = await authPoll("freepi")
    assert.equal(waiting.status, "waiting")
    const connected = await authPoll("freepi")
    assert.equal(connected.status, "connected")
    assert.equal(connected.email, "fp@example.com")
    assert.equal(connected.stackCount, 1)
    const account = activeAccount("freepi")
    assert.equal(account.authType, "jwt")
    assert.equal(account.handle, "fpuser")
    assert.equal(account.userId, "u-fp")
    assert.equal(account.token, "free-pi-token-1234567890")
    // Once completed, polling again reports connected from the saved stack.
    const again = await authPoll("freepi")
    assert.equal(again.status, "connected")
  } finally {
    authCancel("freepi")
    await mock.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("FreePi GitHub device fallback and API-key token submit", async () => {
  const root = freshDirs("freepi2")
  let tokenPolls = 0
  const mock = await startMock((r) => {
    if (r.method === "POST" && r.path === "/auth/connect/start") return { status: 404, json: { error: "no_connect" } }
    if (r.method === "POST" && r.path === "/auth/github/device") {
      return {
        json: {
          session_id: "gh-1",
          user_code: "GH-CODE",
          verification_uri: "https://github.com/login/device",
          verification_uri_complete: "https://github.com/login/device?user_code=GH-CODE",
          poll_secret: "gh-poll",
          expires_in: 900,
          interval: 1,
        },
      }
    }
    if (r.method === "POST" && r.path === "/auth/consent") return { json: { ok: true } }
    if (r.method === "POST" && r.path === "/auth/token") {
      assert.equal(r.json.session_id, "gh-1")
      assert.equal(r.json.poll_secret, "gh-poll")
      tokenPolls += 1
      return { json: { token: "device-token-1234567890" } }
    }
    if (r.method === "GET" && r.path === "/me") return { json: { handle: "devuser" } }
    if (r.method === "GET" && r.path === "/v1/models") {
      if (r.headers.authorization === "Bearer sk-good-api-key-123") return { json: { data: [] } }
      return { status: 401, json: { error: "unauthorized" } }
    }
    return null
  })
  setAllEndpoints(mock.base)
  try {
    const start = await authStart("freepi")
    assert.equal(start.mode, "device")
    assert.equal(start.userCode, "GH-CODE")
    const connected = await authPoll("freepi")
    assert.equal(connected.status, "connected")
    assert.equal(tokenPolls, 1)
    assert.equal(activeAccount("freepi").handle, "devuser")
    assert.equal(activeAccount("freepi").label, "@devuser")

    const submitted = await authSubmitToken("freepi", "sk-good-api-key-123")
    assert.equal(submitted.account.authType, "apikey")
    assert.equal(submitted.account.label, "FreePi API Key (…-123)")
    await assert.rejects(() => authSubmitToken("freepi", "sk-bad-api-key-123"), /rejected/)
  } finally {
    authCancel("freepi")
    await mock.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("FreeCode device flow, DPoP proofs, refresh and workspace APIs", async () => {
  const root = freshDirs("freecode")
  let tokenCalls = 0
  let refreshed = 0
  const installation = process.env.FREECODE_INSTALLATION_ID
  const mock = await startMock((r) => {
    if (r.method === "HEAD" && r.path === "/api/auth/freecode/time") {
      return { status: 200, headers: { "x-freecode-server-time": String(Date.now()) }, raw: "" }
    }
    if (r.method === "POST" && r.path === "/api/auth/device/code") {
      assert.equal(r.json.client_id, "freecode-cli")
      assert.match(r.json.scope, /freecode:inference/)
      assert.equal(r.json.resource, mockBase)
      assert.equal(r.headers["x-freecode-installation"], installation)
      assert.equal(r.headers["x-freecode-platform"], process.platform)
      return {
        json: {
          device_code: "dev-code-1",
          user_code: "UC-123",
          verification_uri: "https://auth.freecode.sh/device",
          verification_uri_complete: "https://auth.freecode.sh/device?user_code=UC-123",
          interval: 1,
          expires_in: 900,
        },
      }
    }
    if (r.method === "POST" && r.path === "/api/auth/oauth2/token") {
      const form = new URLSearchParams(r.body)
      const proof = decodeDpopProof(r.headers.dpop)
      assert.ok(proof, "DPoP proof header is present")
      assert.equal(proof.header.typ, "dpop+jwt")
      assert.equal(proof.header.alg, "ES256")
      assert.equal(proof.payload.htm, "POST")
      assert.equal(proof.payload.htu, `${mockBase}/api/auth/oauth2/token`)
      assert.equal(proof.payload.ath, undefined)
      if (form.get("grant_type") === "refresh_token") {
        assert.equal(form.get("refresh_token"), "fc-refresh-1")
        refreshed += 1
        return { json: { access_token: "fc-access-2", refresh_token: "fc-refresh-2", expires_in: 3600 } }
      }
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code")
      assert.equal(form.get("device_code"), "dev-code-1")
      tokenCalls += 1
      if (tokenCalls === 1) return { status: 400, json: { error: "authorization_pending" } }
      return { json: { access_token: "fc-access-1", refresh_token: "fc-refresh-1", expires_in: 3600, token_type: "DPoP" } }
    }
    if (r.method === "GET" && r.path === "/api/auth/get-session") {
      assert.equal(r.headers.authorization, "DPoP fc-access-1")
      const proof = decodeDpopProof(r.headers.dpop)
      assert.equal(proof.payload.htm, "GET")
      assert.equal(proof.payload.htu, `${mockBase}/api/auth/get-session`)
      const ath = crypto.createHash("sha256").update("fc-access-1", "utf8").digest("base64url")
      assert.equal(proof.payload.ath, ath)
      return { json: { user: { id: "u-fc", email: "fc@example.com", name: "FreeCoder" } } }
    }
    if (r.method === "GET" && r.path === "/api/workspace/funded-models") {
      assert.equal(r.headers.authorization, "DPoP fc-access-2")
      const proof = decodeDpopProof(r.headers.dpop)
      const ath = crypto.createHash("sha256").update("fc-access-2", "utf8").digest("base64url")
      assert.equal(proof.payload.ath, ath)
      return { json: { models: [{ id: "free", label: "DeepSeek 4.1 Flash" }, { id: "gemini-neon", label: "Gemini 4 Neon", promo: true }] } }
    }
    if (r.method === "GET" && r.path === "/api/workspace/usage") {
      assert.equal(r.url.searchParams.get("view"), "today")
      return { json: { today: { usedRatio: 0.25, resetsAt: "2027-01-01T00:00:00Z" } } }
    }
    return null
  })
  const mockBase = mock.base
  setAllEndpoints(mock.base)
  try {
    const start = await authStart("freecode")
    assert.equal(start.status, "waiting")
    assert.equal(start.userCode, "UC-123")
    assert.equal(start.loginUrl, "https://auth.freecode.sh/device?user_code=UC-123")
    assert.match(start.verificationUri, /auth\.freecode\.sh\/device/)

    const waiting = await authPoll("freecode")
    assert.equal(waiting.status, "waiting")
    const connected = await authPoll("freecode")
    assert.equal(connected.status, "connected")
    assert.equal(connected.email, "fc@example.com")
    assert.equal(connected.stackCount, 1)

    const account = activeAccount("freecode")
    assert.equal(isDpopJwk(account.dpopPrivateJwk), true)
    assert.equal(account.accessToken, "fc-access-1")
    assert.equal(account.refreshToken, "fc-refresh-1")
    assert.equal(account.installationId, installation)
    assert.equal(account.userId, "u-fc")

    // Force a refresh; the mock checks the refresh_token grant and DPoP proof.
    const refreshedAccount = await refreshFreecodeAccount(account)
    assert.equal(refreshed, 1)
    assert.equal(refreshedAccount.accessToken, "fc-access-2")
    assert.equal(activeAccount("freecode").accessToken, "fc-access-2")
    assert.equal(activeAccount("freecode").refreshToken, "fc-refresh-2")

    // Workspace API uses the new access token with ath-bound DPoP proofs.
    const current = activeAccount("freecode")
    const models = await fetchFreecodeModels(current)
    assert.equal(models.length, 2)
    assert.equal(models[0].name, "DeepSeek 4.1 Flash (FreeCode)")
    assert.equal(models[1].promo, true)
    const usage = await fetchFreecodeUsage(current)
    assert.equal(usage.dailyRemainingPct, 75)

    await assert.rejects(() => authSubmitToken("freecode", "nope"), /device flow/)
  } finally {
    authCancel("freecode")
    await mock.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("Freebuff CLI-code flow and token submit", async () => {
  const root = freshDirs("freebuff")
  let statusCalls = 0
  const mock = await startMock((r) => {
    if (r.method === "POST" && r.path === "/api/auth/cli/code") {
      assert.equal(typeof r.json.fingerprintId, "string")
      assert.ok(r.json.fingerprintId.length > 8)
      return {
        json: {
          loginUrl: "https://freebuff.com/login?fingerprint=abc",
          fingerprintHash: "fp-hash-123",
          expiresAt: new Date(Date.now() + 600000).toISOString(),
        },
      }
    }
    if (r.method === "GET" && r.path === "/api/auth/cli/status") {
      assert.equal(r.url.searchParams.get("fingerprintHash"), "fp-hash-123")
      assert.ok(r.url.searchParams.get("fingerprintId"))
      assert.ok(r.url.searchParams.get("expiresAt"))
      statusCalls += 1
      if (statusCalls === 1) return { json: {} }
      return { json: { user: { id: "u-fb", email: "fb@example.com", authToken: "fb-auth-token-1234567890" } } }
    }
    if (r.method === "GET" && r.path === "/api/v1/freebuff/session") {
      if (r.headers.authorization === "Bearer fb-auth-token-1234567890" || r.headers.authorization === "Bearer fb-other-token-1234567890") {
        return { json: { status: "active", freebucks: { daily: { limit: 10, remaining: 6, spent: 4, resetAt: "2027-01-01T00:00:00Z" } } } }
      }
      return { status: 401, json: { error: "unauthorized" } }
    }
    return null
  })
  setAllEndpoints(mock.base)
  try {
    const start = await authStart("freebuff")
    assert.equal(start.status, "waiting")
    assert.equal(start.loginUrl, "https://freebuff.com/login?fingerprint=abc")
    const pending = await authPoll("freebuff")
    assert.equal(pending.status, "waiting")
    const connected = await authPoll("freebuff")
    assert.equal(connected.status, "connected")
    assert.equal(connected.email, "fb@example.com")
    const account = activeAccount("freebuff")
    assert.equal(account.authToken, "fb-auth-token-1234567890")

    const submitted = await authSubmitToken("freebuff", "fb-other-token-1234567890")
    assert.equal(submitted.account.email, null)
    assert.equal(submitted.usage.hoursRemaining, 1.2)
    assert.equal(submitted.usage.freebucksRemaining, 6)
    assert.equal(summarize("freebuff").stackCount, 2)
    await assert.rejects(() => authSubmitToken("freebuff", "bad-token-000000000000"), /rejected/)
    await assert.rejects(() => authStart("nope"), /Unknown provider/)
  } finally {
    authCancel("freebuff")
    await mock.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
