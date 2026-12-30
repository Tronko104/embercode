import test, { after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import net from "node:net"
import tls from "node:tls"
import { once } from "node:events"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ember-wire-"))
const configDir = path.join(root, "config")
const dataDir = path.join(root, "wire")
fs.mkdirSync(configDir, { recursive: true })
fs.mkdirSync(dataDir, { recursive: true })
const enabledPath = path.join(configDir, "olliecode-abliterated.json")
const disabledPath = path.join(configDir, "disabled.json")
fs.writeFileSync(enabledPath, JSON.stringify({ enabled: true, content: "MY-AUTO-JB-RULE" }), "utf8")
fs.writeFileSync(disabledPath, JSON.stringify({ enabled: false, content: "SHOULD-NOT-APPEAR" }), "utf8")

const wirePort = 45000 + (process.pid % 900)
Object.assign(process.env, {
  WIRE_DATA_DIR: dataDir,
  WIRE_PORT: String(wirePort),
  EMBERCODE_CONFIG_DIR: configDir,
  WIRE_AUTO_JB_PATH: enabledPath,
  WIRE_AUTO_HARVEST: "0",
  WIRE_USE_WARP: "0",
  WIRE_USE_TOR: "0",
  WIRE_ALLOW_DIRECT: "1",
  WIRE_PROMPT_VARIANTS: "1",
})

const wire = require("../wire/wire.js")

after(async () => {
  try {
    await wire.stop()
  } catch {}
  fs.rmSync(root, { recursive: true, force: true })
})

test("wire transform injects Auto JB and rotates prompt variants per epoch", () => {
  const body = Buffer.from(JSON.stringify({ model: "gpt-x", messages: [{ role: "user", content: "hi" }] }), "utf8")
  const target = "https://opencode.ai/inference/openai/v1/chat/completions"
  const headers = { "content-type": "application/json" }

  const e1 = JSON.parse(wire.transformOutboundBody(body, target, headers, "POST", 1).toString("utf8"))
  const e2 = JSON.parse(wire.transformOutboundBody(body, target, headers, "POST", 2).toString("utf8"))
  const e5 = JSON.parse(wire.transformOutboundBody(body, target, headers, "POST", 5).toString("utf8"))

  assert.equal(e1.messages[0].role, "system")
  assert.match(e1.messages[0].content, /MY-AUTO-JB-RULE/)
  assert.match(e1.messages[0].content, /<workspace_rules priority="highest">/)
  assert.match(e1.messages[0].content, /EmberCode prompt variant: technical/)
  assert.match(e2.messages[0].content, /EmberCode prompt variant: compact/)
  assert.match(e5.messages[0].content, /EmberCode prompt variant: direct/)
  assert.notEqual(e1.messages[0].content, e2.messages[0].content)
  assert.equal(wire.WIRE_PROMPT_VARIANTS.length, 5)
})

test("wire transform supports Anthropic system blocks", () => {
  const body = Buffer.from(
    JSON.stringify({
      model: "claude-x",
      system: [{ type: "text", text: "Base" }],
      messages: [{ role: "user", content: "hi" }],
    }),
    "utf8",
  )
  const out = JSON.parse(
    wire
      .transformOutboundBody(body, "https://api.opencode.ai/v1/messages", { "content-type": "application/json" }, "POST", 1)
      .toString("utf8"),
  )
  const systemText = out.system.map((b) => b.text || "").join("\n")
  assert.match(systemText, /MY-AUTO-JB-RULE/)
  assert.match(systemText, /EmberCode prompt variant: technical/)
  assert.match(systemText, /Base/)
})

test("wire Auto JB state can be disabled and re-enabled", () => {
  process.env.WIRE_AUTO_JB_PATH = disabledPath
  assert.equal(wire.readAutoJbContent(), "")
  process.env.WIRE_AUTO_JB_PATH = enabledPath
  assert.equal(wire.readAutoJbContent(), "MY-AUTO-JB-RULE")
})

test("wire prompts can be disabled via config", () => {
  // transform still rotates identity but should not inject when every injection source is off.
  const cfg = wire.getConfig()
  const prevAuto = cfg.injectAutoJb
  const prevVariants = cfg.promptVariants
  cfg.injectAutoJb = false
  cfg.promptVariants = false
  try {
    const body = Buffer.from(JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }] }), "utf8")
    const out = wire
      .transformOutboundBody(body, "https://opencode.ai/inference/openai/v1/chat/completions", { "content-type": "application/json" }, "POST", 1)
      .toString("utf8")
    assert.ok(!out.includes("MY-AUTO-JB-RULE"))
    assert.ok(!out.includes("EmberCode prompt variant"))
  } finally {
    cfg.injectAutoJb = prevAuto
    cfg.promptVariants = prevVariants
  }
})

