import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { Agent } from "../lib/agent.mjs"
import { DEFAULT_CONFIG } from "../lib/config.mjs"

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }))
  })
}

test("a rotation through VPN Gate is reported with its exit in the notice", async () => {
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
    const notices = []
    const attempts = []
    const agent = new Agent({
      config: { ...structuredClone(DEFAULT_CONFIG), quickRetries: 0 },
      cwd: process.cwd(),
      rotateFn: async ({ attempt }) => {
        attempts.push(attempt)
        return { ok: true, ip: "219.100.37.244", via: "VPN Gate" }
      },
      callbacks: { onNotice: (text) => notices.push(text) }
    })
    const result = await agent.requestStep()
    assert.equal(result.text, "done")
    assert.deepEqual(attempts, [1])
    assert.ok(notices.some((line) => line.includes("new IP: 219.100.37.244 (VPN Gate)")))
  } finally {
    if (oldBase === undefined) delete process.env.EMBERCODE_BASE_URL
    else process.env.EMBERCODE_BASE_URL = oldBase
    server.close()
  }
})
