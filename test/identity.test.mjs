import test from "node:test"
import assert from "node:assert/strict"
import {
  deriveSessionId,
  deriveProjectId,
  wireHeaders,
  isOpencodeHost,
  isQuotaLimitBody,
  newIdentity,
  rotateIdentity,
  forcePublicAuth,
  isPublicAuthForced
} from "../lib/identity.mjs"

const identity = { nonce: "a".repeat(32), ua: "ua-test", clientLabel: "oc-abc123", stamped: 1790000000000, publicUntil: 0 }

test("deriveSessionId is deterministic and well formed", () => {
  const id = deriveSessionId(identity.nonce, identity.stamped, "ses_base#hop")
  assert.match(id, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  assert.equal(id, deriveSessionId(identity.nonce, identity.stamped, "ses_base#hop"))
  assert.notEqual(id, deriveSessionId(identity.nonce, identity.stamped, "ses_base#hop-1"))
})

test("deriveProjectId is a deterministic sha1 hex digest", () => {
  const id = deriveProjectId(identity.nonce, "prj_x#hop")
  assert.match(id, /^[0-9a-f]{40}$/)
  assert.equal(id, deriveProjectId(identity.nonce, "prj_x#hop"))
  assert.notEqual(id, deriveProjectId(identity.nonce, "prj_x#hop-1"))
})

test("only opencode hosts get a wire identity", () => {
  assert.equal(isOpencodeHost("https://opencode.ai/inference/openai/v1"), true)
  assert.equal(isOpencodeHost("https://api.opencode.com/v1"), true)
  assert.equal(isOpencodeHost("http://127.0.0.1:8765/v1"), false)
  assert.deepEqual(wireHeaders(identity, { baseURL: "http://127.0.0.1:8765/v1", sessionID: "ses_a", projectID: "prj_a" }), {})
})

test("wireHeaders derives session, project, client and user agent", () => {
  const headers = wireHeaders(identity, {
    baseURL: "https://opencode.ai/inference/openai/v1",
    sessionID: "ses_abc",
    projectID: "prj_abc"
  })
  assert.equal(headers["user-agent"], "ua-test")
  assert.equal(headers["x-opencode-client"], "oc-abc123")
  assert.equal(headers["x-opencode-session-id"], headers["x-opencode-session"])
  assert.equal(headers["x-opencode-session"], headers["x-session-affinity"])
  assert.equal(headers["x-session-affinity"], headers["x-session-id"])
  assert.equal(headers["X-Session-Id"], headers["x-session-id"])
  assert.match(headers["x-opencode-project"], /^[0-9a-f]{40}$/)
  assert.equal(headers.authorization, undefined)

  const hop1 = wireHeaders(identity, {
    baseURL: "https://opencode.ai/inference/openai/v1",
    sessionID: "ses_abc",
    projectID: "prj_abc",
    hop: 1
  })
  assert.notEqual(hop1["x-opencode-session-id"], headers["x-opencode-session-id"])
  assert.notEqual(hop1["x-opencode-project"], headers["x-opencode-project"])
})

test("quota limit bodies force Bearer public for 15 minutes", () => {
  assert.equal(isQuotaLimitBody('{"error":{"message":"FreeUsageLimitError"}}'), true)
  assert.equal(isQuotaLimitBody("slow down"), false)
  const id = newIdentity()
  assert.equal(wireHeaders(id, { baseURL: "https://opencode.ai/inference/openai/v1", sessionID: "ses_a", projectID: "prj_a" }).authorization, undefined)
  forcePublicAuth(id)
  assert.equal(isPublicAuthForced(id), true)
  const headers = wireHeaders(id, { baseURL: "https://opencode.ai/inference/openai/v1", sessionID: "ses_a", projectID: "prj_a" })
  assert.equal(headers.authorization, "Bearer public")
})

test("rotateIdentity changes nonce, user agent and client label and keeps public auth window", () => {
  const first = newIdentity()
  forcePublicAuth(first)
  const second = rotateIdentity(first)
  assert.notEqual(second.nonce, first.nonce)
  assert.notEqual(second.clientLabel, first.clientLabel)
  assert.equal(second.publicUntil, first.publicUntil)
  assert.equal(second.nonce.length, 32)
})
