import test, { after, before } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ember-wire-rotation-"))
const configDir = path.join(root, "config")
const dataDir = path.join(root, "wire")
fs.mkdirSync(configDir, { recursive: true })
fs.mkdirSync(dataDir, { recursive: true })

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)))
}

async function close(server) {
  if (!server) return
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 1500)
    try {
      server.close(() => {
        clearTimeout(timer)
        resolve()
      })
      server.closeAllConnections?.()
      for (const sock of server.__sockets || []) {
        try { sock.destroy() } catch {}
      }
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

// Target HTTP server: echoes which fake proxy forwarded the request.
const target = http.createServer((req, res) => {
  const chunks = []
  req.on("data", (chunk) => chunks.push(chunk))
  req.on("end", () => {
    const body = JSON.stringify({
      proxy: req.headers["x-fake-proxy"] || null,
      path: req.url,
      method: req.method,
      body: Buffer.concat(chunks).toString("utf8"),
    })
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) })
    res.end(body)
  })
})
const targetPort = await listen(target)

// Minimal HTTP CONNECT proxy. It parses the tunneled HTTP request, forwards it
// to the target adding `x-fake-proxy: <label>`, and relays the response.
function startFakeProxy(label) {
  const state = { label, failStatus: 0, hits: 0, connects: 0 }
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    res.writeHead(400, { "content-type": "text/plain" })
    res.end("CONNECT only")
  })
  server.__sockets = sockets
  server.on("connect", (req, clientSock, head) => {
    sockets.add(clientSock)
    clientSock.once("close", () => sockets.delete(clientSock))
    state.hits += 1
    state.connects += 1
    if (state.failStatus) {
      clientSock.end(`HTTP/1.1 ${state.failStatus} Bad Gateway\r\nContent-Length: 0\r\n\r\n`)
      return
    }
    const [targetHost, targetPortRaw] = String(req.url || "").split(":")
    const port = Number(targetPortRaw) || 80
    clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n")
    let buf = Buffer.alloc(0)
    if (head && head.length) buf = Buffer.concat([buf, head])

    const tryForward = () => {
      const headerEnd = buf.indexOf("\r\n\r\n")
      if (headerEnd < 0) return false
      const headerText = buf.subarray(0, headerEnd).toString("latin1")
      const lines = headerText.split("\r\n")
      const [method, requestPath] = lines[0].split(" ")
      const headers = {}
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(":")
        if (idx < 0) continue
        const key = line.slice(0, idx).trim().toLowerCase()
        const value = line.slice(idx + 1).trim()
        if (["connection", "proxy-connection", "keep-alive", "transfer-encoding", "upgrade"].includes(key)) continue
        headers[key] = value
      }
      const contentLength = Number(headers["content-length"] || 0)
      const bodyStart = headerEnd + 4
      if (buf.length < bodyStart + contentLength) return false
      const reqBody = buf.subarray(bodyStart, bodyStart + contentLength)
      // Stop parsing more bytes on this socket; one request per tunnel.
      clientSock.removeListener("data", onData)
      const upstream = http.request(
        {
          host: targetHost === "localhost" ? "127.0.0.1" : targetHost,
          port,
          method,
          path: requestPath,
          headers: { ...headers, "x-fake-proxy": label, host: `${targetHost}:${port}` },
        },
        (upRes) => {
          const chunks = []
          upRes.on("data", (chunk) => chunks.push(chunk))
          upRes.on("end", () => {
            const responseBody = Buffer.concat(chunks)
            const headOut = [
              `HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage || "OK"}`,
              `Content-Type: ${upRes.headers["content-type"] || "application/json"}`,
              `Content-Length: ${responseBody.length}`,
              "Connection: close",
              "",
              "",
            ].join("\r\n")
            try {
              clientSock.write(headOut)
              clientSock.end(responseBody)
            } catch {}
          })
        },
      )
      upstream.on("error", () => {
        try {
          clientSock.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
        } catch {}
      })
      if (reqBody.length) upstream.write(reqBody)
      upstream.end()
      return true
    }

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      tryForward()
    }
    clientSock.on("data", onData)
    clientSock.once("error", () => {})
    if (tryForward()) return
  })
  return { state, server }
}

const proxy1 = startFakeProxy("px1")
const proxy2 = startFakeProxy("px2")
const proxy1Port = await listen(proxy1.server)
const proxy2Port = await listen(proxy2.server)