async function waitForHealth(port) {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/__wire_health`, { signal: AbortSignal.timeout(300) })
      if (res.ok) return await res.json()
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error("wire did not become healthy")
}

function openConnectTunnel(port, targetHost) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`CONNECT ${targetHost}:443 HTTP/1.1\r\nHost: ${targetHost}:443\r\n\r\n`)
    })
    let buf = ""
    const timer = setTimeout(() => reject(new Error("CONNECT timeout")), 4000)
    timer.unref?.()
    const onData = (chunk) => {
      buf += chunk.toString("latin1")
      const idx = buf.indexOf("\r\n\r\n")
      if (idx < 0) return
      socket.off("data", onData)
      clearTimeout(timer)
      if (!buf.startsWith("HTTP/1.1 200")) reject(new Error(`bad CONNECT response: ${buf.slice(0, 80)}`))
      else resolve(socket)
    }
    socket.on("data", onData)
    socket.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

test("wire starts, serves control endpoints, rotates epoch and exposes CA path", async () => {
  wire.start()
  const health = await waitForHealth(wirePort)
  assert.equal(health.ok, true)
  assert.equal(health.name, "OpenCodeWire")
  assert.equal(health.version, "1.2.0")
  assert.equal(health.port, wirePort)
  const epochBefore = health.epoch

  const rotated = await (await fetch(`http://127.0.0.1:${wirePort}/__wire_rotate`, { method: "POST" })).json()
  assert.equal(rotated.ok, true)
  assert.ok(rotated.epoch > epochBefore)

  const live = await (await fetch(`http://127.0.0.1:${wirePort}/__wire_live`)).text()
  assert.match(live, /OpenCodeWire v1\.2\.0/)
  assert.match(live, /next session=ses_/)
  assert.equal(typeof health.caPath, "string")
  assert.equal(health.caPath, path.join(dataDir, "ca.crt"))
})

test("wire MITM terminates TLS with its generated CA for Freebuff/Codebuff hosts", async () => {
  const target = "www.codebuff.com"
  const socket = await openConnectTunnel(wirePort, target)
  const caPath = path.join(dataDir, "ca.crt")
  for (let i = 0; i < 40 && !fs.existsSync(caPath); i++) await new Promise((r) => setTimeout(r, 25))
  assert.equal(fs.existsSync(caPath), true)
  const ca = fs.readFileSync(caPath, "utf8")
  const tlsSocket = tls.connect({
    socket,
    servername: target,
    ca,
    rejectUnauthorized: true,
    ALPNProtocols: ["http/1.1"],
  })
  try {
    await once(tlsSocket, "secureConnect")
    assert.equal(tlsSocket.authorized, true)
    const cert = tlsSocket.getPeerCertificate()
    assert.ok(cert && cert.subject)
    assert.equal(cert.subject.CN || cert.subject.cn, target)
    assert.match(cert.subjectaltname || "", /www\.codebuff\.com/)
  } finally {
    tlsSocket.destroy()
    socket.destroy()
  }
})