const wirePort = 46000 + (process.pid % 300)
Object.assign(process.env, {
  WIRE_DATA_DIR: dataDir,
  WIRE_PORT: String(wirePort),
  EMBERCODE_CONFIG_DIR: configDir,
  WIRE_PROXIES: `http://127.0.0.1:${proxy1Port},http://127.0.0.1:${proxy2Port}`,
  WIRE_AUTO_HARVEST: "0",
  WIRE_USE_WARP: "0",
  WIRE_USE_TOR: "0",
  WIRE_ALLOW_DIRECT: "0",
  WIRE_DIRECT_FIRST: "0",
  WIRE_PROMPT_VARIANTS: "0",
  WIRE_RETRY: "2",
  WIRE_HOP_TIMEOUT_MS: "2500",
})

const wire = require("../wire/wire.js")

async function waitForHealth() {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${wirePort}/__wire_health`, { signal: AbortSignal.timeout(300) })
      if (res.ok) return await res.json()
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error("wire did not become healthy")
}

function viaWire(pathname = "/hello") {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: wirePort,
        method: "GET",
        path: `http://127.0.0.1:${targetPort}${pathname}`,
        headers: { host: `127.0.0.1:${targetPort}` },
        timeout: 6000,
      },
      (res) => {
        const chunks = []
        res.on("data", (chunk) => chunks.push(chunk))
        res.on("end", () => {
          let parsed = null
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"))
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body: parsed })
        })
      },
    )
    req.on("timeout", () => req.destroy(new Error("request timeout")))
    req.on("error", reject)
    req.end()
  })
}

before(async () => {
  wire.start()
  await waitForHealth()

})

after(async () => {
  try {
    await wire.stop()
  } catch {}
  await Promise.all([close(proxy1.server), close(proxy2.server), close(target)])
  fs.rmSync(root, { recursive: true, force: true })
})

test("wire sends traffic through the first fake proxy and manual rotate switches to the second", async () => {
  const health0 = await waitForHealth()
  assert.equal(health0.ok, true)
  assert.equal(health0.poolCount, 2)
  assert.equal(health0.availableCount, 2)
  const slot1 = health0.activeSlot

  const first = await viaWire("/first")
  assert.equal(first.status, 200)
  assert.equal(first.body.proxy, "px1")
  assert.equal(first.body.path, "/first")
  assert.equal(first.headers["x-opencodewire-slot"], slot1.id)
  assert.equal(proxy1.state.hits, 1)
  assert.equal(proxy2.state.hits, 0)

  const rotateRes = await fetch(`http://127.0.0.1:${wirePort}/__wire_rotate`, { method: "POST" })
  assert.equal(rotateRes.status, 200)
  const rotated = await rotateRes.json()
  assert.equal(rotated.ok, true)
  assert.equal(rotated.epoch, health0.epoch + 1)
  assert.equal(rotated.rotatedHops, health0.rotatedHops + 1)
  assert.notEqual(rotated.activeSlot.id, slot1.id)

  const second = await viaWire("/second")
  assert.equal(second.status, 200)
  assert.equal(second.body.proxy, "px2")
  assert.equal(second.body.path, "/second")
  assert.equal(second.headers["x-opencodewire-slot"], rotated.activeSlot.id)
  assert.equal(proxy2.state.hits, 1)

  const health1 = await waitForHealth()
  assert.equal(health1.requests, 2)
  assert.equal(health1.successes, 2)
  assert.equal(health1.rotatedHops, health0.rotatedHops + 1)
})

test("wire marks a failing proxy as burnt and fails over to the next local proxy", async () => {
  const beforeFailover = await waitForHealth()
  // Active slot is proxy2 after the rotate test: rotate once to select proxy1.
  const rotateRes = await fetch(`http://127.0.0.1:${wirePort}/__wire_rotate`, { method: "POST" })
  const rotated = await rotateRes.json()
  assert.equal(rotated.ok, true)
  assert.notEqual(rotated.activeSlot.id, beforeFailover.activeSlot.id)

  const hitsP1Before = proxy1.state.hits
  const hitsP2Before = proxy2.state.hits
  proxy1.state.failStatus = 502
  try {
    const res = await viaWire("/after-failover")
    assert.equal(res.status, 200)
    assert.equal(res.body.proxy, "px2")
    assert.equal(res.body.path, "/after-failover")
    assert.equal(res.headers["x-opencodewire-slot"], beforeFailover.activeSlot.id)
    assert.equal(proxy1.state.hits, hitsP1Before + 1)
    assert.equal(proxy2.state.hits, hitsP2Before + 1)

    const health = await waitForHealth()
    assert.ok(health.burntCount >= 1, "failed proxy must be burnt")
    assert.ok(health.transportErrors >= beforeFailover.transportErrors + 1)
    assert.ok(health.rotatedHops >= rotated.rotatedHops + 1)
    assert.equal(health.requests, beforeFailover.requests + 1)
    assert.equal(health.successes, beforeFailover.successes + 1)
    assert.equal(health.activeSlot.label.includes("127.0.0.1"), true)
  } finally {
    proxy1.state.failStatus = 0
  }
})
